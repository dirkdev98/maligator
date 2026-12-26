#include "builtin_members.h"

#include "intrinsics.h"

void mal_builtin_member_define(MalVm *vm, MalObject *object, const MalBuiltinMember *member) {
    if (member->install != nullptr) member->install(vm, object);
    else if (member->direct != nullptr)
        mal_intrinsic_define_direct_method(
            vm, object, member->key, member->length, member->callback, member->direct);
    else mal_intrinsic_define_method_n(vm, object, member->key, member->length, member->callback);
}

void mal_builtin_members_define(MalVm *vm, MalObject *object, MalBuiltinMemberGroup group) {
    const MalBuiltinMemberList *const *lists = vm->runtime_image->builtin_member_lists;
    if (lists == nullptr) return;
    const MalBuiltinMemberList *list = lists[group];
    if (list == nullptr) return;
    if (list->install_all != nullptr) {
        list->install_all(vm, object);
        return;
    }
    for (i32 i = 0; i < list->count; i++) {
        mal_builtin_member_define(vm, object, list->members[i]);
    }
}
