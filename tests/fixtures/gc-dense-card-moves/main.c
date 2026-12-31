#include <stdio.h>

#include "array_object.h"
#include "gc.h"
#include "object.h"
#include "vm.h"

extern const MalRuntimeImage mal_runtime_image;

static MalObject *targets[10];
static u32 finalized[10];

static void count_finalized(MalHeapHeader *cell) {
    for (usize i = 0; i < countof(targets); i++) {
        if ((void *) cell == (void *) targets[i]) finalized[i]++;
    }
}

int main(void) {
    // Every value here is rooted explicitly; stale C locals must not retain cells.
    mal_gc_test_precise_stack_roots = true;
    MalVm *vm = mal_vm_allocate(&mal_runtime_image, sizeof *vm);
    mal_vm_init(vm, &mal_runtime_image);
    mal_gc_register_finalizer(MAL_HEAP_OBJECT, count_finalized);
    MalArrayObject *arrays[8];
    MalValue roots[8];
    for (usize i = 0; i < countof(arrays); i++) {
        arrays[i] = mal_array_object_new(&vm->heap, nullptr);
        roots[i] = mal_value_from_array_object(arrays[i]);
        for (u32 index = 0; index < 4; index++) {
            if (!mal_array_object_fresh_dense_append(
                arrays[i], mal_value_from_i32((i32) index))) return 1;
        }
    }
    // An array that already holds an object takes another way to its card than one of Numbers.
    for (usize i = 5; i < countof(arrays); i++) {
        if (!mal_array_object_fresh_dense_append(
            arrays[i], mal_value_from_object(mal_object_new(&vm->heap, nullptr)))) return 1;
    }
    MalRootSpan span;
    mal_gc_root(&span, roots, (i32) countof(roots));
    mal_gc_collect(vm);
    for (usize i = 0; i < countof(arrays); i++) {
        if (!mal_heap_mark_is_old(arrays[i]->object.header.mark)) return 2;
    }
    if (arrays[2]->object.header.dirty || arrays[3]->object.header.dirty ||
        arrays[5]->object.header.dirty || arrays[6]->object.header.dirty) return 2;
    // A minor that traces the array through its card moves its scan frontier to the end,
    // so the next young append records a range starting there.
    if (!mal_array_object_fresh_dense_append(
        arrays[4], mal_value_from_object(mal_object_new(&vm->heap, nullptr))) ||
        !mal_array_object_fresh_dense_append(
        arrays[7], mal_value_from_object(mal_object_new(&vm->heap, nullptr)))) return 2;
    vm->heap.next_gc_at = 1;
    mal_gc_poll = true;
    mal_gc_safepoint(vm);
    if (arrays[4]->minor_scan_start != arrays[4]->dense_count ||
        arrays[7]->minor_scan_start != arrays[7]->dense_count) return 2;
    for (usize i = 0; i < countof(targets); i++) {
        targets[i] = mal_object_new(&vm->heap, nullptr);
    }

    mal_array_object_dense_fill(arrays[0], 1, 2, mal_value_from_object(targets[0]));
    mal_array_object_dense_shift(arrays[0]);
    mal_array_object_dense_fill(arrays[1], 1, 2, mal_value_from_object(targets[1]));
    mal_array_object_dense_copy_within(arrays[1], 0, 1, 2);
    MalValue unshifted[] = {
        mal_value_from_i32(99),
        mal_value_from_object(targets[2]),
        mal_value_from_object(targets[3]),
    };
    if (!mal_array_object_dense_unshift_many(arrays[2], unshifted, countof(unshifted))) return 3;
    MalValue spliced[] = {
        mal_value_from_i32(99),
        mal_value_from_object(targets[4]),
        mal_value_from_object(targets[5]),
    };
    if (!mal_array_object_dense_splice(arrays[3], 1, 1, spliced, countof(spliced)) ||
        !mal_array_object_dense_splice(arrays[3], 5, 1, nullptr, 0)) return 4;
    if (!mal_array_object_fresh_dense_append(arrays[4], mal_value_from_object(targets[6]))) return 4;
    mal_array_object_dense_reverse(arrays[4]);
    MalValue unshifted_object = mal_value_from_object(targets[7]);
    MalValue spliced_object = mal_value_from_object(targets[8]);
    if (!mal_array_object_dense_unshift_many(arrays[5], &unshifted_object, 1) ||
        !mal_array_object_dense_splice(arrays[6], 1, 1, &spliced_object, 1)) return 4;
    // The splice has no inserted reference to lower the card's frontier for
    // the young tail element that moves to index 4.
    if (!mal_array_object_fresh_dense_append(arrays[7], mal_value_from_object(targets[9])) ||
        !mal_array_object_dense_splice(arrays[7], 1, 2, nullptr, 0)) return 4;
    MalArrayObject *owners[] = {
        arrays[0], arrays[1], arrays[2], arrays[2], arrays[3], arrays[3], arrays[4], arrays[5],
        arrays[6], arrays[7],
    };
    const u32 positions[] = {0, 0, 1, 2, 2, 3, 0, 0, 1, 4};
    for (usize i = 0; i < countof(targets); i++) {
        if (owners[i]->elements[positions[i]] != mal_value_from_object(targets[i])) return 5;
    }

    vm->heap.next_gc_at = 1;
    mal_gc_poll = true;
    mal_gc_safepoint(vm);
    for (usize i = 0; i < countof(targets); i++) {
        if (finalized[i] != 0 ||
            owners[i]->elements[positions[i]] != mal_value_from_object(targets[i])) return 6;
    }

    mal_gc_unroot(&span);
    mal_gc_collect(vm);
    for (usize i = 0; i < countof(targets); i++) {
        if (finalized[i] != 1) return 7;
    }
    mal_gc_register_finalizer(MAL_HEAP_OBJECT, nullptr);
    mal_vm_free(vm);
    mal_vm_release(vm, &mal_runtime_image);
    puts("gc-dense-card-moves PASS");
    return 0;
}
