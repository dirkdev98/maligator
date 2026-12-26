#include "node_sqlite.h"
#include "node_module.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "array_buffer_object.h"
#include "builtin_data_view.h"
#include "function_object.h"
#include "gc.h"
#include "heap_bigint.h"
#include "heap_string.h"
#include "intrinsics.h"
#include "node_sqlite_object.h"
#include "object.h"
#include "object_ops.h"
#include "property_store.h"
#include "sqlite.h"
#include "typed_array_object.h"
#include "utf8.h"
#include "value.h"
#include "value_ops.h"
#include "vm_ops.h"

#define SQLITE_VISIBLE \
    (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE)
#define SQLITE_METHOD (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE)
#define SQLITE_MAX_SAFE_INTEGER 9007199254740991LL

static bool sqlite_is_database(MalValue value) {
    return mal_value_is_heap_type(value, MAL_HEAP_NODE_SQLITE_DATABASE_OBJECT);
}

static bool sqlite_is_statement(MalValue value) {
    return mal_value_is_heap_type(value, MAL_HEAP_NODE_SQLITE_STATEMENT_OBJECT);
}

static MalNodeSqliteDatabaseObject *sqlite_database(MalValue value) {
    return (MalNodeSqliteDatabaseObject *) mal_value_to_heap(value);
}

static MalNodeSqliteStatementObject *sqlite_statement(MalValue value) {
    return (MalNodeSqliteStatementObject *) mal_value_to_heap(value);
}

static MalValue sqlite_string(
    MalVm *vm, const byte *bytes, usize length) {
    MalString *string = mal_string_from_utf8(&vm->heap, bytes, length);
    if (string == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    return mal_value_from_string(string);
}

static void sqlite_throw_value(MalVm *vm, MalValue error) {
    if (mal_value_is_undefined(error)) return;
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = error};
}

static void sqlite_throw_state(MalVm *vm, const char *message) {
    mal_node_throw_plain_code(
        vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message, "ERR_INVALID_STATE");
}

static void sqlite_throw_type(MalVm *vm, const char *message) {
    mal_node_throw_plain_code(
        vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_TYPE");
}

/** Node's ERR_SQLITE_ERROR, with SQLite's extended code and its description. */
static void sqlite_throw_error(
    MalVm *vm, i32 errcode, const char *message) {
    if (errcode == MAL_SQLITE_NOMEM) {
        mal_vm_throw_allocation_error(vm);
        return;
    }
    MalValue error = mal_node_plain_code_error(
        vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
        message == nullptr ? mal_sqlite_errstr(errcode) : message,
        "ERR_SQLITE_ERROR");
    if (mal_value_is_undefined(error)) return;
    MalValue held[2] = {error, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, held, countof(held));
    const char *description = mal_sqlite_errstr(errcode);
    held[1] = sqlite_string(vm, (const byte *) description, strlen(description));
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        mal_intrinsic_define_data(
            vm, mal_value_to_object(held[0]), (const byte *) "errcode",
            mal_value_from_i32(errcode), SQLITE_VISIBLE);
        mal_intrinsic_define_data(
            vm, mal_value_to_object(held[0]), (const byte *) "errstr", held[1],
            SQLITE_VISIBLE);
        sqlite_throw_value(vm, held[0]);
    }
    mal_gc_unroot(&root);
}

/** Node's error for a bare result code: SQLite's description, without `errstr`. */
static void sqlite_throw_status(MalVm *vm, i32 status) {
    if (status == MAL_SQLITE_NOMEM) {
        mal_vm_throw_allocation_error(vm);
        return;
    }
    MalValue error = mal_node_plain_code_error(
        vm, MAL_INTRINSIC_ERROR_PROTOTYPE, mal_sqlite_errstr(status),
        "ERR_SQLITE_ERROR");
    if (mal_value_is_undefined(error)) return;
    mal_intrinsic_define_data(
        vm, mal_value_to_object(error), (const byte *) "errcode",
        mal_value_from_i32(status), SQLITE_VISIBLE);
    sqlite_throw_value(vm, error);
}

static void sqlite_throw_database(
    MalVm *vm, MalNodeSqliteDatabaseObject *database, i32 status) {
    // A user function that threw already holds the exception SQLite reports.
    if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    if (status == MAL_SQLITE_NOMEM) {
        mal_vm_throw_allocation_error(vm);
        return;
    }
    sqlite_throw_error(
        vm, mal_sqlite_database_extended_errcode(database->database),
        mal_sqlite_database_error(database->database));
}

static MalNodeSqliteDatabaseObject *sqlite_statement_database(
    MalNodeSqliteStatementObject *statement) {
    return sqlite_database(statement->database);
}

static void sqlite_throw_statement(
    MalVm *vm, MalNodeSqliteStatementObject *statement, i32 status) {
    if (statement->closed && vm->completion.kind != MAL_COMPLETION_THROW) {
        sqlite_throw_state(vm, "statement has been finalized");
        return;
    }
    sqlite_throw_database(vm, sqlite_statement_database(statement), status);
}

static MalNodeSqliteDatabaseObject *sqlite_require_database(
    MalVm *vm, MalValue receiver) {
    if (!sqlite_is_database(receiver)) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "DatabaseSync method called on incompatible receiver");
        return nullptr;
    }
    MalNodeSqliteDatabaseObject *database = sqlite_database(receiver);
    if (!mal_sqlite_database_is_open(database->database)) {
        sqlite_throw_state(vm, "database is not open");
        return nullptr;
    }
    return database;
}

static bool sqlite_statement_usable(
    MalVm *vm, MalNodeSqliteStatementObject *statement) {
    if (!mal_sqlite_database_is_open(
            sqlite_statement_database(statement)->database)) {
        sqlite_throw_state(vm, "database is not open");
        return false;
    }
    // Closing the database finalizes its statements, as a reopen does not revive them.
    if (statement->closed || !mal_sqlite_statement_is_open(statement->statement)) {
        sqlite_throw_state(vm, "statement has been finalized");
        return false;
    }
    return true;
}

static MalNodeSqliteStatementObject *sqlite_require_statement(
    MalVm *vm, MalValue receiver) {
    if (!sqlite_is_statement(receiver)) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "StatementSync method called on incompatible receiver");
        return nullptr;
    }
    MalNodeSqliteStatementObject *statement = sqlite_statement(receiver);
    return sqlite_statement_usable(vm, statement) ? statement : nullptr;
}

/** Reading the statement while a SQL function it called is still running. */
static bool sqlite_statement_idle(
    MalVm *vm, MalNodeSqliteStatementObject *statement) {
    if (!statement->running) return true;
    sqlite_throw_state(vm, "statement is already running");
    return false;
}

static bool sqlite_require_boolean(
    MalVm *vm, const MalValue *args, i32 argc, const char *name, bool *out) {
    if (argc < 1 || !mal_value_is_boolean(args[0])) {
        char message[96];
        snprintf(
            message, sizeof(message), "The \"%s\" argument must be a boolean.", name);
        sqlite_throw_type(vm, message);
        return false;
    }
    *out = mal_value_to_boolean(args[0]);
    return true;
}

static void sqlite_store(
    MalNodeSqliteDatabaseObject *database, MalValue *slot, MalValue value) {
    mal_gc_write_barrier(*slot);
    *slot = value;
    mal_gc_card(&database->object.header, value);
}

struct MalNodeSqliteFunction {
    MalVm *vm;
    /* Cleared when the database object dies before SQLite drops the function. */
    MalNodeSqliteDatabaseObject *owner;
    MalValue call;
    MalValue start;
    MalValue step;
    MalValue inverse;
    MalValue result;
    /* Accumulators of the aggregate groups SQLite is currently computing. */
    MalValue *accumulators;
    bool *accumulator_live;
    i32 accumulator_count;
    i32 accumulator_capacity;
    bool use_bigint_arguments;
    bool aggregate;
};

static void sqlite_database_trace(MalHeapHeader *cell) {
    MalNodeSqliteDatabaseObject *database = (MalNodeSqliteDatabaseObject *) cell;
    mal_gc_mark_value(database->authorizer);
    for (i32 i = 0; i < database->function_count; i++) {
        MalNodeSqliteFunction *function = database->functions[i];
        mal_gc_mark_value(function->call);
        mal_gc_mark_value(function->start);
        mal_gc_mark_value(function->step);
        mal_gc_mark_value(function->inverse);
        mal_gc_mark_value(function->result);
        for (i32 j = 0; j < function->accumulator_count; j++) {
            mal_gc_mark_value(function->accumulators[j]);
        }
    }
}

static void sqlite_database_finalize(MalHeapHeader *cell) {
    MalNodeSqliteDatabaseObject *database =
        (MalNodeSqliteDatabaseObject *) cell;
    for (i32 i = 0; i < database->function_count; i++) {
        database->functions[i]->owner = nullptr;
    }
    free(database->functions);
    database->functions = nullptr;
    database->function_count = 0;
    free(database->path);
    database->path = nullptr;
    mal_sqlite_database_release(database->database);
    database->database = nullptr;
}

static void sqlite_statement_trace(MalHeapHeader *cell) {
    mal_gc_mark_value(((MalNodeSqliteStatementObject *) cell)->database);
}

static void sqlite_statement_finalize(MalHeapHeader *cell) {
    MalNodeSqliteStatementObject *statement =
        (MalNodeSqliteStatementObject *) cell;
    mal_sqlite_statement_release(statement->statement);
    statement->statement = nullptr;
    for (i32 i = 0; i < statement->bind_scratch_count; i++) {
        free(statement->bind_scratch[i].data[0]);
        free(statement->bind_scratch[i].data[1]);
    }
    free(statement->bind_scratch);
    statement->bind_scratch = nullptr;
    statement->bind_scratch_count = 0;
}

static void sqlite_session_trace(MalHeapHeader *cell) {
    mal_gc_mark_value(((MalNodeSqliteSessionObject *) cell)->database);
}

static void sqlite_session_finalize(MalHeapHeader *cell) {
    MalNodeSqliteSessionObject *session = (MalNodeSqliteSessionObject *) cell;
    mal_sqlite_session_release(session->session);
    session->session = nullptr;
}

static void sqlite_tag_store_trace(MalHeapHeader *cell) {
    MalNodeSqliteTagStoreObject *store = (MalNodeSqliteTagStoreObject *) cell;
    mal_gc_mark_value(store->database);
    for (i32 i = 0; i < store->count; i++) {
        mal_gc_mark_value(store->sql[i]);
        mal_gc_mark_value(store->statements[i]);
    }
}

static void sqlite_tag_store_finalize(MalHeapHeader *cell) {
    MalNodeSqliteTagStoreObject *store = (MalNodeSqliteTagStoreObject *) cell;
    free(store->sql);
    free(store->statements);
    store->sql = nullptr;
    store->statements = nullptr;
    store->count = 0;
}

static void sqlite_iterator_trace(MalHeapHeader *cell) {
    mal_gc_mark_value(((MalNodeSqliteIteratorObject *) cell)->statement);
}

static bool sqlite_get_option(
    MalVm *vm, MalValue options, const char *name, MalValue *value) {
    if (!mal_value_is_object(options)) {
        *value = mal_value_new_undefined();
        return true;
    }
    return mal_vm_get_property(
        vm, options, mal_intrinsic_string_key(vm, (const byte *) name), value);
}

static bool sqlite_boolean_option(
    MalVm *vm, MalValue options, const char *name, bool fallback, bool *out) {
    MalValue value;
    if (!sqlite_get_option(vm, options, name, &value)) return false;
    if (mal_value_is_undefined(value)) {
        *out = fallback;
        return true;
    }
    if (!mal_value_is_boolean(value)) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "node:sqlite boolean option must be a boolean");
        return false;
    }
    *out = mal_value_to_boolean(value);
    return true;
}

static bool sqlite_timeout_option(
    MalVm *vm, MalValue options, i32 *out) {
    MalValue value;
    if (!sqlite_get_option(vm, options, "timeout", &value)) return false;
    if (mal_value_is_undefined(value)) {
        *out = 0;
        return true;
    }
    if (!mal_ops_is_number(value)) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "node:sqlite timeout must be a non-negative number");
        return false;
    }
    f64 number = mal_ops_number_as_f64(value);
    if (!isfinite(number) || number < 0 || number > INT32_MAX) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            (const byte *) "node:sqlite timeout is out of range");
        return false;
    }
    *out = (i32) number;
    return true;
}

static char *sqlite_path(
    MalVm *vm, MalValue value) {
    MalString *string;
    if (!mal_vm_to_string(vm, value, &string)) return nullptr;
    char *path;
    usize length;
    MalUtf8CStringResult result =
        mal_string_to_utf8_c_string(string, &path, &length);
    (void) length;
    if (result == MAL_UTF8_C_STRING_OK) return path;
    if (result == MAL_UTF8_C_STRING_ALLOCATION_FAILED) {
        mal_vm_throw_allocation_error(vm);
    } else {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "SQLite database path must not contain NUL");
    }
    return nullptr;
}

/** Opens a new connection, replacing the closed one statements may still hold. */
static bool sqlite_database_connect(
    MalVm *vm, MalNodeSqliteDatabaseObject *database) {
    MalSqliteDatabase *handle = nullptr;
    i32 status =
        mal_sqlite_database_open(database->path, &database->open_options, &handle);
    if (status != MAL_SQLITE_OK) {
        if (handle == nullptr) {
            mal_vm_throw_allocation_error(vm);
        } else {
            sqlite_throw_error(
                vm, mal_sqlite_database_extended_errcode(handle),
                mal_sqlite_database_error(handle));
        }
        mal_sqlite_database_release(handle);
        return false;
    }
    mal_sqlite_database_release(database->database);
    database->database = handle;
    sqlite_store(database, &database->authorizer, mal_value_new_null());
    return true;
}

