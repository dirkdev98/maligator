#include "builtin_members.h"

#include "intrinsics.h"
#include "regexp_engine.h"

void mal_builtin_member_define(MalVm *vm, MalObject *object, const MalBuiltinMember *member) {
    if (member->install != nullptr) member->install(vm, object);
    else if (member->direct != nullptr)
        mal_intrinsic_define_direct_method(
            vm, object, member->key, member->length, member->callback, member->direct);
    else mal_intrinsic_define_method_n(vm, object, member->key, member->length, member->callback);
}

void mal_builtin_members_define(MalVm *vm, MalObject *object, MalBuiltinMemberGroup group) {
    const MalBuiltinMemberList *const *lists = vm->runtime_image->builtin_member_lists;
    const MalBuiltinMemberList *list = lists == nullptr ? nullptr : lists[group];
    if (list == nullptr) {
        // A static embedder can link the engine directly, without a pack installer table.
        const MalRegExpEngine *engine = atomic_load_explicit(&mal_regexp_engine, memory_order_relaxed);
        if (engine != nullptr) list = engine->member_list(group);
    }
    if (list == nullptr) return;
    MalTable *table = mal_object_overflow(object);
    if (list->count > 1 && table != nullptr && mal_object_shape(object) == mal_shape_dictionary_empty()) {
        (void) mal_table_reserve(table, mal_table_size(table) + (usize) list->count);
    }
    if (list->install_all != nullptr) {
        list->install_all(vm, object);
        return;
    }
    for (i32 i = 0; i < list->count; i++) {
        mal_builtin_member_define(vm, object, list->members[i]);
    }
}
