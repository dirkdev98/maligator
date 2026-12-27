#pragma once

#include "./defaults.h"
#include "vm.h"

/**
 * Install the Map and WeakMap constructors and prototypes. Requires the
 * well-known symbols and iterator prototypes.
 */
void mal_builtin_map_install(MalVm *vm);

bool mal_builtin_map_iterator_count(MalVm *vm, MalValue receiver, MalValue method, MalValue *out);

MalValue mal_builtin_map_prototype_for_each(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count,
    MalValue new_target, MalValue callee
);

// Fixed-arity native entries require an exact Map receiver.
MalValue mal_builtin_map_get_key(MalVm *vm, MalValue this_value, MalValue key);
MalValue mal_builtin_map_set_key_value(MalVm *vm, MalValue this_value, MalValue key, MalValue value);
// Throwing entries require the captured builtin's realm to be current.
MalValue mal_builtin_weak_map_set_key_value(MalVm *vm, MalValue receiver, MalValue key, MalValue value);
// Holdable entries additionally require an Object or unregistered Symbol key.
MalValue mal_builtin_weak_map_set_holdable_key_value(MalValue receiver, MalValue key, MalValue value);
