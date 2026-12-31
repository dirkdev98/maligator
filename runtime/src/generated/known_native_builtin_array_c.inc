#include "vm.h"
MalValue mal_known_native_mal_builtin_array_is_array(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_array_is_array(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_array_is_array =
    mal_builtin_array_is_array;
MalValue mal_known_native_mal_builtin_array_push(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_array_push(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_array_push =
    mal_builtin_array_push;
MalValue mal_known_native_mal_builtin_array_pop(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_array_pop(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_array_pop =
    mal_builtin_array_pop;
MalValue mal_known_native_mal_builtin_array_includes(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_array_includes(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_array_index_of(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_array_index_of(vm, receiver, args, count, target, callee);
}
MalValue mal_known_native_mal_builtin_array_splice(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_array_splice(vm, receiver, args, count, target, callee);
}