static MalObject *sqlite_instance_prototype(
    MalVm *vm, MalValue new_target, MalValue callee, MalIntrinsic fallback) {
    MalValue prototype = mal_vm_function_prototype(vm, new_target);
    if (!mal_value_is_object(prototype)) {
        prototype = mal_vm_function_prototype(vm, callee);
    }
    return mal_value_is_object(prototype)
        ? mal_value_to_object(prototype)
        : mal_value_to_object(vm->intrinsics[fallback]);
}

static MalValue sqlite_database_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "Class constructor DatabaseSync cannot be invoked without 'new'");
        return mal_value_new_undefined();
    }
    MalValue path_value =
        argc > 0 ? args[0] : mal_value_new_undefined();
    MalValue options =
        argc > 1 ? args[1] : mal_value_new_undefined();
    char *path = sqlite_path(vm, path_value);
    if (path == nullptr) return mal_value_new_undefined();

    bool open;
    MalSqliteOpenOptions native = {
        .read_only = false,
        .foreign_keys = true,
        .double_quoted_strings = false,
        .defensive = true,
        .timeout_ms = 0,
    };
    bool read_bigints;
    bool return_arrays;
    bool allow_bare;
    bool allow_unknown;
    if (!sqlite_boolean_option(vm, options, "open", true, &open)
        || !sqlite_boolean_option(
            vm, options, "readOnly", false, &native.read_only)
        || !sqlite_boolean_option(
            vm, options, "enableForeignKeyConstraints", true,
            &native.foreign_keys)
        || !sqlite_boolean_option(
            vm, options, "enableDoubleQuotedStringLiterals", false,
            &native.double_quoted_strings)
        || !sqlite_boolean_option(
            vm, options, "defensive", true, &native.defensive)
        || !sqlite_boolean_option(
            vm, options, "readBigInts", false, &read_bigints)
        || !sqlite_boolean_option(
            vm, options, "returnArrays", false, &return_arrays)
        || !sqlite_boolean_option(
            vm, options, "allowBareNamedParameters", true, &allow_bare)
        || !sqlite_boolean_option(
            vm, options, "allowUnknownNamedParameters", false, &allow_unknown)
        || !sqlite_timeout_option(vm, options, &native.timeout_ms)) {
        free(path);
        return mal_value_new_undefined();
    }
    MalNodeSqliteDatabaseObject *database = mal_heap_alloc(
        &vm->heap, sizeof(MalNodeSqliteDatabaseObject),
        MAL_HEAP_NODE_SQLITE_DATABASE_OBJECT);
    mal_object_init(
        &vm->heap, &database->object,
        MAL_HEAP_NODE_SQLITE_DATABASE_OBJECT,
        sqlite_instance_prototype(
            vm, new_target, callee,
            MAL_INTRINSIC_NODE_SQLITE_DATABASE_PROTOTYPE));
    database->database = nullptr;
    database->path = path;
    database->open_options = native;
    database->authorizer = mal_value_new_null();
    database->functions = nullptr;
    database->function_count = 0;
    database->function_capacity = 0;
    database->read_bigints = read_bigints;
    database->return_arrays = return_arrays;
    database->allow_bare_named_parameters = allow_bare;
    database->allow_unknown_named_parameters = allow_unknown;
    MalValue result = mal_value_from_heap((MalHeapHeader *) database);
    if (open) {
        MalRootSpan root;
        mal_gc_root(&root, &result, 1);
        bool opened = sqlite_database_connect(vm, database);
        mal_gc_unroot(&root);
        if (!opened) return mal_value_new_undefined();
    }
    return result;
}

static MalValue sqlite_database_open(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    if (!sqlite_is_database(receiver)) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "DatabaseSync method called on incompatible receiver");
        return mal_value_new_undefined();
    }
    MalNodeSqliteDatabaseObject *database = sqlite_database(receiver);
    if (mal_sqlite_database_is_open(database->database)) {
        sqlite_throw_state(vm, "database is already open");
        return mal_value_new_undefined();
    }
    (void) sqlite_database_connect(vm, database);
    return mal_value_new_undefined();
}

static MalValue sqlite_database_close(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    MalNodeSqliteDatabaseObject *database =
        sqlite_require_database(vm, receiver);
    if (database == nullptr) return mal_value_new_undefined();
    i32 status = mal_sqlite_database_close(database->database);
    if (status != MAL_SQLITE_OK) {
        sqlite_throw_database(vm, database, status);
    }
    return mal_value_new_undefined();
}

static MalValue sqlite_database_is_open_getter(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    if (!sqlite_is_database(receiver)) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "DatabaseSync.isOpen getter called on incompatible receiver");
        return mal_value_new_undefined();
    }
    return mal_value_new_boolean(
        mal_sqlite_database_is_open(sqlite_database(receiver)->database));
}

static MalValue sqlite_database_is_transaction_getter(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    MalNodeSqliteDatabaseObject *database =
        sqlite_require_database(vm, receiver);
    if (database == nullptr) return mal_value_new_undefined();
    return mal_value_new_boolean(
        mal_sqlite_database_is_transaction(database->database));
}

static MalValue sqlite_database_exec(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalNodeSqliteDatabaseObject *database =
        sqlite_require_database(vm, receiver);
    if (database == nullptr) return mal_value_new_undefined();
    MalString *sql;
    if (!mal_vm_to_string(
            vm, argc > 0 ? args[0] : mal_value_new_undefined(), &sql)) {
        return mal_value_new_undefined();
    }
    char *bytes;
    usize length;
    MalUtf8CStringResult converted =
        mal_string_to_utf8_c_string(sql, &bytes, &length);
    (void) length;
    if (converted != MAL_UTF8_C_STRING_OK) {
        if (converted == MAL_UTF8_C_STRING_ALLOCATION_FAILED) {
            mal_vm_throw_allocation_error(vm);
        } else {
            mal_vm_throw_error(
                vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                (const byte *) "SQLite SQL must not contain NUL");
        }
        return mal_value_new_undefined();
    }
    i32 status = mal_sqlite_database_exec(database->database, bytes);
    free(bytes);
    if (status != MAL_SQLITE_OK) {
        sqlite_throw_database(vm, database, status);
    }
    return mal_value_new_undefined();
}

static MalValue sqlite_statement_prepare(
    MalVm *vm, MalValue receiver, MalValue source) {
    MalNodeSqliteDatabaseObject *database =
        sqlite_require_database(vm, receiver);
    if (database == nullptr) return mal_value_new_undefined();
    MalString *sql;
    if (!mal_vm_to_string(vm, source, &sql)) return mal_value_new_undefined();
    usize length;
    byte *bytes = mal_string_to_utf8(sql, &length);
    if (bytes == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    MalSqliteStatement *handle = nullptr;
    i32 status = mal_sqlite_database_prepare(
        database->database, (const char *) bytes, length, &handle);
    free(bytes);
    if (status != MAL_SQLITE_OK) {
        sqlite_throw_database(vm, database, status);
        return mal_value_new_undefined();
    }
    i32 parameter_count =
        mal_sqlite_statement_parameter_count(handle);
    MalNodeSqliteBindScratch *bind_scratch = parameter_count == 0
        ? nullptr
        : calloc(
            (usize) parameter_count,
            sizeof(MalNodeSqliteBindScratch));
    if (parameter_count > 0 && bind_scratch == nullptr) {
        mal_sqlite_statement_release(handle);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    MalNodeSqliteStatementObject *statement = mal_heap_alloc(
        &vm->heap, sizeof(MalNodeSqliteStatementObject),
        MAL_HEAP_NODE_SQLITE_STATEMENT_OBJECT);
    mal_object_init(
        &vm->heap, &statement->object,
        MAL_HEAP_NODE_SQLITE_STATEMENT_OBJECT,
        mal_value_to_object(
            vm->intrinsics[MAL_INTRINSIC_NODE_SQLITE_STATEMENT_PROTOTYPE]));
    statement->statement = handle;
    statement->database = receiver;
    statement->reset_generation = 0;
    statement->running = false;
    statement->closed = false;
    statement->bind_scratch = bind_scratch;
    statement->bind_scratch_count = parameter_count;
    statement->read_bigints = database->read_bigints;
    statement->return_arrays = database->return_arrays;
    statement->allow_bare_named_parameters =
        database->allow_bare_named_parameters;
    statement->allow_unknown_named_parameters =
        database->allow_unknown_named_parameters;
    return mal_value_from_heap((MalHeapHeader *) statement);
}

/* Node defines these getters on every instance, enumerable and non-configurable,
 * so `Object.keys` and spreading see them. The callee's slots hold the shared
 * getter functions in `names` order. */
static void sqlite_define_instance_getters(
    MalVm *vm, MalValue instance, MalValue callee, i32 first_slot,
    const char *const *names, i32 count) {
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    for (i32 i = 0; i < count; i++) {
        MalPropertyDesc desc = mal_intrinsic_accessor_desc(
            mal_native_function_object_get_slot(function, first_slot + i),
            mal_value_new_undefined(), MAL_PROPERTY_ENUMERABLE);
        mal_object_define_own(
            mal_value_to_object(instance),
            mal_intrinsic_string_key(vm, (const byte *) names[i]), &desc);
    }
}

static const char *const sqlite_statement_getter_names[] = {"sourceSQL", "expandedSQL"};
static const char *const sqlite_tag_store_getter_names[] = {"capacity", "db", "size"};

static MalValue sqlite_database_prepare(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    MalValue statement = sqlite_statement_prepare(
        vm, receiver, argc > 0 ? args[0] : mal_value_new_undefined());
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    sqlite_define_instance_getters(
        vm, statement, callee, 0, sqlite_statement_getter_names,
        (i32) countof(sqlite_statement_getter_names));
    return statement;
}

static bool sqlite_value_from_js(
    MalVm *vm, MalNodeSqliteStatementObject *statement,
    i32 index, MalValue input, MalSqliteValue *value) {
    if (mal_value_is_null(input)) {
        value->kind = MAL_SQLITE_VALUE_NULL;
        return true;
    }
    if (mal_ops_is_number(input)) {
        f64 number = mal_ops_number_as_f64(input);
        if (isnan(number)) {
            value->kind = MAL_SQLITE_VALUE_NULL;
        } else {
            value->kind = MAL_SQLITE_VALUE_REAL;
            value->as.real = number;
        }
        return true;
    }
    if (mal_value_is_bigint(input)) {
        i128 integer;
        if (!mal_bigint_try_i128(mal_value_to_bigint(input), &integer)
            || integer < INT64_MIN || integer > INT64_MAX) {
            mal_node_throw_plain_code(
                vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "BigInt value is too large to bind.", "ERR_INVALID_ARG_VALUE");
            return false;
        }
        value->kind = MAL_SQLITE_VALUE_INTEGER;
        value->as.integer = (i64) integer;
        return true;
    }
    if (mal_value_is_string(input)) {
        MalString *string = mal_value_to_string(input);
        MalNodeSqliteBindScratch *scratch =
            &statement->bind_scratch[index - 1];
        usize unit_count = mal_string_length(string);
        const c16 *units = mal_string_code_units(string);
        if (unit_count > SIZE_MAX / sizeof(c16)) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
        scratch->pending = (u8) (scratch->active ^ 1u);
        usize required = unit_count == 0 ? 1 : unit_count;
        if (scratch->capacity[scratch->pending] < required) {
            byte *data =
                realloc(scratch->data[scratch->pending], required);
            if (data == nullptr) {
                mal_vm_throw_allocation_error(vm);
                return false;
            }
            scratch->data[scratch->pending] = data;
            scratch->capacity[scratch->pending] = required;
        }
        usize ascii_length = 0;
        while (ascii_length < unit_count
            && units[ascii_length] <= 0x7F) {
            scratch->data[scratch->pending][ascii_length] =
                (byte) units[ascii_length];
            ascii_length++;
        }
        if (ascii_length == unit_count) {
            value->kind = MAL_SQLITE_VALUE_TEXT_UTF8_STATIC;
            value->as.bytes.data = scratch->data[scratch->pending];
            value->as.bytes.length = unit_count;
        } else {
            value->kind = MAL_SQLITE_VALUE_TEXT_UTF16;
            value->as.bytes.data = (const byte *) units;
            value->as.bytes.length = unit_count * sizeof(c16);
        }
        return true;
    }
    MalBufferSourceSpan span;
    if (mal_buffer_source_span(input, &span) == MAL_BUFFER_SOURCE_SPAN_OK) {
        value->kind = MAL_SQLITE_VALUE_BLOB;
        value->as.bytes.data = span.data;
        value->as.bytes.length = span.length;
        if (span.shared && span.length > 0) {
            // Blob binds copy (SQLITE_TRANSIENT) from a snapshot in the inactive
            // scratch slot, which therefore only has to live through the bind.
            MalNodeSqliteBindScratch *scratch =
                &statement->bind_scratch[index - 1];
            scratch->pending = (u8) (scratch->active ^ 1u);
            if (scratch->capacity[scratch->pending] < span.length) {
                byte *data = realloc(scratch->data[scratch->pending], span.length);
                if (data == nullptr) {
                    mal_vm_throw_allocation_error(vm);
                    return false;
                }
                scratch->data[scratch->pending] = data;
                scratch->capacity[scratch->pending] = span.length;
            }
            mal_buffer_source_span_read(
                &span, 0, scratch->data[scratch->pending], span.length);
            value->as.bytes.data = scratch->data[scratch->pending];
        }
        return true;
    }
    char message[80];
    snprintf(
        message, sizeof(message),
        "Provided value cannot be bound to SQLite parameter %d.", index);
    sqlite_throw_type(vm, message);
    return false;
}

static bool sqlite_bind_one(
    MalVm *vm, MalNodeSqliteStatementObject *statement,
    i32 index, MalValue input) {
    if (index > statement->bind_scratch_count) {
        sqlite_throw_error(vm, MAL_SQLITE_RANGE, "column index out of range");
        return false;
    }
    MalSqliteValue value;
    if (!sqlite_value_from_js(vm, statement, index, input, &value)) {
        return false;
    }
    i32 status =
        mal_sqlite_statement_bind(statement->statement, index, &value);
    if (status != MAL_SQLITE_OK) {
        sqlite_throw_statement(vm, statement, status);
        return false;
    }
    if (value.kind == MAL_SQLITE_VALUE_TEXT_UTF8_STATIC) {
        MalNodeSqliteBindScratch *scratch =
            &statement->bind_scratch[index - 1];
        scratch->active = scratch->pending;
    }
    return true;
}

static bool sqlite_is_named_parameter_object(MalValue value) {
    return mal_value_is_object(value)
        && !mal_value_is_typed_array_object(value)
        && !mal_value_is_data_view_object(value);
}

/** The index of `name`, or of its prefixed form when bare names are allowed. */
static i32 sqlite_named_parameter_index(
    MalNodeSqliteStatementObject *statement, const char *name) {
    i32 index = mal_sqlite_statement_parameter_index(statement->statement, name);
    if (index != 0 || !statement->allow_bare_named_parameters) return index;
    i32 count = statement->bind_scratch_count;
    for (i32 i = 1; i <= count; i++) {
        const char *parameter =
            mal_sqlite_statement_parameter_name(statement->statement, i);
        if (parameter != nullptr && parameter[0] != '?'
            && strcmp(parameter + 1, name) == 0) {
            return i;
        }
    }
    return 0;
}

/*
 * Node's binding: SQLite's bindings are cleared, an object's enumerable own string
 * keys bind named parameters, and the remaining arguments fill the anonymous `?`
 * parameters in order. Parameters nothing binds stay NULL.
 */
static bool sqlite_bind(
    MalVm *vm, MalNodeSqliteStatementObject *statement,
    const MalValue *args, i32 argc) {
    i32 status = mal_sqlite_statement_clear_bindings(statement->statement);
    if (status != MAL_SQLITE_OK) {
        sqlite_throw_statement(vm, statement, status);
        return false;
    }
    i32 positional = 0;
    if (argc > 0 && sqlite_is_named_parameter_object(args[0])) {
        positional = 1;
        MalValue roots[3] = {
            args[0], mal_value_new_undefined(), mal_value_new_undefined()};
        MalRootSpan root;
        mal_gc_root(&root, roots, countof(roots));
        bool ok = mal_vm_own_property_keys(vm, roots[0], &roots[1]);
        MalArrayObject *keys = ok ? mal_value_to_array_object(roots[1]) : nullptr;
        for (u32 i = 0; ok && i < mal_array_object_length(keys); i++) {
            MalValue key_value;
            (void) mal_array_object_dense_get(keys, i, &key_value);
            if (!mal_value_is_string(key_value)) continue;
            MalKey key = mal_key_from_value(key_value);
            bool present;
            MalPropertyDesc desc;
            ok = mal_vm_get_own_property(vm, roots[0], key, &present, &desc);
            if (!ok || !present || !(desc.flags & MAL_PROPERTY_ENUMERABLE)) continue;
            char *name;
            usize length;
            MalUtf8CStringResult converted = mal_string_to_utf8_c_string(
                mal_value_to_string(key_value), &name, &length);
            (void) length;
            if (converted == MAL_UTF8_C_STRING_ALLOCATION_FAILED) {
                mal_vm_throw_allocation_error(vm);
                ok = false;
                break;
            }
            i32 index = converted == MAL_UTF8_C_STRING_OK
                ? sqlite_named_parameter_index(statement, name)
                : 0;
            if (index == 0) {
                if (!statement->allow_unknown_named_parameters) {
                    char message[160];
                    snprintf(
                        message, sizeof(message), "Unknown named parameter '%s'",
                        converted == MAL_UTF8_C_STRING_OK ? name : "");
                    sqlite_throw_state(vm, message);
                    ok = false;
                }
                free(name);
                continue;
            }
            free(name);
            ok = mal_vm_get_property(vm, roots[0], key, &roots[2])
                && sqlite_bind_one(vm, statement, index, roots[2]);
        }
        mal_gc_unroot(&root);
        if (!ok) return false;
    }
    i32 index = 1;
    for (; positional < argc; positional++) {
        while (index <= statement->bind_scratch_count
            && mal_sqlite_statement_parameter_name(statement->statement, index)
                != nullptr) {
            index++;
        }
        if (!sqlite_bind_one(vm, statement, index, args[positional])) return false;
        index++;
    }
    return true;
}

static i32 sqlite_reset(
    MalNodeSqliteStatementObject *statement) {
    return mal_sqlite_statement_reset(statement->statement);
}

/** Ends a step sequence, finalizing the statement if a SQL function closed it. */
static void sqlite_statement_settle(MalNodeSqliteStatementObject *statement) {
    statement->running = false;
    if (statement->closed) mal_sqlite_statement_finalize(statement->statement);
}

static i32 sqlite_step(MalNodeSqliteStatementObject *statement) {
    statement->running = true;
    i32 status = mal_sqlite_statement_step(statement->statement);
    sqlite_statement_settle(statement);
    return statement->closed ? MAL_SQLITE_MISUSE : status;
}

static MalValue sqlite_int64(
    MalVm *vm, i64 integer, bool read_bigints) {
    if (read_bigints) {
        return mal_value_from_bigint(
            mal_bigint_new(&vm->heap, (i128) integer));
    }
    if (integer < -SQLITE_MAX_SAFE_INTEGER
        || integer > SQLITE_MAX_SAFE_INTEGER) {
        char message[96];
        snprintf(
            message, sizeof(message),
            "Value is too large to be represented as a JavaScript number: %lld",
            (long long) integer);
        mal_node_throw_plain_code(
            vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, message, "ERR_OUT_OF_RANGE");
        return mal_value_new_undefined();
    }
    return mal_value_from_f64_convert_nan((f64) integer);
}

static MalValue sqlite_blob(
    MalVm *vm, const byte *bytes, usize length) {
    if (length > UINT32_MAX) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            (const byte *) "SQLite BLOB is too large");
        return mal_value_new_undefined();
    }
    MalArrayBufferObject *buffer = mal_array_buffer_object_new(
        &vm->heap,
        mal_value_to_object(
            vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]),
        (u32) length, (u32) length, false, false);
    if (length > 0) memcpy(buffer->data, bytes, length);
    MalValue buffer_value = mal_value_from_array_buffer_object(buffer);
    MalRootSpan root;
    mal_gc_root(&root, &buffer_value, 1);
    MalTypedArrayObject *array = mal_typed_array_object_new(
        &vm->heap,
        mal_value_to_object(
            vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]),
        buffer, MAL_TA_UINT8, 0, (u32) length, false);
    mal_gc_unroot(&root);
    return mal_value_from_typed_array_object(array);
}

