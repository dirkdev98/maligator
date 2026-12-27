#pragma once

#include "./defaults.h"
#include "set_object.h"

typedef struct MalVm MalVm;

// Throwing entries require the captured builtin's realm to be current.
MalValue mal_builtin_weak_set_add_key(MalVm *vm, MalValue receiver, MalValue key);
// Holdable entries additionally require an Object or unregistered Symbol key.
MalValue mal_builtin_weak_set_add_holdable_key(MalValue receiver, MalValue key);

/**
 * Install the Set and WeakSet constructors and prototypes. Requires the
 * well-known symbols and iterator prototypes.
 */
void mal_builtin_set_install(MalVm *vm);

bool mal_builtin_set_dense_distinct_count(MalVm *vm, MalValue source, MalValue *out);

MalValue mal_builtin_set_prototype_for_each(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count,
    MalValue new_target, MalValue callee
);
