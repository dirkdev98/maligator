#pragma once

#include "object.h"
#include "sqlite.h"

typedef struct MalNodeSqliteFunction MalNodeSqliteFunction;

typedef struct MalNodeSqliteDatabaseObject {
    MalObject object;
    MalObjectStorage object_storage;
    /* Null until the database first opens; stays closed after close(). */
    MalSqliteDatabase *database;
    /* What open() reopens, kept for the database's lifetime. */
    char *path;
    MalSqliteOpenOptions open_options;
    MalValue authorizer;
    MalVm *authorizer_vm;
    /* Registered SQL functions, whose JavaScript callbacks are traced from here. */
    MalNodeSqliteFunction **functions;
    i32 function_count;
    i32 function_capacity;
    bool read_bigints;
    bool return_arrays;
    bool allow_bare_named_parameters;
    bool allow_unknown_named_parameters;
} MalNodeSqliteDatabaseObject;

typedef struct MalNodeSqliteBindScratch {
    byte *data[2];
    usize capacity[2];
    u8 active;
    u8 pending;
} MalNodeSqliteBindScratch;

typedef struct MalNodeSqliteStatementObject {
    MalObject object;
    MalObjectStorage object_storage;
    MalSqliteStatement *statement;
    /* Keeps the database, and the SQL functions its statement can call, alive. */
    MalValue database;
    MalNodeSqliteBindScratch *bind_scratch;
    i32 bind_scratch_count;
    /* Advances whenever an execution resets the statement, invalidating iterators. */
    u64 reset_generation;
    /* A SQL function may close the statement that is stepping; it finalizes after. */
    bool running;
    bool closed;
    bool read_bigints;
    bool return_arrays;
    bool allow_bare_named_parameters;
    bool allow_unknown_named_parameters;
} MalNodeSqliteStatementObject;

typedef struct MalNodeSqliteIteratorObject {
    MalObject object;
    MalObjectStorage object_storage;
    MalValue statement;
    u64 reset_generation;
    bool done;
} MalNodeSqliteIteratorObject;

typedef struct MalNodeSqliteSessionObject {
    MalObject object;
    MalObjectStorage object_storage;
    MalSqliteSession *session;
    MalValue database;
} MalNodeSqliteSessionObject;

/* Prepared statements keyed by their SQL text, least recently used first. */
typedef struct MalNodeSqliteTagStoreObject {
    MalObject object;
    MalObjectStorage object_storage;
    MalValue database;
    MalValue *sql;
    MalValue *statements;
    i32 count;
    i32 allocated;
    i32 capacity;
} MalNodeSqliteTagStoreObject;
