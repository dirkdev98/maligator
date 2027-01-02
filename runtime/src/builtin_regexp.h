#pragma once

#include "./defaults.h"
#include "value.h"

typedef struct MalVm MalVm;
typedef struct MalString MalString;

/**
 * Install the RegExp constructor, RegExp.prototype (exec/test, the Symbol.*
 * protocol, the flag accessors, toString), and %RegExpStringIteratorPrototype%
 * on the VM intrinsics + globalThis.
 */
void mal_builtin_regexp_install(MalVm *vm);

/**
 * RegExpCreate for a pattern and flags whose grammar something has checked before, such as
 * those of a literal. What the engine still rejects throws a SyntaxError here or, when the
 * pair's strings live as long as the VM, at the first match, which is when it compiles.
 */
MalValue mal_regexp_create(MalVm *vm, MalString *pattern, MalString *flags);
MalValue mal_regexp_create_optional(MalVm *vm, MalString *pattern, MalString *flags);

/**
 * RegExpCreate for an object that no JavaScript code receives and whose `lastIndex` no
 * use depends on or leaves to a later one: the pair's one object while it has a template.
 */
MalValue mal_regexp_shared(MalVm *vm, MalString *pattern, MalString *flags);
MalValue mal_regexp_shared_optional(MalVm *vm, MalString *pattern, MalString *flags);

/**
 * Invoke an unmodified built-in RegExp String-protocol method without generic
 * property/call dispatch. Returns false when any observable customization means
 * the caller must use the ordinary protocol path.
 */
bool mal_regexp_try_exact_string_dispatch(
    MalVm *vm, MalValue regexp, i32 symbol_slot, MalValue string,
    const MalValue *extra, i32 extra_count, MalValue *out
);

/** Makes the same call without knowing what it is of. */
typedef MalValue (*MalRegExpProjectedCall)(MalVm *vm, const MalValue *args, MalValue *fields, void *site);

/**
 * Match a string once and give only the fields that the caller reads, without the result
 * array. `args` are the method that the caller read, the string, the RegExp and the recipe: an
 * 'm', and then '-' when it only asks whether there is a match, or else '@' plus the number of
 * groups it needs. Each field after that is '!' for the index, '?' for the length, '.' for the
 * input, 'A' plus a group, or 32 more for a group that is only read as a number. The result is
 * empty when `fields` are set, and otherwise what the call returns. `gives_array` is set when
 * that is an array all the same. Any other call goes to `other`, with nothing run.
 */
MalValue mal_regexp_project_string_match(
    MalVm *vm, const MalValue *args, MalValue *fields, void *site, u64 *gives_array, MalRegExpProjectedCall other);

/**
 * Handle String.prototype.matchAll's validation and exact dispatch for a
 * canonical RegExp. Returns false when observable customization requires the
 * ordinary IsRegExp / flags / protocol path.
 */
bool mal_regexp_try_canonical_match_all(
    MalVm *vm, MalValue regexp, MalValue string, MalValue *out
);

/** The ordinary call of a method that turned out to be another one. */
typedef MalValue (*MalRegExpOtherCall)(MalVm *vm, MalValue callee, MalValue receiver, MalValue argument);

/**
 * A call that compiled code makes of a method which it loaded by the name `exec` or `test`. A
 * match that can neither run JavaScript nor reach a safepoint takes neither roots nor a native
 * frame; every other call goes to `other` before it has changed anything.
 */
MalValue mal_regexp_exec_call(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue argument, MalRegExpOtherCall other);
MalValue mal_regexp_test_call(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue argument, MalRegExpOtherCall other);

/** Reads the method by the name and site that the call got, and calls that. */
typedef MalValue (*MalRegExpNamedCall)(
    MalVm *vm, MalValue receiver, MalValue argument, const void *name, void *site);

/**
 * The same calls before anything read the method. What makes a receiver a plain RegExp also
 * says which method it has, so only another receiver has it read.
 */
MalValue mal_regexp_exec_named(
    MalVm *vm, MalValue receiver, MalValue argument, const void *name, void *site, MalRegExpNamedCall other);
MalValue mal_regexp_test_named(
    MalVm *vm, MalValue receiver, MalValue argument, const void *name, void *site, MalRegExpNamedCall other);

typedef enum MalRegExpStringMethod {
    MAL_REGEXP_STRING_MATCH,
    MAL_REGEXP_STRING_REPLACE,
    MAL_REGEXP_STRING_REPLACE_ALL,
    MAL_REGEXP_STRING_SEARCH,
    MAL_REGEXP_STRING_SPLIT,
} MalRegExpStringMethod;
enum { MAL_REGEXP_STRING_METHODS = MAL_REGEXP_STRING_SPLIT + 1 };

/**
 * What answers a method of a primitive string with a RegExp as its first argument, as long as
 * nothing changed that. Otherwise it calls `method`, or gives the empty value without one, and
 * nothing has changed by then. Only the call of a function to replace with and that of `method`
 * run JavaScript or reach a safepoint, the first with the arguments in roots of its own.
 */
typedef MalValue (*MalRegExpStringLeaf)(
    MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
extern const MalRegExpStringLeaf mal_regexp_string_leaves[MAL_REGEXP_STRING_METHODS];

/**
 * Advance an exact RegExp String Iterator without materializing its disposable
 * IteratorResult wrapper. Returns 1 on success, 0 when generic stepping is
 * required, and -1 when the exact step threw.
 */
int mal_regexp_try_exact_iterator_step(
    MalVm *vm, MalValue iterator, MalValue next_method,
    MalValue *value_out, bool *done_out
);
