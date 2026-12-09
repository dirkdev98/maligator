#pragma once

/*
 * SQLite compile-time options. The build forces this header into sqlite3.c, and
 * every runtime unit that includes sqlite3.h includes it first, so the amalgamation
 * and its callers agree on the API it declares (the session extension's
 * declarations depend on these macros).
 *
 * The set follows Node's bundled SQLite, so node:sqlite programs see the same
 * virtual tables and SQL functions: `pragma_compile_options` is comparable with
 * Node's for every ENABLE_* entry. Options whose defaults already match Node are
 * not repeated here.
 */

#define SQLITE_DEFAULT_MEMSTATUS 0
#define SQLITE_ENABLE_COLUMN_METADATA 1
#define SQLITE_ENABLE_DBSTAT_VTAB 1
#define SQLITE_ENABLE_FTS3 1
#define SQLITE_ENABLE_FTS3_PARENTHESIS 1
#define SQLITE_ENABLE_FTS5 1
#define SQLITE_ENABLE_GEOPOLY 1
#define SQLITE_ENABLE_MATH_FUNCTIONS 1
#define SQLITE_ENABLE_PERCENTILE 1
#define SQLITE_ENABLE_PREUPDATE_HOOK 1
#define SQLITE_ENABLE_RBU 1
#define SQLITE_ENABLE_RTREE 1
#define SQLITE_ENABLE_SESSION 1
