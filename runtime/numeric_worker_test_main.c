#include "vm.h"
#include "gc.h"
#include "intrinsics.h"
#include "vm_ops.h"
#include "ascii.h"
#include <stdio.h>

extern const MalRuntimeImage mal_runtime_image;

static bool saw_spin_poll;
static i32 spin_polls;

// By name, since a function compiled for numbers too has more than one row in the image, and
// the one that spins may be copied into its caller. Each polls once at its entry, so a third
// poll is one of the loop.
static bool spinning(MalVm *vm) {
    i32 index = mal_vm_innermost_compiled_function(vm);
    if (index < 0) return false;
    i32 name = vm->runtime_image->functions[index].name_string_index;
    if (name < 0) return false;
    const MalString *running = mal_vm_string_constant(vm, name);
    return (mal_string_equals_ascii(running, "numericWorkerSpin") ||
               mal_string_equals_ascii(running, "numericWorkerSpinCaller")) &&
        ++spin_polls > 2;
}

static void terminate_at_spin_poll(MalVm *vm) {
    if (spinning(vm)) {
        saw_spin_poll = true;
        mal_gc_preempt_hook = nullptr;
        mal_gc_request_termination(mal_gc_current_termination_target(), mal_gc_current_poll_target());
    } else {
        mal_gc_request_safepoint(mal_gc_current_poll_target());
    }
}

int main(void) {
    MalVm *vm = mal_vm_allocate(&mal_runtime_image, sizeof *vm);
    mal_vm_init(vm, &mal_runtime_image);
    MalCallable *entry = mal_vm_create_callable(vm, 0);
    mal_vm_run(vm, entry);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return 1;
    MalValue callback = MAL_VALUE_UNDEFINED;
    MalRootSpan root;
    mal_gc_root(&root, &callback, 1);
    MalKey key = mal_key_from_value(mal_value_from_string(
        mal_intrinsic_ascii(vm, "numericWorkerSpinCaller")));
    if (!mal_vm_get_property(vm, vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS], key, &callback))
        return 2;
    mal_gc_preempt_hook = terminate_at_spin_poll;
    mal_gc_request_safepoint(mal_gc_current_poll_target());
    MalCompletion completion = mal_vm_call_value(
        vm, callback, MAL_VALUE_UNDEFINED, nullptr, 0);
    if (!saw_spin_poll || completion.kind != MAL_COMPLETION_THROW)
        return 3;
    mal_gc_unroot(&root);
    mal_vm_free_callable(entry);
    mal_vm_free(vm);
    mal_vm_release(vm, &mal_runtime_image);
    puts("numeric-worker-termination PASS");
    return 0;
}
