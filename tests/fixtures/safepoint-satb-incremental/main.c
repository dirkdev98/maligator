#include <sched.h>
#include <stdio.h>
#include <time.h>

#include "builtin_weak_ref.h"
#include "gc.h"
#include "intrinsics.h"
#include "object.h"
#include "value.h"
#include "value_ops.h"
#include "vm.h"

extern const MalRuntimeImage mal_runtime_image;

static MalValue global_property(MalVm *vm, const byte *name) {
    MalObject *global = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]);
    MalPropertyLookup lookup = mal_object_get_own(
        global, mal_intrinsic_string_key(vm, name));
    return lookup.present ? lookup.desc.value : mal_value_new_undefined();
}

int main(void) {
    MalVm *vm = mal_vm_allocate(&mal_runtime_image, sizeof *vm);
    mal_vm_init(vm, &mal_runtime_image);
    MalCallable *callable = mal_vm_create_callable(vm, 0);
    mal_vm_run(vm, callable);
    mal_vm_free_callable(callable);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return 1;

    MalValue release = global_property(vm, "__satbRelease");
    MalValue resume = global_property(vm, "__satbResume");
    MalValue weak_value = global_property(vm, "__satbWeak");
    if (!mal_value_is_function_object(release) || !mal_value_is_function_object(resume) ||
        !mal_value_is_weak_ref_object(weak_value)) return 2;
    MalWeakRefObject *weak = mal_value_to_weak_ref_object(weak_value);
    mal_gc_collect(vm);
    mal_vm_call_value(vm, release, MAL_VALUE_UNDEFINED, nullptr, 0);
    if (mal_value_is_undefined(weak->target)) return 3;

    mal_vm_clear_kept_objects(vm);
    vm->heap.next_gc_at = 1;
    mal_gc_poll = true;
    mal_gc_safepoint(vm);
    if (!mal_gc_marking_active) return 4;

    MalCompletion resumed = mal_vm_call_value(vm, resume, MAL_VALUE_UNDEFINED, nullptr, 0);
    if (!mal_gc_marking_active) return 8;
    if (resumed.kind != MAL_COMPLETION_NORMAL ||
        mal_ops_number_as_f64(resumed.value) != 17) return 5;

    // GC helpers trace objects concurrently, and a mutator that no longer allocates
    // does not assist, so wait for them rather than for a fixed number of safepoints.
    time_t deadline = time(nullptr) + 30;
    while ((mal_gc_marking_active || vm->heap.sweeping) && time(nullptr) < deadline) {
        mal_gc_safepoint(vm);
        sched_yield();
    }
    if (mal_gc_marking_active || vm->heap.sweeping) return 6;
    if (!mal_value_is_undefined(weak->target)) return 7;

    mal_vm_free(vm);
    mal_vm_release(vm, &mal_runtime_image);
    puts("safepoint-satb-incremental PASS");
    return 0;
}
