#include "vm.h"
MalValue mal_known_native_mal_builtin_number_is_finite(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_number_is_finite(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_number_is_integer(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_number_is_integer(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_number_is_nan(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_number_is_nan(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_number_is_safe_integer(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_number_is_safe_integer(vm, receiver, args, count, target, callee);
}