static MalValue sqlite_column_value(
    MalVm *vm, MalNodeSqliteStatementObject *statement, i32 column) {
    MalSqliteValue value =
        mal_sqlite_statement_column(statement->statement, column);
    switch (value.kind) {
        case MAL_SQLITE_VALUE_NULL:
            return mal_value_new_null();
        case MAL_SQLITE_VALUE_INTEGER:
            return sqlite_int64(vm, value.as.integer, statement->read_bigints);
        case MAL_SQLITE_VALUE_REAL:
            return mal_value_from_f64_convert_nan(value.as.real);
        case MAL_SQLITE_VALUE_TEXT:
            return sqlite_string(
                vm, value.as.bytes.data, value.as.bytes.length);
        case MAL_SQLITE_VALUE_TEXT_UTF8_STATIC:
            return mal_value_new_undefined();
        case MAL_SQLITE_VALUE_TEXT_UTF16:
            return mal_value_new_undefined();
        case MAL_SQLITE_VALUE_BLOB:
            return sqlite_blob(
                vm, value.as.bytes.data, value.as.bytes.length);
    }
    return mal_value_new_undefined();
}

static MalValue sqlite_row(
    MalVm *vm, MalNodeSqliteStatementObject *statement) {
    i32 count =
        mal_sqlite_statement_column_count(statement->statement);
    MalValue row = statement->return_arrays
        ? mal_value_from_array_object(
            mal_intrinsic_new_array(vm, (u32) count))
        : mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    MalRootSpan row_root;
    mal_gc_root(&row_root, &row, 1);
    for (i32 column = 0; column < count; column++) {
        MalValue held[2] = {
            mal_value_new_undefined(), mal_value_new_undefined()};
        MalRootSpan held_root;
        mal_gc_root(&held_root, held, countof(held));
        held[0] = sqlite_column_value(vm, statement, column);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            mal_gc_unroot(&held_root);
            mal_gc_unroot(&row_root);
            return mal_value_new_undefined();
        }
        if (statement->return_arrays) {
            mal_object_set(
                mal_value_to_object(row), mal_key_index((u32) column), held[0]);
        } else {
            const char *name = mal_sqlite_statement_column_name(
                statement->statement, column);
            held[1] = sqlite_string(
                vm, (const byte *) name, strlen(name));
            if (vm->completion.kind != MAL_COMPLETION_THROW) {
                mal_object_set(
                    mal_value_to_object(row),
                    mal_key_from_value(held[1]), held[0]);
            }
        }
        mal_gc_unroot(&held_root);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            mal_gc_unroot(&row_root);
            return mal_value_new_undefined();
        }
    }
    mal_gc_unroot(&row_root);
    return row;
}

typedef enum SqliteQueryMode {
    SQLITE_QUERY_ALL,
    SQLITE_QUERY_GET,
    SQLITE_QUERY_RUN,
} SqliteQueryMode;

/** Resets and binds the statement for a new execution, invalidating iterators. */
static bool sqlite_begin(
    MalVm *vm, MalNodeSqliteStatementObject *statement,
    const MalValue *args, i32 argc) {
    if (!sqlite_statement_idle(vm, statement)) return false;
    statement->reset_generation++;
    i32 status = sqlite_reset(statement);
    if (status != MAL_SQLITE_OK) {
        sqlite_throw_statement(vm, statement, status);
        return false;
    }
    return sqlite_bind(vm, statement, args, argc);
}

/** Resets after an execution, reporting a reset failure only if nothing threw. */
static void sqlite_finish(MalVm *vm, MalNodeSqliteStatementObject *statement) {
    if (statement->closed) return;
    i32 status = sqlite_reset(statement);
    if (status != MAL_SQLITE_OK && vm->completion.kind != MAL_COMPLETION_THROW) {
        sqlite_throw_statement(vm, statement, status);
    }
}

static MalValue sqlite_execute(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    SqliteQueryMode mode) {
    MalNodeSqliteStatementObject *statement =
        sqlite_require_statement(vm, receiver);
    if (statement == nullptr) {
        return mal_value_new_undefined();
    }
    if (!sqlite_begin(vm, statement, args, argc)) {
        if (!statement->running) (void) sqlite_reset(statement);
        return mal_value_new_undefined();
    }
    MalValue result = mode == SQLITE_QUERY_ALL
        ? mal_value_from_array_object(mal_intrinsic_new_array(vm, 0))
        : mal_value_new_undefined();
    MalRootSpan result_root;
    MalValue held[2] = {receiver, result};
    mal_gc_root(&result_root, held, countof(held));
    u32 row_index = 0;
    if (mode == SQLITE_QUERY_RUN) {
        i32 status = sqlite_step(statement);
        if (status != MAL_SQLITE_DONE && status != MAL_SQLITE_ROW) {
            sqlite_throw_statement(vm, statement, status);
        }
    } else {
        while (true) {
            i32 status = sqlite_step(statement);
            if (status == MAL_SQLITE_DONE) break;
            if (status != MAL_SQLITE_ROW) {
                sqlite_throw_statement(vm, statement, status);
                break;
            }
            MalValue row = sqlite_row(vm, statement);
            if (vm->completion.kind == MAL_COMPLETION_THROW) break;
            if (mode == SQLITE_QUERY_GET) {
                held[1] = row;
                break;
            }
            MalRootSpan row_root;
            mal_gc_root(&row_root, &row, 1);
            mal_array_object_set(
                mal_value_to_array_object(held[1]), mal_key_index(row_index++),
                row);
            mal_gc_unroot(&row_root);
        }
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW
        && mode == SQLITE_QUERY_RUN) {
        MalValue values[2] = {
            mal_value_new_undefined(), mal_value_new_undefined()};
        MalRootSpan values_root;
        mal_gc_root(&values_root, values, countof(values));
        values[0] = sqlite_int64(
            vm, mal_sqlite_statement_changes(statement->statement),
            statement->read_bigints);
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            values[1] = sqlite_int64(
                vm,
                mal_sqlite_statement_last_insert_rowid(statement->statement),
                statement->read_bigints);
            if (vm->completion.kind != MAL_COMPLETION_THROW) {
                held[1] = mal_value_from_object(mal_object_new_shaped(
                    &vm->heap,
                    mal_value_to_object(
                        vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]),
                    vm->node_sqlite_run_result_shape, values, countof(values)));
            }
        }
        mal_gc_unroot(&values_root);
    }
    sqlite_finish(vm, statement);
    mal_gc_unroot(&result_root);
    return held[1];
}

#define SQLITE_QUERY_METHOD(name, mode)                                      \
    static MalValue name(                                                    \
        MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,         \
        MalValue new_target, MalValue callee) {                               \
        (void) new_target;                                                    \
        (void) callee;                                                        \
        return sqlite_execute(vm, receiver, args, argc, mode);                \
    }

SQLITE_QUERY_METHOD(sqlite_statement_all, SQLITE_QUERY_ALL)
SQLITE_QUERY_METHOD(sqlite_statement_get, SQLITE_QUERY_GET)
SQLITE_QUERY_METHOD(sqlite_statement_run, SQLITE_QUERY_RUN)

#define SQLITE_STATEMENT_SETTER(function, field, argument)                     \
    static MalValue function(                                                \
        MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,         \
        MalValue new_target, MalValue callee) {                               \
        (void) new_target;                                                    \
        (void) callee;                                                        \
        MalNodeSqliteStatementObject *statement =                             \
            sqlite_require_statement(vm, receiver);                           \
        bool enabled;                                                         \
        if (statement != nullptr                                              \
            && sqlite_require_boolean(vm, args, argc, argument, &enabled)) {  \
            statement->field = enabled;                                       \
        }                                                                     \
        return mal_value_new_undefined();                                     \
    }

