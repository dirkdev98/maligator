#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

#include "gc.h"
#include "object.h"
#include "vm.h"
#include "weak_collection.h"

extern const MalRuntimeImage mal_runtime_image;

#define GRAPH_WIDTH 512

static usize forced_workers;
static MalObject *tracked[4];
static u32 finalized[4];
static atomic_uint old_object_reads;
static atomic_uint young_object_reads;

static usize worker_limit(void) {
    return forced_workers;
}

static void count_object_read(MalHeapHeader *cell) {
    if (mal_heap_mark_is_old(mal_heap_mark_load(cell))) {
        atomic_fetch_add_explicit(&old_object_reads, 1, memory_order_relaxed);
    } else {
        atomic_fetch_add_explicit(&young_object_reads, 1, memory_order_relaxed);
    }
}

static void count_finalized(MalHeapHeader *cell) {
    for (usize i = 0; i < countof(tracked); i++) {
        if (cell == (MalHeapHeader *) tracked[i]) finalized[i]++;
    }
}

#define CHECK(condition) \
    do { \
        if (!(condition)) { \
            fprintf(stderr, "gc-young-snapshot:%d failed: %s\n", __LINE__, #condition); \
            return 1; \
        } \
    } while (0)

static MalEnv *env_holding(MalVm *vm, MalObject *object) {
    MalEnv *env = mal_env_new(vm, nullptr, 0, 1);
    env->slots[0] = mal_value_from_object(object);
    return env;
}

static void begin_cycle(MalVm *vm) {
    vm->heap.next_gc_at = 1;
    mal_gc_poll = true;
    mal_gc_safepoint(vm);
}

// Allocates past the cycle's next minor without reaching its backstop.
static void allocate_nursery(MalVm *vm) {
    usize grow = vm->heap.live_bytes * 2;
    if (grow < (usize) 4 * 1024 * 1024) grow = (usize) 4 * 1024 * 1024;
    usize allocated = vm->heap.bytes_allocated;
    while (vm->heap.bytes_allocated - allocated < grow + grow / 4) {
        (void) mal_object_new(&vm->heap, nullptr);
    }
}

int main(int argc, char **argv) {
    forced_workers = argc > 1 ? (usize) strtoul(argv[1], nullptr, 10) : 0;
    mal_gc_test_worker_limit_hook = worker_limit;
    // Every retained value has a root span or a heap owner; stale C locals are not roots.
    mal_gc_test_precise_stack_roots = true;
    MalVm *vm = mal_vm_allocate(&mal_runtime_image, sizeof *vm);
    mal_vm_init(vm, &mal_runtime_image);
    mal_gc_register_finalizer(MAL_HEAP_OBJECT, count_finalized);
    mal_gc_test_trace_object_hook = count_object_read;

    // Old envs holding old objects, then young envs holding young objects. Helpers
    // reach both through the envs.
    MalValue roots[2 * GRAPH_WIDTH + 3];
    for (usize i = 0; i < GRAPH_WIDTH; i++) {
        roots[i] = mal_value_from_heap(&env_holding(vm, mal_object_new(&vm->heap, nullptr))->header);
    }
    for (usize i = GRAPH_WIDTH; i < countof(roots); i++) roots[i] = MAL_VALUE_UNDEFINED;
    MalEnv *holder = mal_env_new(vm, nullptr, 0, 1);
    roots[2 * GRAPH_WIDTH] = mal_value_from_heap(&holder->header);
    // An old env that only a weak-map entry with a live key retains.
    MalWeakMapObject *map = mal_weak_map_object_new(&vm->heap, nullptr);
    roots[2 * GRAPH_WIDTH + 1] = mal_value_from_object(&map->object);
    MalValue key = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    roots[2 * GRAPH_WIDTH + 2] = key;
    MalEnv *entry = mal_env_new(vm, nullptr, 0, 1);
    mal_weak_map_object_set(map, key, mal_value_from_heap(&entry->header));
    MalRootSpan span;
    mal_gc_root(&span, roots, (i32) countof(roots));
    mal_gc_collect(vm);
    for (usize i = GRAPH_WIDTH; i < 2 * GRAPH_WIDTH; i++) {
        roots[i] = mal_value_from_heap(&env_holding(vm, mal_object_new(&vm->heap, nullptr))->header);
    }

    // A cycle that marks young objects with old ones reads them only while the mutator
    // is parked: only old objects have layout brackets and retired storage.
    begin_cycle(vm);
    CHECK(mal_gc_marking_active);
    time_t deadline = time(nullptr) + 10;
    while (mal_gc_cycle_active(vm)) {
        CHECK(time(nullptr) < deadline);
        (void) mal_object_new(&vm->heap, nullptr);
        mal_gc_safepoint(vm);
    }
    CHECK(atomic_load(&young_object_reads) == 0);
    if (forced_workers != 0 && vm->heap.concurrent_objects) {
        CHECK(atomic_load(&old_object_reads) > 0);
    }

    // Young cells reachable when the next cycle begins, then only from its worklists:
    // the major queued the young envs at its root scan, and the snapshot barrier
    // recorded the object the holder dropped.
    MalEnv *young_env = mal_env_new(vm, nullptr, 0, 1);
    tracked[0] = mal_object_new(&vm->heap, nullptr);
    young_env->slots[0] = mal_value_from_object(tracked[0]);
    roots[GRAPH_WIDTH] = mal_value_from_heap(&young_env->header);
    tracked[1] = mal_object_new(&vm->heap, nullptr);
    holder->slots[0] = mal_value_from_object(tracked[1]);
    mal_gc_card(&holder->header, holder->slots[0]);
    begin_cycle(vm);
    CHECK(mal_gc_marking_active);
    roots[GRAPH_WIDTH] = MAL_VALUE_UNDEFINED;
    mal_gc_write_barrier(holder->slots[0]);
    holder->slots[0] = MAL_VALUE_UNDEFINED;
    tracked[2] = mal_object_new(&vm->heap, nullptr);

    allocate_nursery(vm);
    mal_gc_safepoint(vm);
    // The marking minor reclaimed garbage born during the cycle but kept the snapshot's.
    CHECK(finalized[2] == 1);
    CHECK(finalized[0] == 0 && finalized[1] == 0);
    (void) mal_gc_finish_pending_cycle(vm);
    CHECK(finalized[0] == 0 && finalized[1] == 0);
    mal_gc_collect(vm);
    CHECK(finalized[0] == 1 && finalized[1] == 1);

    // The cycle's last minor skips remembered owners the major left unmarked, so it
    // must see the marks the weak map's live entries add.
    tracked[3] = mal_object_new(&vm->heap, nullptr);
    entry->slots[0] = mal_value_from_object(tracked[3]);
    mal_gc_card(&entry->header, entry->slots[0]);
    begin_cycle(vm);
    CHECK(mal_gc_marking_active);
    (void) mal_gc_finish_pending_cycle(vm);
    CHECK(finalized[3] == 0);
    CHECK(mal_weak_map_object_get(map, key) == mal_value_from_heap(&entry->header));

    mal_gc_unroot(&span);
    mal_gc_test_trace_object_hook = nullptr;
    mal_gc_register_finalizer(MAL_HEAP_OBJECT, nullptr);
    mal_vm_free(vm);
    mal_vm_release(vm, &mal_runtime_image);
    mal_gc_test_worker_limit_hook = nullptr;
    puts("gc-young-snapshot PASS");
    return 0;
}
