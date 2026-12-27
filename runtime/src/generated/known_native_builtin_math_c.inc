#include "vm.h"
MalValue mal_known_native_mal_builtin_math_sqrt(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_sqrt(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_math_floor(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_floor(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_math_ceil(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_ceil(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_math_trunc(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_trunc(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_math_round(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_round(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_math_abs(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_abs(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_math_sign(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_sign(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_math_imul(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_imul(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_math_max(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_max(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_math_min(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_math_min(vm, receiver, args, count, target, callee);
}
