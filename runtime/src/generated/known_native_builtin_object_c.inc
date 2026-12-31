#include "vm.h"
MalValue mal_known_native_mal_builtin_object_define_property(MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue target, MalValue callee) {
    return mal_builtin_object_define_property(vm, receiver, args, count, target, callee);
}
