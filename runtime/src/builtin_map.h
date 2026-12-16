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

// Known entries require a genuine Map receiver and the captured builtin identity.
MalValue mal_builtin_map_get_known(
    MalVm *vm,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
);

MalValue mal_builtin_map_set_known(
    MalVm *vm,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
);

MalValue mal_builtin_map_has_known(
    MalVm *vm,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
);

MalValue mal_builtin_map_delete_known(
    MalVm *vm,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
);

/** Dispatch an already loaded native method by its identity and the receiver's internal brand. */
MalCompletion mal_builtin_collection_call_get(
    MalVm *vm, MalValue callee, MalValue receiver, const MalValue *args, i32 count
);
MalCompletion mal_builtin_collection_call_set(
    MalVm *vm, MalValue callee, MalValue receiver, const MalValue *args, i32 count
);
MalCompletion mal_builtin_collection_call_add(
    MalVm *vm, MalValue callee, MalValue receiver, const MalValue *args, i32 count
);
MalCompletion mal_builtin_collection_call_has(
    MalVm *vm, MalValue callee, MalValue receiver, const MalValue *args, i32 count
);
MalCompletion mal_builtin_collection_call_delete(
    MalVm *vm, MalValue callee, MalValue receiver, const MalValue *args, i32 count
);

// Fixed-arity native entries require an exact Map receiver.
MalValue mal_builtin_map_get_key(MalVm *vm, MalValue this_value, MalValue key);
MalValue mal_builtin_map_set_key_value(MalVm *vm, MalValue this_value, MalValue key, MalValue value);
bool mal_builtin_map_has_key(MalVm *vm, MalValue this_value, MalValue key);
bool mal_builtin_map_delete_key(MalVm *vm, MalValue this_value, MalValue key);
// Weak entries require a genuine WeakMap receiver; keys are never coerced.
MalValue mal_builtin_weak_map_get_key(MalValue receiver, MalValue key);
// Throwing entries require the captured builtin's realm to be current.
MalValue mal_builtin_weak_map_set_key_value(MalVm *vm, MalValue receiver, MalValue key, MalValue value);
// Holdable entries additionally require an Object or unregistered Symbol key.
MalValue mal_builtin_weak_map_set_holdable_key_value(MalValue receiver, MalValue key, MalValue value);
bool mal_builtin_weak_map_has_key(MalValue receiver, MalValue key);
bool mal_builtin_weak_map_delete_key(MalValue receiver, MalValue key);

// Exact Map receivers, with numeric entry admission and validation owned by Map storage.
MalValue mal_builtin_map_get_entry(MalVm *vm, MalValue receiver, MalValue key, u32 *entry_out);
MalValue mal_builtin_map_set_entry(MalVm *vm, MalValue receiver, MalValue key, MalValue value, u32 entry);
