#include "vm.h"

#include "intrinsics.h"
#include "gc.h"
#include "value_ops.h"
#include "vm_ops.h"

extern const MalRuntimeImage mal_runtime_image;

static bool result_has_marker(
    MalVm *vm, MalCompletion completion, const char *name, MalValue expected
) {
    if (completion.kind != MAL_COMPLETION_NORMAL ||
            !mal_value_is_object(completion.value)) return false;
    MalRootSpan result_root;
    mal_gc_root(&result_root, &completion.value, 1);
    MalKey key = mal_key_from_value(mal_value_from_string(mal_intrinsic_ascii(vm, name)));
    MalValue marker;
    bool matches = mal_vm_get_property(vm, completion.value, key, &marker) &&
        mal_ops_same_value(marker, expected);
    mal_gc_unroot(&result_root);
    return matches;
}

static bool global_function(MalVm *vm, const char *name, MalValue *function) {
    MalKey key = mal_key_from_value(mal_value_from_string(mal_intrinsic_ascii(vm, name)));
    return mal_vm_get_property(vm, vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS], key, function) &&
        mal_value_is_function_object(*function);
}

int main(void) {
    MalVm *vm = mal_vm_allocate(&mal_runtime_image, sizeof *vm);
    mal_vm_init(vm, &mal_runtime_image);
    MalCallable *entry = mal_vm_create_callable(vm, 0);
    mal_vm_run(vm, entry);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return 1;

    MalValue callees[] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan callee_roots;
    mal_gc_root(&callee_roots, callees, 2);
    if (!global_function(vm, "directKnownConstructTarget", &callees[0]) ||
            !global_function(vm, "directKnownConstructFallback", &callees[1])) return 2;
    i32 probe = mal_function_object_function_index(mal_value_to_function_object(callees[0]));

    // Exercise the helper directly so the same checks cover native and portable programs.
    if (!result_has_marker(vm, mal_vm_construct_direct(vm, probe, callees[0], nullptr, 0),
            "probe", mal_value_from_i32(277))) {
        return 3;
    }

    // A wrong expected index must guard-miss into unchanged generic construction.
    if (!result_has_marker(vm, mal_vm_construct_direct(vm, probe, callees[1], nullptr, 0),
            "fallback", MAL_VALUE_TRUE)) {
        return 4;
    }

    mal_gc_unroot(&callee_roots);
    mal_gc_collect(vm);
    mal_vm_free_callable(entry);
    mal_vm_free(vm);
    mal_vm_release(vm, &mal_runtime_image);
    return 0;
}
