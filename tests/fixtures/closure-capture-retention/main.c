#include <stdio.h>

#include "gc.h"
#include "mal_poc.h"
#include "object.h"
#include "vm.h"
#include "vm_ops.h"

extern const MalRuntimeImage mal_runtime_image;

static MalHeapHeader *tracked[3];
static i32 finalized[3];

static usize no_workers(void) {
    return 0;
}

static void count_finalized(MalHeapHeader *cell) {
    for (usize i = 0; i < countof(tracked); i++) {
        if (tracked[i] == cell) finalized[i]++;
    }
}

static MalValue tracked_object(MalVm *vm, usize index) {
    MalObject *object = mal_object_new(&vm->heap, nullptr);
    tracked[index] = &object->header;
    finalized[index] = 0;
    return mal_value_from_object(object);
}

static int check_retention(MalVm *vm) {
    MalValue root = MAL_VALUE_UNDEFINED;
    MalRootSpan span;
    mal_gc_root(&span, &root, 1);
    MalEnv *captures = mal_poc_captures_new(vm, 1);
    const MalFrameDescriptor descriptor = { .function_index = 0, .slot_count = 0 };
    MalRootFrame frame = { .prev = vm->root_frame_head, .desc = &descriptor, .env = captures };
    vm->root_frame_head = &frame;
    mal_poc_captures_store(vm, captures, 0, tracked_object(vm, 0));
    root = mal_vm_op_create_function(vm, 0, captures);
    vm->root_frame_head = frame.prev;
    mal_gc_collect(vm);
    if (finalized[0] != 0) return 1;

    vm->root_frame_head = &frame;
    root = MAL_VALUE_UNDEFINED;
    mal_gc_collect(vm);
    if (finalized[0] != 0) return 2;

    vm->root_frame_head = frame.prev;
    mal_gc_collect(vm);
    if (finalized[0] != 1) return 3;
    mal_gc_unroot(&span);
    return 0;
}

static bool open_cycle_after_promoting(MalVm *vm, MalEnv *captures) {
    MalValue root = mal_value_from_heap(&captures->header);
    MalRootSpan span;
    mal_gc_root(&span, &root, 1);
    vm->heap.next_gc_at = 1;
    mal_gc_poll = true;
    mal_gc_safepoint(vm);
    bool finished = mal_gc_finish_pending_cycle(vm);
    mal_gc_unroot(&span);
    for (i32 attempt = 0; finished && attempt < 16 && !mal_gc_marking_active; attempt++) {
        vm->heap.next_gc_at = 1;
        mal_gc_poll = true;
        mal_gc_safepoint(vm);
    }
    return finished && mal_gc_marking_active;
}

static int check_capture_store_barriers(MalVm *vm) {
    MalEnv *ballast = mal_env_new_detached(vm, 9000, MAL_VALUE_UNDEFINED);
    MalValue roots[] = { mal_value_from_heap(&ballast->header), MAL_VALUE_UNDEFINED };
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    for (i32 i = 0; i < ballast->slot_count; i++) {
        ballast->slots[i] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    }

    MalEnv *captures = mal_poc_captures_new(vm, 1);
    mal_poc_captures_store(vm, captures, 0, tracked_object(vm, 0));
    tracked_object(vm, 2);
    if (!open_cycle_after_promoting(vm, captures)) return 4;
    if (!mal_heap_mark_is_old(captures->header.mark)) return 8;
    roots[1] = mal_value_from_heap(&captures->header);
    mal_poc_captures_store(vm, captures, 0, mal_value_from_i32(42));
    if (!mal_gc_finish_pending_cycle(vm) || finalized[0] != 0) return 5;

    mal_poc_captures_store(vm, captures, 0, tracked_object(vm, 1));
    tracked_object(vm, 2);
    u8 major_color = vm->heap.mark_color;
    vm->heap.next_gc_at = 1;
    mal_gc_poll = true;
    mal_gc_safepoint(vm);
    if (mal_gc_cycle_active(vm) || vm->heap.mark_color != major_color ||
            finalized[1] != 0 || finalized[2] != 1) return 6;

    mal_poc_captures_store(vm, captures, 0, MAL_VALUE_NULL);
    mal_gc_collect(vm);
    if (finalized[0] != 1 || finalized[1] != 1) return 7;
    mal_gc_unroot(&span);
    return 0;
}

int main(void) {
    mal_gc_test_precise_stack_roots = true;
    mal_gc_test_worker_limit_hook = no_workers;
    mal_gc_register_finalizer(MAL_HEAP_OBJECT, count_finalized);

    MalVm *vm = mal_vm_allocate(&mal_runtime_image, sizeof *vm);
    mal_vm_init(vm, &mal_runtime_image);
    int result = check_retention(vm);
    if (result == 0) {
        mal_vm_free(vm);
        mal_vm_release(vm, &mal_runtime_image);
        vm = mal_vm_allocate(&mal_runtime_image, sizeof *vm);
        mal_vm_init(vm, &mal_runtime_image);
        result = check_capture_store_barriers(vm);
    }
    mal_gc_register_finalizer(MAL_HEAP_OBJECT, nullptr);
    mal_gc_test_worker_limit_hook = nullptr;
    if (result != 0) {
        fprintf(stderr, "closure-capture-retention failed at %d\n", result);
        return result;
    }
    mal_vm_free(vm);
    mal_vm_release(vm, &mal_runtime_image);
    puts("closure-capture-retention PASS");
    return 0;
}
