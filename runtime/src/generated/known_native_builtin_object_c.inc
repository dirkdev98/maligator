#include "vm.h"
MalValue mal_known_native_mal_builtin_object_define_property(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_object_define_property(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_object_define_property =
    mal_builtin_object_define_property;
MalValue mal_known_native_mal_builtin_object_prototype_has_own_property(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_object_prototype_has_own_property(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_object_prototype_has_own_property =
    mal_builtin_object_prototype_has_own_property;
MalValue mal_known_native_mal_builtin_object_get_prototype_of(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_object_get_prototype_of(vm, receiver, args, count, target, callee);
}
const MalNativeFunctionCallback mal_identity_mal_builtin_object_get_prototype_of =
    mal_builtin_object_get_prototype_of;