SQLITE_STATEMENT_SETTER(
    sqlite_statement_set_return_arrays, return_arrays, "returnArrays")
SQLITE_STATEMENT_SETTER(
    sqlite_statement_set_read_bigints, read_bigints, "readBigInts")
SQLITE_STATEMENT_SETTER(
    sqlite_statement_set_allow_bare, allow_bare_named_parameters,
    "allowBareNamedParameters")
SQLITE_STATEMENT_SETTER(
    sqlite_statement_set_allow_unknown, allow_unknown_named_parameters,
    "enabled")

#undef SQLITE_STATEMENT_SETTER

static MalValue sqlite_nullable_string(MalVm *vm, const char *text) {
    return text == nullptr
        ? mal_value_new_null()
        : sqlite_string(vm, (const byte *) text, strlen(text));
}

static MalValue sqlite_statement_columns(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    MalNodeSqliteStatementObject *statement =
        sqlite_require_statement(vm, receiver);
    if (statement == nullptr) return mal_value_new_undefined();
    i32 count = mal_sqlite_statement_column_count(statement->statement);
    MalValue held[3] = {
        mal_value_from_array_object(mal_intrinsic_new_array(vm, (u32) count)),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, held, countof(held));
    static const char *const keys[] = {"column", "database", "name", "table", "type"};
    for (i32 column = 0; column < count; column++) {
        MalSqliteColumnInfo info;
        mal_sqlite_statement_column_info(statement->statement, column, &info);
        const char *values[] = {
            info.column, info.database, info.name, info.table, info.type};
        held[1] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
        for (usize i = 0; i < countof(keys); i++) {
            held[2] = sqlite_nullable_string(vm, values[i]);
            if (vm->completion.kind == MAL_COMPLETION_THROW) break;
            mal_intrinsic_define_data(
                vm, mal_value_to_object(held[1]), (const byte *) keys[i], held[2],
                SQLITE_VISIBLE);
        }
        if (vm->completion.kind == MAL_COMPLETION_THROW) break;
        mal_array_object_set(
            mal_value_to_array_object(held[0]), mal_key_index((u32) column),
            held[1]);
    }
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW
        ? mal_value_new_undefined()
        : held[0];
}

static MalValue sqlite_statement_source_sql(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    MalNodeSqliteStatementObject *statement =
        sqlite_require_statement(vm, receiver);
    if (statement == nullptr) return mal_value_new_undefined();
    return sqlite_nullable_string(
        vm, mal_sqlite_statement_sql(statement->statement));
}

static MalValue sqlite_statement_expanded_sql(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    MalNodeSqliteStatementObject *statement =
        sqlite_require_statement(vm, receiver);
    if (statement == nullptr) return mal_value_new_undefined();
    char *expanded = mal_sqlite_statement_expanded_sql(statement->statement);
    if (expanded == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    MalValue result = sqlite_string(vm, (const byte *) expanded, strlen(expanded));
    mal_sqlite_free(expanded);
    return result;
}

static MalValue sqlite_statement_close(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    MalNodeSqliteStatementObject *statement =
        sqlite_require_statement(vm, receiver);
    if (statement == nullptr) return mal_value_new_undefined();
    statement->closed = true;
    if (!statement->running) mal_sqlite_statement_finalize(statement->statement);
    return mal_value_new_undefined();
}

static MalValue sqlite_statement_dispose(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    if (sqlite_is_statement(receiver) && sqlite_statement(receiver)->closed) {
        return mal_value_new_undefined();
    }
    return sqlite_statement_close(vm, receiver, args, argc, new_target, callee);
}

/* SQLite's SQLITE_STMTSTATUS_* values under Node's counter names. */
static const struct {
    const char *name;
    i32 counter;
} sqlite_statement_counters[] = {
    {"fullscanStep", 1}, {"sort", 2}, {"autoindex", 3}, {"vmStep", 4},
    {"reprepare", 5}, {"run", 6}, {"filterMiss", 7}, {"filterHit", 8},
    {"memused", 99},
};

static MalValue sqlite_statement_stat(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalNodeSqliteStatementObject *statement =
        sqlite_require_statement(vm, receiver);
    if (statement == nullptr) return mal_value_new_undefined();
    if (argc < 1 || !mal_value_is_string(args[0])) {
        sqlite_throw_type(vm, "The \"counter\" argument must be a string.");
        return mal_value_new_undefined();
    }
    usize length;
    byte *name = mal_string_to_utf8(mal_value_to_string(args[0]), &length);
    if (name == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    for (usize i = 0; i < countof(sqlite_statement_counters); i++) {
        if (strlen(sqlite_statement_counters[i].name) == length
            && memcmp(sqlite_statement_counters[i].name, name, length) == 0) {
            free(name);
            return mal_value_from_i32(mal_sqlite_statement_status(
                statement->statement, sqlite_statement_counters[i].counter, false));
        }
    }
    free(name);
    mal_node_throw_plain_code(
        vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "The \"counter\" argument is not a valid statistic name.",
        "ERR_INVALID_ARG_VALUE");
    return mal_value_new_undefined();
}

static MalValue sqlite_statement_reset_stats(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    MalNodeSqliteStatementObject *statement =
        sqlite_require_statement(vm, receiver);
    if (statement == nullptr) return mal_value_new_undefined();
    for (usize i = 0; i < countof(sqlite_statement_counters); i++) {
        // memused reports allocation, which a reset cannot change.
        if (sqlite_statement_counters[i].counter == 99) continue;
        (void) mal_sqlite_statement_status(
            statement->statement, sqlite_statement_counters[i].counter, true);
    }
    return mal_value_new_undefined();
}

static MalValue sqlite_iterator_result(MalVm *vm, bool done, MalValue value) {
    MalValue held = value;
    MalRootSpan root;
    mal_gc_root(&root, &held, 1);
    MalObject *result = mal_object_new(&vm->heap, nullptr);
    mal_intrinsic_define_data(
        vm, result, (const byte *) "done", mal_value_new_boolean(done),
        SQLITE_VISIBLE);
    mal_intrinsic_define_data(vm, result, (const byte *) "value", held, SQLITE_VISIBLE);
    mal_gc_unroot(&root);
    return mal_value_from_object(result);
}

static MalValue sqlite_statement_iterate(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    MalNodeSqliteStatementObject *statement =
        sqlite_require_statement(vm, receiver);
    if (statement == nullptr) return mal_value_new_undefined();
    if (!sqlite_begin(vm, statement, args, argc)) {
        if (!statement->running) (void) sqlite_reset(statement);
        return mal_value_new_undefined();
    }
    MalValue prototype = mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 0);
    MalNodeSqliteIteratorObject *iterator = mal_heap_alloc(
        &vm->heap, sizeof(MalNodeSqliteIteratorObject),
        MAL_HEAP_NODE_SQLITE_ITERATOR_OBJECT);
    mal_object_init(
        &vm->heap, &iterator->object, MAL_HEAP_NODE_SQLITE_ITERATOR_OBJECT,
        mal_value_to_object(prototype));
    iterator->statement = receiver;
    iterator->reset_generation = statement->reset_generation;
    iterator->done = false;
    return mal_value_from_heap((MalHeapHeader *) iterator);
}

static MalNodeSqliteIteratorObject *sqlite_require_iterator(
    MalVm *vm, MalValue receiver) {
    if (!mal_value_is_heap_type(receiver, MAL_HEAP_NODE_SQLITE_ITERATOR_OBJECT)) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "StatementIterator method called on incompatible receiver");
        return nullptr;
    }
    MalNodeSqliteIteratorObject *iterator =
        (MalNodeSqliteIteratorObject *) mal_value_to_heap(receiver);
    MalNodeSqliteStatementObject *statement = sqlite_statement(iterator->statement);
    if (!sqlite_statement_usable(vm, statement)) return nullptr;
    if (iterator->done) return iterator;
    if (iterator->reset_generation != statement->reset_generation) {
        sqlite_throw_state(vm, "iterator was invalidated");
        return nullptr;
    }
    return sqlite_statement_idle(vm, statement) ? iterator : nullptr;
}

static MalValue sqlite_iterator_next(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    MalNodeSqliteIteratorObject *iterator = sqlite_require_iterator(vm, receiver);
    if (iterator == nullptr) return mal_value_new_undefined();
    if (iterator->done) {
        return sqlite_iterator_result(vm, true, mal_value_new_null());
    }
    MalValue held = receiver;
    MalRootSpan root;
    mal_gc_root(&root, &held, 1);
    MalNodeSqliteStatementObject *statement = sqlite_statement(iterator->statement);
    i32 status = sqlite_step(statement);
    MalValue result = mal_value_new_undefined();
    if (status == MAL_SQLITE_ROW) {
        MalValue row = sqlite_row(vm, statement);
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            result = sqlite_iterator_result(vm, false, row);
        }
    } else {
        if (status != MAL_SQLITE_DONE) {
            sqlite_throw_statement(vm, statement, status);
        }
        iterator->done = true;
        sqlite_finish(vm, statement);
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            result = sqlite_iterator_result(vm, true, mal_value_new_null());
        }
    }
    mal_gc_unroot(&root);
    return result;
}

static MalValue sqlite_iterator_return(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    MalNodeSqliteIteratorObject *iterator = sqlite_require_iterator(vm, receiver);
    if (iterator == nullptr) return mal_value_new_undefined();
    if (!iterator->done) {
        iterator->done = true;
        sqlite_finish(vm, sqlite_statement(iterator->statement));
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            return mal_value_new_undefined();
        }
    }
    return sqlite_iterator_result(vm, true, mal_value_new_null());
}

static MalValue sqlite_illegal_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    mal_node_throw_plain_code(
        vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Illegal constructor",
        "ERR_ILLEGAL_CONSTRUCTOR");
    return mal_value_new_undefined();
}

static MalValue sqlite_database_dispose(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    if (sqlite_is_database(receiver)
        && !mal_sqlite_database_is_open(sqlite_database(receiver)->database)) {
        return mal_value_new_undefined();
    }
    return sqlite_database_close(vm, receiver, args, argc, new_target, callee);
}

static MalValue sqlite_database_location(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalNodeSqliteDatabaseObject *database = sqlite_require_database(vm, receiver);
    if (database == nullptr) return mal_value_new_undefined();
    char *name = nullptr;
    if (argc > 0 && !mal_value_is_undefined(args[0])) {
        if (!mal_value_is_string(args[0])) {
            sqlite_throw_type(vm, "The \"dbName\" argument must be a string.");
            return mal_value_new_undefined();
        }
        usize length;
        MalUtf8CStringResult converted =
            mal_string_to_utf8_c_string(mal_value_to_string(args[0]), &name, &length);
        if (converted == MAL_UTF8_C_STRING_ALLOCATION_FAILED) {
            mal_vm_throw_allocation_error(vm);
            return mal_value_new_undefined();
        }
        if (converted == MAL_UTF8_C_STRING_EMBEDDED_NUL) return mal_value_new_null();
    }
    const char *location = mal_sqlite_database_filename(
        database->database, name == nullptr ? "main" : name);
    free(name);
    return location == nullptr || location[0] == '\0'
        ? mal_value_new_null()
        : sqlite_string(vm, (const byte *) location, strlen(location));
}

static MalValue sqlite_database_enable_defensive(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalNodeSqliteDatabaseObject *database = sqlite_require_database(vm, receiver);
    bool active;
    if (database == nullptr
        || !sqlite_require_boolean(vm, args, argc, "active", &active)) {
        return mal_value_new_undefined();
    }
    i32 status = mal_sqlite_database_set_defensive(database->database, active);
    if (status != MAL_SQLITE_OK) sqlite_throw_database(vm, database, status);
    return mal_value_new_undefined();
}

/** An optional database name argument, "main" when absent. */
static bool sqlite_database_name(
    MalVm *vm, MalValue value, const char *argument, char **out) {
    *out = nullptr;
    if (mal_value_is_undefined(value)) return true;
    if (!mal_value_is_string(value)) {
        char message[96];
        snprintf(
            message, sizeof(message), "The \"%s\" argument must be a string.",
            argument);
        sqlite_throw_type(vm, message);
        return false;
    }
    usize length;
    MalUtf8CStringResult converted =
        mal_string_to_utf8_c_string(mal_value_to_string(value), out, &length);
    (void) length;
    if (converted == MAL_UTF8_C_STRING_OK) return true;
    if (converted == MAL_UTF8_C_STRING_ALLOCATION_FAILED) {
        mal_vm_throw_allocation_error(vm);
    } else {
        sqlite_throw_type(vm, "The database name must not contain NUL.");
    }
    return false;
}

static MalValue sqlite_database_serialize(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalNodeSqliteDatabaseObject *database = sqlite_require_database(vm, receiver);
    char *name;
    if (database == nullptr
        || !sqlite_database_name(
            vm, argc > 0 ? args[0] : mal_value_new_undefined(), "dbName", &name)) {
        return mal_value_new_undefined();
    }
    usize length;
    byte *bytes = mal_sqlite_database_serialize(
        database->database, name == nullptr ? "main" : name, &length);
    free(name);
    if (bytes == nullptr) {
        sqlite_throw_database(vm, database, MAL_SQLITE_ERROR);
        return mal_value_new_undefined();
    }
    MalValue result = sqlite_blob(vm, bytes, length);
    mal_sqlite_free(bytes);
    return result;
}

