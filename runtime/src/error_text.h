#pragma once

#include "text_buffer.h"
#include "vm.h"

/*
 * The words of V8's errors. Everything here only looks at values: it calls no
 * getter, trap or conversion of the program, whose effects an error may not add. Every
 * program has this code and only a failing one runs it, so it's compiled for size.
 */
#define MAL_ERROR_TEXT __attribute__((cold, noinline, minsize))

/** Appends a value as V8 prints one, but a function's source isn't at hand and an object goes by its constructor alone. */
MAL_ERROR_TEXT void mal_error_append_printed(MalVm *vm, MalTextBuffer *text, MalValue value);
/** Appends the name of an object's constructor, or `Object` when only code of the program could tell. */
MAL_ERROR_TEXT void mal_error_append_constructor(MalVm *vm, MalTextBuffer *text, MalValue object);
/** Appends what V8 calls a value whose expression it can't name: its type, and its value when that is short. */
MAL_ERROR_TEXT void mal_error_append_unnamed(MalVm *vm, MalTextBuffer *text, MalValue value);
/** Throws the text as a TypeError and disposes of it. */
MAL_ERROR_TEXT void mal_error_throw_type(MalVm *vm, MalTextBuffer *text);

/**
 * Throws an error with these words, in which `%1` and `%2` print the values, `%u` is what
 * V8 calls the first when it can't name it and `%t` is the type of the second, with an
 * article in `%a`.
 */
MAL_ERROR_TEXT void mal_error_throw_words(
    MalVm *vm, MalIntrinsic prototype, const char *words, MalValue first, MalValue second);
/** mal_error_throw_words for a TypeError. */
MAL_ERROR_TEXT void mal_error_throw_type_words(MalVm *vm, const char *words, MalValue first, MalValue second);

typedef enum MalRefusal : u8 { MAL_REFUSED_SET, MAL_REFUSED_DELETE, MAL_REFUSED_DEFINE } MalRefusal;

/**
 * Throws for a change of a property that `object` refused, unless the attempt itself
 * threw. The reason is found again from the state after the attempt, so the paths that
 * change properties only have to report a refusal.
 */
MAL_ERROR_TEXT void mal_error_throw_refused(MalVm *vm, MalValue object, MalKey key, MalRefusal refused);
/** Throws for reading, or with `write` for setting, `key` of null or undefined. The key is not converted. */
MAL_ERROR_TEXT void mal_error_throw_nullish(MalVm *vm, MalValue object, MalValue key, bool write);
/** Throws for calling a value whose expression has no name. */
MAL_ERROR_TEXT void mal_error_throw_not_callable(MalVm *vm, MalValue value);
/** Throws for constructing a value whose expression has no name. */
MAL_ERROR_TEXT void mal_error_throw_not_constructor(MalVm *vm, MalValue value);
/** Throws for `Function.prototype.call`, or `method`, on a value that can't be called. */
MAL_ERROR_TEXT void mal_error_throw_uncallable_receiver(MalVm *vm, const char *method, MalValue receiver);
/** Throws for a callback argument that is missing or can't be called. */
MAL_ERROR_TEXT void mal_error_throw_callback(MalVm *vm, const MalValue *args, i32 arg_count, i32 index);
/** Throws for a comparator that can't be called. */
MAL_ERROR_TEXT void mal_error_throw_comparator(MalVm *vm, MalValue comparator);
/** Throws for iterating a value whose expression has no name. */
MAL_ERROR_TEXT void mal_error_throw_not_iterable(MalVm *vm, MalValue value);
/** Throws for a step or a close of an iterator that gave a primitive. */
MAL_ERROR_TEXT void mal_error_throw_iterator_result(MalVm *vm, MalValue result);
/** Throws for `key in target` with a primitive target. */
MAL_ERROR_TEXT void mal_error_throw_in(MalVm *vm, MalValue key, MalValue target);
/** Throws for `instanceof` a function with this `prototype`. */
MAL_ERROR_TEXT void mal_error_throw_instance_prototype(MalVm *vm, MalValue prototype);
