#pragma once

#include "text_buffer.h"
#include "vm.h"

/*
 * The words of V8's TypeErrors. Everything here only looks at values: it calls no
 * getter, trap or conversion of the program, whose effects an error may not add. Every
 * program has this code and only a failing one runs it, so it's compiled for size.
 */
#define MAL_ERROR_TEXT __attribute__((cold, noinline))

/** Appends a value as V8 prints one, except that an object is one by class only: finding what made it takes code. */
MAL_ERROR_TEXT void mal_error_append_printed(MalVm *vm, MalTextBuffer *text, MalValue value);
/** Appends what V8 calls a value whose expression it can't name: its type, and its value when that is short. */
MAL_ERROR_TEXT void mal_error_append_unnamed(MalVm *vm, MalTextBuffer *text, MalValue value);
/** Throws the text as a TypeError and disposes of it. */
MAL_ERROR_TEXT void mal_error_throw_type(MalVm *vm, MalTextBuffer *text);

/** Throws for reading, or with `write` for setting, `key` of null or undefined. The key is not converted. */
MAL_ERROR_TEXT void mal_error_throw_nullish(MalVm *vm, MalValue object, MalValue key, bool write);
/** Throws for calling a value whose expression has no name. */
MAL_ERROR_TEXT void mal_error_throw_not_callable(MalVm *vm, MalValue value);
/** Throws for a callback argument that is missing or can't be called. */
MAL_ERROR_TEXT void mal_error_throw_callback(MalVm *vm, const MalValue *args, i32 arg_count, i32 index);
/** Throws for iterating a value whose expression has no name. */
MAL_ERROR_TEXT void mal_error_throw_not_iterable(MalVm *vm, MalValue value);
/** Throws for `key in target` with a primitive target. */
MAL_ERROR_TEXT void mal_error_throw_in(MalVm *vm, MalValue key, MalValue target);
/** Throws for `instanceof` a function with this `prototype`. */
MAL_ERROR_TEXT void mal_error_throw_instance_prototype(MalVm *vm, MalValue prototype);