static MalValue sqlite_database_deserialize(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalNodeSqliteDatabaseObject *database = sqlite_require_database(vm, receiver);
    if (database == nullptr) return mal_value_new_undefined();
    MalBufferSourceSpan span;
    if (argc < 1 || !mal_value_is_typed_array_object(args[0])
        || mal_value_to_typed_array_object(args[0])->kind != MAL_TA_UINT8
        || mal_buffer_source_span(args[0], &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
        sqlite_throw_type(vm, "The \"buffer\" argument must be a Uint8Array.");
        return mal_value_new_undefined();
    }
    MalValue options = argc > 1 ? args[1] : mal_value_new_undefined();
    MalValue name_value = mal_value_new_undefined();
    if (!mal_value_is_undefined(options)) {
        if (!mal_value_is_object(options)) {
            sqlite_throw_type(vm, "The \"options\" argument must be an object.");
            return mal_value_new_undefined();
        }
        if (!sqlite_get_option(vm, options, "dbName", &name_value)) {
            return mal_value_new_undefined();
        }
    }
    char *name;
    if (!sqlite_database_name(vm, name_value, "options.dbName", &name)) {
        return mal_value_new_undefined();
    }
    // Reading options can run JavaScript, so the bytes are located afterwards.
    if (mal_buffer_source_span(args[0], &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
        free(name);
        sqlite_throw_type(vm, "The \"buffer\" argument must be a Uint8Array.");
        return mal_value_new_undefined();
    }
    byte *copy = nullptr;
    if (span.shared && span.length > 0) {
        copy = malloc(span.length);
        if (copy == nullptr) {
            free(name);
            mal_vm_throw_allocation_error(vm);
            return mal_value_new_undefined();
        }
        mal_buffer_source_span_read(&span, 0, copy, span.length);
    }
    i32 status = mal_sqlite_database_deserialize(
        database->database, name == nullptr ? "main" : name,
        copy != nullptr ? copy : span.data, span.length);
    free(copy);
    free(name);
    if (status != MAL_SQLITE_OK) sqlite_throw_database(vm, database, status);
    return mal_value_new_undefined();
}

/** A number that is exactly a 32-bit integer, as V8's IsInt32 accepts. */
static bool sqlite_int32_value(MalValue value, i32 *out) {
    if (!mal_ops_is_number(value)) return false;
    f64 number = mal_ops_number_as_f64(value);
    if (!(number >= INT32_MIN && number <= INT32_MAX) || number != floor(number)) {
        return false;
    }
    *out = (i32) number;
    return true;
}

static MalValue sqlite_authorizer_argument(MalVm *vm, const char *text) {
    return sqlite_nullable_string(vm, text);
}

/*
 * Runs the JavaScript authorizer. Anything other than an allowed code denies the
 * action, and an exception it throws, or Node's TypeError or RangeError for a bad
 * result, stays pending so preparing the statement rethrows it.
 */
static i32 sqlite_authorize(
    void *data, i32 action, const char *first, const char *second,
    const char *third, const char *fourth) {
    MalNodeSqliteDatabaseObject *database = data;
    MalVm *vm = database->authorizer_vm;
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_SQLITE_AUTH_DENY;
    MalValue values[6] = {
        mal_value_from_i32(action), mal_value_new_null(), mal_value_new_null(),
        mal_value_new_null(), mal_value_new_null(), database->authorizer};
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    const char *texts[] = {first, second, third, fourth};
    bool ok = true;
    for (usize i = 0; ok && i < countof(texts); i++) {
        values[i + 1] = sqlite_authorizer_argument(vm, texts[i]);
        ok = vm->completion.kind != MAL_COMPLETION_THROW;
    }
    i32 result = MAL_SQLITE_AUTH_DENY;
    if (ok) {
        MalCompletion completion =
            mal_vm_call_value(vm, values[5], mal_value_new_undefined(), values, 5);
        if (completion.kind != MAL_COMPLETION_THROW) {
            i32 code;
            if (!sqlite_int32_value(completion.value, &code)) {
                mal_vm_throw_error(
                    vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                    (const byte *) "Authorizer callback must return an integer authorization code");
            } else if (
                code != MAL_SQLITE_OK && code != MAL_SQLITE_AUTH_DENY
                && code != MAL_SQLITE_AUTH_IGNORE) {
                mal_vm_throw_error(
                    vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                    (const byte *) "Authorizer callback returned a invalid authorization code");
            } else {
                result = code;
            }
        }
    }
    mal_gc_unroot(&root);
    return result;
}

static MalValue sqlite_database_set_authorizer(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalNodeSqliteDatabaseObject *database = sqlite_require_database(vm, receiver);
    if (database == nullptr) return mal_value_new_undefined();
    MalValue callback = argc > 0 ? args[0] : mal_value_new_undefined();
    bool clear = mal_value_is_null(callback);
    if (!clear && !mal_value_is_callable(callback)) {
        sqlite_throw_type(vm, "The \"callback\" argument must be a function or null.");
        return mal_value_new_undefined();
    }
    database->authorizer_vm = vm;
    i32 status = mal_sqlite_database_set_authorizer(
        database->database, clear ? nullptr : sqlite_authorize, database);
    if (status != MAL_SQLITE_OK) {
        sqlite_throw_database(vm, database, status);
        return mal_value_new_undefined();
    }
    sqlite_store(database, &database->authorizer, callback);
    return mal_value_new_undefined();
}

static MalValue sqlite_database_create_session(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    MalNodeSqliteDatabaseObject *database = sqlite_require_database(vm, receiver);
    if (database == nullptr) return mal_value_new_undefined();
    MalValue options = argc > 0 ? args[0] : mal_value_new_undefined();
    MalValue held[2] = {mal_value_new_undefined(), mal_value_new_undefined()};
    if (!mal_value_is_undefined(options)) {
        if (!mal_value_is_object(options)) {
            sqlite_throw_type(vm, "The \"options\" argument must be an object.");
            return mal_value_new_undefined();
        }
        if (!sqlite_get_option(vm, options, "table", &held[0])) {
            return mal_value_new_undefined();
        }
        if (!mal_value_is_undefined(held[0]) && !mal_value_is_string(held[0])) {
            sqlite_throw_type(vm, "The \"options.table\" argument must be a string.");
            return mal_value_new_undefined();
        }
        MalRootSpan root;
        mal_gc_root(&root, held, countof(held));
        bool ok = sqlite_get_option(vm, options, "db", &held[1]);
        mal_gc_unroot(&root);
        if (!ok) return mal_value_new_undefined();
        if (!mal_value_is_undefined(held[1]) && !mal_value_is_string(held[1])) {
            sqlite_throw_type(vm, "The \"options.db\" argument must be a string.");
            return mal_value_new_undefined();
        }
    }
    char *table = nullptr;
    char *name = nullptr;
    if (!sqlite_database_name(vm, held[0], "options.table", &table)
        || !sqlite_database_name(vm, held[1], "options.db", &name)) {
        free(table);
        return mal_value_new_undefined();
    }
    MalSqliteSession *handle;
    i32 status = mal_sqlite_session_create(
        database->database, name == nullptr ? "main" : name, table, &handle);
    free(table);
    free(name);
    if (status != MAL_SQLITE_OK) {
        sqlite_throw_database(vm, database, status);
        return mal_value_new_undefined();
    }
    MalNodeSqliteSessionObject *session = mal_heap_alloc(
        &vm->heap, sizeof(MalNodeSqliteSessionObject),
        MAL_HEAP_NODE_SQLITE_SESSION_OBJECT);
    mal_object_init(
        &vm->heap, &session->object, MAL_HEAP_NODE_SQLITE_SESSION_OBJECT,
        mal_value_to_object(mal_native_function_object_get_slot(
            mal_value_to_native_function_object(callee), 0)));
    session->session = handle;
    session->database = receiver;
    return mal_value_from_heap((MalHeapHeader *) session);
}

static MalNodeSqliteSessionObject *sqlite_require_session(
    MalVm *vm, MalValue receiver) {
    if (!mal_value_is_heap_type(receiver, MAL_HEAP_NODE_SQLITE_SESSION_OBJECT)) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "Session method called on incompatible receiver");
        return nullptr;
    }
    MalNodeSqliteSessionObject *session =
        (MalNodeSqliteSessionObject *) mal_value_to_heap(receiver);
    if (!mal_sqlite_database_is_open(sqlite_database(session->database)->database)) {
        sqlite_throw_state(vm, "database is not open");
        return nullptr;
    }
    if (!mal_sqlite_session_is_open(session->session)) {
        sqlite_throw_state(vm, "session is not open");
        return nullptr;
    }
    return session;
}

static MalValue sqlite_session_changes(
    MalVm *vm, MalValue receiver, bool patchset) {
    MalNodeSqliteSessionObject *session = sqlite_require_session(vm, receiver);
    if (session == nullptr) return mal_value_new_undefined();
    byte *bytes;
    usize length;
    i32 status =
        mal_sqlite_session_changes(session->session, patchset, &bytes, &length);
    if (status != MAL_SQLITE_OK) {
        sqlite_throw_database(vm, sqlite_database(session->database), status);
        return mal_value_new_undefined();
    }
    MalValue result = sqlite_blob(vm, bytes, length);
    mal_sqlite_free(bytes);
    return result;
}

static MalValue sqlite_session_changeset(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    return sqlite_session_changes(vm, receiver, false);
}

static MalValue sqlite_session_patchset(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    return sqlite_session_changes(vm, receiver, true);
}

static MalValue sqlite_session_close(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    MalNodeSqliteSessionObject *session = sqlite_require_session(vm, receiver);
    if (session != nullptr) mal_sqlite_session_close(session->session);
    return mal_value_new_undefined();
}

typedef struct SqliteChangesetCallbacks {
    MalVm *vm;
    MalValue *filter;
    MalValue *conflict;
} SqliteChangesetCallbacks;

static bool sqlite_changeset_filter(void *data, const char *table) {
    SqliteChangesetCallbacks *callbacks = data;
    MalVm *vm = callbacks->vm;
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    MalValue name = sqlite_string(vm, (const byte *) table, strlen(table));
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    MalRootSpan root;
    mal_gc_root(&root, &name, 1);
    MalCompletion completion = mal_vm_call_value(
        vm, *callbacks->filter, mal_value_new_undefined(), &name, 1);
    mal_gc_unroot(&root);
    return completion.kind != MAL_COMPLETION_THROW
        && mal_value_is_truthy(completion.value);
}

/** Node passes an integer result through, and an invalid one makes SQLite fail. */
static i32 sqlite_changeset_conflict(void *data, i32 type) {
    enum { SQLITE_CHANGESET_ABORT_CODE = 2, SQLITE_CHANGESET_INVALID = -1 };
    SqliteChangesetCallbacks *callbacks = data;
    MalVm *vm = callbacks->vm;
    if (mal_value_is_undefined(*callbacks->conflict)
        || vm->completion.kind == MAL_COMPLETION_THROW) {
        return SQLITE_CHANGESET_ABORT_CODE;
    }
    MalValue argument = mal_value_from_i32(type);
    MalCompletion completion = mal_vm_call_value(
        vm, *callbacks->conflict, mal_value_new_undefined(), &argument, 1);
    if (completion.kind == MAL_COMPLETION_THROW) return SQLITE_CHANGESET_ABORT_CODE;
    i32 resolution;
    return sqlite_int32_value(completion.value, &resolution)
        ? resolution
        : SQLITE_CHANGESET_INVALID;
}

static bool sqlite_changeset_handler(
    MalVm *vm, MalValue options, const char *name, MalValue *out) {
    if (!sqlite_get_option(vm, options, name, out)) return false;
    if (mal_value_is_undefined(*out) || mal_value_is_callable(*out)) return true;
    char message[96];
    snprintf(
        message, sizeof(message), "The \"options.%s\" argument must be a function.",
        name);
    sqlite_throw_type(vm, message);
    return false;
}

static MalValue sqlite_database_apply_changeset(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalNodeSqliteDatabaseObject *database = sqlite_require_database(vm, receiver);
    if (database == nullptr) return mal_value_new_undefined();
    MalValue held[3] = {
        argc > 0 ? args[0] : mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined()};
    if (!mal_value_is_typed_array_object(held[0])
        || mal_value_to_typed_array_object(held[0])->kind != MAL_TA_UINT8) {
        sqlite_throw_type(vm, "The \"changeset\" argument must be a Uint8Array.");
        return mal_value_new_undefined();
    }
    MalValue options = argc > 1 ? args[1] : mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, held, countof(held));
    MalValue result = mal_value_new_undefined();
    if (!mal_value_is_undefined(options) && !mal_value_is_object(options)) {
        sqlite_throw_type(vm, "The \"options\" argument must be an object.");
    } else if (
        sqlite_changeset_handler(vm, options, "onConflict", &held[2])
        && sqlite_changeset_handler(vm, options, "filter", &held[1])) {
        MalBufferSourceSpan span;
        byte *copy = nullptr;
        // Callbacks run JavaScript that could change the buffer, so SQLite reads a copy.
        if (mal_buffer_source_span(held[0], &span) == MAL_BUFFER_SOURCE_SPAN_OK
            && (span.length == 0 || (copy = malloc(span.length)) != nullptr)) {
            if (span.length > 0) mal_buffer_source_span_read(&span, 0, copy, span.length);
            SqliteChangesetCallbacks callbacks = {
                .vm = vm, .filter = &held[1], .conflict = &held[2]};
            MalSqliteChangesetHandlers handlers = {
                .filter = mal_value_is_undefined(held[1]) ? nullptr : sqlite_changeset_filter,
                .conflict = sqlite_changeset_conflict,
                .data = &callbacks,
            };
            i32 status = mal_sqlite_database_apply_changeset(
                database->database, copy, span.length, &handlers);
            free(copy);
            if (vm->completion.kind == MAL_COMPLETION_THROW) {
            } else if (status == MAL_SQLITE_OK) {
                result = mal_value_new_boolean(true);
            } else if (status == MAL_SQLITE_ABORT) {
                result = mal_value_new_boolean(false);
            } else {
                sqlite_throw_status(vm, status);
            }
        } else {
            mal_vm_throw_allocation_error(vm);
        }
    }
    mal_gc_unroot(&root);
    return result;
}

