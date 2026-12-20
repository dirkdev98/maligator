#include "web_surface.h"

#include <string.h>

#include "gc.h"
#include "intrinsics.h"
#include "object.h"
#include "object_ops.h"
#include "vm_ops.h"

static_assert(MAL_INTRINSIC_WEB_GROUP_URL_PATTERN - MAL_INTRINSIC_WEB_GROUP_EVENTS + 1 == MAL_WEB_GROUP_COUNT,
    "one intrinsic slot per web group");

MalObject *mal_web_group_ensure(MalVm *vm, MalWebGroup group, MalWebGroupBuild build) {
    MalValue *slot = &vm->intrinsics[MAL_INTRINSIC_WEB_GROUP_EVENTS + group];
    if (mal_value_is_object(*slot)) return mal_value_to_object(*slot);
    MalObject *exports = mal_intrinsic_new_object(vm);
    // The intrinsic slot roots the exports while the group allocates its classes.
    *slot = mal_value_from_object(exports);
    if (!build(vm, exports) || vm->completion.kind == MAL_COMPLETION_THROW) {
        *slot = mal_value_new_undefined();
        return nullptr;
    }
    return exports;
}

static const struct {
    const char *row;
    const char *name;
} web_globals[] = {
#define MAL_WEB_GLOBAL_ENTRY(row, name) {#row, #name},
    MAL_WEB_GLOBALS(MAL_WEB_GLOBAL_ENTRY)
#undef MAL_WEB_GLOBAL_ENTRY
};

void mal_web_group_publish(MalVm *vm, MalWebGroup group, MalWebGroupBuild build, const char *row) {
    if ((vm->web_groups_published & (1u << group)) != 0) return;
    MalObject *exports = mal_web_group_ensure(vm, group, build);
    if (exports == nullptr) return;
    vm->web_groups_published |= (u16) (1u << group);
    MalObject *global = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]);
    for (usize index = 0; index < countof(web_globals); index++) {
        if (strcmp(web_globals[index].row, row) != 0) continue;
        MalKey key = mal_intrinsic_string_key(vm, (const byte *) web_globals[index].name);
        bool present = false;
        MalPropertyDesc desc;
        // Native methods materialize lazily, so read through [[GetOwnProperty]].
        if (!mal_vm_get_own_property(vm, mal_value_from_object(exports), key, &present, &desc)) return;
        if (present) (void) mal_object_define_own(global, key, &desc);
    }
}

MalValue mal_web_group_export(MalVm *vm, const MalObject *exports, const char *name) {
    bool present = false;
    MalPropertyDesc desc;
    if (!mal_vm_get_own_property(vm, mal_value_from_object((MalObject *) exports),
            mal_intrinsic_string_key(vm, (const byte *) name), &present, &desc))
        return mal_value_new_undefined();
    return present && (desc.flags & MAL_PROPERTY_ACCESSOR) == 0 ? desc.value : mal_value_new_undefined();
}
