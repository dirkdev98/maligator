#pragma once

#include "value.h"

typedef struct MalVm MalVm;

/**
 * Install %GeneratorPrototype% (next, @@toStringTag "Generator") inheriting
 * %IteratorPrototype% (which supplies @@iterator -> this). Requires the
 * well-known symbols and the iterator prototype to be installed first.
 */
void mal_builtin_generator_install(MalVm *vm);

/**
 * Returns 1 after an intrinsic next or return, 0 for generic fallback, and -1 on exception. After 1,
 * `value_out` holds the yielded value or, once `done_out` is set, the completion's value. 2 means
 * the step produced a sync yield*'s inner result object in `value_out`, whose `done`
 * and `value` the caller still reads as for any iterator result.
 */
int mal_generator_try_iterator_resume(
    MalVm *vm, MalValue iterator, MalValue method, MalValue sent, bool closing,
    MalValue *value_out, bool *done_out);

struct MalGeneratorObject;

/* Collect the result of a generator that the native iterator step already resumed. */
int mal_generator_finish_iterator_resume(
    MalVm *vm, struct MalGeneratorObject *generator, MalValue *value_out, bool *done_out);