static MalValue sqlite_database_create_tag_store(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    MalNodeSqliteDatabaseObject *database = sqlite_require_database(vm, receiver);
    if (database == nullptr) return mal_value_new_undefined();
    f64 capacity = 1000;
    if (argc > 0 && !mal_value_is_undefined(args[0])) {
        capacity = mal_ops_is_number(args[0]) ? mal_ops_number_as_f64(args[0]) : NAN;
        if (!(capacity == floor(capacity)) || !isfinite(capacity)) {
            sqlite_throw_type(vm, "The \"maxSize\" argument must be a positive integer.");
            return mal_value_new_undefined();
        }
        if (capacity <= 0 || capacity > INT32_MAX) {
            mal_node_throw_plain_code(
                vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                "The \"maxSize\" argument must be a positive integer.",
                "ERR_OUT_OF_RANGE");
            return mal_value_new_undefined();
        }
    }
    MalNodeSqliteTagStoreObject *store = mal_heap_alloc(
        &vm->heap, sizeof(MalNodeSqliteTagStoreObject),
        MAL_HEAP_NODE_SQLITE_TAG_STORE_OBJECT);
    mal_object_init(
        &vm->heap, &store->object, MAL_HEAP_NODE_SQLITE_TAG_STORE_OBJECT,
        mal_value_to_object(mal_native_function_object_get_slot(
            mal_value_to_native_function_object(callee), 0)));
    store->database = receiver;
    store->sql = nullptr;
    store->statements = nullptr;
    store->count = 0;
    store->allocated = 0;
    store->capacity = (i32) capacity;
    MalValue result = mal_value_from_heap((MalHeapHeader *) store);
    sqlite_define_instance_getters(
        vm, result, callee, 1, sqlite_tag_store_getter_names,
        (i32) countof(sqlite_tag_store_getter_names));
    return result;
}

static MalNodeSqliteTagStoreObject *sqlite_tag_store(MalVm *vm, MalValue receiver) {
    if (!mal_value_is_heap_type(receiver, MAL_HEAP_NODE_SQLITE_TAG_STORE_OBJECT)) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "SQLTagStore method called on incompatible receiver");
        return nullptr;
    }
    return (MalNodeSqliteTagStoreObject *) mal_value_to_heap(receiver);
}

/** The template's strings joined with `?`, as the cache key and statement text. */
static MalValue sqlite_tag_sql(MalVm *vm, MalValue strings) {
    static const char *const message =
        "First argument must be an array of strings (template literal).";
    if (!mal_value_is_array_object(strings)) {
        sqlite_throw_type(vm, message);
        return mal_value_new_undefined();
    }
    MalArrayObject *array = mal_value_to_array_object(strings);
    u32 length = mal_array_object_length(array);
    usize units = length > 0 ? length - 1 : 0;
    for (u32 i = 0; i < length; i++) {
        MalValue part;
        if (!mal_array_object_dense_get(array, i, &part) || !mal_value_is_string(part)) {
            sqlite_throw_type(vm, message);
            return mal_value_new_undefined();
        }
        units += mal_string_length(mal_value_to_string(part));
    }
    c16 *text = malloc((units == 0 ? 1 : units) * sizeof(c16));
    if (text == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    usize offset = 0;
    for (u32 i = 0; i < length; i++) {
        MalValue part;
        (void) mal_array_object_dense_get(array, i, &part);
        MalString *string = mal_value_to_string(part);
        usize count = mal_string_length(string);
        memcpy(text + offset, mal_string_code_units(string), count * sizeof(c16));
        offset += count;
        if (i + 1 < length) text[offset++] = '?';
    }
    MalString *sql = mal_string_new_copy(&vm->heap, text, units);
    free(text);
    if (sql == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    return mal_value_from_string(sql);
}

static void sqlite_tag_store_set(
    MalNodeSqliteTagStoreObject *store, MalValue *slot, MalValue value) {
    mal_gc_write_barrier(*slot);
    *slot = value;
    mal_gc_card(&store->object.header, value);
}

/** The cached statement for `sql`, prepared on a miss, as the most recent entry. */
static MalValue sqlite_tag_statement(
    MalVm *vm, MalNodeSqliteTagStoreObject *store, MalValue sql) {
    MalString *text = mal_value_to_string(sql);
    for (i32 i = store->count - 1; i >= 0; i--) {
        MalString *candidate = mal_value_to_string(store->sql[i]);
        if (mal_string_length(candidate) != mal_string_length(text)
            || !mal_string_equals_same_length(candidate, text)) {
            continue;
        }
        MalValue statement = store->statements[i];
        if (!mal_sqlite_statement_is_open(sqlite_statement(statement)->statement)) break;
        MalValue key = store->sql[i];
        memmove(&store->sql[i], &store->sql[i + 1], sizeof(MalValue) * (usize) (store->count - i - 1));
        memmove(
            &store->statements[i], &store->statements[i + 1],
            sizeof(MalValue) * (usize) (store->count - i - 1));
        store->sql[store->count - 1] = key;
        store->statements[store->count - 1] = statement;
        return statement;
    }
    MalValue held[2] = {sql, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, held, countof(held));
    held[1] = sqlite_statement_prepare(vm, store->database, held[0]);
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        if (store->count == store->capacity) {
            memmove(&store->sql[0], &store->sql[1], sizeof(MalValue) * (usize) (store->count - 1));
            memmove(
                &store->statements[0], &store->statements[1],
                sizeof(MalValue) * (usize) (store->count - 1));
            store->count--;
        }
        if (store->count == store->allocated) {
            i32 allocated = store->allocated == 0 ? 8 : store->allocated * 2;
            if (allocated > store->capacity) allocated = store->capacity;
            MalValue *sql_grown = realloc(store->sql, sizeof(MalValue) * (usize) allocated);
            if (sql_grown != nullptr) store->sql = sql_grown;
            MalValue *statements_grown = sql_grown == nullptr
                ? nullptr
                : realloc(store->statements, sizeof(MalValue) * (usize) allocated);
            if (statements_grown == nullptr) {
                mal_gc_unroot(&root);
                mal_vm_throw_allocation_error(vm);
                return mal_value_new_undefined();
            }
            store->statements = statements_grown;
            store->allocated = allocated;
        }
        store->sql[store->count] = mal_value_new_undefined();
        store->statements[store->count] = mal_value_new_undefined();
        sqlite_tag_store_set(store, &store->sql[store->count], held[0]);
        sqlite_tag_store_set(store, &store->statements[store->count], held[1]);
        store->count++;
    }
    mal_gc_unroot(&root);
    return held[1];
}

typedef enum SqliteTagMode {
    SQLITE_TAG_GET,
    SQLITE_TAG_ALL,
    SQLITE_TAG_RUN,
    SQLITE_TAG_ITERATE,
} SqliteTagMode;

static MalValue sqlite_tag_execute(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue callee,
    SqliteTagMode mode) {
    MalNodeSqliteTagStoreObject *store = sqlite_tag_store(vm, receiver);
    if (store == nullptr) return mal_value_new_undefined();
    if (sqlite_require_database(vm, store->database) == nullptr) {
        return mal_value_new_undefined();
    }
    MalValue held[2] = {
        sqlite_tag_sql(vm, argc > 0 ? args[0] : mal_value_new_undefined()),
        mal_value_new_undefined()};
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, held, countof(held));
    held[1] = sqlite_tag_statement(vm, store, held[0]);
    MalValue result = mal_value_new_undefined();
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        const MalValue *values = argc > 1 ? args + 1 : nullptr;
        i32 count = argc > 1 ? argc - 1 : 0;
        switch (mode) {
            case SQLITE_TAG_GET:
                result = sqlite_execute(vm, held[1], values, count, SQLITE_QUERY_GET);
                break;
            case SQLITE_TAG_ALL:
                result = sqlite_execute(vm, held[1], values, count, SQLITE_QUERY_ALL);
                break;
            case SQLITE_TAG_RUN:
                result = sqlite_execute(vm, held[1], values, count, SQLITE_QUERY_RUN);
                break;
            case SQLITE_TAG_ITERATE:
                result = sqlite_statement_iterate(
                    vm, held[1], values, count, mal_value_new_undefined(), callee);
                break;
        }
    }
    mal_gc_unroot(&root);
    return result;
}

#define SQLITE_TAG_METHOD(name, mode)                                         \
    static MalValue name(                                                    \
        MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,         \
        MalValue new_target, MalValue callee) {                               \
        (void) new_target;                                                    \
        return sqlite_tag_execute(vm, receiver, args, argc, callee, mode);    \
    }

SQLITE_TAG_METHOD(sqlite_tag_get, SQLITE_TAG_GET)
SQLITE_TAG_METHOD(sqlite_tag_all, SQLITE_TAG_ALL)
SQLITE_TAG_METHOD(sqlite_tag_run, SQLITE_TAG_RUN)
SQLITE_TAG_METHOD(sqlite_tag_iterate, SQLITE_TAG_ITERATE)

#undef SQLITE_TAG_METHOD

static MalValue sqlite_tag_clear(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    MalNodeSqliteTagStoreObject *store = sqlite_tag_store(vm, receiver);
    if (store == nullptr) return mal_value_new_undefined();
    for (i32 i = 0; i < store->count; i++) {
        mal_gc_write_barrier(store->sql[i]);
        mal_gc_write_barrier(store->statements[i]);
    }
    store->count = 0;
    return mal_value_new_undefined();
}

static MalValue sqlite_tag_size(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    MalNodeSqliteTagStoreObject *store = sqlite_tag_store(vm, receiver);
    return store == nullptr ? mal_value_new_undefined() : mal_value_from_i32(store->count);
}

static MalValue sqlite_tag_capacity(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    MalNodeSqliteTagStoreObject *store = sqlite_tag_store(vm, receiver);
    return store == nullptr ? mal_value_new_undefined()
                            : mal_value_from_i32(store->capacity);
}

static MalValue sqlite_tag_database(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    MalNodeSqliteTagStoreObject *store = sqlite_tag_store(vm, receiver);
    return store == nullptr ? mal_value_new_undefined() : store->database;
}

static void sqlite_function_destroy(void *data) {
    MalNodeSqliteFunction *function = data;
    MalNodeSqliteDatabaseObject *owner = function->owner;
    if (owner != nullptr) {
        for (i32 i = 0; i < owner->function_count; i++) {
            if (owner->functions[i] != function) continue;
            owner->functions[i] = owner->functions[--owner->function_count];
            break;
        }
    }
    free(function->accumulators);
    free(function->accumulator_live);
    free(function);
}

/** SQL arguments as JavaScript values; `values[0]` stays free for an accumulator. */
static bool sqlite_function_arguments(
    MalVm *vm, MalNodeSqliteFunction *function, i32 argc,
    const MalSqliteValue *args, MalValue *values) {
    for (i32 i = 0; i < argc; i++) {
        const MalSqliteValue *arg = &args[i];
        switch (arg->kind) {
            case MAL_SQLITE_VALUE_INTEGER:
                values[i + 1] = sqlite_int64(
                    vm, arg->as.integer, function->use_bigint_arguments);
                break;
            case MAL_SQLITE_VALUE_REAL:
                values[i + 1] = mal_value_from_f64_convert_nan(arg->as.real);
                break;
            case MAL_SQLITE_VALUE_TEXT:
                values[i + 1] =
                    sqlite_string(vm, arg->as.bytes.data, arg->as.bytes.length);
                break;
            case MAL_SQLITE_VALUE_BLOB:
                values[i + 1] =
                    sqlite_blob(vm, arg->as.bytes.data, arg->as.bytes.length);
                break;
            default:
                values[i + 1] = mal_value_new_null();
                break;
        }
        if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    }
    return true;
}

/** Sets the SQL result from a JavaScript value, as Node converts it. */
static void sqlite_function_result(
    MalVm *vm, MalSqliteContext *context, MalValue value) {
    MalSqliteValue result = {.kind = MAL_SQLITE_VALUE_NULL};
    byte *text = nullptr;
    if (mal_value_is_undefined(value) || mal_value_is_null(value)) {
    } else if (mal_ops_is_number(value)) {
        result.kind = MAL_SQLITE_VALUE_REAL;
        result.as.real = mal_ops_number_as_f64(value);
    } else if (mal_value_is_bigint(value)) {
        i128 integer;
        if (!mal_bigint_try_i128(mal_value_to_bigint(value), &integer)
            || integer < INT64_MIN || integer > INT64_MAX) {
            mal_sqlite_context_error(context, "BigInt value is too large for SQLite");
            return;
        }
        result.kind = MAL_SQLITE_VALUE_INTEGER;
        result.as.integer = (i64) integer;
    } else if (mal_value_is_string(value)) {
        usize length;
        text = mal_string_to_utf8(mal_value_to_string(value), &length);
        if (text == nullptr) {
            mal_sqlite_context_error_nomem(context);
            return;
        }
        result.kind = MAL_SQLITE_VALUE_TEXT;
        result.as.bytes.data = text;
        result.as.bytes.length = length;
    } else if (mal_value_is_typed_array_object(value)
        || mal_value_is_data_view_object(value)) {
        MalBufferSourceSpan span;
        if (mal_buffer_source_span(value, &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
            mal_sqlite_context_error(
                context, "Returned JavaScript value cannot be converted to a SQLite value");
            return;
        }
        if (span.shared && span.length > 0) {
            text = malloc(span.length);
            if (text == nullptr) {
                mal_sqlite_context_error_nomem(context);
                return;
            }
            mal_buffer_source_span_read(&span, 0, text, span.length);
        }
        result.kind = MAL_SQLITE_VALUE_BLOB;
        result.as.bytes.data = text != nullptr ? text : span.data;
        result.as.bytes.length = span.length;
    } else if (mal_value_is_promise_object(value)) {
        mal_sqlite_context_error(
            context, "Asynchronous user-defined functions are not supported");
        return;
    } else {
        mal_sqlite_context_error(
            context, "Returned JavaScript value cannot be converted to a SQLite value");
        return;
    }
    (void) vm;
    mal_sqlite_context_result(context, &result);
    free(text);
}

/*
 * Calls `callee` with SQL arguments after `first` (when `with_first`). A thrown
 * exception stays pending in the VM, and SQLite's resulting error is discarded by
 * the caller that resumes JavaScript, so the original exception propagates.
 */
static bool sqlite_function_invoke(
    MalVm *vm, MalNodeSqliteFunction *function, MalSqliteContext *context,
    MalValue callee, bool with_first, MalValue first, i32 argc,
    const MalSqliteValue *args, MalValue *out) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_sqlite_context_error(context, "JavaScript exception pending");
        return false;
    }
    i32 count = argc + 2;
    MalValue inline_values[10];
    MalValue *values = count <= (i32) countof(inline_values)
        ? inline_values
        : malloc(sizeof(MalValue) * (usize) count);
    if (values == nullptr) {
        mal_sqlite_context_error_nomem(context);
        return false;
    }
    for (i32 i = 0; i < count; i++) values[i] = mal_value_new_undefined();
    values[0] = first;
    values[count - 1] = callee;
    MalRootSpan root;
    mal_gc_root(&root, values, count);
    bool ok = sqlite_function_arguments(vm, function, argc, args, values);
    if (ok) {
        MalCompletion completion = mal_vm_call_value(
            vm, values[count - 1], mal_value_new_undefined(),
            with_first ? values : values + 1, with_first ? argc + 1 : argc);
        ok = completion.kind != MAL_COMPLETION_THROW;
        if (ok) *out = completion.value;
    }
    mal_gc_unroot(&root);
    if (values != inline_values) free(values);
    if (!ok) mal_sqlite_context_error(context, "JavaScript exception thrown");
    return ok;
}

