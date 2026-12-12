#pragma once

#include "./defaults.h"
#include "intrinsics.h"
#include "builtin_array.h"
#include "vm.h"

/**
 * Install %TypedArray% / %TypedArray%.prototype and the concrete
 * TypedArray constructors and prototypes.
 */
void mal_builtin_typed_array_install(MalVm *vm);

bool mal_builtin_typed_array_has_view_getters(MalVm *vm, const MalObject *prototype);
bool mal_builtin_typed_array_is_length_getter(MalValue getter);
bool mal_builtin_typed_array_is_byte_length_getter(MalValue getter);

MalValue mal_builtin_typed_array_sort(MalVm *vm, MalValue receiver,
    const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee);
MalValue mal_builtin_typed_array_to_sorted(MalVm *vm, MalValue receiver,
    const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee);

MalNativeFunctionCallback mal_builtin_typed_array_iteration_callback(MalBuiltinArrayIterationOp operation);