static void sqlite_function_call(
    MalSqliteContext *context, i32 argc, const MalSqliteValue *args) {
    MalNodeSqliteFunction *function = mal_sqlite_context_data(context);
    MalVm *vm = function->vm;
    MalValue result;
    if (sqlite_function_invoke(
            vm, function, context, function->call, false,
            mal_value_new_undefined(), argc, args, &result)) {
        sqlite_function_result(vm, context, result);
    }
}

typedef struct SqliteAggregateState {
    i32 slot;
    bool initialized;
} SqliteAggregateState;

/** The group's accumulator slot, created with `start` on the group's first use. */
static SqliteAggregateState *sqlite_aggregate_state(
    MalSqliteContext *context, MalNodeSqliteFunction *function) {
    SqliteAggregateState *state =
        mal_sqlite_context_aggregate(context, sizeof(SqliteAggregateState));
    if (state == nullptr) {
        mal_sqlite_context_error_nomem(context);
        return nullptr;
    }
    if (state->initialized) return state;
    MalVm *vm = function->vm;
    MalValue start = function->start;
    if (mal_value_is_callable(start)) {
        if (!sqlite_function_invoke(
                vm, function, context, start, false, mal_value_new_undefined(), 0,
                nullptr, &start)) {
            return nullptr;
        }
    }
    if (function->accumulator_count == function->accumulator_capacity) {
        i32 capacity = function->accumulator_capacity == 0
            ? 4
            : function->accumulator_capacity * 2;
        MalValue *grown =
            realloc(function->accumulators, sizeof(MalValue) * (usize) capacity);
        if (grown != nullptr) function->accumulators = grown;
        bool *live = grown == nullptr
            ? nullptr
            : realloc(function->accumulator_live, sizeof(bool) * (usize) capacity);
        if (live == nullptr) {
            mal_sqlite_context_error_nomem(context);
            return nullptr;
        }
        function->accumulator_live = live;
        function->accumulator_capacity = capacity;
    }
    state->slot = function->accumulator_count++;
    function->accumulators[state->slot] = start;
    function->accumulator_live[state->slot] = true;
    state->initialized = true;
    return state;
}

static void sqlite_aggregate_store(
    MalNodeSqliteFunction *function, i32 slot, MalValue value) {
    mal_gc_write_barrier(function->accumulators[slot]);
    function->accumulators[slot] = value;
    if (function->owner != nullptr) {
        mal_gc_card(&function->owner->object.header, value);
    }
}

static void sqlite_aggregate_accumulate(
    MalSqliteContext *context, i32 argc, const MalSqliteValue *args, bool inverse) {
    MalNodeSqliteFunction *function = mal_sqlite_context_data(context);
    SqliteAggregateState *state = sqlite_aggregate_state(context, function);
    if (state == nullptr) return;
    MalValue next;
    if (sqlite_function_invoke(
            function->vm, function, context,
            inverse ? function->inverse : function->step, true,
            function->accumulators[state->slot], argc, args, &next)) {
        sqlite_aggregate_store(function, state->slot, next);
    }
}

static void sqlite_aggregate_step(
    MalSqliteContext *context, i32 argc, const MalSqliteValue *args) {
    sqlite_aggregate_accumulate(context, argc, args, false);
}

static void sqlite_aggregate_inverse(
    MalSqliteContext *context, i32 argc, const MalSqliteValue *args) {
    sqlite_aggregate_accumulate(context, argc, args, true);
}

static void sqlite_aggregate_report(MalSqliteContext *context, bool final) {
    MalNodeSqliteFunction *function = mal_sqlite_context_data(context);
    SqliteAggregateState *state = sqlite_aggregate_state(context, function);
    if (state == nullptr) return;
    MalValue value = function->accumulators[state->slot];
    bool ok = true;
    if (mal_value_is_callable(function->result)) {
        ok = sqlite_function_invoke(
            function->vm, function, context, function->result, true, value, 0,
            nullptr, &value);
    }
    if (ok) sqlite_function_result(function->vm, context, value);
    if (!final) return;
    // Groups finish in creation order, so the slot pops off the end unless an
    // earlier group is still open.
    sqlite_aggregate_store(function, state->slot, mal_value_new_undefined());
    function->accumulator_live[state->slot] = false;
    while (function->accumulator_count > 0
        && !function->accumulator_live[function->accumulator_count - 1]) {
        function->accumulator_count--;
    }
}

static void sqlite_aggregate_value(MalSqliteContext *context) {
    sqlite_aggregate_report(context, false);
}

static void sqlite_aggregate_final(MalSqliteContext *context) {
    sqlite_aggregate_report(context, true);
}

static bool sqlite_function_option(
    MalVm *vm, MalValue options, const char *name, bool *out) {
    MalValue value;
    if (!sqlite_get_option(vm, options, name, &value)) return false;
    if (mal_value_is_undefined(value)) return true;
    if (!mal_value_is_boolean(value)) {
        char message[96];
        snprintf(
            message, sizeof(message),
            "The \"options.%s\" argument must be a boolean.", name);
        sqlite_throw_type(vm, message);
        return false;
    }
    *out = mal_value_to_boolean(value);
    return true;
}

typedef struct SqliteFunctionOptions {
    bool use_bigint_arguments;
    bool varargs;
    bool deterministic;
    bool direct_only;
} SqliteFunctionOptions;

static bool sqlite_function_options(
    MalVm *vm, MalValue options, SqliteFunctionOptions *out) {
    *out = (SqliteFunctionOptions) {0};
    return sqlite_function_option(
               vm, options, "useBigIntArguments", &out->use_bigint_arguments)
        && sqlite_function_option(vm, options, "varargs", &out->varargs)
        && sqlite_function_option(vm, options, "deterministic", &out->deterministic)
        && sqlite_function_option(vm, options, "directOnly", &out->direct_only);
}

static bool sqlite_function_length(MalVm *vm, MalValue callee, i32 *out) {
    MalValue length;
    if (!mal_vm_get_property(
            vm, callee, mal_intrinsic_string_key(vm, (const byte *) "length"),
            &length)) {
        return false;
    }
    f64 number = mal_ops_is_number(length) ? mal_ops_number_as_f64(length) : 0;
    *out = isfinite(number) && number > 0
        ? (number > 1000 ? 1000 : (i32) number)
        : 0;
    return true;
}

static char *sqlite_function_name(MalVm *vm, const MalValue *args, i32 argc) {
    if (argc < 1 || !mal_value_is_string(args[0])) {
        sqlite_throw_type(vm, "The \"name\" argument must be a string.");
        return nullptr;
    }
    char *name;
    usize length;
    MalUtf8CStringResult converted =
        mal_string_to_utf8_c_string(mal_value_to_string(args[0]), &name, &length);
    (void) length;
    if (converted == MAL_UTF8_C_STRING_OK) return name;
    if (converted == MAL_UTF8_C_STRING_ALLOCATION_FAILED) {
        mal_vm_throw_allocation_error(vm);
    } else {
        sqlite_throw_type(vm, "The \"name\" argument must not contain NUL.");
    }
    return nullptr;
}

/** Registers `function` with SQLite, which owns it from here on. */
static void sqlite_register_function(
    MalVm *vm, MalNodeSqliteDatabaseObject *database, const char *name, i32 argc,
    const SqliteFunctionOptions *options, MalNodeSqliteFunction *function) {
    if (database->function_count == database->function_capacity) {
        i32 capacity = database->function_capacity == 0
            ? 4
            : database->function_capacity * 2;
        MalNodeSqliteFunction **grown = realloc(
            database->functions, sizeof(MalNodeSqliteFunction *) * (usize) capacity);
        if (grown == nullptr) {
            free(function);
            mal_vm_throw_allocation_error(vm);
            return;
        }
        database->functions = grown;
        database->function_capacity = capacity;
    }
    function->vm = vm;
    function->owner = database;
    database->functions[database->function_count++] = function;
    MalValue values[] = {
        function->call, function->start, function->step, function->inverse,
        function->result};
    for (usize i = 0; i < countof(values); i++) {
        mal_gc_card(&database->object.header, values[i]);
    }
    MalSqliteFunctionCallbacks callbacks = {.destroy = sqlite_function_destroy};
    if (function->aggregate) {
        callbacks.step = sqlite_aggregate_step;
        callbacks.final = sqlite_aggregate_final;
        if (!mal_value_is_undefined(function->inverse)) {
            callbacks.inverse = sqlite_aggregate_inverse;
            callbacks.value = sqlite_aggregate_value;
        }
    } else {
        callbacks.call = sqlite_function_call;
    }
    i32 flags = (options->deterministic ? MAL_SQLITE_FUNCTION_DETERMINISTIC : 0)
        | (options->direct_only ? MAL_SQLITE_FUNCTION_DIRECT_ONLY : 0);
    i32 status = mal_sqlite_database_create_function(
        database->database, name, options->varargs ? -1 : argc, flags, &callbacks,
        function);
    if (status != MAL_SQLITE_OK) sqlite_throw_database(vm, database, status);
}

static MalNodeSqliteFunction *sqlite_function_new(MalVm *vm) {
    MalNodeSqliteFunction *function = calloc(1, sizeof(MalNodeSqliteFunction));
    if (function == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return nullptr;
    }
    function->call = mal_value_new_undefined();
    function->start = mal_value_new_undefined();
    function->step = mal_value_new_undefined();
    function->inverse = mal_value_new_undefined();
    function->result = mal_value_new_undefined();
    return function;
}

static MalValue sqlite_database_function(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalNodeSqliteDatabaseObject *database = sqlite_require_database(vm, receiver);
    if (database == nullptr) return mal_value_new_undefined();
    char *name = sqlite_function_name(vm, args, argc);
    if (name == nullptr) return mal_value_new_undefined();
    bool has_options = argc > 2;
    MalValue options = has_options ? args[1] : mal_value_new_undefined();
    MalValue call = argc > (has_options ? 2 : 1) ? args[has_options ? 2 : 1]
                                                 : mal_value_new_undefined();
    SqliteFunctionOptions parsed;
    i32 length = 0;
    if (has_options && !mal_value_is_object(options)) {
        sqlite_throw_type(vm, "The \"options\" argument must be an object.");
    } else if (!mal_value_is_callable(call)) {
        sqlite_throw_type(vm, "The \"function\" argument must be a function.");
    } else if (sqlite_function_options(vm, options, &parsed)
        && sqlite_function_length(vm, call, &length)) {
        MalNodeSqliteFunction *function = sqlite_function_new(vm);
        if (function != nullptr) {
            function->call = call;
            function->use_bigint_arguments = parsed.use_bigint_arguments;
            sqlite_register_function(vm, database, name, length, &parsed, function);
        }
    }
    free(name);
    return mal_value_new_undefined();
}

static bool sqlite_aggregate_callback(
    MalVm *vm, MalValue options, const char *name, bool required, MalValue *out) {
    if (!sqlite_get_option(vm, options, name, out)) return false;
    if (mal_value_is_callable(*out) || (!required && mal_value_is_undefined(*out))) {
        return true;
    }
    char message[96];
    snprintf(
        message, sizeof(message), "The \"options.%s\" argument must be a function.",
        name);
    sqlite_throw_type(vm, message);
    return false;
}

static MalValue sqlite_database_aggregate(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalNodeSqliteDatabaseObject *database = sqlite_require_database(vm, receiver);
    if (database == nullptr) return mal_value_new_undefined();
    char *name = sqlite_function_name(vm, args, argc);
    if (name == nullptr) return mal_value_new_undefined();
    MalValue options = argc > 1 ? args[1] : mal_value_new_undefined();
    MalValue held[4] = {
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, held, countof(held));
    SqliteFunctionOptions parsed;
    i32 step_length = 0;
    i32 inverse_length = 0;
    if (!mal_value_is_object(options)) {
        sqlite_throw_type(vm, "The \"options\" argument must be an object.");
    } else if (sqlite_get_option(vm, options, "start", &held[0])) {
        if (mal_value_is_undefined(held[0])) {
            sqlite_throw_type(
                vm,
                "The \"options.start\" argument must be a function or a primitive value.");
        } else if (
            sqlite_aggregate_callback(vm, options, "step", true, &held[1])
            && sqlite_aggregate_callback(vm, options, "result", false, &held[2])
            && sqlite_aggregate_callback(vm, options, "inverse", false, &held[3])
            && sqlite_function_options(vm, options, &parsed)
            && sqlite_function_length(vm, held[1], &step_length)
            && (mal_value_is_undefined(held[3])
                || sqlite_function_length(vm, held[3], &inverse_length))) {
            MalNodeSqliteFunction *function = sqlite_function_new(vm);
            if (function != nullptr) {
                function->aggregate = true;
                function->start = held[0];
                function->step = held[1];
                function->result = held[2];
                function->inverse = held[3];
                function->use_bigint_arguments = parsed.use_bigint_arguments;
                i32 length = step_length > inverse_length ? step_length : inverse_length;
                sqlite_register_function(
                    vm, database, name, length > 0 ? length - 1 : 0, &parsed, function);
            }
        }
    }
    mal_gc_unroot(&root);
    free(name);
    return mal_value_new_undefined();
}

static MalValue sqlite_constructor(
    MalVm *vm, const char *name, i32 length,
    MalNativeFunctionCallback callback, MalValue prototype) {
    MalNativeFunctionObject *constructor =
        mal_native_function_object_new_arity(
            &vm->heap,
            mal_value_to_object(
                vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) name),
            length, callback);
    mal_native_function_object_set_constructor(constructor);
    MalValue value = mal_value_from_native_function_object(constructor);
    mal_intrinsic_define_data(
        vm, (MalObject *) constructor, (const byte *) "prototype",
        prototype, MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(
        vm, mal_value_to_object(prototype), (const byte *) "constructor",
        value, SQLITE_METHOD);
    return value;
}

void mal_host_install_node_sqlite(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    (void) launch;
    if (mal_node_module_install_cached(vm, "node:sqlite", slots, count)) return;
    mal_gc_register_finalizer(
        MAL_HEAP_NODE_SQLITE_DATABASE_OBJECT,
        sqlite_database_finalize);
    mal_gc_register_finalizer(
        MAL_HEAP_NODE_SQLITE_STATEMENT_OBJECT,
        sqlite_statement_finalize);
    mal_gc_register_tracer(
        MAL_HEAP_NODE_SQLITE_DATABASE_OBJECT, sqlite_database_trace);
    mal_gc_register_tracer(
        MAL_HEAP_NODE_SQLITE_STATEMENT_OBJECT, sqlite_statement_trace);
    mal_gc_register_tracer(
        MAL_HEAP_NODE_SQLITE_ITERATOR_OBJECT, sqlite_iterator_trace);
    mal_gc_register_tracer(
        MAL_HEAP_NODE_SQLITE_SESSION_OBJECT, sqlite_session_trace);
    mal_gc_register_tracer(
        MAL_HEAP_NODE_SQLITE_TAG_STORE_OBJECT, sqlite_tag_store_trace);
    mal_gc_register_finalizer(
        MAL_HEAP_NODE_SQLITE_TAG_STORE_OBJECT, sqlite_tag_store_finalize);
    mal_gc_register_finalizer(
        MAL_HEAP_NODE_SQLITE_SESSION_OBJECT, sqlite_session_finalize);
    if (vm->node_sqlite_run_result_shape == nullptr) {
        MalString *keys[] = {
            mal_intrinsic_ascii(vm, (const byte *) "changes"),
            mal_intrinsic_ascii(vm, (const byte *) "lastInsertRowid"),
        };
        vm->node_sqlite_run_result_shape =
            mal_shape_from_string_keys(&vm->heap, keys, countof(keys));
    }

    MalValue roots[15];
    for (usize i = 0; i < countof(roots); i++) roots[i] = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[0] = mal_value_from_object(mal_object_new(
        &vm->heap,
        mal_value_to_object(
            vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE])));
    roots[1] = mal_value_from_object(mal_object_new(
        &vm->heap,
        mal_value_to_object(
            vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE])));
    roots[2] = sqlite_constructor(
        vm, "DatabaseSync", 0, sqlite_database_constructor, roots[0]);
    roots[3] = sqlite_constructor(
        vm, "StatementSync", 0, sqlite_illegal_constructor, roots[1]);

    MalObject *database_prototype = mal_value_to_object(roots[0]);
    mal_intrinsic_define_method_n(
        vm, database_prototype, (const byte *) "close", 0,
        sqlite_database_close);
    mal_intrinsic_define_method_n(
        vm, database_prototype, (const byte *) "exec", 1,
        sqlite_database_exec);
    // Getters shared by every instance: roots 10-11 for statements, 12-14 for
    // tag stores.
    MalNativeFunctionCallback instance_getters[] = {
        sqlite_statement_source_sql, sqlite_statement_expanded_sql,
        sqlite_tag_capacity, sqlite_tag_database, sqlite_tag_size};
    for (usize i = 0; i < countof(instance_getters); i++) {
        roots[10 + i] = mal_value_from_native_function_object(
            mal_native_function_object_new_arity(
                &vm->heap,
                mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                mal_intrinsic_ascii(vm, (const byte *) ""), 0, instance_getters[i]));
    }
    mal_intrinsic_define_data(
        vm, database_prototype, (const byte *) "prepare",
        mal_value_from_native_function_object(
            mal_native_function_object_new_with_slots_arity(
                &vm->heap,
                mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                mal_intrinsic_ascii(vm, (const byte *) "prepare"), 1,
                sqlite_database_prepare, &roots[10], 2)),
        SQLITE_METHOD);
    mal_intrinsic_define_getter(
        vm, database_prototype, (const byte *) "isOpen",
        (const byte *) "get isOpen", sqlite_database_is_open_getter,
        MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_getter(
        vm, database_prototype, (const byte *) "isTransaction",
        (const byte *) "get isTransaction",
        sqlite_database_is_transaction_getter,
        MAL_PROPERTY_CONFIGURABLE);

    mal_intrinsic_define_method_n(
        vm, database_prototype, (const byte *) "open", 0, sqlite_database_open);
    mal_intrinsic_define_method_n(
        vm, database_prototype, (const byte *) "function", 2,
        sqlite_database_function);
    mal_intrinsic_define_method_n(
        vm, database_prototype, (const byte *) "serialize", 0,
        sqlite_database_serialize);
    mal_intrinsic_define_method_n(
        vm, database_prototype, (const byte *) "deserialize", 1,
        sqlite_database_deserialize);
    mal_intrinsic_define_method_n(
        vm, database_prototype, (const byte *) "setAuthorizer", 1,
        sqlite_database_set_authorizer);
    mal_intrinsic_define_method_n(
        vm, database_prototype, (const byte *) "location", 0,
        sqlite_database_location);
    mal_intrinsic_define_method_n(
        vm, database_prototype, (const byte *) "aggregate", 2,
        sqlite_database_aggregate);
    mal_intrinsic_define_method_n(
        vm, database_prototype, (const byte *) "enableDefensive", 1,
        sqlite_database_enable_defensive);
    mal_intrinsic_define_symbol_method(
        vm, database_prototype, MAL_INTRINSIC_SYMBOL_DISPOSE,
        (const byte *) "[Symbol.dispose]", sqlite_database_dispose);
    mal_intrinsic_define_method_n(
        vm, database_prototype, (const byte *) "applyChangeset", 1,
        sqlite_database_apply_changeset);
    roots[7] = mal_value_from_object(mal_object_new(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE])));
    MalObject *session_prototype = mal_value_to_object(roots[7]);
    mal_intrinsic_define_method_n(
        vm, session_prototype, (const byte *) "changeset", 0,
        sqlite_session_changeset);
    mal_intrinsic_define_method_n(
        vm, session_prototype, (const byte *) "patchset", 0,
        sqlite_session_patchset);
    mal_intrinsic_define_method_n(
        vm, session_prototype, (const byte *) "close", 0, sqlite_session_close);
    roots[8] = sqlite_constructor(
        vm, "Session", 0, sqlite_illegal_constructor, roots[7]);
    MalValue create_session = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots_arity(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) "createSession"), 0,
            sqlite_database_create_session, &roots[7], 1));
    mal_intrinsic_define_data(
        vm, database_prototype, (const byte *) "createSession", create_session,
        SQLITE_METHOD);

    MalObject *statement_prototype = mal_value_to_object(roots[1]);
    roots[5] = mal_value_from_object(mal_object_new(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ITERATOR_PROTOTYPE])));
    MalObject *iterator_prototype = mal_value_to_object(roots[5]);
    mal_intrinsic_define_method_n(
        vm, iterator_prototype, (const byte *) "next", 0, sqlite_iterator_next);
    mal_intrinsic_define_method_n(
        vm, iterator_prototype, (const byte *) "return", 0, sqlite_iterator_return);
    (void) sqlite_constructor(
        vm, "StatementIterator", 0, sqlite_illegal_constructor, roots[5]);
    MalValue iterate = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots_arity(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) "iterate"), 0,
            sqlite_statement_iterate, &roots[5], 1));
    mal_intrinsic_define_data(
        vm, statement_prototype, (const byte *) "iterate", iterate, SQLITE_METHOD);
    roots[9] = mal_value_from_object(mal_object_new(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE])));
    MalObject *tag_prototype = mal_value_to_object(roots[9]);
    mal_intrinsic_define_method_n(
        vm, tag_prototype, (const byte *) "get", 1, sqlite_tag_get);
    mal_intrinsic_define_method_n(
        vm, tag_prototype, (const byte *) "all", 1, sqlite_tag_all);
    MalValue tag_iterate = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots_arity(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) "iterate"), 1, sqlite_tag_iterate,
            &roots[5], 1));
    mal_intrinsic_define_data(
        vm, tag_prototype, (const byte *) "iterate", tag_iterate, SQLITE_METHOD);
    mal_intrinsic_define_method_n(
        vm, tag_prototype, (const byte *) "run", 1, sqlite_tag_run);
    mal_intrinsic_define_method_n(
        vm, tag_prototype, (const byte *) "clear", 0, sqlite_tag_clear);
    (void) sqlite_constructor(
        vm, "SQLTagStore", 0, sqlite_illegal_constructor, roots[9]);
    MalValue create_tag_store = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots_arity(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) "createTagStore"), 0,
            sqlite_database_create_tag_store,
            (MalValue[]) {roots[9], roots[12], roots[13], roots[14]}, 4));
    mal_intrinsic_define_data(
        vm, database_prototype, (const byte *) "createTagStore", create_tag_store,
        SQLITE_METHOD);
    mal_intrinsic_define_method_n(
        vm, statement_prototype, (const byte *) "all", 0,
        sqlite_statement_all);
    mal_intrinsic_define_method_n(
        vm, statement_prototype, (const byte *) "get", 0,
        sqlite_statement_get);
    mal_intrinsic_define_method_n(
        vm, statement_prototype, (const byte *) "run", 0,
        sqlite_statement_run);
    mal_intrinsic_define_method_n(
        vm, statement_prototype, (const byte *) "columns", 0,
        sqlite_statement_columns);
    mal_intrinsic_define_method_n(
        vm, statement_prototype, (const byte *) "stat", 1,
        sqlite_statement_stat);
    mal_intrinsic_define_method_n(
        vm, statement_prototype, (const byte *) "resetStats", 0,
        sqlite_statement_reset_stats);
    mal_intrinsic_define_method_n(
        vm, statement_prototype, (const byte *) "setAllowBareNamedParameters", 1,
        sqlite_statement_set_allow_bare);
    mal_intrinsic_define_method_n(
        vm, statement_prototype, (const byte *) "setAllowUnknownNamedParameters", 1,
        sqlite_statement_set_allow_unknown);
    mal_intrinsic_define_method_n(
        vm, statement_prototype, (const byte *) "setReadBigInts", 1,
        sqlite_statement_set_read_bigints);
    mal_intrinsic_define_method_n(
        vm, statement_prototype, (const byte *) "setReturnArrays", 1,
        sqlite_statement_set_return_arrays);
    mal_intrinsic_define_method_n(
        vm, statement_prototype, (const byte *) "close", 0,
        sqlite_statement_close);
    mal_intrinsic_define_symbol_method(
        vm, statement_prototype, MAL_INTRINSIC_SYMBOL_DISPOSE,
        (const byte *) "[Symbol.dispose]", sqlite_statement_dispose);

    // These prototypes are installed once and then participate in the inherited
    // method-value cache. Any later define/set/delete/reparent operation clears
    // the monotonic protector before the mutation becomes observable.
    database_prototype->watched_method_proto = true;
    statement_prototype->watched_method_proto = true;

    roots[4] =
        mal_value_from_object(mal_intrinsic_new_object(vm));
    MalObject *module = mal_value_to_object(roots[4]);
    mal_intrinsic_define_data(
        vm, module, (const byte *) "DatabaseSync",
        roots[2], SQLITE_VISIBLE);
    mal_intrinsic_define_data(
        vm, module, (const byte *) "StatementSync",
        roots[3], SQLITE_VISIBLE);
    mal_intrinsic_define_data(
        vm, module, (const byte *) "Session", roots[8], SQLITE_VISIBLE);
    roots[6] = mal_value_from_object(mal_intrinsic_new_object(vm));
    usize constant_count;
    const MalSqliteConstant *constants = mal_sqlite_constants(&constant_count);
    for (usize i = 0; i < constant_count; i++) {
        mal_intrinsic_define_data(
            vm, mal_value_to_object(roots[6]), (const byte *) constants[i].name,
            mal_value_from_i32(constants[i].value), SQLITE_VISIBLE);
    }
    mal_intrinsic_define_data(
        vm, module, (const byte *) "constants", roots[6], SQLITE_VISIBLE);

    vm->intrinsics[MAL_INTRINSIC_NODE_SQLITE_DATABASE_PROTOTYPE] =
        roots[0];
    vm->intrinsics[MAL_INTRINSIC_NODE_SQLITE_STATEMENT_PROTOTYPE] =
        roots[1];
    vm->intrinsics[MAL_INTRINSIC_NODE_SQLITE_DATABASE_CONSTRUCTOR] =
        roots[2];
    vm->intrinsics[MAL_INTRINSIC_NODE_SQLITE_STATEMENT_CONSTRUCTOR] =
        roots[3];
    vm->intrinsics[MAL_INTRINSIC_NODE_SQLITE_MODULE] = roots[4];
    MAL_NODE_MODULE_PUBLISH(vm, "node:sqlite", slots, count, roots[4], node_sqlite);
    mal_gc_unroot(&root);
}
