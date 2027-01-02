#include "./gc.h"
#include "./gc_cpu_linux.h"
#include "./gc_process.h"

#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <pthread.h>
#include <time.h>
#include "./executor.h"

#include "./array_buffer_object.h"
#include "./array_object.h"
#include "./layout.h"
#include "./arguments_object.h"
#include "./async_context.h"
#include "./async_function.h"
#include "./bound_function_object.h"
#include "./builtin_error.h"
#include "./builtin_eval.h"
#include "./builtin_async_generator.h"
#include "./builtin_data_view.h"
#include "./builtin_finalization_registry.h"
#include "./builtin_iterator_helpers.h"
#include "./builtin_promise.h"
#include "./builtin_weak_ref.h"
#include "./checked_size.h"
#include "./fiber.h"
#include "./function_object.h"
#include "./generator_object.h"
#include "./heap_string.h"
#include "./heap_symbol.h"
#include "./intl_object.h"
#include "./iterator_object.h"
#include "./map_object.h"
#include "./set_object.h"
#include "./weak_collection.h"
#include "./microtask.h"
#include "./module_namespace_object.h"
#include "./monotonic_clock.h"
#include "./object.h"
#include "./perf_stats.h"
#include "./profile.h"
#include "./primitive_wrapper_object.h"
#include "./promise_object.h"
#include "./property_store.h"
#include "./proxy_object.h"
#include "./regexp_object.h"
#include "./temporal_object.h"
#include "./shape.h"
#include "./typed_array_object.h"
#include "./vm.h"
#include "./vm_ops.h"
#include "builtin_temporal.h"
#include "language_components.h"

MAL_ISOLATE_LOCAL MalIsolateLocals mal_isolate = {
    .prototype_chain_epoch = 1,
    .array_elements_protector = true,
};

#if defined(__APPLE__)
_Atomic(MalIsolateLocals *) mal_sole_isolate = nullptr;
static pthread_mutex_t g_isolate_mutex = PTHREAD_MUTEX_INITIALIZER;
static bool g_isolate_thread_unjoined;
static u32 g_isolate_threads_running;
static bool g_isolate_root_seen;
static MAL_ISOLATE_LOCAL bool g_isolate_counted_thread;
static MAL_ISOLATE_LOCAL bool g_isolate_root_registered;

void mal_isolate_claim_sole(void) {
    pthread_mutex_lock(&g_isolate_mutex);
    if (!g_isolate_counted_thread && !g_isolate_root_registered) {
        g_isolate_root_registered = true;
        // Independent roots have no join notification, so a second root disables restoration.
        if (g_isolate_root_seen) g_isolate_thread_unjoined = true;
        g_isolate_root_seen = true;
    }
    MalIsolateLocals *sole = !g_isolate_thread_unjoined &&
            g_isolate_threads_running == 0 && g_isolate_root_registered
        ? &mal_isolate : nullptr;
    atomic_store_explicit(&mal_sole_isolate, sole, memory_order_release);
    pthread_mutex_unlock(&g_isolate_mutex);
}

__attribute__((noinline))
#if defined(__clang__) && __has_attribute(preserve_most)
__attribute__((preserve_most))
#endif
MalIsolateLocals *mal_isolate_locals_of_thread(void) {
    return &mal_isolate;
}

void mal_isolate_release_sole(void) {
    pthread_mutex_lock(&g_isolate_mutex);
    g_isolate_thread_unjoined = true;
    atomic_store_explicit(&mal_sole_isolate, nullptr, memory_order_release);
    pthread_mutex_unlock(&g_isolate_mutex);
}

void mal_isolate_thread_starting(void) {
    pthread_mutex_lock(&g_isolate_mutex);
    g_isolate_threads_running++;
    atomic_store_explicit(&mal_sole_isolate, nullptr, memory_order_release);
    pthread_mutex_unlock(&g_isolate_mutex);
}

void mal_isolate_thread_entered(void) {
    g_isolate_counted_thread = true;
}

void mal_isolate_thread_joined(void) {
    pthread_mutex_lock(&g_isolate_mutex);
    if (--g_isolate_threads_running == 0 && !g_isolate_thread_unjoined &&
            g_isolate_root_registered) {
        atomic_store_explicit(&mal_sole_isolate, &mal_isolate, memory_order_release);
    }
    pthread_mutex_unlock(&g_isolate_mutex);
}
#else
void mal_isolate_claim_sole(void) {}
void mal_isolate_release_sole(void) {}
void mal_isolate_thread_starting(void) {}
void mal_isolate_thread_entered(void) {}
void mal_isolate_thread_joined(void) {}
#endif

static_assert(ATOMIC_BOOL_LOCK_FREE == 2, "GC poll must be signal-safe and lock-free");

MalGcPollTarget *mal_gc_current_poll_target(void) {
    return (MalGcPollTarget *) mal_isolate_locals();
}


MalGcTerminationTarget *mal_gc_current_termination_target(void) {
    return (MalGcTerminationTarget *) &mal_gc_termination;
}

void mal_gc_request_termination(MalGcTerminationTarget *termination, MalGcPollTarget *poll) {
    if (termination == nullptr) return;
    // Release pairs with the mutator's poll: the flag is visible before the poll is.
    atomic_store_explicit((_Atomic bool *) termination, true, memory_order_release);
    mal_gc_request_safepoint(poll);
}

bool mal_gc_poll_termination(MalVm *vm) {
    if (!mal_gc_termination) return false;
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        vm->completion = (MalCompletion) { .kind = MAL_COMPLETION_THROW, .value = MAL_VALUE_UNDEFINED };
    }
    return true;
}

void mal_gc_request_safepoint(MalGcPollTarget *target) {
    if (target == nullptr) return;
    mal_isolate_request_poll((MalIsolateLocals *) target);
}


/* Preemption hook. Null in a plain
 * run; the scheduler installs one so a safepoint can yield the running fiber when its reduction
 * budget is exhausted. Called from mal_gc_safepoint, i.e. only where a context
 * switch is safe (roots precise, no un-rooted native frame). */
MAL_ISOLATE_LOCAL void (*mal_gc_preempt_hook)(MalVm *vm) = nullptr;

typedef struct MalGcRootSource {
    MalGcRootSourceFn fn;
    void *data;
} MalGcRootSource;

typedef struct MalGcWeakSource {
    MalGcWeakSourceFn fn;
    void *data;
} MalGcWeakSource;

typedef struct MalGcSources {
    MalGcRootSource *roots;
    usize root_count;
    usize root_capacity;
    MalGcWeakSource *weak;
    usize weak_count;
    usize weak_capacity;
} MalGcSources;

// Registration, root scanning and weak cleanup all run on the owning mutator.
// Hooks survive sequential VMs on that thread and must tolerate a VM without their
// subsystem. The registry goes away when the thread exits.
static MAL_ISOLATE_LOCAL MalGcSources *g_gc_sources;

static pthread_once_t g_gc_sources_key_once = PTHREAD_ONCE_INIT;
static pthread_key_t g_gc_sources_key;

static void mal_gc_sources_free(void *data) {
    MalGcSources *sources = data;
    // Other thread-exit destructors may still collect on this thread.
    g_gc_sources = nullptr;
    free(sources->roots);
    free(sources->weak);
    free(sources);
}

static void mal_gc_sources_create_key(void) {
    if (pthread_key_create(&g_gc_sources_key, mal_gc_sources_free) != 0) abort();
}

static MalGcSources *mal_gc_sources(void) {
    if (g_gc_sources == nullptr) {
        MalGcSources *sources = calloc(1, sizeof(*sources));
        if (sources == nullptr) abort();
        if (pthread_once(&g_gc_sources_key_once, mal_gc_sources_create_key) != 0 ||
                pthread_setspecific(g_gc_sources_key, sources) != 0) abort();
        g_gc_sources = sources;
    }
    return g_gc_sources;
}

static void *mal_gc_grow_sources(void *entries, usize *capacity, usize element_size) {
    usize next;
    if (!mal_checked_size_growth(*capacity, *capacity + 1, 16, SIZE_MAX / element_size, &next))
        abort();
    void *grown = realloc(entries, next * element_size);
    if (grown == nullptr) abort();
    *capacity = next;
    return grown;
}

void mal_gc_register_root_source(MalGcRootSourceFn fn, void *data) {
    MalGcSources *sources = mal_gc_sources();
    for (usize i = 0; i < sources->root_count; ++i) {
        if (sources->roots[i].fn == fn && sources->roots[i].data == data) return;
    }
    if (sources->root_count == sources->root_capacity) {
        sources->roots = mal_gc_grow_sources(sources->roots, &sources->root_capacity,
            sizeof(*sources->roots));
    }
    sources->roots[sources->root_count++] = (MalGcRootSource) {fn, data};
}

void mal_gc_register_weak_source(MalGcWeakSourceFn fn, void *data) {
    MalGcSources *sources = mal_gc_sources();
    for (usize i = 0; i < sources->weak_count; ++i) {
        if (sources->weak[i].fn == fn && sources->weak[i].data == data) return;
    }
    if (sources->weak_count == sources->weak_capacity) {
        sources->weak = mal_gc_grow_sources(sources->weak, &sources->weak_capacity,
            sizeof(*sources->weak));
    }
    sources->weak[sources->weak_count++] = (MalGcWeakSource) {fn, data};
}

/* Per-type finalizers/tracers name code for a heap type, not isolate state, so the
 * registry is process-wide. Every registration of a type installs the same function;
 * relaxed atomics let another isolate's helper read a slot while a mutator installs it. */
static _Atomic(MalGcFinalizer) g_type_finalizers[MAL_HEAP_TYPE_COUNT];
static _Atomic(MalGcTracer) g_type_tracers[MAL_HEAP_TYPE_COUNT];
#define mal_gc_type_hook_load(slot) atomic_load_explicit(&(slot), memory_order_relaxed)
#define mal_gc_type_hook_store(slot, fn) \
    atomic_store_explicit(&(slot), (fn), memory_order_relaxed)

void mal_gc_register_finalizer(MalHeapType type, MalGcFinalizer fn) {
    if ((usize) type < (usize) MAL_HEAP_TYPE_COUNT) {
        if (fn != nullptr && !mal_heap_type_finalizes_at_birth(type)) {
            atomic_store_explicit(&mal_heap_every_dead_cell_finalizes, true, memory_order_relaxed);
        }
        mal_gc_type_hook_store(g_type_finalizers[type], fn);
    }
}

void mal_gc_register_tracer(MalHeapType type, MalGcTracer fn) {
    if ((usize) type < (usize) MAL_HEAP_TYPE_COUNT) {
        mal_gc_type_hook_store(g_type_tracers[type], fn);
    }
}

typedef enum MalGcPhase {
    MAL_GC_PHASE_IDLE, // no cycle in flight
    MAL_GC_PHASE_MARK, // incremental grey/SATB draining
    MAL_GC_PHASE_SWEEP, // incremental block sweep
} MalGcPhase;

#define MAL_GC_WORKER_COUNT 2
usize (*mal_gc_test_worker_limit_hook)(void) = nullptr;
bool mal_gc_test_precise_stack_roots = false;
bool (*mal_gc_test_worker_start_failure_hook)(usize index) = nullptr;

static usize mal_gc_native_worker_limit(
    MalGcQuotaStatus *quota_status, bool *quota_complete) {
    *quota_status = MAL_GC_QUOTA_UNKNOWN;
    *quota_complete = false;
    if (mal_gc_test_worker_limit_hook != nullptr) {
        usize requested = mal_gc_test_worker_limit_hook();
        return requested < MAL_GC_WORKER_COUNT ? requested : MAL_GC_WORKER_COUNT;
    }
    MalGcCpuQuota quota = mal_gc_available_cpus();
    *quota_status = quota.status;
    *quota_complete = quota.complete;
    usize spare = quota.cpus > 1 ? quota.cpus - 1 : 0;
    usize limit = mal_gc_process_helper_limit();
    if (limit > MAL_GC_WORKER_COUNT) limit = MAL_GC_WORKER_COUNT;
    return spare < limit ? spare : limit;
}

/* One stride of a published batch. Each dispatch submits every slot as a bounded
 * executor job on the process-shared GC helper pool, or traces it inline when the
 * pool cannot accept it. The slot's queue is private until the batch is acknowledged. */
typedef struct MalGcWorker {
    MalGcState *gc;
    MalHeapHeader **discovered;
    usize discovered_count;
    usize discovered_capacity;
    usize index;
    // Test overlap hooks observe helper threads only, never the owner tracing inline.
    bool owner_inline;
    bool helper_granted;
    u64 batch_cpu_ns;
    u64 batch_snapshot_discoveries;
    u64 batch_drain_traces;
    // Objects and arrays this slot could not read consistently; the mutator traces them.
    MalHeapHeader **handback;
    usize handback_count;
    usize handback_capacity;
    u64 batch_object_traces;
    u64 batch_array_traces;
    u64 batch_array_slots;
    // Element slots of arrays whose read found no heap value.
    u64 batch_primitive_array_slots;
    // Element slots of pointer-free arrays, which helpers skip.
    u64 batch_pointer_free_slots;
} MalGcWorker;
void (*mal_gc_test_trace_env_hook)(MalEnv *env) = nullptr;
void (*mal_gc_test_trace_snapshot_hook)(MalHeapHeader *cell) = nullptr;
void (*mal_gc_test_trace_object_hook)(MalHeapHeader *cell) = nullptr;
void (*mal_gc_test_before_worker_join_hook)(void) = nullptr;

typedef enum MalGcPauseReason {
    MAL_GC_PAUSE_MINOR,
    MAL_GC_PAUSE_MAJOR_SLICE,
    MAL_GC_PAUSE_EXPLICIT,
    MAL_GC_PAUSE_FINISH_PENDING,
    MAL_GC_PAUSE_BACKSTOP,
    MAL_GC_PAUSE_STRESS_MINOR,
    MAL_GC_PAUSE_STRESS_MAJOR,
    MAL_GC_PAUSE_DEFERRED_SWEEP,
    MAL_GC_PAUSE_REASON_COUNT,
} MalGcPauseReason;

typedef struct MalGcLatency {
    u64 bins[10];
    u64 max_ns;
    u64 total_ns;
} MalGcLatency;

/* Pause durations in log-spaced bins, sixteen per power of two (within 4.5%), so the
 * statistics report percentiles without keeping every sample. */
typedef struct MalGcQuantiles {
    u32 bins[64 * 16];
    u64 count;
} MalGcQuantiles;

/* Owners of one heap type that deferred steps finalized. `owning` released RAW storage;
 * the sampled owners were timed alone (see mal_gc_finalize_deferred_counted). */
typedef struct MalGcDeferredTypeStats {
    u64 cells;
    u64 owning;
    u64 raw_bytes;
    u64 sampled;
    u64 sampled_ns;
} MalGcDeferredTypeStats;

static void mal_gc_record_quantile(MalGcQuantiles *quantiles, u64 elapsed_ns) {
    usize bin = 0;
    if (elapsed_ns >= 16) {
        u32 octave = 63u - (u32) __builtin_clzll(elapsed_ns);
        bin = (usize) octave * 16 + (usize) ((elapsed_ns >> (octave - 4)) & 15);
    } else {
        bin = (usize) elapsed_ns;
    }
    quantiles->bins[bin]++;
    quantiles->count++;
}

/* The midpoint of the bin holding the sample at `fraction` of the sorted order. */
static double mal_gc_quantile_ms(const MalGcQuantiles *quantiles, double fraction) {
    if (quantiles->count == 0) return 0;
    u64 rank = (u64) (fraction * (double) quantiles->count);
    if (rank >= quantiles->count) rank = quantiles->count - 1;
    u64 seen = 0;
    for (usize bin = 0; bin < countof(quantiles->bins); bin++) {
        seen += quantiles->bins[bin];
        if (seen <= rank) continue;
        if (bin < 16) return (double) bin / 1.0e6;
        usize octave = bin / 16;
        double low = (double) ((16 + bin % 16) << (octave - 4));
        return (low + (double) ((u64) 1 << (octave - 4)) / 2) / 1.0e6;
    }
    return 0;
}

static const u64 mal_gc_latency_bounds_ns[] = {
    10000, 25000, 50000, 100000, 250000, 500000, 1000000, 2500000, 5000000,
};

static const char *const mal_gc_latency_bin_names[] = {
    "0to10us", "10to25us", "25to50us", "50to100us", "100to250us",
    "250to500us", "500to1000us", "1000to2500us", "2500to5000us", "ge5000us",
};

static const char *const mal_gc_pause_reason_names[MAL_GC_PAUSE_REASON_COUNT] = {
    "minor", "major_slice", "explicit", "finish_pending", "backstop",
    "stress_minor", "stress_major", "deferred_sweep",
};

typedef enum MalGcRememberedKind {
    MAL_GC_REMEMBERED_ARRAY,
    MAL_GC_REMEMBERED_OBJECT,
    MAL_GC_REMEMBERED_ENV,
    MAL_GC_REMEMBERED_COLLECTION,
    MAL_GC_REMEMBERED_OTHER,
    MAL_GC_REMEMBERED_KIND_COUNT,
} MalGcRememberedKind;

typedef struct MalGcRememberedKindStats {
    u64 owners;
    u64 slots;
    u64 discoveries;
    u64 ns;
} MalGcRememberedKindStats;

struct MalGcState {
    MalVm *vm;
    MalGcProcessParticipant *process;
    bool process_pressure;
    /* The original trigger remains the debt; the allocator rearms at the hard limit. */
    usize boundary_soft_at;
    uptr boundary_frame;
    const MalFiber *boundary_fiber;
    bool boundary_is_host;
    uptr boundary_return;
    MalGcHostTurn *host_turn;
    usize trigger_base;
    usize boundary_delay;
    usize last_boundary_at;
    usize last_minor_promoted;
    uptr boundary_backoff_return;
    usize boundary_backoff_until;
    usize boundary_backoff_bytes;
    u64 boundary_waits;
    u64 boundary_collections;
    u64 boundary_forced;
    /* Lowest mutator stack address of the current pause, after its callee-saved
     * registers were spilled; zero outside a pause. */
    uptr conservative_stack_low;
#if MAL_NATIVE_FRAME_WALK
    /* The frame record of the function that spilled them. */
    uptr conservative_stack_frame;
#endif
    // Heap allocation when the event loop last asked whether to clear its stack.
    usize stack_clear_allocated;
    bool explicit_collections;
    // Grey worklist (explicit, no recursion): shaded-but-not-yet-traced cells.
    MalHeapHeader **grey;
    usize grey_count;
    usize grey_capacity;
    MalHeapHeader **batch;
    usize batch_capacity;
    MalGcQuotaStatus worker_quota_status;
    bool worker_quota_complete;
    MalValue *batch_edges;
    usize batch_edges_capacity;
    usize batch_edges_count;
    usize *batch_edge_offsets;
    usize *batch_edge_counts;
    usize batch_edge_meta_capacity;
    MalExecutorClient helpers;
    // The owning mutator's poll flag; helpers request safepoints only through it.
    MalGcPollTarget *poll_target;
    pthread_mutex_t worker_mutex;
    pthread_cond_t worker_done;
    // One slot per helper, then the owner's own share of a parked batch.
    MalGcWorker workers[MAL_GC_WORKER_COUNT + 1];
    usize worker_limit;
    // Helper slots admitted at first use, independent of helper thread count.
    usize workers_created;
    usize workers_pending;
    // The current batch's stride: its helper slots, plus the owner's when parked.
    usize worker_batch_slots;
    usize worker_batch_count;
    bool worker_batch_active;
    bool worker_batch_concurrent;
    bool worker_batch_drain;
    bool worker_sync_initialized;
    // Helpers trace objects and arrays while the mutator runs (see mal_gc_init).
    bool concurrent_objects;
    // Asks the helpers of a concurrent batch to stop draining because the owner waits.
    _Atomic bool worker_stop;
    // Cells helpers handed back, traced by the mutator before the cycle can remark.
    MalHeapHeader **handback;
    usize handback_count;
    usize handback_capacity;

    // WeakSet members are cleaned only after the WeakMap ephemeron fixpoint.
    MalWeakSetObject **weak_sets;
    usize weak_sets_count;
    usize weak_sets_capacity;

    MalWeakMapObject **weak_maps;
    usize weak_maps_count;
    usize weak_maps_capacity;

    // WeakRefs reached during the main mark: their target edge is weak, so it is not
    // followed here; the weak pass nulls the target if it did not otherwise survive.
    MalWeakRefObject **weak_refs;
    usize weak_refs_count;
    usize weak_refs_capacity;

    // FinalizationRegistries reached during the main mark; the weak pass enqueues a
    // cleanup job for each reclaimed target and unlinks that cell.
    MalFinalizationRegistryObject **fin_regs;
    usize fin_regs_count;
    usize fin_regs_capacity;

    // Remembered set: old cells written with a young pointer since
    // the last collection (the card barrier records them). Rebuilt every collection.
    MalHeapHeader **remembered;
    usize remembered_count;
    usize remembered_capacity;
    // With MAL_GC_MAJOR_EVERY set, and under stress, one in every major_every
    // collections (and the first) is a full major.
    u32 collection_index;

    // The bounded SATB buffer holds deletion-barrier values until a mark step or
    // full-batch mark claim transfers them to the grey queue.
    MalValue *satb;
    usize satb_count;
    usize satb_capacity;
    usize satb_drained;
    u64 satb_flushes;
    usize satb_high_water;

    // Incremental-cycle state machine (driven from mal_gc_safepoint).
    MalGcPhase phase;
    bool major_collection;
    // bytes_allocated at which an in-flight cycle must finish synchronously (the
    // hard backstop = the old STW trigger). Degrade-to-STW, never OOM.
    usize backstop_at;
    // bytes_allocated at the previous mark step, for the assist budget.
    usize bytes_at_last_step;
    // bytes_allocated at which a marking cycle runs its next minor. The heap trigger
    // stays reached meanwhile, so every claim keeps polling for mark steps.
    usize cycle_minor_at;
    // The cycle's snapshot still holds young cells: no minor has run since it began.
    bool cycle_young;
    // The worklists of the marking cycle a minor interrupts, while its snapshot holds
    // young cells; see mal_gc_keep_cycle_young.
    const struct MalGcMarkLists *cycle_lists;
    // The minor that ends a cycle's marking: the major mark is complete, so a
    // remembered owner it left unmarked is dead and retains nothing.
    bool remark_minor;
    usize last_major_live_bytes;
    usize last_major_raw_owned_bytes;
    usize last_major_backing_store_bytes;
    usize last_collection_backing_store_bytes;
    // Backing-store bytes deferred finalizers released since the last trigger update.
    usize deferred_backing_store_released;
    usize promotion_debt;
    u64 promoted_bytes;

    // --- Config (read once from env in mal_gc_init) ---------------------------
    // Stress mode (MAL_GC_STRESS=N): collect every N gated safepoints.
    i32 stress_interval;
    i32 stress_counter;
    u32 stress_entry_counter;
    bool verify_enabled;
    bool stats_enabled;
    u32 major_every; // MAL_GC_MAJOR_EVERY
    bool major_cadence_fixed;
    usize nursery_max_bytes;
    usize memory_trace_interval;
    u64 memory_sample;
    bool census_enabled; // MAL_HEAP_CENSUS
    bool census_exit_printed;
    u64 census_sample;

    // --- Per-collection statistics (MAL_GC_STATS=1) ---------------------------
    u64 collections;
    u64 minor_count;
    u64 major_count;
    u64 pause_count;
    u64 total_ns;
    u64 max_pause_ns;
    u64 minor_pause_ns;
    u64 max_minor_pause_ns;
    MalGcLatency pause_latency[MAL_GC_PAUSE_REASON_COUNT];
    MalGcLatency mark_step_latency;
    MalGcQuantiles minor_pause_quantiles;
    MalGcQuantiles deferred_sweep_quantiles;
    u64 minor_mark_ns;
    u64 minor_sweep_ns;
    u64 deferred_steps;
    u64 deferred_step_cells;
    u64 deferred_deadline_cells;
    u64 deferred_idle_cells;
    u64 deferred_sweep_ns;
    MalGcDeferredTypeStats deferred_types[MAL_HEAP_TYPE_COUNT];
    u64 deferred_blocks;
    u32 deferred_sample_countdown;
    // What one sampled interval adds by reading the clock, measured when stats start.
    u64 deferred_sample_clock_ns;
    u64 minor_cells_inspected;
    u64 minor_blocks_inspected;
    usize peak_live_bytes;
    usize allocated_bytes;
    MalHeapUsage heap_usage_before_teardown;
    usize black_alloc_bytes_before_teardown;
    u64 compiled_root_slots_scanned;
    u64 compiled_root_slots_skipped;
    u64 cycles; // incremental major cycles started
    u64 sync_backstop; // cycles that had to finish synchronously
    u64 marking_minors; // minors run while a cycle marked, between its opening and closing ones
    u64 cycle_allocated_bytes; // allocated between a cycle's opening and its finished sweep
    usize cycle_start_allocated;
    u64 init_mark_ns; // last init-mark pause
    u64 remark_ns; // last remark pause
    u64 max_mark_step_ns; // largest single mark step
    u64 major_array_trace_slots;
    u64 major_array_trace_ns;
    u64 max_major_array_trace_ns;
    u32 max_major_array_trace_slots;
    bool in_mark_step;
    u64 max_sweep_step_ns; // largest single sweep step
    u64 worker_traces;
    u64 worker_drain_traces;
    u64 minor_worker_batches;
    u64 minor_worker_traces;
    u64 minor_worker_cpu_ns;
    u64 concurrent_batches;
    u64 concurrent_traces;
    u64 concurrent_env_traces;
    u64 concurrent_discoveries;
    u64 concurrent_handoffs;
    u64 snapshot_traces;
    u64 snapshot_examined_values;
    u64 snapshot_values;
    u64 snapshot_heap_values;
    u64 snapshot_discoveries;
    u64 snapshot_only_batches;
    u64 snapshot_copy_ns;
    u64 snapshot_admit_ns;
    u64 snapshot_reserve_ns;
    u64 snapshot_inline_ns;
    u64 worker_merge_ns;
    u64 worker_wait_ns;
    u64 remark_wait_ns;
    u64 remark_join_ns;
    u64 worker_cpu_ns;
    u64 concurrent_worker_cpu_ns;
    u64 concurrent_object_traces;
    u64 concurrent_array_traces;
    u64 concurrent_array_slots;
    u64 concurrent_handbacks;
    u64 handback_traces;
    u64 worker_stop_requests;
    u64 retired_raw_frees;
    u64 retired_raw_bytes;
    usize retired_raw_peak;
    usize retired_raw_peak_bytes;
    u64 retired_raw_joins;
    u64 inline_worker_cpu_ns; // helper slices the owning mutator traced itself
    u64 init_mark_total_ns;
    u64 remark_total_ns;
    u64 remarks;
    u64 sweep_step_total_ns;
    u64 sweep_steps;
    u64 remark_minor_total_ns;
    u64 remark_weak_total_ns;
    u64 remark_dead_owners; // remembered owners the remark's minor skipped as dead
    u64 mutator_assist_traces;
    u64 weak_entry_visits;
    u64 weak_cleanup_visits;
    u64 weak_activated_values;
    u64 weak_pending_links_visited;
    usize weak_pending_peak_bytes;
    u64 weak_pass_ns;
    // Minor pauses by phase: roots, remembered owners by kind, the drain of young
    // survivors and the weak pass. The sweep is minor_sweep_ns.
    u64 minor_root_ns;
    u64 minor_root_stack_ns;
    u64 minor_root_shape_ns;
    u64 minor_remembered_ns;
    MalGcRememberedKindStats minor_remembered_kinds[MAL_GC_REMEMBERED_KIND_COUNT];
    u64 minor_drain_ns;
    u64 minor_weak_ns;
    // Young survivors the minor drain traced, counted before tracing. The census time is
    // part of the pause but not of minor_drain_ns.
    u64 minor_survivors[MAL_HEAP_TYPE_COUNT];
    u64 minor_survivor_bytes[MAL_HEAP_TYPE_COUNT];
    u64 minor_survivor_array_slots;
    u64 minor_survivor_array_heap_slots;
    u64 minor_survivor_primitive_arrays;
    u64 minor_survivor_primitive_array_slots;
    u64 minor_census_ns;
    // Mutator major array traces (in mark steps) and helper array reads whose elements
    // held no heap value.
    u64 major_array_heap_slots;
    u64 major_primitive_array_slots;
    u64 concurrent_primitive_array_slots;
    // Element slots that pointer-free arrays let each kind of trace skip.
    u64 minor_survivor_pointer_free_arrays;
    u64 minor_survivor_pointer_free_slots;
    u64 major_pointer_free_slots;
    u64 concurrent_pointer_free_slots;
};

static void mal_gc_workers_stop(MalGcState *g);

/* Marking helpers and SATB barriers use the active VM throughout its lifetime. */
typedef struct MalGcThreadContext {
    MalVm *vm;
    MalGcState *gc;
    struct MalGcWorker *trace_worker;
    /* The current trace has claimed a cell whose mark byte equals `claimed_mark` under
     * `claimed_mask`; see mal_gc_bind_claim. */
    u8 claimed_mask;
    u8 claimed_mark;
    bool verifying;
    /* Type of the cell the verifier is re-tracing, so a freed-target abort names the
     * owner whose edge was missed; -1 while scanning roots. */
    i32 verify_source;
} MalGcThreadContext;
/* A worker binds its owning isolate before tracing and cannot borrow the mutator's context.
 * One thread-local keeps shading to a single TLV lookup on Darwin. */
static _Thread_local MalGcThreadContext g_gc_thread = {.verify_source = -1};
#define g_gc_vm (g_gc_thread.vm)
#define g_gc (g_gc_thread.gc)
#define g_trace_worker (g_gc_thread.trace_worker)
#define g_gc_verifying (g_gc_thread.verifying)
#define g_gc_verify_source (g_gc_thread.verify_source)

/* The runtime asks the isolate, and compiled code the VM, which it has in a register. */
static void mal_gc_set_marking(bool active) {
    mal_gc_marking_active = active;
    g_gc_vm->gc_marking_active = active;
}

/* Every traced edge asks whether its cell is claimed, so the question is settled once per
 * trace: a major tests the color, a minor the generation, and verification, which visits
 * marked cells again, tests for a mark no byte has. Runs on the tracing thread whenever
 * the collection kind, the major color or verification changes. */
static void mal_gc_bind_claim(MalGcThreadContext *ctx) {
    bool major = ctx->gc->major_collection;
    ctx->claimed_mask = ctx->verifying ? 0 : major ? MAL_MARK_COLOR : MAL_MARK_OLD;
    ctx->claimed_mark = ctx->verifying || !major ? MAL_MARK_OLD : ctx->vm->heap.mark_color;
}

static inline bool mal_gc_mark_is_claimed(const MalGcThreadContext *ctx, u8 mark) {
    return (mark & ctx->claimed_mask) == ctx->claimed_mark;
}
/* Process stats reporting (atexit printer, MAL_GC_CONTROL SIGUSR1) belongs to one
 * stats owner: the first stats-enabled isolate, or a later one after the previous
 * owner's teardown. Points at the owner's live vm->gc, and at g_gc_stats_snapshot
 * after teardown so the exit report survives an explicit mal_vm_free. The printer
 * reads only scalar stat fields, so the snapshot's stale buffer pointers are never
 * dereferenced. Ownership changes under g_gc_stats_mutex. */
static MalGcState g_gc_stats_snapshot;
static MalGcState *g_gc_stats_state = nullptr;
static volatile sig_atomic_t g_gc_stats_snapshot_requested = 0;
static bool g_gc_stats_atexit_registered = false;
static MAL_ISOLATE_LOCAL bool g_gc_stats_owner = false;
static pthread_mutex_t g_gc_stats_mutex = PTHREAD_MUTEX_INITIALIZER;
static bool g_gc_stats_signal_installed = false;
static struct sigaction g_gc_stats_previous_signal_action;
/* The process signal targets the stats owner's mutator, whichever thread receives it. */
static MalGcPollTarget *_Atomic g_gc_stats_poll_target = nullptr;

static void mal_gc_request_stats_snapshot(int signal_number) {
    (void) signal_number;
    g_gc_stats_snapshot_requested = 1;
    mal_gc_request_safepoint(
        atomic_load_explicit(&g_gc_stats_poll_target, memory_order_relaxed));
}


MalHeap *mal_gc_current_heap(void) {
    return &g_gc_vm->heap;
}

bool mal_gc_entry_poll_due(void) {
    if (g_gc == nullptr || g_gc->stress_interval == 0) return true;
    return (++g_gc->stress_entry_counter % MAL_GC_STRESS_ENTRY_STRIDE) == 0;
}

i32 mal_gc_swap_stress_interval(i32 interval) {
    if (g_gc == nullptr || g_gc->stress_interval == 0) {
        return 0;
    }
    i32 previous = g_gc->stress_interval;
    g_gc->stress_interval = interval < 1 ? 1 : interval;
    return previous;
}

static __attribute__((noinline)) void mal_gc_grow_cells(MalHeapHeader ***cells, usize *capacity, usize minimum) {
    usize next = *capacity == 0 ? minimum : *capacity * 2;
    MalHeapHeader **grown = realloc(*cells, next * sizeof(MalHeapHeader *));
    if (grown == nullptr) abort();
    *cells = grown;
    *capacity = next;
}

static inline void mal_gc_grey_push_in(MalGcThreadContext *ctx, MalHeapHeader *cell) {
    MalGcWorker *worker = ctx->trace_worker;
    if (worker != nullptr) {
        if (__builtin_expect(worker->discovered_count == worker->discovered_capacity, 0)) {
            mal_gc_grow_cells(&worker->discovered, &worker->discovered_capacity, 256);
        }
        worker->discovered[worker->discovered_count++] = cell;
        return;
    }
    MalGcState *g = ctx->gc;
    if (__builtin_expect(g->grey_count == g->grey_capacity, 0)) {
        mal_gc_grow_cells(&g->grey, &g->grey_capacity, 4096);
    }
    g->grey[g->grey_count++] = cell;
}

static void mal_gc_register_weak_map(MalWeakMapObject *map) {
    if (g_gc->weak_maps_count == g_gc->weak_maps_capacity) {
        usize capacity = g_gc->weak_maps_capacity == 0 ? 64 : g_gc->weak_maps_capacity * 2;
        MalWeakMapObject **maps = realloc(g_gc->weak_maps, capacity * sizeof(MalWeakMapObject *));
        if (maps == nullptr) abort();
        g_gc->weak_maps = maps;
        g_gc->weak_maps_capacity = capacity;
    }
    g_gc->weak_maps[g_gc->weak_maps_count++] = map;
}

static void mal_gc_register_weak_set(MalWeakSetObject *set) {
    if (g_gc->weak_sets_count == g_gc->weak_sets_capacity) {
        usize capacity = g_gc->weak_sets_capacity == 0 ? 64 : g_gc->weak_sets_capacity * 2;
        MalWeakSetObject **sets = realloc(g_gc->weak_sets, capacity * sizeof(MalWeakSetObject *));
        if (sets == nullptr) abort();
        g_gc->weak_sets = sets;
        g_gc->weak_sets_capacity = capacity;
    }
    g_gc->weak_sets[g_gc->weak_sets_count++] = set;
}

static void mal_gc_register_weak_ref(MalWeakRefObject *ref) {
    if (g_gc->weak_refs_count == g_gc->weak_refs_capacity) {
        usize capacity = g_gc->weak_refs_capacity == 0 ? 64 : g_gc->weak_refs_capacity * 2;
        MalWeakRefObject **refs = realloc(g_gc->weak_refs, capacity * sizeof(MalWeakRefObject *));
        if (refs == nullptr) abort();
        g_gc->weak_refs = refs;
        g_gc->weak_refs_capacity = capacity;
    }
    g_gc->weak_refs[g_gc->weak_refs_count++] = ref;
}

static void mal_gc_register_fin_reg(MalFinalizationRegistryObject *reg) {
    if (g_gc->fin_regs_count == g_gc->fin_regs_capacity) {
        usize capacity = g_gc->fin_regs_capacity == 0 ? 32 : g_gc->fin_regs_capacity * 2;
        MalFinalizationRegistryObject **regs = realloc(g_gc->fin_regs,
            capacity * sizeof(MalFinalizationRegistryObject *));
        if (regs == nullptr) abort();
        g_gc->fin_regs = regs;
        g_gc->fin_regs_capacity = capacity;
    }
    g_gc->fin_regs[g_gc->fin_regs_count++] = reg;
}

#define MAL_GC_SATB_BATCH_CAPACITY 4096
// Entries traced per 64 bytes allocated since the last mark step, so marking outruns allocation.
#define MAL_GC_ASSIST_RATIO 4u

void mal_gc_satb_record(MalValue old_value) {
    if (!mal_value_is_heap(old_value)) {
        return;
    }
    MalHeapHeader *cell = mal_value_to_heap(old_value);
    if (cell->storage == MAL_HEAP_STORAGE_IMMORTAL ||
        mal_heap_mark_is_current(cell->mark, g_gc_vm->heap.mark_color)) {
        return;
    }
    if (g_gc->satb_capacity == 0) {
        g_gc->satb = malloc(MAL_GC_SATB_BATCH_CAPACITY * sizeof(MalValue));
        if (g_gc->satb == nullptr) abort();
        g_gc->satb_capacity = MAL_GC_SATB_BATCH_CAPACITY;
    } else if (g_gc->satb_count == g_gc->satb_capacity) {
        for (usize i = g_gc->satb_drained; i < g_gc->satb_count; ++i) {
            mal_gc_mark_value(g_gc->satb[i]);
        }
        g_gc->satb_count = 0;
        g_gc->satb_drained = 0;
        g_gc->satb_flushes++;
        mal_isolate_request_poll(mal_isolate_locals());
    }
    if (mal_heap_mark_is_current(cell->mark, g_gc_vm->heap.mark_color)) return;
    g_gc->satb[g_gc->satb_count++] = old_value;
    if (g_gc->satb_count > g_gc->satb_high_water) {
        g_gc->satb_high_water = g_gc->satb_count;
    }
}

static void mal_gc_record_latency(MalGcLatency *latency, u64 elapsed_ns) {
    usize bin = 0;
    while (bin < countof(mal_gc_latency_bounds_ns) &&
           elapsed_ns >= mal_gc_latency_bounds_ns[bin]) {
        bin++;
    }
    latency->bins[bin]++;
    latency->total_ns += elapsed_ns;
    if (elapsed_ns > latency->max_ns) latency->max_ns = elapsed_ns;
}

static void mal_gc_print_latency(const char *name, const MalGcLatency *latency) {
    for (usize i = 0; i < countof(latency->bins); ++i) {
        fprintf(stderr, " %s_%s=%llu", name, mal_gc_latency_bin_names[i],
            (unsigned long long) latency->bins[i]);
    }
    fprintf(stderr, " %s_max_ns=%llu %s_total_ms=%.3f", name,
        (unsigned long long) latency->max_ns, name, (double) latency->total_ns / 1.0e6);
}

/* One owner in this many is timed alone, so statistics charge the others nothing but
 * counters; the samples, less the clock's own cost, scale to a per-type estimate. */
#define MAL_GC_DEFERRED_SAMPLE_EVERY 16u

static MAL_RARELY_RUN void mal_gc_deferred_stats_start(MalGcState *g) {
    g->deferred_sample_countdown = MAL_GC_DEFERRED_SAMPLE_EVERY;
    enum { reads = 64 };
    u64 first = mal_monotonic_now_ns();
    u64 last = first;
    for (u32 i = 0; i < reads; i++) last = mal_monotonic_now_ns();
    g->deferred_sample_clock_ns = (last - first) / reads;
}

static void mal_gc_print_deferred_types(const MalGcState *g);
static void mal_gc_print_minor_phases(const MalGcState *g);

static MAL_RARELY_RUN void mal_gc_print_stats_now(void) {
    MalGcState *g = g_gc_stats_state;
    if (g == nullptr) {
        return;
    }
    usize allocated_bytes = g_gc_vm != nullptr && g_gc_vm->gc == g
        ? g_gc_vm->heap.bytes_allocated
        : g->allocated_bytes;
    bool live_heap = g_gc_vm != nullptr && g_gc_vm->gc == g;
    MalHeapUsage usage = live_heap
        ? mal_heap_usage(&g_gc_vm->heap) : g->heap_usage_before_teardown;
    usize worker_limit = 0;
    worker_limit = g->worker_limit;
    const MalGcRememberedKindStats *remembered_array =
        &g->minor_remembered_kinds[MAL_GC_REMEMBERED_ARRAY];
    const MalGcRememberedKindStats *remembered_collection =
        &g->minor_remembered_kinds[MAL_GC_REMEMBERED_COLLECTION];
    MalGcRememberedKindStats remembered_all = {0};
    for (usize kind = 0; kind < MAL_GC_REMEMBERED_KIND_COUNT; ++kind) {
        remembered_all.owners += g->minor_remembered_kinds[kind].owners;
        remembered_all.discoveries += g->minor_remembered_kinds[kind].discoveries;
    }
    fprintf(stderr,
            "[gc-stats] collections=%llu minor=%llu major=%llu pauses=%llu total_ms=%.3f "
            "max_pause_ms=%.3f peak_live_bytes=%llu allocated_bytes=%llu "
            "compiled_root_slots_scanned=%llu compiled_root_slots_skipped=%llu "
            "object_slot_coallocations=%llu object_slot_grow_migrations=%llu "
            "object_slot_dictionary_migrations=%llu",
            (unsigned long long) g->collections, (unsigned long long) g->minor_count,
            (unsigned long long) g->major_count, (unsigned long long) g->pause_count,
            (double) g->total_ns / 1.0e6,
            (double) g->max_pause_ns / 1.0e6, (unsigned long long) g->peak_live_bytes,
            (unsigned long long) allocated_bytes,
            (unsigned long long) g->compiled_root_slots_scanned,
            (unsigned long long) g->compiled_root_slots_skipped,
            (unsigned long long) mal_object_slot_coallocation_count(),
            (unsigned long long) mal_object_slot_grow_migration_count(),
            (unsigned long long) mal_object_slot_dictionary_migration_count());
    if (g->boundary_waits != 0)
        fprintf(stderr, " boundary_waits=%llu boundary_collections=%llu boundary_forced=%llu",
            (unsigned long long) g->boundary_waits,
            (unsigned long long) g->boundary_collections,
            (unsigned long long) g->boundary_forced);
    fprintf(stderr,
            " cycles=%llu sync_backstop=%llu marking_minors=%llu cycle_allocated_bytes=%llu "
            "over_tenure_bytes=%llu "
            "promoted_bytes=%llu promotion_debt=%llu last_major_live_bytes=%llu "
            "satb_flushes=%llu satb_high_water=%llu "
            "init_mark_ms=%.3f remark_ms=%.3f max_mark_step_ms=%.3f "
            "major_array_trace_slots=%llu major_array_trace_ms=%.3f "
            "max_major_array_trace_ms=%.3f max_major_array_trace_slots=%u "
            "max_sweep_step_ms=%.3f "
            "minor_pause_ms=%.3f max_minor_pause_ms=%.3f "
            "minor_mark_ms=%.3f minor_sweep_ms=%.3f "
            "deferred_steps=%llu deferred_step_cells=%llu deferred_deadline_cells=%llu "
            "deferred_idle_cells=%llu deferred_sweep_ms=%.3f "
            "minor_cells_inspected=%llu minor_blocks_inspected=%llu "
            "remembered_owners=%llu remembered_container_slots=%llu "
            "remembered_discoveries=%llu remembered_array_owners=%llu "
            "remembered_array_slots=%llu remembered_array_discoveries=%llu "
            "remembered_map_owners=%llu remembered_map_slots=%llu "
            "remembered_map_discoveries=%llu "
            "worker_traces=%llu worker_drain_traces=%llu "
            "minor_worker_batches=%llu minor_worker_traces=%llu "
            "minor_worker_cpu_ms=%.3f "
            "concurrent_batches=%llu concurrent_traces=%llu "
            "concurrent_env_traces=%llu concurrent_discoveries=%llu "
            "concurrent_handoffs=%llu "
            "worker_limit=%llu worker_cpu_ms=%.3f concurrent_worker_cpu_ms=%.3f "
            "mutator_assist_traces=%llu "
            "snapshot_traces=%llu snapshot_examined_values=%llu "
            "snapshot_values=%llu snapshot_heap_values=%llu "
            "snapshot_discoveries=%llu snapshot_only_batches=%llu "
            "snapshot_admit_ms=%.3f snapshot_reserve_ms=%.3f "
            "snapshot_copy_ms=%.3f snapshot_inline_ms=%.3f "
            "worker_merge_ms=%.3f worker_wait_ms=%.3f "
            "remark_wait_ms=%.3f remark_join_ms=%.3f",
            (unsigned long long) g->cycles, (unsigned long long) g->sync_backstop,
            (unsigned long long) g->marking_minors,
            (unsigned long long) g->cycle_allocated_bytes,
            (unsigned long long) (live_heap
                ? g_gc_vm->heap.black_alloc_bytes : g->black_alloc_bytes_before_teardown),
            (unsigned long long) g->promoted_bytes,
            (unsigned long long) g->promotion_debt,
            (unsigned long long) g->last_major_live_bytes,
            (unsigned long long) g->satb_flushes,
            (unsigned long long) g->satb_high_water,
            (double) g->init_mark_ns / 1.0e6, (double) g->remark_ns / 1.0e6,
            (double) g->max_mark_step_ns / 1.0e6,
            (unsigned long long) g->major_array_trace_slots,
            (double) g->major_array_trace_ns / 1.0e6,
            (double) g->max_major_array_trace_ns / 1.0e6,
            g->max_major_array_trace_slots, (double) g->max_sweep_step_ns / 1.0e6,
            (double) g->minor_pause_ns / 1.0e6,
            (double) g->max_minor_pause_ns / 1.0e6,
            (double) g->minor_mark_ns / 1.0e6,
            (double) g->minor_sweep_ns / 1.0e6,
            (unsigned long long) g->deferred_steps,
            (unsigned long long) g->deferred_step_cells,
            (unsigned long long) g->deferred_deadline_cells,
            (unsigned long long) g->deferred_idle_cells,
            (double) g->deferred_sweep_ns / 1.0e6,
            (unsigned long long) g->minor_cells_inspected,
            (unsigned long long) g->minor_blocks_inspected,
            (unsigned long long) remembered_all.owners,
            (unsigned long long) (remembered_array->slots + remembered_collection->slots),
            (unsigned long long) remembered_all.discoveries,
            (unsigned long long) remembered_array->owners,
            (unsigned long long) remembered_array->slots,
            (unsigned long long) remembered_array->discoveries,
            (unsigned long long) remembered_collection->owners,
            (unsigned long long) remembered_collection->slots,
            (unsigned long long) remembered_collection->discoveries,
            (unsigned long long) g->worker_traces,
            (unsigned long long) g->worker_drain_traces,
            (unsigned long long) g->minor_worker_batches,
            (unsigned long long) g->minor_worker_traces,
            (double) g->minor_worker_cpu_ns / 1.0e6,
            (unsigned long long) g->concurrent_batches,
            (unsigned long long) g->concurrent_traces,
            (unsigned long long) g->concurrent_env_traces,
            (unsigned long long) g->concurrent_discoveries,
            (unsigned long long) g->concurrent_handoffs,
            (unsigned long long) worker_limit,
            (double) g->worker_cpu_ns / 1.0e6,
            (double) g->concurrent_worker_cpu_ns / 1.0e6,
            (unsigned long long) g->mutator_assist_traces,
            (unsigned long long) g->snapshot_traces,
            (unsigned long long) g->snapshot_examined_values,
            (unsigned long long) g->snapshot_values,
            (unsigned long long) g->snapshot_heap_values,
            (unsigned long long) g->snapshot_discoveries,
            (unsigned long long) g->snapshot_only_batches,
            (double) g->snapshot_admit_ns / 1.0e6,
            (double) g->snapshot_reserve_ns / 1.0e6,
            (double) g->snapshot_copy_ns / 1.0e6,
            (double) g->snapshot_inline_ns / 1.0e6,
            (double) g->worker_merge_ns / 1.0e6,
            (double) g->worker_wait_ns / 1.0e6,
            (double) g->remark_wait_ns / 1.0e6,
            (double) g->remark_join_ns / 1.0e6);
    fprintf(stderr,
            " weak_entry_visits=%llu weak_cleanup_visits=%llu "
            "weak_activated_values=%llu weak_pending_links_visited=%llu "
            "weak_pending_peak_bytes=%llu weak_pass_ms=%.3f",
            (unsigned long long) g->weak_entry_visits,
            (unsigned long long) g->weak_cleanup_visits,
            (unsigned long long) g->weak_activated_values,
            (unsigned long long) g->weak_pending_links_visited,
            (unsigned long long) g->weak_pending_peak_bytes,
            (double) g->weak_pass_ns / 1.0e6);
    mal_gc_print_minor_phases(g);
    if (g->concurrent_objects) {
        fprintf(stderr,
            " concurrent_objects=1 concurrent_object_traces=%llu concurrent_array_traces=%llu "
            "concurrent_array_slots=%llu concurrent_handbacks=%llu handback_traces=%llu "
            "worker_stop_requests=%llu retired_raw_frees=%llu retired_raw_bytes=%llu "
            "retired_raw_peak=%llu retired_raw_peak_bytes=%llu retired_raw_joins=%llu",
            (unsigned long long) g->concurrent_object_traces,
            (unsigned long long) g->concurrent_array_traces,
            (unsigned long long) g->concurrent_array_slots,
            (unsigned long long) g->concurrent_handbacks,
            (unsigned long long) g->handback_traces,
            (unsigned long long) g->worker_stop_requests,
            (unsigned long long) g->retired_raw_frees,
            (unsigned long long) g->retired_raw_bytes,
            (unsigned long long) g->retired_raw_peak,
            (unsigned long long) g->retired_raw_peak_bytes,
            (unsigned long long) g->retired_raw_joins);
    }
    const char *quota_status = g->worker_quota_status == MAL_GC_QUOTA_LIMITED ? "limited" :
        g->worker_quota_status == MAL_GC_QUOTA_UNLIMITED ? "unlimited" : "unknown";
    fprintf(stderr, " worker_quota_status=%s worker_quota_complete=%d",
        quota_status, g->worker_quota_complete);
    usize snapshot_reserved_bytes = g->batch_edges_capacity * sizeof(MalValue) +
        g->batch_edge_meta_capacity * 2 * sizeof(usize);
    fprintf(stderr,
        " heap_usage_at=%s raw_owned_bytes=%llu managed_free_cell_bytes=%llu "
        "raw_free_cell_bytes=%llu raw_warm_block_bytes=%llu bump_free_bytes=%llu recycled_block_bytes=%llu "
        "unclaimed_chunk_bytes=%llu chunk_mapped_bytes=%llu "
        "snapshot_reserved_bytes=%llu",
        live_heap ? "live" : "pre_teardown",
        (unsigned long long) usage.raw_owned_bytes,
        (unsigned long long) usage.managed_free_cell_bytes,
        (unsigned long long) usage.raw_free_cell_bytes,
        (unsigned long long) usage.raw_warm_block_bytes,
        (unsigned long long) usage.bump_free_bytes,
        (unsigned long long) usage.recycled_block_bytes,
        (unsigned long long) usage.unclaimed_chunk_bytes,
        (unsigned long long) usage.chunk_mapped_bytes,
        (unsigned long long) snapshot_reserved_bytes);
    for (usize i = 0; i < MAL_GC_PAUSE_REASON_COUNT; ++i) {
        char name[48];
        snprintf(name, sizeof(name), "pause_%s", mal_gc_pause_reason_names[i]);
        mal_gc_print_latency(name, &g->pause_latency[i]);
    }
    mal_gc_print_latency("mark_step", &g->mark_step_latency);
    fprintf(stderr, " minor_pause_p50_ms=%.3f minor_pause_p99_ms=%.3f",
        mal_gc_quantile_ms(&g->minor_pause_quantiles, 0.5),
        mal_gc_quantile_ms(&g->minor_pause_quantiles, 0.99));
    fprintf(stderr, " deferred_sweep_p50_ms=%.3f deferred_sweep_p99_ms=%.3f",
        mal_gc_quantile_ms(&g->deferred_sweep_quantiles, 0.5),
        mal_gc_quantile_ms(&g->deferred_sweep_quantiles, 0.99));
    mal_gc_print_deferred_types(g);
    fprintf(stderr,
        " init_mark_total_ms=%.3f remark_total_ms=%.3f remarks=%llu "
        "sweep_step_total_ms=%.3f sweep_steps=%llu inline_worker_cpu_ms=%.3f "
        "remark_minor_total_ms=%.3f remark_weak_total_ms=%.3f remark_dead_owners=%llu",
        (double) g->init_mark_total_ns / 1.0e6, (double) g->remark_total_ns / 1.0e6,
        (unsigned long long) g->remarks, (double) g->sweep_step_total_ns / 1.0e6,
        (unsigned long long) g->sweep_steps, (double) g->inline_worker_cpu_ns / 1.0e6,
        (double) g->remark_minor_total_ns / 1.0e6,
        (double) g->remark_weak_total_ns / 1.0e6, (unsigned long long) g->remark_dead_owners);
    struct timespec thread_cpu;
    struct timespec process_cpu;
    if (clock_gettime(CLOCK_THREAD_CPUTIME_ID, &thread_cpu) == 0 &&
        clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &process_cpu) == 0) {
        fprintf(stderr, " printing_thread_cpu_ms=%.3f process_cpu_ms=%.3f",
            (double) thread_cpu.tv_sec * 1.0e3 + (double) thread_cpu.tv_nsec / 1.0e6,
            (double) process_cpu.tv_sec * 1.0e3 + (double) process_cpu.tv_nsec / 1.0e6);
    }
    fprintf(stderr, "\n");
    if (getenv("MAL_PROMISE_STATS") != nullptr) {
        fprintf(
            stderr,
            "[promise-stats] job_allocations=%llu job_reuses=%llu "
            "reaction_allocations=%llu reaction_reuses=%llu "
            "direct_capabilities=%llu materialized_fallback_pairs=%llu "
            "direct_intrinsic_creations=%llu direct_async_results=%llu "
            "frame_allocations=%llu frame_reuses=%llu "
            "request_allocations=%llu request_reuses=%llu\n",
            (unsigned long long) mal_promise_job_allocation_count(),
            (unsigned long long) mal_promise_job_reuse_count(),
            (unsigned long long) mal_promise_reaction_allocation_count(),
            (unsigned long long) mal_promise_reaction_reuse_count(),
            (unsigned long long) mal_promise_direct_capability_count(),
            (unsigned long long) mal_promise_direct_fallback_pair_count(),
            (unsigned long long) mal_promise_direct_intrinsic_creation_count(),
            (unsigned long long) mal_promise_direct_async_result_count(),
            (unsigned long long) mal_coroutine_buffer_allocation_count(),
            (unsigned long long) mal_coroutine_buffer_reuse_count(),
            (unsigned long long) mal_async_generator_request_allocation_count(),
            (unsigned long long) mal_async_generator_request_reuse_count()
        );
    }
    if (getenv("MAL_COROUTINE_STATS") != nullptr) {
        fprintf(
            stderr,
            "[coroutine-stats] requests=%llu allocations=%llu reuses=%llu "
            "releases=%llu pooled=%llu dropped=%llu peak_retained_bytes=%llu\n",
            (unsigned long long) mal_coroutine_buffer_request_count(),
            (unsigned long long) mal_coroutine_buffer_allocation_count(),
            (unsigned long long) mal_coroutine_buffer_reuse_count(),
            (unsigned long long) mal_coroutine_buffer_release_count(),
            (unsigned long long) mal_coroutine_buffer_pooled_count(),
            (unsigned long long) mal_coroutine_buffer_dropped_count(),
            (unsigned long long) mal_coroutine_buffer_peak_retained_bytes()
        );
    }
}

static void mal_gc_print_stats_at_exit(void) {
    mal_gc_print_stats_now();
}

static void mal_gc_stats_claim(MalGcState *g) {
    pthread_mutex_lock(&g_gc_stats_mutex);
    if (g_gc_stats_state == nullptr || g_gc_stats_state == &g_gc_stats_snapshot) {
        g_gc_stats_state = g;
        g_gc_stats_owner = true;
        if (!g_gc_stats_atexit_registered) {
            if (atexit(mal_gc_print_stats_at_exit) != 0) abort();
            g_gc_stats_atexit_registered = true;
        }
        atomic_store_explicit(&g_gc_stats_poll_target, g->poll_target, memory_order_relaxed);
        if (getenv("MAL_GC_CONTROL") != nullptr && !g_gc_stats_signal_installed) {
            struct sigaction action = {0};
            action.sa_handler = mal_gc_request_stats_snapshot;
            sigemptyset(&action.sa_mask);
            action.sa_flags = SA_RESTART;
            if (sigaction(SIGUSR1, &action, &g_gc_stats_previous_signal_action) == 0) {
                g_gc_stats_signal_installed = true;
            }
        }
    }
    pthread_mutex_unlock(&g_gc_stats_mutex);
}

static void mal_gc_stats_release(MalVm *vm, MalGcState *g) {
    if (!g_gc_stats_owner) return;
    pthread_mutex_lock(&g_gc_stats_mutex);
    if (g_gc_stats_state == g) {
        if (vm->heap.bytes_allocated > g->allocated_bytes) {
            g->allocated_bytes = vm->heap.bytes_allocated;
        }
        g_gc_stats_snapshot = *g;
        g_gc_stats_state = &g_gc_stats_snapshot;
    }
    g_gc_stats_owner = false;
    atomic_store_explicit(&g_gc_stats_poll_target, nullptr, memory_order_relaxed);
    if (g_gc_stats_signal_installed) {
        sigaction(SIGUSR1, &g_gc_stats_previous_signal_action, nullptr);
        g_gc_stats_signal_installed = false;
        g_gc_stats_snapshot_requested = 0;
    }
    pthread_mutex_unlock(&g_gc_stats_mutex);
}

u64 mal_gc_allocated_bytes(MalVm *vm) {
    return vm->heap.bytes_allocated;
}

u64 mal_gc_collection_count(MalVm *vm) {
    return vm->gc == nullptr ? 0 : vm->gc->collections;
}

usize mal_gc_worker_limit(MalVm *vm) {
    return vm->gc == nullptr ? 0 : vm->gc->worker_limit;
}

/* Auto-collection heap-growth policy: after each collection the program may allocate
 * twice the surviving set again, and at least this floor so a small live set cannot
 * thrash. A fresh heap starts at the floor too. Its first step lands entirely on pages
 * the process has never touched, so a larger one costs short programs page faults,
 * while survival grows the steps of programs that build a large live set anyway. */
#define MAL_GC_MIN_INCREMENT ((usize) 4 * 1024 * 1024)
#define MAL_GC_BOUNDARY_MARGIN ((usize) 16 * 1024 * 1024)
#define MAL_GC_BOUNDARY_BUDGET_MAX (2 * MAL_GC_BOUNDARY_MARGIN)
/* The allocation increment otherwise follows twice the live set, so a large heap
 * carves fresh blocks for hundreds of megabytes of young cells between minors. On
 * native self-compile this cap cut peak footprint by a fifth and the longest minor
 * pause by a third at equal CPU; heaps under half of it never reach it. */
#define MAL_GC_DEFAULT_NURSERY_MAX ((usize) 256 * 1024 * 1024)
// Promotion that justifies a major while the last one left a small live set.
#define MAL_GC_MIN_MAJOR_DEBT ((usize) 16 * 1024 * 1024)

static const char *const mal_gc_census_type_names[MAL_HEAP_TYPE_COUNT] = {
    [MAL_HEAP_PRIMITIVE_WRAPPER_OBJECT] = "primitive_wrapper",
    [MAL_HEAP_STRING] = "string",
    [MAL_HEAP_SYMBOL] = "symbol",
    [MAL_HEAP_BIGINT] = "bigint",
    [MAL_HEAP_OBJECT] = "object",
    [MAL_HEAP_ARGUMENTS_OBJECT] = "arguments",
#if MAL_REALMS
    [MAL_HEAP_SHADOW_REALM_OBJECT] = "shadow_realm",
#endif
    [MAL_HEAP_FUNCTION_OBJECT] = "function",
    [MAL_HEAP_NATIVE_FUNCTION_OBJECT] = "native_function",
    [MAL_HEAP_BOUND_FUNCTION_OBJECT] = "bound_function",
    [MAL_HEAP_ARRAY_OBJECT] = "array",
    [MAL_HEAP_MAP_OBJECT] = "map",
    [MAL_HEAP_SET_OBJECT] = "set",
    [MAL_HEAP_ITERATOR_OBJECT] = "iterator",
    [MAL_HEAP_GENERATOR_OBJECT] = "generator",
    [MAL_HEAP_ASYNC_FUNCTION_STATE] = "async_function_state",
    [MAL_HEAP_ARRAY_BUFFER_OBJECT] = "array_buffer",
    [MAL_HEAP_TYPED_ARRAY_OBJECT] = "typed_array",
    [MAL_HEAP_DATA_VIEW_OBJECT] = "data_view",
    [MAL_HEAP_PROMISE_OBJECT] = "promise",
    [MAL_HEAP_DISPOSABLE_STACK_OBJECT] = "disposable_stack",
    [MAL_HEAP_ITERATOR_HELPER_OBJECT] = "iterator_helper",
    [MAL_HEAP_MODULE_NAMESPACE_OBJECT] = "module_namespace",
    [MAL_HEAP_PROXY_OBJECT] = "proxy",
    [MAL_HEAP_DATE_OBJECT] = "date",
    [MAL_HEAP_TEMPORAL_OBJECT] = "temporal",
    [MAL_HEAP_INTL_OBJECT] = "intl",
    [MAL_HEAP_REGEXP_OBJECT] = "regexp",
    [MAL_HEAP_REGEXP_STRING_ITERATOR_OBJECT] = "regexp_string_iterator",
    [MAL_HEAP_ENV] = "env",
    [MAL_HEAP_SHAPE] = "shape",
    [MAL_HEAP_WEAK_REF_OBJECT] = "weak_ref",
    [MAL_HEAP_FINALIZATION_REGISTRY_OBJECT] = "finalization_registry",
    [MAL_HEAP_RESPONSE_OBJECT] = "response",
    [MAL_HEAP_REQUEST_OBJECT] = "request",
    [MAL_HEAP_HEADERS_OBJECT] = "headers",
    [MAL_HEAP_HEADERS_ITERATOR_OBJECT] = "headers_iterator",
    [MAL_HEAP_BLOB_OBJECT] = "blob",
    [MAL_HEAP_FORM_DATA_OBJECT] = "form_data",
    [MAL_HEAP_FORM_DATA_ITERATOR_OBJECT] = "form_data_iterator",
    [MAL_HEAP_URL_PATTERN_OBJECT] = "url_pattern",
    [MAL_HEAP_URL_OBJECT] = "url",
    [MAL_HEAP_URL_SEARCH_PARAMS_OBJECT] = "url_search_params",
    [MAL_HEAP_URL_SEARCH_PARAMS_ITERATOR_OBJECT] = "url_search_params_iterator",
    [MAL_HEAP_EVENT_TARGET_OBJECT] = "event_target",
    [MAL_HEAP_READABLE_STREAM_OBJECT] = "readable_stream",
    [MAL_HEAP_NODE_ZLIB_OBJECT] = "node_zlib",
    [MAL_HEAP_NODE_CRYPTO_KEY_OBJECT] = "node_crypto_key",
    [MAL_HEAP_NODE_STREAM_STATE_OBJECT] = "node_stream_state",
    [MAL_HEAP_NODE_SQLITE_DATABASE_OBJECT] = "node_sqlite_database",
    [MAL_HEAP_NODE_SQLITE_STATEMENT_OBJECT] = "node_sqlite_statement",
    [MAL_HEAP_NODE_SQLITE_ITERATOR_OBJECT] = "node_sqlite_iterator",
    [MAL_HEAP_NODE_SQLITE_SESSION_OBJECT] = "node_sqlite_session",
    [MAL_HEAP_NODE_SQLITE_TAG_STORE_OBJECT] = "node_sqlite_tag_store",
    [MAL_HEAP_NODE_FS_FILE_HANDLE_OBJECT] = "node_fs_file_handle",
    [MAL_HEAP_NODE_FS_DIR_OBJECT] = "node_fs_dir",
    [MAL_HEAP_FFI_HANDLE_OBJECT] = "ffi_handle",
    [MAL_HEAP_ASYNC_CONTEXT] = "async_context",
    [MAL_HEAP_ASYNC_LOCAL_STORAGE_STATE] = "async_local_storage_state",
    [MAL_HEAP_ASYNC_RESOURCE_STATE] = "async_resource_state",
    [MAL_HEAP_ASYNC_RUN_SCOPE_STATE] = "async_run_scope_state",
    [MAL_HEAP_DYNAMIC_CODE] = "dynamic_code",
    [MAL_HEAP_DYNAMIC_STACK] = "dynamic_stack",
    [MAL_HEAP_PROPERTY_ACCESSORS] = "property_accessors",
    [MAL_HEAP_STRING_CURSOR] = "string_cursor",
    [MAL_HEAP_WEAK_MAP_OBJECT] = "weak_map",
    [MAL_HEAP_WEAK_SET_OBJECT] = "weak_set",
    [MAL_HEAP_PROMISE_COMBINATOR_STATE] = "promise_combinator_state",
};

/* Minor pause phases, remembered owners by kind, and the young survivors the drain
 * traced, by heap type. */
static MAL_RARELY_RUN void mal_gc_print_minor_phases(const MalGcState *g) {
    fprintf(stderr,
        " minor_root_ms=%.3f minor_root_stack_ms=%.3f minor_root_shape_ms=%.3f "
        "minor_remembered_ms=%.3f minor_drain_ms=%.3f minor_weak_ms=%.3f "
        "minor_census_ms=%.3f",
        (double) g->minor_root_ns / 1.0e6, (double) g->minor_root_stack_ns / 1.0e6,
        (double) g->minor_root_shape_ns / 1.0e6, (double) g->minor_remembered_ns / 1.0e6,
        (double) g->minor_drain_ns / 1.0e6, (double) g->minor_weak_ns / 1.0e6,
        (double) g->minor_census_ns / 1.0e6);
    static const char *const kind_names[MAL_GC_REMEMBERED_KIND_COUNT] = {
        [MAL_GC_REMEMBERED_ARRAY] = "array",
        [MAL_GC_REMEMBERED_OBJECT] = "object",
        [MAL_GC_REMEMBERED_ENV] = "env",
        [MAL_GC_REMEMBERED_COLLECTION] = "map",
        [MAL_GC_REMEMBERED_OTHER] = "other",
    };
    for (usize kind = 0; kind < MAL_GC_REMEMBERED_KIND_COUNT; ++kind) {
        const MalGcRememberedKindStats *stats = &g->minor_remembered_kinds[kind];
        const char *name = kind_names[kind];
        if (kind == MAL_GC_REMEMBERED_ARRAY || kind == MAL_GC_REMEMBERED_COLLECTION) {
            fprintf(stderr, " remembered_%s_ms=%.3f", name, (double) stats->ns / 1.0e6);
            continue;
        }
        fprintf(stderr, " remembered_%s_owners=%llu remembered_%s_slots=%llu "
            "remembered_%s_discoveries=%llu remembered_%s_ms=%.3f",
            name, (unsigned long long) stats->owners, name,
            (unsigned long long) stats->slots, name,
            (unsigned long long) stats->discoveries, name, (double) stats->ns / 1.0e6);
    }
    fprintf(stderr,
        " minor_survivor_array_slots=%llu minor_survivor_array_heap_slots=%llu "
        "minor_survivor_primitive_arrays=%llu minor_survivor_primitive_array_slots=%llu "
        "major_array_heap_slots=%llu major_primitive_array_slots=%llu "
        "concurrent_primitive_array_slots=%llu minor_survivor_pointer_free_arrays=%llu "
        "minor_survivor_pointer_free_slots=%llu major_pointer_free_slots=%llu "
        "concurrent_pointer_free_slots=%llu",
        (unsigned long long) g->minor_survivor_array_slots,
        (unsigned long long) g->minor_survivor_array_heap_slots,
        (unsigned long long) g->minor_survivor_primitive_arrays,
        (unsigned long long) g->minor_survivor_primitive_array_slots,
        (unsigned long long) g->major_array_heap_slots,
        (unsigned long long) g->major_primitive_array_slots,
        (unsigned long long) g->concurrent_primitive_array_slots,
        (unsigned long long) g->minor_survivor_pointer_free_arrays,
        (unsigned long long) g->minor_survivor_pointer_free_slots,
        (unsigned long long) g->major_pointer_free_slots,
        (unsigned long long) g->concurrent_pointer_free_slots);
    for (usize type = 0; type < MAL_HEAP_TYPE_COUNT; ++type) {
        if (g->minor_survivors[type] == 0) continue;
        char name[48];
        if (mal_gc_census_type_names[type] != nullptr) {
            snprintf(name, sizeof(name), "%s", mal_gc_census_type_names[type]);
        } else {
            snprintf(name, sizeof(name), "type_%zu", type);
        }
        fprintf(stderr, " minor_survivor_%s_cells=%llu minor_survivor_%s_block_bytes=%llu",
            name, (unsigned long long) g->minor_survivors[type], name,
            (unsigned long long) g->minor_survivor_bytes[type]);
    }
}

/* Per heap type: deferred owners finalized, those that released RAW storage and its
 * bytes, and their estimated finalizer time. The rest of deferred_sweep_ms is block
 * walking, settling and placement. */
static void mal_gc_print_deferred_types(const MalGcState *g) {
    double finalize_ms = 0;
    for (usize type = 0; type < MAL_HEAP_TYPE_COUNT; ++type) {
        const MalGcDeferredTypeStats *stats = &g->deferred_types[type];
        if (stats->cells == 0) continue;
        u64 clock_ns = stats->sampled * g->deferred_sample_clock_ns;
        double estimate_ms = stats->sampled == 0 || stats->sampled_ns <= clock_ns ? 0
            : (double) (stats->sampled_ns - clock_ns) / 1.0e6 *
                (double) stats->cells / (double) stats->sampled;
        finalize_ms += estimate_ms;
        char name[48];
        if (mal_gc_census_type_names[type] != nullptr) {
            snprintf(name, sizeof(name), "%s", mal_gc_census_type_names[type]);
        } else {
            snprintf(name, sizeof(name), "type_%zu", type);
        }
        fprintf(stderr, " deferred_%s_cells=%llu deferred_%s_owning=%llu "
            "deferred_%s_raw_bytes=%llu deferred_%s_est_ms=%.3f",
            name, (unsigned long long) stats->cells, name,
            (unsigned long long) stats->owning, name,
            (unsigned long long) stats->raw_bytes, name, estimate_ms);
    }
    fprintf(stderr, " deferred_finalize_est_ms=%.3f deferred_blocks=%llu", finalize_ms,
        (unsigned long long) g->deferred_blocks);
}

static void mal_gc_census_print_classes(
    const MalHeapCensus *census, const u64 *counts, u64 large_bytes
) {
    const char *separator = "";
    for (usize size_class = 0; size_class < MAL_GC_NUM_SIZE_CLASSES; ++size_class) {
        if (counts[size_class] == 0) continue;
        fprintf(stderr, "%s%u:%llu", separator, census->class_cell_size[size_class],
            (unsigned long long) counts[size_class]);
        separator = ",";
    }
    if (counts[MAL_GC_NUM_SIZE_CLASSES] != 0) {
        fprintf(stderr, "%slarge:%llu/%llu", separator,
            (unsigned long long) counts[MAL_GC_NUM_SIZE_CLASSES],
            (unsigned long long) large_bytes);
    }
    fprintf(stderr, "\n");
}

/* One line per heap type with its cells by size class (`cell_size:count`), then RAW
 * buffers, each class's blocks and free cells, and totals. Every line of one census
 * shares its sample number. */
static MAL_RARELY_RUN void mal_gc_print_census(MalVm *vm, const char *moment) {
    MalHeapCensus *census = malloc(sizeof(*census));
    if (census == nullptr) return;
    mal_heap_census(&vm->heap, census);
    u64 sample = ++g_gc->census_sample;
    u64 managed_count = 0;
    u64 managed_bytes = 0;
    for (usize type = 0; type < MAL_HEAP_TYPE_COUNT; ++type) {
        const u64 *counts = census->cells[type];
        u64 count = counts[MAL_GC_NUM_SIZE_CLASSES];
        u64 bytes = census->large_bytes[type];
        for (usize size_class = 0; size_class < MAL_GC_NUM_SIZE_CLASSES; ++size_class) {
            count += counts[size_class];
            bytes += counts[size_class] * census->class_cell_size[size_class];
        }
        if (count == 0) continue;
        managed_count += count;
        managed_bytes += bytes;
        const char *name = mal_gc_census_type_names[type];
        fprintf(stderr, "[heap-census] schema=1 sample=%llu moment=%s type=",
            (unsigned long long) sample, moment);
        if (name != nullptr) {
            fprintf(stderr, "%s", name);
        } else {
            fprintf(stderr, "heap_type_%zu", type);
        }
        fprintf(stderr, " count=%llu bytes=%llu classes=",
            (unsigned long long) count, (unsigned long long) bytes);
        mal_gc_census_print_classes(census, counts, census->large_bytes[type]);
    }
    u64 raw_count = 0;
    u64 raw_bytes = 0;
    for (usize size_class = 0; size_class <= MAL_GC_NUM_SIZE_CLASSES; ++size_class) {
        raw_count += census->raw_count[size_class];
        raw_bytes += census->raw_bytes[size_class];
    }
    fprintf(stderr, "[heap-census] schema=1 sample=%llu moment=%s type=raw count=%llu "
        "bytes=%llu classes=", (unsigned long long) sample, moment,
        (unsigned long long) raw_count, (unsigned long long) raw_bytes);
    mal_gc_census_print_classes(census, census->raw_count,
        census->raw_bytes[MAL_GC_NUM_SIZE_CLASSES]);
    for (usize size_class = 0; size_class < MAL_GC_NUM_SIZE_CLASSES; ++size_class) {
        if (census->class_blocks[size_class] == 0) continue;
        fprintf(stderr, "[heap-census] schema=1 sample=%llu moment=%s class=%u blocks=%llu "
            "free_cells=%llu free_bytes=%llu\n", (unsigned long long) sample, moment,
            census->class_cell_size[size_class],
            (unsigned long long) census->class_blocks[size_class],
            (unsigned long long) census->class_free_cells[size_class],
            (unsigned long long) census->class_free_cells[size_class] *
                census->class_cell_size[size_class]);
    }
    fprintf(stderr, "[heap-census] schema=1 sample=%llu moment=%s total managed_count=%llu "
        "managed_bytes=%llu raw_count=%llu raw_bytes=%llu\n",
        (unsigned long long) sample, moment, (unsigned long long) managed_count,
        (unsigned long long) managed_bytes, (unsigned long long) raw_count,
        (unsigned long long) raw_bytes);
    free(census);
}

// Most processes exit with their VM still live, so the exit census also runs from atexit.
static void mal_gc_print_census_at_exit(void) {
    if (g_gc == nullptr || g_gc_vm == nullptr || g_gc_vm->gc != g_gc) return;
    if (!g_gc->census_enabled || g_gc->census_exit_printed) return;
    g_gc->census_exit_printed = true;
    mal_gc_print_census(g_gc_vm, "exit");
}

static void mal_gc_census_claim_exit(void) {
    static _Atomic(bool) registered = false;
    if (atomic_exchange_explicit(&registered, true, memory_order_relaxed)) return;
    if (atexit(mal_gc_print_census_at_exit) != 0) abort();
}

MAL_RARELY_RUN void mal_gc_init(MalVm *vm) {
    if (getenv("MAL_GC_GENERATIONAL") != nullptr ||
        getenv("MAL_GC_CONCURRENT") != nullptr ||
        getenv("MAL_GC_MODE") != nullptr ||
        getenv("MAL_GC_OFF") != nullptr) {
        fprintf(stderr, "GC mode flags were removed; Maligator uses one generational collector\n");
        abort();
    }
    MalGcState *g = calloc(1, sizeof(MalGcState));
    if (g == nullptr) abort();
    vm->gc = g;
    g->vm = vm;
    g->process = mal_gc_process_register(mal_gc_current_poll_target());
    g->worker_limit = mal_gc_native_worker_limit(
        &g->worker_quota_status, &g->worker_quota_complete);
    g->poll_target = mal_gc_current_poll_target();
    // MAL_GC_CONCURRENT_OBJECTS=0 leaves objects and arrays to the mutator and edge
    // snapshots, so one binary can measure both protocols.
    const char *concurrent_objects = getenv("MAL_GC_CONCURRENT_OBJECTS");
    g->concurrent_objects = g->worker_limit > 0 &&
        (concurrent_objects == nullptr || strcmp(concurrent_objects, "0") != 0);
    g_gc = g;
    g_gc_vm = vm;
    mal_gc_set_marking(false);
    mal_gc_poll = false;
    mal_perf_stats_init();
    g->major_every = 8;
    g->phase = MAL_GC_PHASE_IDLE;
    vm->gc_stress_enabled = false;
    const char *stress = getenv("MAL_GC_STRESS");
    if (stress != nullptr && stress[0] != '\0' && stress[0] != '0') {
        vm->gc_stress_enabled = true;
        g->stress_interval = atoi(stress);
        if (g->stress_interval < 1) {
            g->stress_interval = 1;
        }
        mal_isolate_request_poll(mal_isolate_locals()); // the next safepoint collects
    }
    g->verify_enabled = getenv("MAL_GC_VERIFY") != nullptr;

    if (getenv("MAL_GC_STATS") != nullptr) {
        g->stats_enabled = true;
        mal_gc_stats_claim(g);
        mal_gc_deferred_stats_start(g);
    }
    g->census_enabled = getenv("MAL_HEAP_CENSUS") != nullptr;
    if (g->census_enabled) mal_gc_census_claim_exit();
    const char *memory_trace = getenv("MAL_GC_MEMORY_TRACE");
    if (memory_trace != nullptr) {
        char *end;
        errno = 0;
        unsigned long long interval = strtoull(memory_trace, &end, 10);
        if (errno != 0 || end == memory_trace || *end != '\0' ||
            memory_trace[0] == '-' || interval == 0 || interval > SIZE_MAX) {
            fprintf(stderr, "MAL_GC_MEMORY_TRACE requires a positive pause interval\n");
            abort();
        }
        g->memory_trace_interval = (usize) interval;
    }
    // Zero removes the cap.
    g->nursery_max_bytes = MAL_GC_DEFAULT_NURSERY_MAX;
    const char *nursery_max = getenv("MAL_GC_NURSERY_MAX_BYTES");
    if (nursery_max != nullptr) {
        char *end;
        errno = 0;
        unsigned long long bytes = strtoull(nursery_max, &end, 10);
        if (errno != 0 || end == nursery_max || *end != '\0' || nursery_max[0] == '-' ||
            (bytes != 0 && bytes < MAL_GC_MIN_INCREMENT) || bytes > SIZE_MAX) {
            fprintf(stderr,
                "MAL_GC_NURSERY_MAX_BYTES requires 0 or an integer of at least %zu bytes\n",
                MAL_GC_MIN_INCREMENT);
            abort();
        }
        g->nursery_max_bytes = (usize) bytes;
    }

    const char *major_every = getenv("MAL_GC_MAJOR_EVERY");
    if (major_every != nullptr) {
        unsigned long v = strtoul(major_every, nullptr, 10);
        if (v >= 1) {
            g->major_every = (u32) v;
            g->major_cadence_fixed = true;
        }
    }
}

void mal_gc_configure_heap(MalVm *vm) {
    MalGcState *g = vm->gc;
    vm->heap.gc_stats = g->stats_enabled;
    if (g->stress_interval == 0) {
        const char *threshold = getenv("MAL_GC_THRESHOLD");
        vm->heap.next_gc_at = threshold != nullptr
            ? (usize) strtoull(threshold, nullptr, 10)
            : MAL_GC_MIN_INCREMENT;
        if (vm->heap.next_gc_at == 0) {
            vm->heap.next_gc_at = 1;
        }
        if (vm->heap.next_gc_at != SIZE_MAX) vm->heap.next_backing_store_gc_at = MAL_GC_MIN_INCREMENT;
    } else if (g->stress_interval == 1) {
        // A longer interval leaves compiled code the cells that it takes itself.
        mal_heap_set_cells_watched(&vm->heap, true);
    }
    // Poisoning dead cells makes a missed root fail before the cell is reused.
    vm->heap.poison_on_free = g->verify_enabled;
    vm->heap.finalize_every_dead_cell = false;
    vm->heap.concurrent_objects = g->concurrent_objects;
    if (g->concurrent_objects) {
        atomic_store_explicit(&mal_heap_concurrent_objects_enabled, true, memory_order_relaxed);
    }
}

void mal_gc_begin_teardown(MalVm *vm) {
    MalGcState *g = vm->gc;
    if (g == nullptr) {
        return;
    }
    if (g_gc != g || g_gc_vm != vm) abort();
    if (g->census_enabled && !g->census_exit_printed) {
        g->census_exit_printed = true;
        mal_gc_print_census(vm, "exit");
    }
    mal_gc_workers_stop(g);
    // No helper runs any more, so buffers they might have read can go.
    mal_heap_set_layout_readers(&vm->heap, false);
    mal_heap_release_retired_raw(&vm->heap);
    g->handback_count = 0;
    mal_gc_process_unregister(g->process);
    g->process = nullptr;
    if (g->stats_enabled) {
        g->heap_usage_before_teardown = mal_heap_usage(&vm->heap);
        g->black_alloc_bytes_before_teardown = vm->heap.black_alloc_bytes;
    }
    // Teardown invalidates published roots, so abandon any unfinished snapshot.
    g->phase = MAL_GC_PHASE_IDLE;
    g->stress_interval = 0;
    g->grey_count = 0;
    g->satb_count = 0;
    mal_gc_set_marking(false);
    mal_heap_set_black_alloc(&vm->heap, false);
    mal_gc_poll = false;
    vm->heap.next_gc_at = SIZE_MAX;
    vm->heap.next_backing_store_gc_at = SIZE_MAX;
}

void mal_gc_set_mutator_busy(MalVm *vm, bool busy) {
    if (vm->gc != nullptr) mal_gc_process_set_busy(vm->gc->process, busy);
}

void mal_gc_set_mutator_waker(MalVm *vm, void (*wake)(void *), void *data) {
    if (vm->gc != nullptr) mal_gc_process_set_waker(vm->gc->process, wake, data);
}

// ---------------------------------------------------------------------------
// Non-moving mark/sweep collector.
//
// Tri-color marking with an explicit grey worklist (no recursion): roots are
// shaded grey, then drained, tracing each cell's outgoing edges. The header mark
// field is the colour. A non-moving sweep then finalizes and reclaims unreached
// cells. Shapes and closure environments are traced through; shapes are not GC
// cells (malloc'd directly), so they are never marked or swept.
// Incremental major mark + sweep are sliced across safepoints; see the cycle
// state machine at the bottom of the file.
// ---------------------------------------------------------------------------

/* Payload loads that race with the mutator's plain stores by design. They are volatile
 * word loads, which the compiler neither tears nor repeats and ThreadSanitizer skips in
 * the functions that carry this attribute. */
#define MAL_GC_RACY_READER __attribute__((no_sanitize("thread")))

/* Whether a claimed cell has no outgoing edge, so claiming it finishes it. Reads only the
 * word after the header. During a concurrent batch the mutator may flatten or slice the
 * string: whichever storage kind this sees, a rope records the children it drops in the
 * snapshot buffer first, and a parent gained after the snapshot needs no tracing here. */
MAL_GC_RACY_READER static inline bool mal_gc_cell_is_leaf(const MalHeapHeader *cell) {
    if (cell->type == MAL_HEAP_BIGINT) return true;
    if (cell->type != MAL_HEAP_STRING) return false;
    static_assert(offsetof(MalString, code_units) == 2 * sizeof(u64), "string flags share the second word");
    MalString prefix;
    u64 flags = ((const volatile u64 *) cell)[1];
    memcpy((u8 *) &prefix + sizeof(u64), &flags, sizeof(flags));
    return prefix.storage != MAL_STRING_STORAGE_DEPENDENT && prefix.storage != MAL_STRING_STORAGE_CONS;
}

/* Claim a cell for the current trace. Returns false when another thread claimed it first.
 * Outside a batch this thread is the only one that writes marks. During one, exactly one
 * thread sees its atomic operation change the bit; the layout bits, which the mutator may
 * be changing in the same byte, are preserved. */
static inline bool mal_gc_claim(MalGcThreadContext *ctx, MalHeapHeader *cell) {
    u8 mark = atomic_load_explicit(&cell->mark, memory_order_relaxed);
    bool shared = ctx->gc->worker_batch_active;
    if (ctx->claimed_mask == MAL_MARK_COLOR) {
        u8 color = ctx->claimed_mark;
        if (!shared) {
            atomic_store_explicit(&cell->mark, (u8) ((mark & ~MAL_MARK_COLOR) | color), memory_order_relaxed);
            return true;
        }
        u8 previous = color != 0
            ? atomic_fetch_or_explicit(&cell->mark, (u8) MAL_MARK_COLOR, memory_order_relaxed)
            : atomic_fetch_and_explicit(&cell->mark, (u8) ~MAL_MARK_COLOR, memory_order_relaxed);
        return !mal_heap_mark_is_current(previous, color);
    }
    // A minor parks the mutator, so nothing but a claim writes a young cell's mark. For a
    // block cell the claim is its bit in the block's young bitmap, which the survivor has
    // to leave anyway; the winner alone then writes the mark.
    if (!shared) {
        mal_heap_note_minor_survivor(cell, mark);
    } else if ((mark & MAL_MARK_BLOCK) == 0) {
        u8 previous = atomic_fetch_or_explicit(&cell->mark, (u8) MAL_MARK_OLD, memory_order_relaxed);
        return !mal_heap_mark_is_old(previous);
    } else if (!mal_heap_claim_shared_minor_survivor(cell)) {
        return false;
    }
    atomic_store_explicit(&cell->mark, mark | MAL_MARK_OLD, memory_order_relaxed);
    return true;
}

/* Whether a claimed Array has nothing left to trace: a prototype that is marked already, no
 * fields, and at most the four elements of a range or a position, without a cell among them.
 * Programs that keep these have mostly them, and reading the elements here costs less than
 * queueing the Array. A helper beside the running program can't read them like this. */
static inline bool mal_gc_array_is_leaf(const MalGcThreadContext *ctx, const MalHeapHeader *cell) {
    if (ctx->trace_worker != nullptr && ctx->gc->worker_batch_concurrent) return false;
    const MalArrayObject *array = (const MalArrayObject *) cell;
    const u32 count = array->elements == nullptr ? 0 : array->dense_count;
    if (count > 4 || array->object.storage_kind != MAL_OBJECT_DEFERRED ||
        mal_gc_type_hook_load(g_type_tracers[MAL_HEAP_ARRAY_OBJECT]) != nullptr) return false;
    for (u32 i = 0; i < count; i++) {
        if (mal_value_is_heap(array->elements[i])) return false;
    }
    const MalObject *prototype = mal_object_prototype(&array->object);
    return prototype == nullptr || prototype->header.storage == MAL_HEAP_STORAGE_IMMORTAL ||
        mal_gc_mark_is_claimed(ctx, atomic_load_explicit(&prototype->header.mark, memory_order_relaxed));
}

/** Shade a cell grey: a managed, non-immortal cell reached for the first time.
 * In verify mode it instead asserts the cell is already marked — a reachable but
 * unmarked cell means a trace edge was missed. */
static __attribute__((noinline)) void mal_gc_shade_slow(
    MalGcThreadContext *ctx, MalHeapHeader *cell
) {
    if (__builtin_expect(ctx->verifying, 0)) {
        if (mal_heap_cell_reclaimed(cell)) {
            fprintf(stderr, "[gc verify] live cell (source type=%d) points to a freed "
                "cell type=%d: a root or trace edge was missed, the target was swept "
                "while still reachable\n", ctx->verify_source, cell->type);
            abort();
        }
        return;
    }
    if (!mal_gc_claim(ctx, cell) || mal_gc_cell_is_leaf(cell) ||
        (cell->type == MAL_HEAP_ARRAY_OBJECT && mal_gc_array_is_leaf(ctx, cell))) return;
    mal_gc_grey_push_in(ctx, cell);
}

/* Most traced edges reach cells this collection already marked; they return without
 * a call. A freed cell never looks marked, so the slow path still reports it. */
static inline __attribute__((always_inline)) void mal_gc_shade_cell_in(
    MalGcThreadContext *ctx, MalHeapHeader *cell
) {
    if (mal_gc_mark_is_claimed(ctx, atomic_load_explicit(&cell->mark, memory_order_relaxed)) ||
        cell->storage == MAL_HEAP_STORAGE_IMMORTAL) return;
    mal_gc_shade_slow(ctx, cell);
}

static inline __attribute__((always_inline)) void mal_gc_shade_in(
    MalGcThreadContext *ctx, MalHeapHeader *cell
) {
    if (cell != nullptr) mal_gc_shade_cell_in(ctx, cell);
}

static inline void mal_gc_mark_value_in(MalGcThreadContext *ctx, MalValue value) {
    if (mal_value_is_heap(value)) mal_gc_shade_cell_in(ctx, mal_value_to_heap(value));
}

void mal_gc_mark_value(MalValue value) {
    mal_gc_mark_value_in(&g_gc_thread, value);
}

/** Whether a value is live for weak-reference purposes: a non-heap or immortal
 * value is always live; a managed cell is live iff the main mark reached it. */
static bool mal_gc_is_marked(MalValue value) {
    if (!mal_value_is_heap(value)) {
        return true;
    }
    MalHeapHeader *cell = mal_value_to_heap(value);
    if (cell->storage == MAL_HEAP_STORAGE_IMMORTAL) return true;
    return mal_gc_mark_is_claimed(&g_gc_thread, cell->mark);
}

static void mal_gc_mark_values_in(MalGcThreadContext *ctx, const MalValue *values, i32 count) {
    if (values == nullptr) {
        return;
    }
    // No claim changes these two, which the compiler can't tell.
    const u8 mask = ctx->claimed_mask;
    const u8 claimed = ctx->claimed_mark;
    for (const MalValue *end = values + (count < 0 ? 0 : count); values != end; values++) {
        const MalValue value = *values;
        if (!mal_value_is_heap(value)) continue;
        MalHeapHeader *cell = mal_value_to_heap(value);
        if ((atomic_load_explicit(&cell->mark, memory_order_relaxed) & mask) == claimed ||
            cell->storage == MAL_HEAP_STORAGE_IMMORTAL) continue;
        mal_gc_shade_slow(ctx, cell);
    }
}

void mal_gc_mark_values(const MalValue *values, i32 count) {
    mal_gc_mark_values_in(&g_gc_thread, values, count);
}

static inline void mal_gc_mark_object_in(MalGcThreadContext *ctx, MalObject *object) {
    if (object != nullptr) {
        mal_gc_shade_in(ctx, &object->header);
    }
}

static void mal_gc_mark_string_in(MalGcThreadContext *ctx, MalString *string) {
    if (string != nullptr) {
        mal_gc_shade_in(ctx, &string->header);
    }
}

static void mal_gc_mark_string(MalString *string) {
    mal_gc_mark_string_in(&g_gc_thread, string);
}

static void mal_gc_trace_table_in(MalGcThreadContext *ctx, MalTable *table) {
    if (table == nullptr) {
        return;
    }
    // A parked mutator leaves the rows stable. Only accessors own a sidecar,
    // so the collector can visit the stored edges without decoding a descriptor.
    for (u32 i = 0; i < table->entry_count; ++i) {
        const MalTableEntry *row = &table->entries[i];
        u64 key = row->key;
        u64 kind = key & MAL_TABLE_KIND_MASK;
        if (kind == 0) continue;
        if (kind != MAL_TABLE_INDEX) mal_gc_mark_value_in(ctx, mal_table_key_value(key));
        if (key & ((u64) MAL_PROPERTY_ACCESSOR << MAL_TABLE_FLAGS_SHIFT)) {
            const MalPropertyAccessors *accessors = row->payload.data;
            mal_gc_mark_value_in(ctx, accessors->getter);
            mal_gc_mark_value_in(ctx, accessors->setter);
        } else {
            mal_gc_mark_value_in(ctx, row->payload.value);
        }
    }
}

static void mal_gc_trace_map_in(MalGcThreadContext *ctx, MalMapStorage *storage) {
    MalMapKeyDomain domain = mal_map_storage_key_domain(storage);
    bool trace_keys = domain != MAL_MAP_KEYS_INT32 && domain != MAL_MAP_KEYS_NUMBER;
    MalMapIter iter;
    mal_map_iter_init(&iter, storage);
    MalValue key, value;
    while (mal_map_iter_next(&iter, &key, &value)) {
        if (trace_keys) mal_gc_mark_value_in(ctx, key);
        mal_gc_mark_value_in(ctx, value);
    }
}

static void mal_gc_trace_env_in(MalGcThreadContext *ctx, MalEnv *env) {
    if (env != nullptr) mal_gc_shade_in(ctx, &env->header);
}

static void mal_gc_trace_env(MalEnv *env) {
    mal_gc_trace_env_in(&g_gc_thread, env);
}

void mal_gc_satb_record_env(MalEnv *env) {
    if (env != nullptr) mal_gc_satb_record(mal_value_from_heap(&env->header));
}

typedef void (*MalGcFrameValueVisitor)(MalValue value);

static void mal_gc_visit_snapshot_registers(
    const MalValue *registers, i32 slot_count, const u32 *trace_mask,
    MalGcFrameValueVisitor visit) {
    if (trace_mask == nullptr) {
        for (i32 slot = 0; slot < slot_count; slot++) visit(registers[slot]);
        return;
    }
    for (i32 base = 0; base < slot_count;) {
        u32 bits = *trace_mask++;
        i32 remaining = slot_count - base;
        if (remaining < 32) bits &= (1u << remaining) - 1;
        while (bits != 0) {
            visit(registers[base + __builtin_ctz(bits)]);
            bits &= bits - 1;
        }
        base += remaining < 32 ? remaining : 32;
    }
}

void mal_coroutine_clear_snapshot(MalValue *registers, i32 slot_count, const u32 *trace_mask) {
    // The restored values have moved to native locals. Shade the old heap edges
    // before clearing them; there is no safepoint between the two loops.
    if (mal_gc_marking_active) {
        mal_gc_visit_snapshot_registers(registers, slot_count, trace_mask, mal_gc_satb_record);
    }
    for (i32 slot = 0; slot < slot_count; slot++) registers[slot] = MAL_VALUE_UNDEFINED;
}

static void mal_gc_visit_frame_registers(
    MalVmFrame *frame,
    MalGcFrameValueVisitor visit) {
    if (frame->function == nullptr || frame->registers == nullptr) {
        return;
    }
    mal_gc_visit_snapshot_registers(
        frame->registers, frame->compiled_register_count, frame->compiled_trace_mask, visit);
}

static void mal_gc_trace_frame_metadata_in(MalGcThreadContext *ctx, MalVmFrame *frame) {
    // An ignored result promise must not release an activation still executing here.
    if (frame->coroutine != nullptr) mal_gc_shade_in(ctx, frame->coroutine);
    mal_gc_mark_values_in(ctx, frame->arguments, frame->argument_count);
    mal_gc_mark_value_in(ctx, frame->this_value);
    mal_gc_mark_value_in(ctx, frame->callee);
    mal_gc_trace_env_in(ctx, frame->env);
}

static void mal_gc_trace_frame_in(MalGcThreadContext *ctx, MalVmFrame *frame) {
    mal_gc_visit_frame_registers(frame, mal_gc_mark_value);
    mal_gc_trace_frame_metadata_in(ctx, frame);
}

/* SATB teardown/resume shade: see gc.h. Mirrors mal_gc_trace_frame_in but records
 * each edge into the SATB snapshot. Only reached while marking
 * is active (call sites gate on mal_gc_marking_active). Compact lexical links are
 * frame-owned edges, so record the full chain before the frame disappears. */
void mal_gc_satb_shade_frame(MalVmFrame *frame) {
    if (frame->coroutine != nullptr) {
        mal_gc_satb_record(mal_value_from_heap(frame->coroutine));
    }
    mal_gc_visit_frame_registers(frame, mal_gc_satb_record);
    if (frame->arguments != nullptr) {
        for (i32 i = 0; i < frame->argument_count; ++i) {
            mal_gc_satb_record(frame->arguments[i]);
        }
    }
    mal_gc_satb_record(frame->this_value);
    mal_gc_satb_record(frame->callee);
    mal_gc_satb_record_env(frame->env);
}

/** The fields of an object whose shape is initialized. */
static inline __attribute__((always_inline)) void mal_gc_mark_fields_in(
    MalGcThreadContext *ctx, const MalValue *fields, u32 count
) {
    for (u32 i = 0; i < count; ++i) mal_gc_mark_value_in(ctx, fields[i]);
}

/** Common edges of every MalObject-based cell: prototype, inline slots, overflow.
 * The shape tree is malloc-owned, but its property atoms are heap strings. Every key
 * of every shape is an ADD transition key of the heap's tree, which the root scan
 * marks, so only the verifier visits them per object, to catch a key the tree lost. */
static inline __attribute__((always_inline)) void mal_gc_trace_object_common_in(
    MalGcThreadContext *ctx, MalObject *object
) {
    const MalShape *shape = mal_object_shape(object);
    assert(object->shape_word == 0 || (object->shape_word & MAL_OBJECT_RECORDED) ==
        (object->storage_kind >= MAL_OBJECT_EMBEDDED ? MAL_OBJECT_RECORDED : 0));
    assert((object->shape_word & MAL_OBJECT_HOLDS_FIELDS) == 0 || (object->storage_kind == MAL_OBJECT_EXTERNAL &&
        mal_object_fields(object) == (const u8 *) (object + 1) + sizeof(void *)));
    assert((object->shape_word & MAL_OBJECT_FIELDS_BESIDE) == 0 || (object->storage_kind == MAL_OBJECT_EMBEDDED &&
        (object->header.type == MAL_HEAP_OBJECT || mal_value_is_callable(mal_value_from_object(object)))));
    assert(object->shape_word == 0 || mal_object_is_observed(object) ||
        !(object->is_prototype || object->watched_method_proto || object->primordial_locked));
    assert(object->storage_kind != MAL_OBJECT_DEFERRED || shape == nullptr ||
        (shape->inline_count == 0 && object->slot_capacity == 0));
    // A cell found on the stack may have been abandoned before its constructor ran.
    u32 count = shape == nullptr ? 0 : shape->slot_end;
    if (__builtin_expect(ctx->verifying, 0) && shape != nullptr) {
        const MalValue *fields = object->slot_capacity == 0 ? nullptr : mal_object_fields(object);
        assert(fields == nullptr || count <= object->slot_capacity);
        for (u32 i = 0; i < shape->inline_count; ++i) {
            const MalShapeProp *prop = &shape->props[i];
            mal_gc_mark_value_in(ctx, prop->key);
            // A reader that takes the field for a value would hand the cell to the program.
            assert(fields == nullptr || (prop->attrs & MAL_PROPERTY_ACCESSOR) ||
                !mal_value_is_heap_type(fields[prop->slot], MAL_HEAP_PROPERTY_ACCESSORS));
        }
    }
    if (object->storage_kind == MAL_OBJECT_COMPACT) {
        mal_gc_mark_object_in(ctx, mal_object_prototype(object));
        if (object->slot_capacity != 0) mal_gc_mark_fields_in(ctx, mal_object_fields_nonempty(object), count);
        return;
    }
    if (object->storage_kind == MAL_OBJECT_DEFERRED) {
        mal_gc_mark_object_in(ctx, mal_object_prototype(object));
        return;
    }
    const MalObjectStorage *storage = mal_object_storage_const(object);
    mal_gc_mark_object_in(ctx, storage->prototype);
    if (shape == nullptr) return;
    if (storage->fields != nullptr) mal_gc_mark_fields_in(ctx, storage->fields, count);
    if (storage->overflow != nullptr) mal_gc_trace_table_in(ctx, storage->overflow);
}

static void mal_gc_trace_coroutine_frame_in(
    MalGcThreadContext *ctx, MalVmFrame *frame, MalGeneratorState state
) {
    // Completion releases the buffers.
    if (state == MAL_GENERATOR_COMPLETED) return;
    if (frame->function != nullptr) {
        if (mal_vm_is_dynamic_function(frame->function_index)) {
            MalDynamicCode *code = mal_vm_dynamic_code(ctx->vm, frame->function_index);
            mal_gc_shade_in(ctx, &code->header);
        }
        frame->function = mal_vm_function(ctx->vm, frame->function_index);
    }
    mal_gc_trace_frame_in(ctx, frame);
}

/*
 * Concurrent object marking: helpers read ordinary objects and arrays while the mutator
 * runs. A seqlock in the mark byte's layout bits (see mal_heap_layout_begin) brackets
 * every change that moves, retypes or frees their traced slots; a reader validates it
 * before dereferencing a sidecar and after reading the slots, and hands the cell back to
 * the mutator on any change. Single-slot stores need no bracket: SATB records the value a
 * store removes, and a value stored after the snapshot began needs no tracing here.
 * Slots past the published count hold undefined or holes (mal_object_clear_spare_slots,
 * mal_array_object_clear_spare), and RAW buffers stay allocated until the batch is
 * collected, so a stale read is always a valid value.
 *
 * Shape keys are not marked here: every key of every shape is an ADD transition key of
 * the heap's tree, which init mark and remark visit as roots.
 *
 * ThreadSanitizer skips the racy payload loads (see MAL_GC_RACY_READER) and still checks
 * the mark-byte seqlock, the stop flag and the batch protocol, which stay atomic.
 */
// Large arrays poll the stop request at this stride, so a joining mutator waits briefly.
#define MAL_GC_CONCURRENT_ARRAY_STRIDE 4096

/* A read validates against the cell's version and against the heap's bracket count: the
 * four version bits repeat after 16 brackets, which a descheduled helper can sleep
 * through. The count read first may be stale, which only makes the check stricter. */
typedef struct MalGcLayoutRead {
    MalHeapHeader *cell;
    const u64 *epoch;
    u64 epoch_begin;
    u8 version;
} MalGcLayoutRead;

#define MAL_GC_LAYOUT_VERSIONS 16

MAL_GC_RACY_READER static inline MalGcLayoutRead mal_gc_layout_read_begin(
    MalGcThreadContext *ctx, MalHeapHeader *cell
) {
    const u64 *epoch = &ctx->vm->heap.layout_epoch;
    u64 epoch_begin = *(const volatile u64 *) epoch;
    u8 version = atomic_load_explicit(&cell->mark, memory_order_acquire);
    return (MalGcLayoutRead) {cell, epoch, epoch_begin, version};
}

MAL_GC_RACY_READER static inline bool mal_gc_layout_read_valid(const MalGcLayoutRead *read) {
    // Seeing the version a bracket's release left makes that bracket's count visible too.
    atomic_thread_fence(memory_order_acquire);
    u8 now = atomic_load_explicit(&read->cell->mark, memory_order_relaxed);
    atomic_thread_fence(memory_order_acquire);
    u64 epoch_now = *(const volatile u64 *) read->epoch;
    return ((read->version ^ now) & MAL_MARK_LAYOUT_BITS) == 0 &&
        epoch_now - read->epoch_begin < MAL_GC_LAYOUT_VERSIONS;
}

MAL_GC_RACY_READER static inline uptr mal_gc_racy_pointer(const void *address) {
    return *(const volatile uptr *) address;
}

MAL_GC_RACY_READER static inline MalValue mal_gc_racy_value(const MalValue *address) {
    return *(const volatile MalValue *) address;
}

/** The flag never changes, but the mutator can write the hint of a private name beside it. */
MAL_GC_RACY_READER static inline MalString *mal_gc_racy_symbol_description(const MalSymbol *symbol) {
    return symbol->is_private ? nullptr : symbol->description;
}

/* A child allocated during the batch is born marked. Acquire the allocator's mark
 * before inspecting any other header bytes, including an immortal cell's storage. */
MAL_GC_RACY_READER static void mal_gc_shade_racy(MalGcThreadContext *ctx, MalValue value) {
    if (!mal_value_is_heap(value)) return;
    MalHeapHeader *cell = mal_value_to_heap(value);
    u8 mark = atomic_load_explicit(&cell->mark, memory_order_acquire);
    if (mal_gc_mark_is_claimed(ctx, mark) ||
        cell->storage == MAL_HEAP_STORAGE_IMMORTAL) return;
    mal_gc_shade_slow(ctx, cell);
}

/* Returns how many of the values were heap values. */
MAL_GC_RACY_READER static u32 mal_gc_shade_racy_values(
    MalGcThreadContext *ctx, const MalValue *values, u32 count
) {
    u32 heap_values = 0;
    for (u32 i = 0; i < count; i++) {
        MalValue value = mal_gc_racy_value(&values[i]);
        heap_values += mal_value_is_heap(value);
        mal_gc_shade_racy(ctx, value);
    }
    return heap_values;
}

/* Reads and shades an object's or array's prototype, named fields and dense elements.
 * Returns false when the cell must be traced by the mutator instead: its layout changed
 * during the read, it has an overflow table, or the owner asked helpers to stop. Edges
 * shaded before such a return stay marked, which only retains them for this cycle. */
MAL_GC_RACY_READER static bool mal_gc_trace_object_racy(MalGcThreadContext *ctx, MalObject *object) {
    MalHeapHeader *cell = &object->header;
    bool is_array = cell->type == MAL_HEAP_ARRAY_OBJECT;
    MalArrayObject *array = (MalArrayObject *) object;
    MalGcLayoutRead read = mal_gc_layout_read_begin(ctx, cell);
    if ((read.version & MAL_MARK_LAYOUT_BUSY) != 0) return false;

    static_assert(sizeof(MalObject) == sizeof(u64) + sizeof(void *), "object prefix layout");
    MalObject prefix;
    u64 prefix_word = *(const volatile u64 *) object;
    memcpy(&prefix, &prefix_word, sizeof(prefix_word));
    const MalShape *shape = mal_shape_of_word(mal_gc_racy_pointer(&object->shape_word));
    uptr word = mal_gc_racy_pointer(object + 1);
    const MalValue *elements = nullptr;
    u32 element_count = 0;
    bool pointer_free = false;
    if (is_array) {
        elements = (const MalValue *) mal_gc_racy_pointer(&array->elements);
        u32 capacity = *(const volatile u32 *) &array->capacity;
        u32 dense = *(const volatile u32 *) &array->dense_count;
        element_count = elements == nullptr ? 0 : dense < capacity ? dense : capacity;
        pointer_free = ((const volatile MalArrayObject *) array)->dense_pointer_free;
    }
    if (!mal_gc_layout_read_valid(&read)) return false;

    // The storage kind and the word after the prefix now agree. An array's dense fields
    // follow that word, so only deferred and external named storage is expected there.
    if (is_array && prefix.storage_kind != MAL_OBJECT_DEFERRED &&
        prefix.storage_kind != MAL_OBJECT_EXTERNAL) {
        return false;
    }
    MalObject *prototype = nullptr;
    const MalValue *fields = nullptr;
    u32 field_slots = prefix.slot_capacity;
    switch (prefix.storage_kind) {
        case MAL_OBJECT_COMPACT:
            prototype = (MalObject *) word;
            if (field_slots != 0) fields = (const MalValue *) ((u8 *) (object + 1) + sizeof(void *));
            break;
        case MAL_OBJECT_DEFERRED:
            prototype = (MalObject *) word;
            field_slots = 0;
            break;
        case MAL_OBJECT_EMBEDDED:
        case MAL_OBJECT_EXTERNAL: {
            const MalObjectStorage *storage = prefix.storage_kind == MAL_OBJECT_EMBEDDED
                ? (const MalObjectStorage *) (object + 1) : (const MalObjectStorage *) word;
            prototype = (MalObject *) mal_gc_racy_pointer(&storage->prototype);
            fields = (const MalValue *) mal_gc_racy_pointer(&storage->fields);
            uptr overflow = mal_gc_racy_pointer(&storage->overflow);
            if (!mal_gc_layout_read_valid(&read) || overflow != 0) return false;
            break;
        }
        default:
            return false;
    }
    if (mal_gc_test_trace_object_hook != nullptr) mal_gc_test_trace_object_hook(cell);
    if (prototype != nullptr) mal_gc_shade_racy(ctx, mal_value_from_heap(&prototype->header));
    if (shape != nullptr && fields != nullptr) {
        u32 count = shape->slot_end < field_slots ? shape->slot_end : field_slots;
        mal_gc_shade_racy_values(ctx, fields, count);
    }
    if (is_array && pointer_free) {
        ctx->trace_worker->batch_pointer_free_slots += element_count;
        ctx->trace_worker->batch_array_traces++;
    } else if (is_array) {
        u32 heap_values = 0;
        for (u32 start = 0; start < element_count; start += MAL_GC_CONCURRENT_ARRAY_STRIDE) {
            if (atomic_load_explicit(&ctx->gc->worker_stop, memory_order_relaxed)) return false;
            u32 rest = element_count - start;
            heap_values += mal_gc_shade_racy_values(ctx, elements + start,
                rest < MAL_GC_CONCURRENT_ARRAY_STRIDE ? rest : MAL_GC_CONCURRENT_ARRAY_STRIDE);
        }
        ctx->trace_worker->batch_array_traces++;
        ctx->trace_worker->batch_array_slots += element_count;
        if (heap_values == 0) ctx->trace_worker->batch_primitive_array_slots += element_count;
    } else {
        ctx->trace_worker->batch_object_traces++;
    }
    return mal_gc_layout_read_valid(&read);
}

static void mal_gc_hand_back(MalGcWorker *worker, MalHeapHeader *cell) {
    if (worker->handback_count == worker->handback_capacity) {
        usize capacity = worker->handback_capacity == 0 ? 64 : worker->handback_capacity * 2;
        MalHeapHeader **cells = realloc(worker->handback, capacity * sizeof(MalHeapHeader *));
        if (cells == nullptr) abort();
        worker->handback = cells;
        worker->handback_capacity = capacity;
    }
    worker->handback[worker->handback_count++] = cell;
}

static void mal_gc_trace_cell_in(MalGcThreadContext *ctx, MalHeapHeader *cell) {
    // Only concurrent object marking admits these kinds to a concurrent batch.
    if ((cell->type == MAL_HEAP_OBJECT || cell->type == MAL_HEAP_ARRAY_OBJECT) &&
        ctx->trace_worker != nullptr && !ctx->trace_worker->owner_inline &&
        ctx->gc->worker_batch_concurrent) {
        if (!mal_gc_trace_object_racy(ctx, (MalObject *) cell)) {
            mal_gc_hand_back(ctx->trace_worker, cell);
        }
        return;
    }
    switch (cell->type) {
        case MAL_HEAP_DYNAMIC_STACK: {
            const MalStackTrace *trace = ((MalDynamicStack *) cell)->trace;
            for (; trace != nullptr; trace = trace->async_parent) {
                for (i32 i = 0; i < trace->frame_count; i++) {
                    MalDynamicCode *code = mal_vm_dynamic_code(ctx->vm, trace->frames[i].function_index);
                    if (code != nullptr) mal_gc_shade_in(ctx, &code->header);
                }
            }
            return;
        }
        case MAL_HEAP_DYNAMIC_CODE: {
            MalDynamicCode *code = (MalDynamicCode *) cell;
            if (code->mark_state != nullptr) code->mark_state(code);
            for (i32 i = 0; i < code->image.function_count; i++)
                mal_gc_mark_value_in(ctx, code->metadata[i].values[MAL_FUNCTION_NAME_SLOT]);
            return;
        }
        case MAL_HEAP_STRING: {
            MalString *string = (MalString *) cell;
            if (string->storage == MAL_STRING_STORAGE_DEPENDENT) {
                mal_gc_mark_string_in(ctx, string->parent);
            } else if (string->storage == MAL_STRING_STORAGE_CONS) {
                mal_gc_mark_string_in(ctx, string->left);
                mal_gc_mark_string_in(ctx, string->right);
            }
            return;
        }
        case MAL_HEAP_STRING_CURSOR: {
            MalStringIterator *iterator = ((MalStringCursor *) cell)->iterator;
            if (iterator != nullptr) {
                mal_gc_mark_string_in(ctx, (MalString *) iterator->current.string);
                for (usize i = 0; i < iterator->count; i++) {
                    mal_gc_mark_string_in(ctx, (MalString *) iterator->stack[i].string);
                }
            }
            return;
        }
        case MAL_HEAP_BIGINT:
            return; // leaves (code_units / digits are non-pointer payload)
        case MAL_HEAP_SYMBOL:
            mal_gc_mark_string_in(ctx, mal_gc_racy_symbol_description((const MalSymbol *) cell));
            return;
        case MAL_HEAP_PROPERTY_ACCESSORS: {
            const MalShapedAccessors *pair = (const MalShapedAccessors *) cell;
            mal_gc_mark_value_in(ctx, pair->accessors.getter);
            mal_gc_mark_value_in(ctx, pair->accessors.setter);
            return;
        }
        case MAL_HEAP_ENV: {
            // Binding storage traces its own slots without consulting the function table.
            MalEnv *env = (MalEnv *) cell;
            if (ctx->trace_worker != nullptr && !ctx->trace_worker->owner_inline &&
                ctx->gc->worker_batch_concurrent && mal_gc_test_trace_env_hook != nullptr) {
                mal_gc_test_trace_env_hook(env);
            }
            mal_gc_trace_env_in(ctx, env->parent);
            for (i32 i = 0; i < env->slot_count; ++i) {
                mal_gc_mark_value_in(ctx, env->slots[i]);
            }
            return;
        }
        case MAL_HEAP_ASYNC_FUNCTION_STATE: {
            MalAsyncFunctionState *state = (MalAsyncFunctionState *) cell;
            mal_gc_mark_value_in(ctx, state->activation.promise);
            if (state->activation.awaited_by != nullptr) mal_gc_shade_in(ctx, state->activation.awaited_by);
            mal_gc_trace_coroutine_frame_in(ctx, &state->activation.frame, state->activation.state);
            return;
        }
        case MAL_HEAP_PROMISE_COMBINATOR_STATE: {
            MalPromiseCombinatorState *state = (MalPromiseCombinatorState *) cell;
            mal_gc_mark_value_in(ctx, state->promise);
            mal_gc_mark_value_in(ctx, state->values);
            return;
        }
        case MAL_HEAP_ASYNC_CONTEXT: {
            MalAsyncContext *context = (MalAsyncContext *) cell;
            if (context->parent != nullptr) {
                mal_gc_shade_in(ctx, &context->parent->header);
            }
            if (context->storage != nullptr) {
                mal_gc_shade_in(ctx, &context->storage->header);
            }
            mal_gc_mark_value_in(ctx, context->store);
            return;
        }
        case MAL_HEAP_ASYNC_LOCAL_STORAGE_STATE: {
            MalAsyncLocalStorageState *state =
                (MalAsyncLocalStorageState *) cell;
            mal_gc_mark_value_in(ctx, state->default_value);
            mal_gc_mark_value_in(ctx, state->name);
            return;
        }
        case MAL_HEAP_ASYNC_RESOURCE_STATE: {
            MalAsyncResourceState *state = (MalAsyncResourceState *) cell;
            if (state->context != nullptr) {
                mal_gc_shade_in(ctx, &state->context->header);
            }
            return;
        }
        case MAL_HEAP_ASYNC_RUN_SCOPE_STATE: {
            MalAsyncRunScopeState *state = (MalAsyncRunScopeState *) cell;
            if (state->storage != nullptr) {
                mal_gc_shade_in(ctx, &state->storage->header);
            }
            mal_gc_mark_value_in(ctx, state->previous_store);
            return;
        }
        default:
            break;
    }

    MalObject *object = (MalObject *) cell;
    mal_gc_trace_object_common_in(ctx, object);

    // Host/runtime-registered per-type tracers (e.g. the fetch Headers name/value
    // list) — marks edges the engine has no type knowledge of.
    MalGcTracer tracer = mal_gc_type_hook_load(g_type_tracers[cell->type]);
    if (tracer != nullptr) tracer(cell);

    switch (cell->type) {
        case MAL_HEAP_ARGUMENTS_OBJECT: {
            MalArgumentsObject *arguments = (MalArgumentsObject *) cell;
            mal_gc_mark_values_in(ctx, arguments->elements, (i32) arguments->dense_count);
            mal_gc_trace_env_in(ctx, arguments->env);
            break;
        }
        case MAL_HEAP_ARRAY_OBJECT: {
            // Dense element vector: trace the live region [0, dense_count). Hole
            // sentinels are static (non-pointer) values, so marking them is a no-op.
            MalArrayObject *array = (MalArrayObject *) cell;
            if (array->elements != nullptr) {
                bool measure = ctx->trace_worker == nullptr;
                u32 slots = array->dense_count;
                bool minor_trace = !ctx->gc->major_collection && !ctx->verifying;
                // After a minor trace no element is young. A frontier capped below a
                // longer vector still covers a prefix.
                u32 frontier = slots <= MAL_ARRAY_MINOR_SCAN_MAX ? slots : MAL_ARRAY_MINOR_SCAN_MAX;
                // Verification reads pointer-free vectors too, so a missed clear
                // surfaces as an edge to a freed cell.
                if (array->dense_pointer_free && !ctx->verifying) {
                    if (minor_trace) array->minor_scan_start = frontier;
                    if (measure && ctx->gc->stats_enabled && ctx->gc->major_collection) {
                        ctx->gc->major_pointer_free_slots += slots;
                    }
                    break;
                }
                measure = measure && ctx->gc->stats_enabled && ctx->gc->in_mark_step &&
                    !ctx->verifying;
                u32 scan_start = minor_trace && array->minor_scan_start <= slots
                    ? array->minor_scan_start : 0;
                u64 start_ns = measure ? mal_monotonic_now_ns() : 0;
                mal_gc_mark_values_in(ctx, array->elements + scan_start, (i32) (slots - scan_start));
                if (minor_trace) array->minor_scan_start = frontier;
                if (measure) {
                    u64 elapsed = mal_monotonic_now_ns() - start_ns;
                    u64 heap_slots = 0;
                    for (u32 i = 0; i < slots; ++i) {
                        heap_slots += mal_value_is_heap(array->elements[i]);
                    }
                    ctx->gc->major_array_heap_slots += heap_slots;
                    if (heap_slots == 0) ctx->gc->major_primitive_array_slots += slots;
                    ctx->gc->major_array_trace_slots += slots;
                    ctx->gc->major_array_trace_ns += elapsed;
                    if (elapsed > ctx->gc->max_major_array_trace_ns) {
                        ctx->gc->max_major_array_trace_ns = elapsed;
                    }
                    if (slots > ctx->gc->max_major_array_trace_slots)
                        ctx->gc->max_major_array_trace_slots = slots;
                }
            }
            break;
        }
        case MAL_HEAP_FUNCTION_OBJECT: {
            MalFunctionObject *function = (MalFunctionObject *) cell;
            if (mal_vm_is_dynamic_function(function->function_index)) {
                MalDynamicCode *code = mal_vm_dynamic_code(ctx->vm, function->function_index);
                mal_gc_shade_in(ctx, &code->header);
            }
            mal_gc_trace_env_in(ctx, function->creation_env);
            break;
        }
        case MAL_HEAP_NATIVE_FUNCTION_OBJECT: {
            MalNativeFunctionObject *fn = (MalNativeFunctionObject *) cell;
            mal_gc_mark_string_in(ctx, fn->name);
            mal_gc_mark_values_in(ctx, fn->slots, fn->slot_count);
            break;
        }
        case MAL_HEAP_BOUND_FUNCTION_OBJECT: {
            MalBoundFunctionObject *bound = (MalBoundFunctionObject *) cell;
            mal_gc_mark_value_in(ctx, bound->target);
            mal_gc_mark_value_in(ctx, bound->bound_this);
            mal_gc_mark_values_in(ctx, mal_bound_function_object_args(bound), bound->bound_count);
            break;
        }
        case MAL_HEAP_PRIMITIVE_WRAPPER_OBJECT:
            mal_gc_mark_value_in(ctx, ((MalPrimitiveWrapperObject *) cell)->primitive_data);
            break;
        case MAL_HEAP_ITERATOR_OBJECT: {
            MalIteratorObject *iterator = (MalIteratorObject *) cell;
            mal_gc_mark_value_in(ctx, iterator->target);
            if (iterator->kind == MAL_ITERATOR_STRING_VALUES && iterator->string_cursor != nullptr) {
                mal_gc_mark_value_in(ctx, mal_value_from_heap(&iterator->string_cursor->header));
            }
            break;
        }
        case MAL_HEAP_MAP_OBJECT:
            mal_gc_trace_map_in(ctx, ((MalMapObject *) cell)->entries);
            break;
        case MAL_HEAP_SET_OBJECT: {
            MalSetObject *set = (MalSetObject *) cell;
            if (mal_set_storage_traced_slots(set->entries) != 0) {
                MalSetIter iter;
                mal_set_iter_init(&iter, set->entries);
                MalValue key;
                while (mal_set_iter_next(&iter, &key)) mal_gc_mark_value_in(ctx, key);
            }
            break;
        }
        case MAL_HEAP_WEAK_MAP_OBJECT: {
            MalWeakMapObject *map = (MalWeakMapObject *) cell;
            if (!ctx->verifying) {
                mal_gc_register_weak_map(map);
            } else {
                MalWeakMapIter iter;
                mal_weak_map_iter_init(&iter, map->entries);
                MalValue key, value;
                while (mal_weak_map_iter_next(&iter, &key, &value)) {
                    mal_gc_mark_value_in(ctx, key);
                    mal_gc_mark_value_in(ctx, value);
                }
            }
            break;
        }
        case MAL_HEAP_WEAK_SET_OBJECT: {
            MalWeakSetObject *set = (MalWeakSetObject *) cell;
            if (!ctx->verifying) {
                mal_gc_register_weak_set(set);
            } else {
                MalWeakSetIter iter;
                mal_weak_set_iter_init(&iter, set->entries);
                MalValue key;
                while (mal_weak_set_iter_next(&iter, &key)) mal_gc_mark_value_in(ctx, key);
            }
            break;
        }
        case MAL_HEAP_TYPED_ARRAY_OBJECT:
            mal_gc_mark_object_in(ctx, (MalObject *) ((MalTypedArrayObject *) cell)->buffer);
            break;
        case MAL_HEAP_DATA_VIEW_OBJECT:
            mal_gc_mark_object_in(ctx, (MalObject *) mal_data_view_object_buffer((MalDataViewObject *) cell));
            break;
        case MAL_HEAP_PROXY_OBJECT: {
            MalProxyObject *proxy = (MalProxyObject *) cell;
            mal_gc_mark_value_in(ctx, proxy->target);
            mal_gc_mark_value_in(ctx, proxy->handler);
            break;
        }
        case MAL_HEAP_INTL_OBJECT: {
            MalIntlObject *intl = (MalIntlObject *) cell;
            mal_gc_mark_value_in(ctx, intl->data);
            mal_gc_mark_value_in(ctx, intl->bound);
            break;
        }
        case MAL_HEAP_REGEXP_OBJECT: {
            MalRegExpObject *re = (MalRegExpObject *) cell;
            mal_gc_mark_string_in(ctx, re->source);
            mal_gc_mark_string_in(ctx, re->flags);
            if (re->group_layout != nullptr) {
                for (u32 i = 0; i < re->group_layout->count; i++) {
                    mal_gc_mark_string_in(ctx, re->group_layout->captures[i].name);
                }
            }
            break;
        }
        case MAL_HEAP_REGEXP_STRING_ITERATOR_OBJECT: {
            MalRegExpStringIteratorObject *it = (MalRegExpStringIteratorObject *) cell;
            mal_gc_mark_value_in(ctx, it->regexp);
            mal_gc_mark_string_in(ctx, it->string);
            break;
        }
        case MAL_HEAP_ITERATOR_HELPER_OBJECT: {
            MalIteratorHelperObject *ih = (MalIteratorHelperObject *) cell;
            mal_gc_mark_value_in(ctx, ih->iterator);
            mal_gc_mark_value_in(ctx, ih->next_method);
            mal_gc_mark_value_in(ctx, ih->callback);
            mal_gc_mark_value_in(ctx, ih->inner_iterator);
            mal_gc_mark_value_in(ctx, ih->inner_next);
            mal_gc_mark_value_in(ctx, ih->sources);
            mal_gc_mark_value_in(ctx, ih->source_methods);
            mal_gc_mark_value_in(ctx, ih->zip_padding);
            mal_gc_mark_value_in(ctx, ih->zip_keys);
            break;
        }
        case MAL_HEAP_WEAK_REF_OBJECT:
            // The target is a weak edge: register for the weak pass, do not follow
            // it. In verify mode the pass has run (target is undefined or a
            // survivor), so trace it as an ordinary dangling check.
            if (ctx->verifying) {
                mal_gc_mark_value_in(ctx, ((MalWeakRefObject *) cell)->target);
            } else {
                mal_gc_register_weak_ref((MalWeakRefObject *) cell);
            }
            break;
        case MAL_HEAP_FINALIZATION_REGISTRY_OBJECT: {
            MalFinalizationRegistryObject *reg = (MalFinalizationRegistryObject *) cell;
            mal_gc_mark_value_in(ctx, reg->cleanup_callback); // strong
            for (MalFinRegCell *fc = reg->cells; fc != nullptr; fc = fc->next) {
                mal_gc_mark_value_in(ctx, fc->held_value); // strong; passed to the callback
                if (ctx->verifying) {
                    // Survivors after the pass: targets/tokens must be live too.
                    mal_gc_mark_value_in(ctx, fc->target);
                    mal_gc_mark_value_in(ctx, fc->unregister_token);
                }
            }
            // target / unregister_token are weak edges, handled by the weak pass.
            if (!ctx->verifying) {
                mal_gc_register_fin_reg(reg);
            }
            break;
        }
        case MAL_HEAP_MODULE_NAMESPACE_OBJECT: {
            MalModuleNamespaceObject *ns = (MalModuleNamespaceObject *) cell;
            mal_gc_mark_value_in(ctx, ns->init_fn);
            for (i32 i = 0; i < ns->export_count; ++i) {
                mal_gc_mark_string_in(ctx, ns->exports[i].name);
                if (ns->exports[i].slot < 0 && ns->exports[i].cell == nullptr) {
                    mal_gc_mark_value_in(ctx, ns->exports[i].value);
                }
            }
            break;
        }
        case MAL_HEAP_GENERATOR_OBJECT: {
            MalGeneratorObject *gen = (MalGeneratorObject *) cell;
            mal_gc_trace_coroutine_frame_in(ctx, &gen->activation.frame, gen->activation.state);
            mal_gc_mark_value_in(ctx, gen->activation.yielded_value);
            if (gen->activation.async_data != nullptr) {
                if (gen->activation.async_data->awaited_by != nullptr) {
                    mal_gc_shade_in(ctx, gen->activation.async_data->awaited_by);
                }
                // Pending async-generator requests (malloc'd nodes, traced via
                // the owner) remain reachable through the coallocated tail.
                for (MalAsyncGeneratorRequest *req = gen->activation.is_async_generator
                         ? gen->activation.async_data->queue_head : nullptr;
                     req != nullptr; req = req->next) {
                    mal_gc_mark_value_in(ctx, req->promise);
                    mal_gc_mark_value_in(ctx, req->promise_constructor);
                    mal_gc_mark_value_in(ctx, req->value);
                }
            }
            break;
        }
        case MAL_HEAP_PROMISE_OBJECT: {
            MalPromiseObject *promise = (MalPromiseObject *) cell;
            mal_gc_mark_value_in(ctx, promise->result);
            for (MalJob *r = promise->reactions_head; r != nullptr; r = r->next) {
                mal_gc_mark_value_in(ctx, r->as.reaction.cap_resolve);
                mal_gc_mark_value_in(ctx, r->as.reaction.cap_reject);
                mal_gc_mark_value_in(ctx, r->as.reaction.handler);
                mal_gc_mark_value_in(ctx, r->as.reaction.argument);
                MalAsyncContext *async_context = mal_job_async_context(r);
                if (async_context != nullptr) {
                    mal_gc_shade_in(ctx, &async_context->header);
                }
            }
            if (promise->async_owner != nullptr) {
                mal_gc_shade_in(ctx, &promise->async_owner->header);
            }
            break;
        }
        default:
            break; // OBJECT / ARRAY (elements live in the overflow table) / DATE:
                    // common edges only
    }
}

/* Traces an ordinary object with its fields in its cell, as most of what survives is, without
 * the frame and the switches of the other kinds. False for anything that needs those. */
static __attribute__((noinline)) bool mal_gc_trace_plain_object_in(
    MalGcThreadContext *ctx, MalHeapHeader *cell
) {
    // The running program may be changing the object that a concurrent helper looks at.
    if (ctx->trace_worker != nullptr && ctx->gc->worker_batch_concurrent) return false;
    const MalObject *object = (const MalObject *) cell;
    if (object->storage_kind != MAL_OBJECT_COMPACT) return false;
    const MalShape *shape = mal_object_shape(object);
    if (shape == nullptr || ctx->verifying ||
        mal_gc_type_hook_load(g_type_tracers[MAL_HEAP_OBJECT]) != nullptr) return false;
    mal_gc_mark_object_in(ctx, mal_object_prototype(object));
    if (object->slot_capacity != 0) {
        mal_gc_mark_values_in(ctx, mal_object_fields_nonempty(object), shape->slot_end);
    }
    return true;
}

static inline void mal_gc_trace_any_cell_in(MalGcThreadContext *ctx, MalHeapHeader *cell) {
    if (cell->type == MAL_HEAP_OBJECT && mal_gc_trace_plain_object_in(ctx, cell)) return;
    mal_gc_trace_cell_in(ctx, cell);
}

static void mal_gc_trace_cell(MalHeapHeader *cell) {
    mal_gc_trace_any_cell_in(&g_gc_thread, cell);
}

// --- Roots -----------------------------------------------------------------

/** Trace a microtask job's live MalValue fields (queued or currently running). */
static void mal_gc_mark_job(MalJob *job) {
    MalAsyncContext *async_context = mal_job_async_context(job);
    if (async_context != nullptr) {
        mal_gc_shade_in(&g_gc_thread, &async_context->header);
    }
    if (job->kind == MAL_JOB_PROMISE_REACTION ||
        job->kind == MAL_JOB_PROMISE_COMBINATOR ||
        job->kind == MAL_JOB_ASYNC_AWAIT ||
        job->kind == MAL_JOB_ASYNC_GENERATOR_RETURN ||
        job->kind == MAL_JOB_ASYNC_FROM_SYNC) {
        mal_gc_mark_value(job->as.reaction.handler);
        mal_gc_mark_value(job->as.reaction.cap_resolve);
        mal_gc_mark_value(job->as.reaction.cap_reject);
        mal_gc_mark_value(job->as.reaction.argument);
    } else if (job->kind == MAL_JOB_HOST_CALLBACK || job->kind == MAL_JOB_REPEATED_TICK) {
        mal_gc_mark_value(job->as.host.argument);
    } else {
        mal_gc_mark_value(job->as.thenable.then);
        mal_gc_mark_value(job->as.thenable.thenable);
        mal_gc_mark_value(job->as.thenable.resolve_fn);
        mal_gc_mark_value(job->as.thenable.reject_fn);
    }
}

/*
 * A queued job's values are fixed when it is queued, and every collection promotes the
 * cells it marks, so the jobs an earlier collection's root scan reached hold only old
 * cells, which a minor has nothing to do for. Skipping them keeps minors flat while
 * jobs pile up, as a tick per chunk does while for await drains a synchronous stream.
 */
static void mal_gc_mark_queue(const MalJobQueue *queue) {
    MalJob *job = queue->head;
    if (!g_gc->major_collection && !g_gc_verifying && queue->rooted != nullptr) {
        job = queue->rooted->next;
    }
    for (; job != nullptr; job = job->next) {
        mal_gc_mark_job(job);
    }
}

/* Called once a collection's root scan reached every queued job. */
static void mal_gc_note_rooted_jobs(MalJobQueue *queue) {
    queue->rooted = queue->head == nullptr ? nullptr : queue->tail;
}

/*
 * Scan one fiber's staged arguments and current
 * completion, and its GC root chains (compiled-frame shadow stack + transient
 * root spans). For the *running* fiber these come from the live MalVm fields + the
 * global root-chain heads; for a *suspended* fiber they come from its saved slice
 * (fiber.h) — the values are still valid because the collector is non-moving and a
 * suspended fiber's C stack (holding the MalRootSpan records) is preserved.
 */
static void mal_gc_scan_fiber_exec(
    MalValue *value_stack,
    i32 value_stack_size,
    MalValue completion_value,
    MalRootFrame *root_frame_head,
    MalRootSpan *root_span_head) {
    mal_gc_mark_values(value_stack, value_stack_size);
    mal_gc_mark_value(completion_value);
    for (MalRootFrame *frame = root_frame_head; frame != nullptr; frame = frame->prev) {
        i32 slot_count = frame->desc->slot_count;
        if (frame->desc->function_index == MAL_FRAME_LISTED_SLOTS) {
            for (i32 index = 0; index < slot_count; index++) {
                u32 slot = frame->desc->listed[index];
                if (slot == MAL_FRAME_LISTED_ARGUMENTS) mal_gc_mark_values(frame->arguments, frame->argument_count);
                else mal_gc_mark_value(frame->slots[slot]);
            }
            if (g_gc != nullptr && g_gc->stats_enabled) g_gc->compiled_root_slots_scanned += (u64) slot_count;
            continue;
        }
        if (frame->inactive_slots == 0 && frame->inactive_slot_words == nullptr) {
            mal_gc_mark_values(frame->slots, slot_count);
            if (g_gc != nullptr && g_gc->stats_enabled) {
                g_gc->compiled_root_slots_scanned += (u64) slot_count;
            }
        } else {
            u64 scanned = 0;
            /* Clear on every scan: loops can rewrite inactive slots before a later mask reactivates them. */
            for (i32 base = 0; base < slot_count;) {
                i32 count = slot_count - base < 64 ? slot_count - base : 64;
                u64 covered = count == 64 ? UINT64_MAX : (UINT64_C(1) << count) - 1;
                u64 inactive = mal_gc_root_frame_inactive_word(frame, base / 64) & covered;
                MalValue *slots = frame->slots + base;
                if (inactive == 0) {
                    mal_gc_mark_values(slots, count);
                    scanned += (u64) count;
                } else if (inactive == covered) {
                    for (i32 slot = 0; slot < count; slot++) slots[slot] = MAL_VALUE_UNDEFINED;
                } else {
                    for (i32 slot = 0; slot < count; slot++) {
                        if ((inactive & (UINT64_C(1) << slot)) != 0) {
                            slots[slot] = MAL_VALUE_UNDEFINED;
                        } else {
                            mal_gc_mark_value(slots[slot]);
                            scanned++;
                        }
                    }
                }
                base += count;
            }
            if (g_gc != nullptr && g_gc->stats_enabled) {
                g_gc->compiled_root_slots_scanned += scanned;
                g_gc->compiled_root_slots_skipped += (u64) slot_count - scanned;
            }
        }
        mal_gc_trace_env(frame->env);
        if (frame->argument_count != 0) mal_gc_mark_values(frame->arguments, frame->argument_count);
    }
    for (MalRootSpan *span = root_span_head; span != nullptr; span = span->prev) {
        i32 count = span->count;
        if (count < 0) {
            const MalCalleeRoots *call = (const MalCalleeRoots *) span;
            mal_gc_mark_values(call->receiver_slots, countof(call->receiver_slots));
            count = ~count;
        }
        mal_gc_mark_values(span->slots, count);
    }
}

static inline void mal_gc_scan_native_word(const MalHeapCellIndex *index, uptr word) {
    // Raw pointers and boxed heap values both keep the address in the low 48 bits.
    if ((word >> 48) != 0 && word < MAL_VALUE_STRING) return;
    mal_gc_shade_in(&g_gc_thread, mal_heap_cell_index_find(index, word & MAKS_PTR));
}

/* Sanitizers poison parts of live frames; a conservative scan reads them as plain words. */
__attribute__((no_sanitize("address", "thread")))
static void mal_gc_scan_native_stack(const MalHeapCellIndex *index, uptr low, uptr high) {
    low = (low + sizeof(uptr) - 1) & ~(uptr) (sizeof(uptr) - 1);
    for (uptr cursor = low; cursor < high && high - cursor >= sizeof(uptr); cursor += sizeof(uptr)) {
        mal_gc_scan_native_word(index, *(const volatile uptr *) cursor);
    }
}

#if MAL_NATIVE_FRAME_WALK
/* A frame reserves its words at entry and leaves in them what earlier calls or values that
 * are no longer needed wrote, which a function that runs long would keep alive. */
__attribute__((no_sanitize("address", "thread")))
static void mal_gc_scan_mapped_frame(const MalHeapCellIndex *index, const MalNativeFrameMap *map, uptr frame) {
    volatile uptr *record = (volatile uptr *) frame;
    u32 live = 0;
    for (u32 word = 0; word < map->words; word++) {
        const u32 byte = word / MAL_NATIVE_FRAME_MAP_BITS;
        volatile uptr *at = record - 1 - word;
        if (byte < map->bytes && (map->live[byte] >> word % MAL_NATIVE_FRAME_MAP_BITS & 1) != 0) {
            mal_gc_scan_native_word(index, *at);
            live++;
        } else if (g_gc->verify_enabled) {
            // Code that still reads a word that its map leaves out has to fail.
            *at = UINT64_C(0xdddddddddddddddd);
        }
    }
    g_gc->compiled_root_slots_scanned += live;
    g_gc->compiled_root_slots_skipped += map->words - live;
}

/* Follows the frame records from `frame`, whose function goes on at `resumes`. Compiled code
 * tells by the address a call returns to which words of its frame are live. Every other word
 * is scanned conservatively: the frames of the runtime, and the registers that a function
 * saved for its callers. */
__attribute__((no_sanitize("address", "thread")))
static void mal_gc_scan_native_frames(
    MalVm *vm, const MalHeapCellIndex *index, uptr low, uptr top, uptr frame, uptr resumes
) {
    const uptr record_size = 2 * sizeof(uptr);
    uptr scanned = low;
    while (frame >= scanned && frame <= top - record_size && frame % sizeof(uptr) == 0) {
        const MalNativeReturn *site = vm->native_return(vm, resumes);
        if (site != nullptr && site->map.words != 0) {
            const uptr mapped = frame - site->map.words * sizeof(uptr);
            if (mapped < scanned) break;
            mal_gc_scan_native_stack(index, scanned, mapped);
            mal_gc_scan_mapped_frame(index, &site->map, frame);
            scanned = frame;
        }
        const uptr *record = (const uptr *) frame;
        if (record[0] <= frame) break;
        frame = record[0];
        resumes = record[1];
    }
    mal_gc_scan_native_stack(index, scanned, top);
}
#endif

/* Has to reach below the frame of the task the loop runs next: a stale word left under
 * it can keep a dead cell through every collection that task requests. */
#if defined(__has_feature)
#if __has_feature(address_sanitizer)
// Redzones make the frame of a long async function larger than the ordinary window.
#define MAL_GC_CLEARED_STACK_BYTES (64u * 1024u)
#endif
#endif
#ifndef MAL_GC_CLEARED_STACK_BYTES
#define MAL_GC_CLEARED_STACK_BYTES (16u * 1024u)
#endif
#define MAL_GC_STACK_CLEAR_WINDOW ((usize) 256 * 1024)

/* ASan's stack redzone would leave stale words just below the caller's frame. */
__attribute__((noinline, no_sanitize("address")))
void mal_gc_clear_unused_native_stack(void) {
    u8 unused[MAL_GC_CLEARED_STACK_BYTES];
    memset(unused, 0, sizeof(unused));
    __asm__ volatile("" : : "r"(unused) : "memory");
}

/* Stale words below the event loop matter only to a pause that scans the frames later
 * built over them, and clearing before every task is a measurable share of a request
 * loop. The loop clears once a collection is within a few tasks' allocation, during a
 * cycle, or when the program can request collections and expects them to be prompt. */
bool mal_gc_native_stack_clear_due(MalVm *vm) {
    if (g_gc_vm != vm) return true;
    usize allocated = vm->heap.bytes_allocated;
    usize step = allocated - g_gc->stack_clear_allocated;
    g_gc->stack_clear_allocated = allocated;
    if (g_gc->explicit_collections || g_gc->stress_interval != 0 ||
            g_gc->phase != MAL_GC_PHASE_IDLE || g_gc->process_pressure) {
        return true;
    }
    usize next = vm->heap.next_gc_at;
    if (next == (usize) -1) return false;
    usize window = step > MAL_GC_STACK_CLEAR_WINDOW / 4 ? step * 4 : MAL_GC_STACK_CLEAR_WINDOW;
    return allocated >= next || next - allocated <= window;
}

static uptr mal_gc_fiber_stack_top(const MalVm *vm, const struct MalFiber *fiber) {
    return fiber == nullptr || fiber->stack_base == nullptr
        ? vm->native_stack_top
        : (uptr) fiber->stack_base + fiber->stack_size;
}

/* Compiled code keeps JavaScript values in C locals and registers. The collector
 * never moves cells, so every stack word that addresses a live cell is a root, unless
 * compiled code knows that it no longer needs the word. */
static void mal_gc_scan_native_stacks(MalVm *vm) {
    uptr low = g_gc->conservative_stack_low;
    uptr top = mal_gc_fiber_stack_top(vm, vm->current_fiber);
    if (low == 0 || top == 0 || low > top) abort();
    MalHeapCellIndex index;
    mal_heap_cell_index_init(&vm->heap, &index);
#if MAL_NATIVE_FRAME_WALK
    const bool walked = vm->native_return != nullptr;
    if (walked) mal_gc_scan_native_frames(vm, &index, low, top, g_gc->conservative_stack_frame, 0);
    else mal_gc_scan_native_stack(&index, low, top);
#else
    mal_gc_scan_native_stack(&index, low, top);
#endif
    for (struct MalFiber *f = vm->fibers_head; f != nullptr; f = f->next) {
        if (f == vm->current_fiber || f->state == MAL_FIBER_FINISHED ||
            f->state == MAL_FIBER_NEW) {
            continue;
        }
        uptr fiber_top = mal_gc_fiber_stack_top(vm, f);
        if (fiber_top == 0 || (uptr) f->ctx_sp > fiber_top) abort();
#if MAL_NATIVE_FRAME_WALK
        if (walked) {
            uptr resumes;
            const uptr frame = mal_fiber_saved_frame(f, &resumes);
            mal_gc_scan_native_frames(vm, &index, (uptr) f->ctx_sp, fiber_top, frame, resumes);
            continue;
        }
#endif
        mal_gc_scan_native_stack(&index, (uptr) f->ctx_sp, fiber_top);
    }
    mal_heap_cell_index_free(&index);
}

static void mal_gc_scan_roots(MalVm *vm) {
    bool measure = g_gc->stats_enabled && !g_gc->major_collection && !g_gc_verifying;
    u64 lap_ns = measure ? mal_monotonic_now_ns() : 0;
    if (vm->runtime_image->conservative_stack_roots && !mal_gc_test_precise_stack_roots) {
        mal_gc_scan_native_stacks(vm);
    }
    if (measure) {
        u64 now = mal_monotonic_now_ns();
        g_gc->minor_root_stack_ns += now - lap_ns;
        lap_ns = now;
    }
    // The heap-owned transition tree retains keys even when no live object currently owns
    // an intermediate shape. As with the atoms below, a minor needs only the recent ones,
    // and a major leaves those to the next minor.
    if (g_gc->major_collection || g_gc_verifying) {
        mal_shape_visit_retained(&vm->heap, mal_gc_mark_value);
    } else {
        mal_shape_visit_recent(&vm->heap, mal_gc_mark_value);
    }
    if (measure) g_gc->minor_root_shape_ns += mal_monotonic_now_ns() - lap_ns;
    mal_gc_mark_string(vm->heap.native_function_length_key);
    mal_gc_mark_string(vm->heap.native_function_name_key);
    for (usize i = 0; i < MAL_WIDE_CODE_UNIT_CACHE_CAPACITY; i++) {
        mal_gc_mark_string(vm->wide_code_unit_strings[i]);
    }
    if (vm->for_in_lists != nullptr) {
        for (usize i = 0; i < MAL_FOR_IN_LIST_COUNT; i++) {
            if (vm->for_in_lists[i].keys != nullptr)
                mal_gc_mark_value(mal_value_from_array_object(vm->for_in_lists[i].keys));
        }
    }
    if (vm->tiny_string_cache != nullptr) {
        for (usize i = 0; i < MAL_TINY_STRING_CACHE_CAPACITY; ++i) {
            mal_gc_mark_string(vm->tiny_string_cache->strings[i]);
        }
    }
    if (vm->small_uint_string_cache != nullptr) {
        if (vm->small_uint_string_cache_scan_limit
            > MAL_SMALL_UINT_STRING_CACHE_CAPACITY) {
            abort();
        }
        for (usize i = 0; i < vm->small_uint_string_cache_scan_limit; ++i) {
            mal_gc_mark_string(vm->small_uint_string_cache[i]);
        }
    }
    if (vm->small_bigint_cache != nullptr) {
        for (usize i = 0; i < MAL_SMALL_BIGINT_CACHE_CAPACITY; ++i) {
            if (vm->small_bigint_cache[i] != nullptr) {
                mal_gc_mark_value(
                    mal_value_from_bigint(vm->small_bigint_cache[i]));
            }
        }
    }

    // The running fiber's execution slice lives in the live MalVm fields + the
    // global root-chain heads.
    mal_gc_scan_fiber_exec(
        vm->value_stack,
        vm->value_stack_size,

        vm->completion.value,
        vm->root_frame_head,
        mal_root_span_head);

    // Every *suspended* fiber's slice lives in its saved state. Skip the running
    // fiber (its live slice was scanned above) and any finished-but-unreaped one.
    for (struct MalFiber *f = vm->fibers_head; f != nullptr; f = f->next) {
        if (f == vm->current_fiber || f->state == MAL_FIBER_FINISHED) {
            continue;
        }
        mal_gc_scan_fiber_exec(
            f->exec.value_stack,
            f->exec.value_stack_size,

            f->exec.completion.value,
            f->exec.root_frame_head,
            f->exec.root_span_head);
        mal_gc_mark_value(f->exec.async_execution.resource);
        if (f->exec.async_context != nullptr) {
            mal_gc_shade_in(&g_gc_thread, &f->exec.async_context->header);
        }
    }

    // Isolate-shared roots (one per isolate, not per fiber).
    mal_gc_mark_value(vm->allocation_error);
    mal_gc_mark_value(vm->error_stack_marker);
    mal_gc_mark_value(vm->error_callsite_marker);
    mal_gc_mark_value(vm->blob_url_store);
    mal_gc_mark_value(vm->node_http_headers_marker);
    mal_gc_mark_value(vm->node_net_timeout_marker);
    mal_gc_mark_value(vm->async_resource_key);
    mal_gc_mark_value(vm->event_resist_stop_key);
    mal_gc_mark_value(vm->async_execution.resource);
    for (MalPreparedValue *entry = vm->prepared_values; entry != nullptr; entry = entry->next) {
        mal_gc_mark_value(entry->value);
    }
    if (vm->async_context != nullptr) {
        mal_gc_shade_in(&g_gc_thread, &vm->async_context->header);
    }
#if MAL_REALMS
    mal_gc_mark_value(vm->module_loader_state);
    // Every realm's globals and intrinsics are roots. The VM aliases point into the
    // current realm, which this loop already covers.
    for (MalRealm *realm = vm->realms; realm != nullptr; realm = realm->next) {
        mal_gc_mark_values(realm->globals, vm->runtime_image->global_count);
        for (i32 i = 0; i < realm->global_environment.count; i++) {
            MalHeapHeader *owner = realm->global_environment.bindings[i].owner;
            if (owner != nullptr) mal_gc_mark_value(mal_value_from_heap(owner));
        }
        mal_gc_mark_values(realm->intrinsics, MAL_INTRINSIC_COUNT);
    }
#else
    mal_gc_mark_values(vm->globals, vm->runtime_image->global_count);
    mal_gc_mark_values(vm->intrinsics, MAL_INTRINSIC_COUNT);
#endif
    mal_gc_mark_values(vm->unhandled_rejections.values, vm->unhandled_rejections.count);
    mal_gc_mark_values(vm->late_handled_rejections.values, vm->late_handled_rejections.count);
    mal_gc_mark_value(vm->entry_async_promise);
    for (u32 i = 0; i < vm->async_function_state_pool_count; i++) {
        mal_gc_shade_in(&g_gc_thread, &vm->async_function_state_pool[i]->header);
    }
    // Atoms are permanent roots, and a minor reclaims only young cells, so it visits just
    // the atoms inserted since the previous minor; every older atom survived that minor
    // as a root and is old. Majors and verification walk the store and leave the recent
    // atoms to the next minor, which a marking cycle runs before its sweep.
    if (!g_gc->major_collection && !g_gc_verifying) {
        u32 recent_count = 0;
        MalString *const *recent = mal_atom_store_take_recent(&vm->atoms, &recent_count);
        for (u32 i = 0; i < recent_count; i++) mal_gc_mark_string(recent[i]);
        MAL_PERF_ADD(intern_stores[MAL_PERF_INTERN_ATOMS].root_values, recent_count);
    } else {
        u32 atom_cursor = 0;
        MalString *atom;
        while ((atom = mal_atom_store_next(&vm->atoms, &atom_cursor)) != nullptr) {
            mal_gc_mark_string(atom);
        }
        MAL_PERF_ADD(intern_stores[MAL_PERF_INTERN_ATOMS].root_scan_slots, vm->atoms.capacity);
        MAL_PERF_ADD(intern_stores[MAL_PERF_INTERN_ATOMS].root_values, vm->atoms.size);
    }
    u32 intern_cursor = 0;
    MalSymbol *registered_symbol;
    while ((registered_symbol = mal_symbol_registry_next(&vm->symbol_registry, &intern_cursor)) != nullptr) {
        mal_gc_mark_value(mal_value_from_symbol(registered_symbol));
    }
    MAL_PERF_ADD(intern_stores[MAL_PERF_INTERN_SYMBOL_REGISTRY].root_scan_slots, vm->symbol_registry.capacity);
    MAL_PERF_ADD(intern_stores[MAL_PERF_INTERN_SYMBOL_REGISTRY].root_values, vm->symbol_registry.size);
    for (u32 i = 0; i < vm->private_names.capacity; i++) {
        MalSymbol *name = vm->private_names.entries[i].name;
        if (name != nullptr) mal_gc_mark_value(mal_value_from_symbol(name));
    }
    intern_cursor = 0;
    const MalNativeSourceEntry *native_source;
    while ((native_source = mal_native_source_cache_next(&vm->native_source_cache, &intern_cursor)) != nullptr) {
        mal_gc_mark_string(native_source->name);
        mal_gc_mark_string(native_source->source);
    }
    MAL_PERF_ADD(intern_stores[MAL_PERF_INTERN_NATIVE_SOURCE_CACHE].root_scan_slots, vm->native_source_cache.capacity);
    MAL_PERF_ADD(intern_stores[MAL_PERF_INTERN_NATIVE_SOURCE_CACHE].root_values, (u64) vm->native_source_cache.size * 2);

    mal_gc_mark_queue(&vm->next_ticks);
    mal_gc_mark_queue(&vm->microtasks);
    if (vm->active_job != nullptr) {
        mal_gc_mark_job(vm->active_job);
    }
    mal_gc_mark_values(vm->kept_objects, vm->kept_count);

    // The privately returned compiler closure keeps its captured storage alive.

    if (vm->cjs_registry != nullptr) {
        for (i32 i = 0; i < vm->runtime_image->cjs_module_count; ++i) {
            mal_gc_mark_value(vm->cjs_registry[i].module_object);
            mal_gc_mark_value(vm->cjs_registry[i].pending_constants);
        }
    }

    MalGcSources *sources = g_gc_sources;
    if (sources != nullptr) {
        for (usize i = 0; i < sources->root_count; ++i) {
            sources->roots[i].fn(vm, sources->roots[i].data);
        }
    }
    // (Compiled shadow-frame + root-span chains are scanned per fiber above, via
    // mal_gc_scan_fiber_exec.)
}

// --- Finalization ----------------------------------------------------------

static inline void mal_gc_release_array_elements(MalHeap *heap, MalArrayObject *array) {
    if (array->elements == nullptr || mal_array_object_elements_inline(array)) return;
    MalValue *base = mal_array_object_elements_base(array);
    array->elements = nullptr;
    array->capacity = 0;
    array->dense_count = 0;
    array->dense_has_head = false;
    gc_free_raw(heap, base);
}

static __attribute__((noinline)) void mal_gc_finalize_cell_owned(MalHeap *heap, MalHeapHeader *cell) {
    switch (cell->type) {
        case MAL_HEAP_DYNAMIC_STACK:
            mal_vm_free_stack_trace(((MalDynamicStack *) cell)->trace);
            return;
        case MAL_HEAP_DYNAMIC_CODE:
            mal_vm_reclaim_dynamic_code(g_gc_vm, (MalDynamicCode *) cell);
            return;
        case MAL_HEAP_STRING: {
            MalString *string = (MalString *) cell;
            if (string->storage == MAL_STRING_STORAGE_PREPARED_UTF8) {
                gc_free_raw(heap, mal_string_ffi_utf8_cache(string));
                string->ffi_utf8_state = 0;
            }
            if (string->storage == MAL_STRING_STORAGE_OWNED ||
                    string->storage == MAL_STRING_STORAGE_PREPARED_UTF8 ||
                    string->storage == MAL_STRING_STORAGE_BUILDER) {
                gc_free_raw(heap, (void *) string->code_units);
                string->code_units = nullptr;
            }
            // External, dependent, and cons strings do not own code-unit buffers.
            return;
        }
        case MAL_HEAP_STRING_CURSOR: {
            MalStringCursor *cursor = (MalStringCursor *) cell;
            if (cursor->iterator != nullptr) cursor->iterator->owner = nullptr;
            mal_string_cursor_dispose(cursor);
            return;
        }
        case MAL_HEAP_ASYNC_FUNCTION_STATE: {
            MalAsyncFunctionState *state = (MalAsyncFunctionState *) cell;
            if (state->activation.state == MAL_GENERATOR_SUSPENDED_START ||
                state->activation.state == MAL_GENERATOR_SUSPENDED_YIELD) {
                mal_async_function_release_frame(g_gc_vm, state);
            }
            return;
        }
        case MAL_HEAP_SYMBOL:
        case MAL_HEAP_PROPERTY_ACCESSORS:
        case MAL_HEAP_BIGINT:
        case MAL_HEAP_ENV:
        case MAL_HEAP_ASYNC_CONTEXT:
        case MAL_HEAP_PROMISE_COMBINATOR_STATE:
        case MAL_HEAP_ASYNC_LOCAL_STORAGE_STATE:
        case MAL_HEAP_ASYNC_RESOURCE_STATE:
        case MAL_HEAP_ASYNC_RUN_SCOPE_STATE:
            return; // no owned side allocations (env slots are inline, not a MalObject)
        default:
            break;
    }

    // Host/runtime-registered per-type finalizers (e.g. fetch Response/Request body
    // buffers) — frees their owned memory without an engine->runtime type dependency.
    // Runs before the common object cleanup below.
    MalGcFinalizer finalizer = mal_gc_type_hook_load(g_type_finalizers[cell->type]);
    if (finalizer != nullptr) finalizer(cell);

    // MalObject-based cell: free its type-specific owned memory, then the common
    // overflow table and inline-slots buffer. Idempotent (null after free).
    switch (cell->type) {
        case MAL_HEAP_ARRAY_OBJECT: {
            MalArrayObject *array = (MalArrayObject *) cell;
            mal_perf_collection_finalize(array, MAL_PERF_COLLECTION_ARRAY, 0);
            mal_gc_release_array_elements(heap, array);
            break;
        }
        case MAL_HEAP_MAP_OBJECT:
        {
            MalMapObject *map = (MalMapObject *) cell;
#if MAL_PERF_STATS
            mal_perf_collection_finalize(map, MAL_PERF_COLLECTION_MAP,
                map->entries == nullptr ? 0 : mal_map_object_perf_key_mask(map));
#endif
            if (map->entries != nullptr) {
                mal_map_storage_release_owner(map->entries);
                map->entries = nullptr;
            }
            break;
        }
        case MAL_HEAP_SET_OBJECT: {
            MalSetObject *set = (MalSetObject *) cell;
#if MAL_PERF_STATS
            mal_perf_collection_finalize(set, MAL_PERF_COLLECTION_SET,
                mal_set_object_perf_key_mask(set));
#endif
            mal_set_storage_release_owner(set->entries);
            set->entries = nullptr;
            break;
        }
        case MAL_HEAP_WEAK_MAP_OBJECT: {
            MalWeakMapObject *map = (MalWeakMapObject *) cell;
#if MAL_PERF_STATS
            mal_perf_collection_finalize(map, MAL_PERF_COLLECTION_WEAK_MAP,
                mal_weak_map_object_perf_key_mask(map));
#endif
            mal_weak_storage_free(map->entries);
            map->entries = nullptr;
            break;
        }
        case MAL_HEAP_WEAK_SET_OBJECT: {
            MalWeakSetObject *set = (MalWeakSetObject *) cell;
#if MAL_PERF_STATS
            mal_perf_collection_finalize(set, MAL_PERF_COLLECTION_WEAK_SET,
                mal_weak_set_object_perf_key_mask(set));
#endif
            mal_weak_storage_free(set->entries);
            set->entries = nullptr;
            break;
        }
        case MAL_HEAP_ARRAY_BUFFER_OBJECT: {
            MalArrayBufferObject *buffer = (MalArrayBufferObject *) cell;
            if (!buffer->detached) {
                // Shared with detach so a sensitive store is scrubbed on the
                // sweep too — the path most secret-bearing buffers actually take,
                // since nothing detaches a digest state or a derived tag.
                mal_array_buffer_object_release_store(heap, buffer);
                buffer->detached = true;
            }
            break;
        }
        case MAL_HEAP_NATIVE_FUNCTION_OBJECT: {
            MalNativeFunctionObject *fn = (MalNativeFunctionObject *) cell;
            if (fn->slots != nullptr && !fn->slots_inline) {
                gc_free_raw(heap, fn->slots);
            }
            fn->slots = nullptr;
            break;
        }
        case MAL_HEAP_REGEXP_OBJECT: {
            MalRegExpObject *re = (MalRegExpObject *) cell;
            if (re->matcher != nullptr && !re->matcher_borrowed) {
                mal_gc_process_release(mal_regexp_release_matcher(re->matcher));
            }
            re->matcher = nullptr;
            mal_regexp_object_clear_group_layout(re);
            break;
        }
        case MAL_HEAP_TEMPORAL_OBJECT: {
            MalTemporalObject *temporal = (MalTemporalObject *) cell;
            if (temporal->handle != nullptr) {
                // Temporal objects exist only once the Temporal component is linked.
                const MalTemporalOperations *operations =
                    mal_language_component_operations(MAL_LANGUAGE_COMPONENT_TEMPORAL);
                operations->release(temporal->kind, temporal->handle);
                temporal->handle = nullptr;
            }
            break;
        }
        case MAL_HEAP_INTL_OBJECT: {
            MalIntlObject *intl = (MalIntlObject *) cell;
            if (intl->handle != nullptr) {
                mal_gc_process_release(mal_intl_object_release_handle(intl->kind, intl->handle));
                intl->handle = nullptr;
            }
            break;
        }
        case MAL_HEAP_MODULE_NAMESPACE_OBJECT: {
            MalModuleNamespaceObject *ns = (MalModuleNamespaceObject *) cell;
            if (ns->exports != nullptr) {
                free(ns->exports);
                ns->exports = nullptr;
            }
            break;
        }
        case MAL_HEAP_FINALIZATION_REGISTRY_OBJECT: {
            MalFinalizationRegistryObject *reg = (MalFinalizationRegistryObject *) cell;
            MalFinRegCell *fc = reg->cells;
            while (fc != nullptr) {
                MalFinRegCell *next = fc->next;
                mal_finalization_registry_cell_recycle(g_gc_vm, fc);
                fc = next;
            }
            reg->cells = nullptr;
            break;
        }
        case MAL_HEAP_PROMISE_OBJECT: {
            // A promise collected while still pending owns its reaction nodes.
            MalPromiseObject *promise = (MalPromiseObject *) cell;
            mal_vm_free_pending_jobs(g_gc_vm, promise->reactions_head);
            promise->reactions_head = nullptr;
            promise->reactions_tail = nullptr;
            break;
        }
        case MAL_HEAP_GENERATOR_OBJECT: {
            // A suspended (abandoned) generator/async activation still owns its
            // frame's malloc'd register and argument buffers
            // (transferred off the VM frame stack on suspend). A COMPLETED
            // generator already freed them via the run loop's frame teardown
            // (leaving these pointers dangling), so release ONLY while suspended
            // to avoid a double free.
            MalGeneratorObject *gen = (MalGeneratorObject *) cell;
            if (gen->activation.state == MAL_GENERATOR_SUSPENDED_START ||
                gen->activation.state == MAL_GENERATOR_SUSPENDED_YIELD) {
                mal_generator_release_frame(g_gc_vm, gen);
            }
            if (gen->activation.is_async_generator) {
                mal_async_generator_free_requests(
                    g_gc_vm, gen->activation.async_data->queue_head);
                gen->activation.async_data->queue_head = nullptr;
                gen->activation.async_data->queue_tail = nullptr;
            }
            break;
        }
        case MAL_HEAP_ITERATOR_OBJECT:
            mal_iterator_object_finalize_collection_pin((MalIteratorObject *) cell);
            break;
        default:
            break;
    }

    MalObject *object = (MalObject *) cell;
    // Most dead objects own nothing; testing the flags here keeps them off the isolate
    // lookup and the calls below.
    if (object->has_captured_stack) mal_builtin_error_finalize_object(g_gc_vm, object);
    // Exact inherited/missing IC entries retain untraced prototype/holder
    // identities. Invalidate them before a prototype cell can enter a free list
    // and have its address reused; ordinary collections with no dead prototypes
    // leave the cache epoch untouched.
    mal_object_note_prototype_mutation(object);
    if (
#if MAL_REALMS
        // As in mal_object_finalizes: the lender may be gone.
        !mal_object_storage_is_borrowed(object) &&
#endif
        mal_object_overflow(object) != nullptr) {
        mal_table_free(mal_object_overflow(object));
        mal_object_set_overflow_pointer(object, nullptr);
    }
    // Clearing a dead cell's borrowed field pointer would only dirty its line.
    if (object->slots_owned) mal_object_release_slots(object);
    if (object->storage_kind == MAL_OBJECT_EXTERNAL && !mal_object_storage_is_borrowed(object) &&
        (object->header.type != MAL_HEAP_ARRAY_OBJECT ||
         !mal_array_object_storage_inline((MalArrayObject *) object))) {
        gc_free_raw(heap, mal_object_storage(object));
    }
}

static inline bool mal_gc_object_owns_nothing(const MalObject *object) {
    return mal_gc_type_hook_load(g_type_finalizers[object->header.type]) == nullptr &&
        !mal_object_finalizes(object);
}

/* Most dead cells own nothing outside their own allocation; settling that before the
 * full finalizer keeps them off its frame. Sweeps reach it only for cells whose
 * finalizable bit is set, and for large cells by `mal_heap_type_finalizes_at_birth`. */
static void mal_gc_finalize_cell(MalHeap *heap, MalHeapHeader *cell) {
    switch (cell->type) {
        case MAL_HEAP_SYMBOL:
        case MAL_HEAP_PROPERTY_ACCESSORS:
        case MAL_HEAP_BIGINT:
        case MAL_HEAP_ENV:
        case MAL_HEAP_PROMISE_COMBINATOR_STATE:
            return;
        case MAL_HEAP_STRING: {
            MalStringStorage storage = ((const MalString *) cell)->storage;
            if (storage != MAL_STRING_STORAGE_OWNED && storage != MAL_STRING_STORAGE_PREPARED_UTF8 && storage != MAL_STRING_STORAGE_BUILDER) return;
            break;
        }
        case MAL_HEAP_OBJECT:
        case MAL_HEAP_ARGUMENTS_OBJECT:
        case MAL_HEAP_FUNCTION_OBJECT:
        case MAL_HEAP_BOUND_FUNCTION_OBJECT:
        case MAL_HEAP_PRIMITIVE_WRAPPER_OBJECT:
        case MAL_HEAP_TYPED_ARRAY_OBJECT:
        case MAL_HEAP_DATA_VIEW_OBJECT:
        case MAL_HEAP_PROXY_OBJECT:
        case MAL_HEAP_DATE_OBJECT:
            if (mal_gc_object_owns_nothing((const MalObject *) cell)) return;
            break;
        case MAL_HEAP_REGEXP_OBJECT: {
            const MalRegExpObject *re = (const MalRegExpObject *) cell;
            if ((re->matcher == nullptr || re->matcher_borrowed) &&
                (re->group_layout == nullptr || re->group_layout->count == 0) &&
                mal_gc_object_owns_nothing(&re->object)) {
                return;
            }
            break;
        }
#if !MAL_PERF_STATS
        case MAL_HEAP_ARRAY_OBJECT: {
            // Most of these outgrew their cell and own only the elements.
            MalArrayObject *array = (MalArrayObject *) cell;
            if (!mal_gc_object_owns_nothing(&array->object)) break;
            mal_gc_release_array_elements(heap, array);
            return;
        }
#endif
        default:
            break;
    }
    mal_gc_finalize_cell_owned(heap, cell);
}

static inline void mal_gc_prefetch_raw(const void *buffer) {
    if (buffer == nullptr) return;
    // Freeing writes the buffer's first word and updates its RAW block's header. A
    // large buffer has no block, and prefetching an unrelated address is harmless.
    __builtin_prefetch(buffer, 1, 3);
    __builtin_prefetch((const void *) ((uptr) buffer & ~(uptr) (MAL_GC_BLOCK_SIZE - 1)), 1, 3);
}

/* The first storage each common owner's finalizer releases or reads. Anything further
 * along a pointer chain would need the prefetched line, which has not arrived yet. */
static void mal_gc_prefetch_owned(const MalHeapHeader *cell) {
    switch (cell->type) {
        case MAL_HEAP_STRING: {
            const MalString *string = (const MalString *) cell;
            if (string->storage == MAL_STRING_STORAGE_OWNED ||
                    string->storage == MAL_STRING_STORAGE_PREPARED_UTF8 ||
                    string->storage == MAL_STRING_STORAGE_BUILDER) {
                mal_gc_prefetch_raw(string->code_units);
            }
            return;
        }
        case MAL_HEAP_ARRAY_OBJECT: {
            const MalArrayObject *array = (const MalArrayObject *) cell;
            if (array->elements != nullptr && !mal_array_object_elements_inline(array)) {
                mal_gc_prefetch_raw(mal_array_object_elements_base(array));
            }
            if (array->object.storage_kind == MAL_OBJECT_EXTERNAL) {
                __builtin_prefetch(mal_object_storage_const(&array->object), 1, 3);
            }
            return;
        }
        case MAL_HEAP_OBJECT:
        case MAL_HEAP_FUNCTION_OBJECT: {
            const MalObject *object = (const MalObject *) cell;
            if (object->storage_kind == MAL_OBJECT_EXTERNAL && !mal_object_storage_is_borrowed(object)) {
                __builtin_prefetch(mal_object_storage_const(object), 1, 3);
            }
            return;
        }
        case MAL_HEAP_MAP_OBJECT:
            __builtin_prefetch(((const MalMapObject *) cell)->entries, 1, 3);
            return;
        case MAL_HEAP_SET_OBJECT:
            __builtin_prefetch(((const MalSetObject *) cell)->entries, 1, 3);
            return;
        default:
            return;
    }
}

// --- Mark / weak / verify --------------------------------------------------

/** Verify visitor: re-trace a survivor's edges (in verify mode shading aborts on
 * a reclaimed target). */
/* The collector skips a pointer-free vector, so a heap value in one means an element
 * store skipped mal_array_object_card and mal_array_object_note_element. */
static MAL_RARELY_RUN void mal_gc_verify_pointer_free(const MalArrayObject *array) {
    if (!array->dense_pointer_free || array->elements == nullptr) return;
    for (u32 i = 0; i < array->dense_count; ++i) {
        if (!mal_value_is_heap(array->elements[i])) continue;
        fprintf(stderr, "[gc verify] pointer-free Array holds a heap value (type=%d) at "
            "index %u of %u: an element store did not clear dense_pointer_free\n",
            mal_value_to_heap(array->elements[i])->type, i, array->dense_count);
        abort();
    }
}

/* A helper can see the shape of a store that adds a field before the field's value, so a
 * slot past the fields has to hold a value that asks for no marking. What an earlier cell
 * left there would be poison here. */
static MAL_RARELY_RUN void mal_gc_verify_spare_slots(const MalObject *object) {
    if (!g_gc->concurrent_objects || object->slot_capacity == 0 ||
        object->storage_kind == MAL_OBJECT_DEFERRED || mal_object_shape(object) == nullptr) return;
    const MalValue *fields = mal_object_fields(object);
    for (u32 slot = mal_object_shape(object)->slot_end; slot < object->slot_capacity; ++slot) {
        if (!mal_value_is_heap(fields[slot]) && fields[slot] != MAL_GC_POISON_VALUE) continue;
        fprintf(stderr, "[gc verify] object (storage=%d) holds %llx in slot %u of %u, past its %u "
            "fields\n", object->storage_kind, (unsigned long long) fields[slot], slot,
            object->slot_capacity, mal_object_shape(object)->slot_end);
        abort();
    }
}

/* What compiled code counts on once it saw that an object keeps slots for names: each has
 * the value of a plain property of that name, which nobody watches, or is vacant. */
static MAL_RARELY_RUN void mal_gc_verify_kept_slots(const MalObject *object) {
    const u32 kept = object->storage_kind == MAL_OBJECT_DEFERRED ? 0 : mal_object_kept_slots(object);
    if (kept == 0) return;
    const MalShape *shape = mal_object_shape(object);
    const MalValue *slots = (const MalValue *) ((const u8 *) (object + 1) + sizeof(void *));
    const bool in_cell = object->storage_kind != MAL_OBJECT_EMBEDDED && mal_object_fields(object) == slots;
    for (u32 slot = 0; slot < kept; slot++) {
        const MalShapeProp *prop = mal_shape_prop_in(shape, slot);
        const bool plain = in_cell && prop != nullptr && mal_shape_row_is_plain(prop) &&
            !mal_object_is_observed(object);
        if (object->storage_kind != MAL_OBJECT_EMBEDDED && (plain || slots[slot] == MAL_VALUE_VACANT)) continue;
        fprintf(stderr, "[gc verify] object (storage=%d, layout=%u, observed=%d) holds %llx in kept slot %u of %u, "
            "%s\n", object->storage_kind, shape->layout, mal_object_is_observed(object),
            (unsigned long long) slots[slot], slot, kept,
            prop == nullptr ? "whose name it lacks" : "whose property is not plain or elsewhere");
        abort();
    }
    const MalLayoutType *type = mal_layout_types(shape->tree_root->layout);
    for (; type != nullptr && type->slot != MAL_LAYOUT_NO_SLOT; type++) {
        if (mal_layout_admits(type, slots[type->slot])) continue;
        // One that has its properties in a table by now had the right number before that.
        const MalShape *held = mal_object_shape(mal_value_to_object(slots[type->slot]));
        if (held != nullptr && held->tree_root == nullptr) continue;
        fprintf(stderr, "[gc verify] object (layout=%u) holds %llx in slot %u, which its type leaves out\n",
            shape->tree_root->layout, (unsigned long long) slots[type->slot], type->slot);
        abort();
    }
}

static MAL_RARELY_RUN void mal_gc_verify_cell(MalHeapHeader *cell) {
    g_gc_verify_source = (i32) cell->type;
    if (cell->type == MAL_HEAP_OBJECT) {
        mal_gc_verify_spare_slots((const MalObject *) cell);
        mal_gc_verify_kept_slots((const MalObject *) cell);
    }
    if (cell->type == MAL_HEAP_ARRAY_OBJECT) mal_gc_verify_pointer_free((MalArrayObject *) cell);
    mal_gc_trace_cell(cell);
    g_gc_verify_source = -1;
}

/* Verify before any reclaimed cell can be reused, including after an incremental
 * sweep finishes; a surviving edge to a reclaimed cell means a root or trace edge
 * was missed. */
static void mal_gc_verify(MalVm *vm) {
    g_gc_verifying = true;
    mal_gc_bind_claim(&g_gc_thread);
    mal_gc_scan_roots(vm);
    mal_heap_walk_cells(&vm->heap, mal_gc_verify_cell);
    g_gc_verifying = false;
    mal_gc_bind_claim(&g_gc_thread);
}

static bool mal_gc_worker_can_trace(MalHeapHeader *cell) {
    if (mal_gc_type_hook_load(g_type_tracers[cell->type]) != nullptr) return false;
    switch (cell->type) {
        case MAL_HEAP_STRING:
        case MAL_HEAP_SYMBOL:
        case MAL_HEAP_BIGINT:
        case MAL_HEAP_ENV:
        case MAL_HEAP_OBJECT:
        case MAL_HEAP_ARRAY_OBJECT:
        case MAL_HEAP_FUNCTION_OBJECT:
        case MAL_HEAP_NATIVE_FUNCTION_OBJECT:
        case MAL_HEAP_BOUND_FUNCTION_OBJECT:
        case MAL_HEAP_PRIMITIVE_WRAPPER_OBJECT:
        case MAL_HEAP_ITERATOR_OBJECT:
            return true;
        case MAL_HEAP_MAP_OBJECT:
        case MAL_HEAP_SET_OBJECT:
            return true;
        default:
            return false;
    }
}

static bool mal_gc_worker_can_trace_during_mutation(const MalGcState *g, MalHeapHeader *cell) {
    if (mal_gc_type_hook_load(g_type_tracers[cell->type]) != nullptr) return false;
    if (g->concurrent_objects &&
        (cell->type == MAL_HEAP_OBJECT || cell->type == MAL_HEAP_ARRAY_OBJECT)) {
        // Layout brackets and retired storage only cover old cells. Young ones reach a
        // cycle's worklists from the snapshot it began with.
        return mal_heap_mark_is_old(mal_heap_mark_load(cell));
    }
    return cell->type == MAL_HEAP_SYMBOL || cell->type == MAL_HEAP_ASYNC_CONTEXT ||
        cell->type == MAL_HEAP_PROMISE_COMBINATOR_STATE ||
        cell->type == MAL_HEAP_ENV;
}

#define MAL_GC_SNAPSHOT_EDGE_LIMIT 2048
#define MAL_GC_SNAPSHOT_INLINE_LIMIT 32
#define MAL_GC_SNAPSHOT_DENSE_LIMIT 128

static bool mal_gc_snapshot_edge_count(MalHeapHeader *cell, usize *count) {
    if (cell->type != MAL_HEAP_OBJECT && cell->type != MAL_HEAP_ARRAY_OBJECT) return false;
    if (mal_gc_type_hook_load(g_type_tracers[cell->type]) != nullptr) return false;
    MalObject *object = (MalObject *) cell;
    if (mal_object_shape(object) == nullptr || mal_object_overflow(object) != nullptr ||
        mal_object_shape(object)->slot_end > MAL_GC_SNAPSHOT_INLINE_LIMIT ||
        (mal_object_shape(object)->slot_end > 0 && mal_object_fields(object) == nullptr)) return false;
    usize edges = (mal_object_prototype(object) != nullptr ? 1 : 0)
        + (usize) mal_object_shape(object)->inline_count + mal_object_shape(object)->slot_end;
    if (cell->type == MAL_HEAP_ARRAY_OBJECT) {
        MalArrayObject *array = (MalArrayObject *) cell;
        if (array->dense_count > MAL_GC_SNAPSHOT_DENSE_LIMIT ||
            (array->dense_count > 0 && array->elements == nullptr)) return false;
        if (!array->dense_pointer_free) edges += array->dense_count;
    }
    *count = edges;
    return edges > 0;
}

static void mal_gc_snapshot_append_heap_edge(MalGcState *g, MalValue value) {
    if (mal_value_is_heap(value)) g->batch_edges[g->batch_edges_count++] = value;
}

static void mal_gc_snapshot_edges(MalGcState *g, MalHeapHeader *cell, usize index) {
    MalObject *object = (MalObject *) cell;
    usize offset = g->batch_edges_count;
    if (mal_object_prototype(object) != nullptr) {
        mal_gc_snapshot_append_heap_edge(g, mal_value_from_object(mal_object_prototype(object)));
    }
    const MalShape *shape = mal_object_shape(object);
    for (u32 i = 0; i < shape->inline_count; ++i) {
        mal_gc_snapshot_append_heap_edge(g, shape->props[i].key);
    }
    const MalValue *fields = mal_object_fields(object);
    for (u32 i = 0; i < shape->slot_end; ++i) {
        mal_gc_snapshot_append_heap_edge(g, fields[i]);
    }
    if (cell->type == MAL_HEAP_ARRAY_OBJECT && !((MalArrayObject *) cell)->dense_pointer_free) {
        MalArrayObject *array = (MalArrayObject *) cell;
        for (u32 i = 0; i < array->dense_count; ++i) {
            mal_gc_snapshot_append_heap_edge(g, array->elements[i]);
        }
    }
    g->batch_edge_offsets[index] = offset;
    g->batch_edge_counts[index] = g->batch_edges_count - offset;
}

// Bounds one drain slice so a parked major cannot monopolize a shared helper thread;
// untraced discoveries merge into the grey queue for the next dispatch.
#define MAL_GC_HELPER_DRAIN_QUANTUM 8192

// Runs with g_gc, g_gc_vm and g_trace_worker bound to this slot's isolate.
static void mal_gc_helper_trace_slice(MalGcWorker *worker) {
    MalGcState *g = worker->gc;
    usize count = g->worker_batch_count;
    MalHeapHeader **batch = g->batch;
    struct timespec cpu_start;
    if (g->stats_enabled && clock_gettime(CLOCK_THREAD_CPUTIME_ID, &cpu_start) != 0) abort();
    for (usize i = worker->index; i < count; i += g->worker_batch_slots) {
        if (g->worker_batch_concurrent && g->batch_edge_counts[i] != SIZE_MAX) {
            if (mal_gc_test_trace_snapshot_hook != nullptr && !worker->owner_inline) {
                mal_gc_test_trace_snapshot_hook(batch[i]);
            }
            usize before = worker->discovered_count;
            usize end = g->batch_edge_offsets[i] + g->batch_edge_counts[i];
            for (usize edge = g->batch_edge_offsets[i]; edge < end; ++edge) {
                mal_gc_mark_value(g->batch_edges[edge]);
            }
            worker->batch_snapshot_discoveries += worker->discovered_count - before;
        } else {
            mal_gc_trace_cell(batch[i]);
        }
    }
    // A concurrent batch drains only what helpers may read while the mutator runs, and
    // stops early once the owner waits to join it.
    bool concurrent_drain = g->worker_batch_concurrent && g->concurrent_objects;
    if (g->worker_batch_drain || concurrent_drain) {
        usize deferred = 0;
        while (worker->discovered_count > deferred &&
               worker->batch_drain_traces < MAL_GC_HELPER_DRAIN_QUANTUM &&
               !(concurrent_drain &&
                   atomic_load_explicit(&g->worker_stop, memory_order_relaxed))) {
            usize last = worker->discovered_count - 1;
            MalHeapHeader *cell = worker->discovered[last];
            if (concurrent_drain ? mal_gc_worker_can_trace_during_mutation(g, cell)
                    : mal_gc_worker_can_trace(cell)) {
                worker->discovered_count = last;
                mal_gc_trace_cell(cell);
                worker->batch_drain_traces++;
            } else {
                worker->discovered[last] = worker->discovered[deferred];
                worker->discovered[deferred++] = cell;
            }
        }
    }
    if (g->stats_enabled) {
        struct timespec cpu_end;
        if (clock_gettime(CLOCK_THREAD_CPUTIME_ID, &cpu_end) != 0) abort();
        i64 elapsed = (i64) (cpu_end.tv_sec - cpu_start.tv_sec) * 1000000000
            + (i64) (cpu_end.tv_nsec - cpu_start.tv_nsec);
        worker->batch_cpu_ns = (u64) elapsed;
    }
}

// Acknowledges a slot. The last acknowledgement of a concurrent batch asks the owning
// mutator to merge at its next safepoint; it never touches this thread's poll flag.
static void mal_gc_helper_acknowledge(MalGcWorker *worker, bool traced) {
    MalGcState *g = worker->gc;
    if (worker->helper_granted) {
        worker->helper_granted = false;
        mal_gc_process_helper_release();
    }
    pthread_mutex_lock(&g->worker_mutex);
    if (--g->workers_pending == 0) {
        if (traced && g->worker_batch_concurrent) mal_gc_request_safepoint(g->poll_target);
        pthread_cond_signal(&g->worker_done);
    }
    pthread_mutex_unlock(&g->worker_mutex);
}

// Collector jobs carry their isolate's collector context explicitly and may only read
// the published batch, its snapshot edges, and the worker-safe trace classes.
static void mal_gc_helper_run(void *data) {
    MalGcWorker *worker = data;
    MalGcState *g = worker->gc;
    g_gc = g;
    g_gc_vm = g->vm;
    g_trace_worker = worker;
    mal_gc_bind_claim(&g_gc_thread);
    mal_gc_helper_trace_slice(worker);
    g_trace_worker = nullptr;
    g_gc_vm = nullptr;
    g_gc = nullptr;
    mal_gc_helper_acknowledge(worker, true);
}

// Teardown discards queued slices; the abandoned batch is never merged.
static void mal_gc_helper_discard(void *data) {
    mal_gc_helper_acknowledge(data, false);
}

// The owning mutator traces a slot the pool could not take or had not started yet,
// keeping the same private-queue merge contract as a helper.
static void mal_gc_helper_run_inline(MalGcWorker *worker) {
    if (g_gc != worker->gc || g_trace_worker != nullptr) abort();
    g_trace_worker = worker;
    worker->owner_inline = true;
    mal_gc_helper_trace_slice(worker);
    worker->owner_inline = false;
    if (worker->gc->stats_enabled) worker->gc->inline_worker_cpu_ns += worker->batch_cpu_ns;
    g_trace_worker = nullptr;
    mal_gc_helper_acknowledge(worker, true);
}

static bool mal_gc_workers_start(MalGcState *g) {
    if (g->worker_sync_initialized) return g->workers_created > 0;
    if (g->worker_limit == 0) abort();
    if (pthread_mutex_init(&g->worker_mutex, nullptr) != 0 ||
        pthread_cond_init(&g->worker_done, nullptr) != 0) {
        fprintf(stderr, "[gc] failed to initialize native worker synchronization\n");
        abort();
    }
    g->worker_sync_initialized = true;
    for (usize i = 0; i < g->worker_limit; ++i) {
        MalGcWorker *worker = &g->workers[i];
        worker->gc = g;
        worker->index = i;
        if (mal_gc_test_worker_start_failure_hook != nullptr &&
            mal_gc_test_worker_start_failure_hook(i)) {
            fprintf(stderr, "[gc] native worker start failed (%d); using %zu workers\n",
                EAGAIN, g->workers_created);
            g->worker_limit = g->workers_created;
            break;
        }
        g->workers_created++;
    }
    // Each dispatch has at most one queued job per slot, so slots bound the queue.
    if (g->workers_created > 0 && !mal_executor_client_init(&g->helpers, MAL_EXECUTOR_GC,
            g->workers_created, g->workers_created)) {
        fprintf(stderr, "[gc] native worker pool unavailable; using 0 workers\n");
        g->worker_limit = 0;
        g->workers_created = 0;
    }
    g->workers[g->workers_created].gc = g;
    g->workers[g->workers_created].index = g->workers_created;
    if (g->workers_created > 0) mal_profile_mark_worker_cpu_possible();
    return g->workers_created > 0;
}

static void mal_gc_workers_stop(MalGcState *g) {
    if (!g->worker_sync_initialized) return;
    if (mal_gc_test_before_worker_join_hook != nullptr) {
        mal_gc_test_before_worker_join_hook();
    }
    // Discards queued slices and waits only for this isolate's running ones.
    mal_executor_client_free(&g->helpers);
    g->workers_created = 0;
}

static void mal_gc_workers_start_batch(MalGcState *g, usize count,
        bool concurrent, bool drain) {
    if (!mal_gc_workers_start(g)) abort();
    if (concurrent && drain) abort();
    if (g->worker_batch_active) abort();
    // No slot of this isolate is outstanding, so these writes are published by submit.
    g->worker_batch_count = count;
    g->worker_batch_concurrent = concurrent;
    g->worker_batch_drain = drain;
    if (g->stats_enabled && !g->major_collection && !concurrent) g->minor_worker_batches++;
    // A parked owner would otherwise only wait, so it traces a share of its own;
    // a concurrent batch leaves the owner running JavaScript.
    g->worker_batch_slots = g->workers_created + (concurrent ? 0 : 1);
    g->workers_pending = g->worker_batch_slots;
    for (usize i = 0; i < g->worker_batch_slots; ++i) {
        g->workers[i].batch_snapshot_discoveries = 0;
        g->workers[i].batch_drain_traces = 0;
        g->workers[i].batch_cpu_ns = 0;
        g->workers[i].batch_object_traces = 0;
        g->workers[i].batch_array_traces = 0;
        g->workers[i].batch_array_slots = 0;
        g->workers[i].batch_primitive_array_slots = 0;
        g->workers[i].batch_pointer_free_slots = 0;
    }
    atomic_store_explicit(&g->worker_stop, false, memory_order_relaxed);
    if (concurrent && g->concurrent_objects) {
        // Published to the helpers by the submissions below.
        mal_heap_set_layout_readers(&g->vm->heap, true);
    }
    g->worker_batch_active = true;
    for (usize i = 0; i < g->workers_created; ++i) {
        MalGcWorker *worker = &g->workers[i];
        // Pool exhaustion must still progress: the owner traces the slot itself.
        worker->helper_granted = mal_gc_process_helper_acquire();
        if ((!worker->helper_granted && mal_gc_test_worker_limit_hook == nullptr) ||
            !mal_executor_submit(&g->helpers, mal_gc_helper_run, mal_gc_helper_discard,
                worker, 0, 0, false)) {
            mal_gc_helper_run_inline(worker);
        }
    }
    if (g->worker_batch_slots > g->workers_created) {
        mal_gc_helper_run_inline(&g->workers[g->workers_created]);
    }
}

static void mal_gc_grey_reserve(MalGcState *g, usize required) {
    if (required > SIZE_MAX / sizeof(MalHeapHeader *)) abort();
    usize capacity = g->grey_capacity == 0 ? 4096 : g->grey_capacity;
    while (capacity < required) {
        if (capacity > SIZE_MAX / (2 * sizeof(MalHeapHeader *))) {
            capacity = required;
            break;
        }
        capacity *= 2;
    }
    MalHeapHeader **cells = realloc(g->grey, capacity * sizeof(MalHeapHeader *));
    if (cells == nullptr) abort();
    g->grey = cells;
    g->grey_capacity = capacity;
}

static bool mal_gc_workers_collect_batch(MalGcState *g, bool wait) {
    if (!g->worker_batch_active) return true;
    u64 wait_start = g->stats_enabled && wait ? mal_monotonic_now_ns() : 0;
    if (wait && g->worker_batch_concurrent && g->concurrent_objects) {
        // Concurrent drains end at their next cell; what they leave merges below.
        atomic_store_explicit(&g->worker_stop, true, memory_order_relaxed);
        if (g->stats_enabled) g->worker_stop_requests++;
    }
    if (wait) {
        // A blocked owner traces slices no helper has started, newest first, so a
        // saturated shared pool cannot stall it while started or oldest slices stay
        // on helpers.
        for (usize i = g->workers_created; i > 0; --i) {
            if (mal_executor_cancel(&g->helpers, &g->workers[i - 1])) {
                mal_gc_helper_run_inline(&g->workers[i - 1]);
            }
        }
    }
    pthread_mutex_lock(&g->worker_mutex);
    if (wait) {
        while (g->workers_pending != 0) {
            pthread_cond_wait(&g->worker_done, &g->worker_mutex);
        }
    } else if (g->workers_pending != 0) {
        pthread_mutex_unlock(&g->worker_mutex);
        return false;
    }
    pthread_mutex_unlock(&g->worker_mutex);
    if (wait_start != 0) g->worker_wait_ns += mal_monotonic_now_ns() - wait_start;
    u64 merge_start = g->stats_enabled ? mal_monotonic_now_ns() : 0;
    usize merged_count = g->grey_count;
    for (usize i = 0; i < g->worker_batch_slots; ++i) {
        if (g->workers[i].discovered_count > SIZE_MAX - merged_count) abort();
        merged_count += g->workers[i].discovered_count;
    }
    if (merged_count > g->grey_capacity) mal_gc_grey_reserve(g, merged_count);
    g->worker_traces += g->worker_batch_count;
    u64 batch_traces = g->worker_batch_count;
    for (usize i = 0; i < g->worker_batch_slots; ++i) {
        MalGcWorker *worker = &g->workers[i];
        g->worker_drain_traces += worker->batch_drain_traces;
        g->worker_traces += worker->batch_drain_traces;
        batch_traces += worker->batch_drain_traces;
        if (g->stats_enabled) {
            g->worker_cpu_ns += worker->batch_cpu_ns;
            if (!g->major_collection) g->minor_worker_cpu_ns += worker->batch_cpu_ns;
            if (g->worker_batch_concurrent) {
                g->concurrent_worker_cpu_ns += worker->batch_cpu_ns;
            }
        }
        if (g->worker_batch_concurrent) {
            g->concurrent_discoveries += worker->discovered_count;
            g->concurrent_handoffs += worker->discovered_count;
        }
        g->snapshot_discoveries += worker->batch_snapshot_discoveries;
        if (worker->handback_count > 0) {
            usize required = g->handback_count + worker->handback_count;
            if (required > g->handback_capacity) {
                usize capacity = g->handback_capacity == 0 ? 256 : g->handback_capacity;
                while (capacity < required) capacity *= 2;
                MalHeapHeader **cells = realloc(g->handback, capacity * sizeof(MalHeapHeader *));
                if (cells == nullptr) abort();
                g->handback = cells;
                g->handback_capacity = capacity;
            }
            memcpy(g->handback + g->handback_count, worker->handback,
                worker->handback_count * sizeof(MalHeapHeader *));
            g->handback_count += worker->handback_count;
            g->concurrent_handbacks += worker->handback_count;
            worker->handback_count = 0;
        }
        g->concurrent_object_traces += worker->batch_object_traces;
        g->concurrent_array_traces += worker->batch_array_traces;
        g->concurrent_array_slots += worker->batch_array_slots;
        g->concurrent_primitive_array_slots += worker->batch_primitive_array_slots;
        g->concurrent_pointer_free_slots += worker->batch_pointer_free_slots;
        if (worker->discovered_count > 0) {
            // Every worker has acknowledged this batch; their private queues
            // cannot change until the next dispatch.
            memcpy(g->grey + g->grey_count, worker->discovered,
                worker->discovered_count * sizeof(MalHeapHeader *));
            g->grey_count += worker->discovered_count;
        }
        worker->discovered_count = 0;
    }
    if (g->stats_enabled && !g->major_collection) g->minor_worker_traces += batch_traces;
    if (g->worker_batch_concurrent) {
        g->concurrent_batches++;
        usize direct_count = 0;
        for (usize i = 0; i < g->worker_batch_count; ++i) {
            if (g->batch_edge_counts[i] != SIZE_MAX) {
                g->snapshot_traces++;
            } else {
                direct_count++;
                g->concurrent_traces++;
                if (g->batch[i]->type == MAL_HEAP_ENV) g->concurrent_env_traces++;
            }
        }
        if (direct_count == 0) g->snapshot_only_batches++;
    }
    g->batch_edges_count = 0;
    g->worker_batch_active = false;
    g->worker_batch_drain = false;
    if (g->vm->heap.layout_readers) {
        // Every slot acknowledged under the mutex, so no helper reads these buffers now.
        mal_heap_set_layout_readers(&g->vm->heap, false);
        usize bytes = g->vm->heap.retired_raw_bytes;
        usize retired = mal_heap_release_retired_raw(&g->vm->heap);
        g->retired_raw_frees += retired;
        g->retired_raw_bytes += bytes;
        if (retired > g->retired_raw_peak) g->retired_raw_peak = retired;
        if (bytes > g->retired_raw_peak_bytes) g->retired_raw_peak_bytes = bytes;
    }
    if (merge_start != 0) g->worker_merge_ns += mal_monotonic_now_ns() - merge_start;
    return true;
}

static bool mal_gc_workers_trace_batch(MalGcState *g, usize count, bool drain) {
    if (!mal_gc_workers_start(g)) return false;
    mal_gc_workers_start_batch(g, count, false, drain);
    mal_gc_workers_collect_batch(g, true);
    return true;
}

#define MAL_GC_CONCURRENT_TRACE_BATCH_SIZE 512
#define MAL_GC_PARKED_TRACE_BATCH_SIZE 2048
#define MAL_GC_PARALLEL_BATCH_MIN 64

/* Counts the young survivors a minor batch is about to trace, and the element slots of
 * their arrays the trace will scan. */
static void mal_gc_count_minor_survivors(MalHeapHeader *const *cells, usize count) {
    u64 start_ns = mal_monotonic_now_ns();
    for (usize i = 0; i < count; ++i) {
        MalHeapHeader *cell = cells[i];
        g_gc->minor_survivors[cell->type]++;
        if ((mal_heap_mark_load(cell) & MAL_MARK_BLOCK) != 0) {
            g_gc->minor_survivor_bytes[cell->type] +=
                mal_heap_class_cell_size(mal_heap_cell_block(cell)->size_class);
        }
        if (cell->type != MAL_HEAP_ARRAY_OBJECT) continue;
        const MalArrayObject *array = (const MalArrayObject *) cell;
        if (array->elements == nullptr) continue;
        u32 scan_start = array->minor_scan_start <= array->dense_count
            ? array->minor_scan_start : 0;
        u64 heap_slots = 0;
        for (u32 j = scan_start; j < array->dense_count; ++j) {
            heap_slots += mal_value_is_heap(array->elements[j]);
        }
        u64 slots = array->dense_count - scan_start;
        g_gc->minor_survivor_array_slots += slots;
        g_gc->minor_survivor_array_heap_slots += heap_slots;
        if (heap_slots == 0 && slots != 0) {
            g_gc->minor_survivor_primitive_arrays++;
            g_gc->minor_survivor_primitive_array_slots += slots;
        }
        if (array->dense_pointer_free && slots != 0) {
            g_gc->minor_survivor_pointer_free_arrays++;
            g_gc->minor_survivor_pointer_free_slots += slots;
        }
    }
    g_gc->minor_census_ns += mal_monotonic_now_ns() - start_ns;
}

static void mal_gc_trace_parked_batch(usize count, bool drain) {
    MalGcThreadContext *ctx = &g_gc_thread;
    if (g_gc->stats_enabled && !g_gc->major_collection && !g_gc_verifying) {
        mal_gc_count_minor_survivors(g_gc->batch, count);
    }
    usize safe_count = 0;
    for (usize i = 0; i < count; ++i) {
        MalHeapHeader *cell = g_gc->batch[i];
        if (mal_gc_worker_can_trace(cell)) {
            g_gc->batch[safe_count++] = cell;
        } else {
            mal_gc_trace_cell_in(ctx, cell);
        }
    }
    if (g_gc->worker_limit > 0 && safe_count >= MAL_GC_PARALLEL_BATCH_MIN) {
        if (mal_gc_workers_trace_batch(g_gc, safe_count, drain)) return;
    }
    for (usize i = 0; i < safe_count; ++i) mal_gc_trace_any_cell_in(ctx, g_gc->batch[i]);
}

static bool mal_gc_trace_concurrent_batch(usize limit, usize *worked) {
    if (g_gc->worker_limit == 0) {
        *worked = 0;
        return false;
    }
    usize count = g_gc->grey_count;
    if (count > limit) count = limit;
    if (count > MAL_GC_CONCURRENT_TRACE_BATCH_SIZE) count = MAL_GC_CONCURRENT_TRACE_BATCH_SIZE;
    if (count == 0) {
        *worked = 0;
        return false;
    }
    if (g_gc->batch_capacity < count) {
        MalHeapHeader **batch = realloc(g_gc->batch, count * sizeof(MalHeapHeader *));
        if (batch == nullptr) abort();
        g_gc->batch = batch;
        g_gc->batch_capacity = count;
    }
    for (usize i = 0; i < count; ++i) {
        g_gc->batch[i] = g_gc->grey[--g_gc->grey_count];
    }
    usize direct_count = 0;
    usize young_count = 0;
    usize snapshot_edges = 0;
    usize safe_count = 0;
    u64 admit_start = g_gc->stats_enabled ? mal_monotonic_now_ns() : 0;
    for (usize i = 0; i < count; ++i) {
        MalHeapHeader *cell = g_gc->batch[i];
        usize edges = 0;
        bool direct = mal_gc_worker_can_trace_during_mutation(g_gc, cell);
        bool young = !direct && !mal_heap_mark_is_old(mal_heap_mark_load(cell));
        bool snapshot = !direct && !young && mal_gc_snapshot_edge_count(cell, &edges) &&
            edges <= MAL_GC_SNAPSHOT_EDGE_LIMIT - snapshot_edges;
        if (young) young_count++;
        if (!direct && !snapshot) continue;
        if (direct) direct_count++;
        if (snapshot) snapshot_edges += edges;
        g_gc->batch[i] = g_gc->batch[safe_count];
        g_gc->batch[safe_count++] = cell;
    }
    if (admit_start != 0) g_gc->snapshot_admit_ns += mal_monotonic_now_ns() - admit_start;
    // Helpers read young cells only while the mutator is parked. Their children are
    // mostly young too, so helpers then drain what they reach instead of handing each
    // young child back to a later batch.
    bool young_batch = young_count >= MAL_GC_PARALLEL_BATCH_MIN;
    if (young_batch || direct_count + snapshot_edges < MAL_GC_PARALLEL_BATCH_MIN) {
        g_gc->batch_edges_count = 0;
        mal_gc_trace_parked_batch(count, young_batch);
        *worked = count;
        return false;
    }
    if (!mal_gc_workers_start(g_gc)) {
        for (usize i = 0; i < count; ++i) mal_gc_trace_cell(g_gc->batch[i]);
        *worked = count;
        return false;
    }
    u64 reserve_start = g_gc->stats_enabled ? mal_monotonic_now_ns() : 0;
    if (g_gc->batch_edge_meta_capacity < safe_count) {
        usize *offsets = realloc(g_gc->batch_edge_offsets, safe_count * sizeof(usize));
        usize *counts = realloc(g_gc->batch_edge_counts, safe_count * sizeof(usize));
        if (offsets == nullptr || counts == nullptr) abort();
        g_gc->batch_edge_offsets = offsets;
        g_gc->batch_edge_counts = counts;
        g_gc->batch_edge_meta_capacity = safe_count;
    }
    if (g_gc->batch_edges_capacity < snapshot_edges) {
        MalValue *edges = realloc(g_gc->batch_edges, snapshot_edges * sizeof(MalValue));
        if (edges == nullptr) abort();
        g_gc->batch_edges = edges;
        g_gc->batch_edges_capacity = snapshot_edges;
    }
    if (reserve_start != 0) g_gc->snapshot_reserve_ns += mal_monotonic_now_ns() - reserve_start;
    g_gc->batch_edges_count = 0;
    u64 snapshot_start = g_gc->stats_enabled ? mal_monotonic_now_ns() : 0;
    for (usize i = 0; i < safe_count; ++i) {
        if (mal_gc_worker_can_trace_during_mutation(g_gc, g_gc->batch[i])) {
            g_gc->batch_edge_counts[i] = SIZE_MAX;
        } else {
            mal_gc_snapshot_edges(g_gc, g_gc->batch[i], i);
        }
    }
    if (g_gc->stats_enabled) {
        g_gc->snapshot_copy_ns += mal_monotonic_now_ns() - snapshot_start;
    }
    g_gc->snapshot_examined_values += snapshot_edges;
    g_gc->snapshot_values += g_gc->batch_edges_count;
    g_gc->snapshot_heap_values += g_gc->batch_edges_count;
    u64 inline_start = g_gc->stats_enabled ? mal_monotonic_now_ns() : 0;
    for (usize i = safe_count; i < count; ++i) mal_gc_trace_cell(g_gc->batch[i]);
    if (inline_start != 0) g_gc->snapshot_inline_ns += mal_monotonic_now_ns() - inline_start;
    mal_gc_workers_start_batch(g_gc, safe_count, true, false);
    *worked = count;
    return true;
}

/* Keep the selected frontier on the stack while tracing it from newest to oldest.
 * Tracing can reallocate the stack, so retain indices and close the gap afterward. */
static void mal_gc_trace_serial_batch(usize count) {
    usize end = g_gc->grey_count;
    usize start = end - count;
    if (g_gc->stats_enabled && !g_gc->major_collection && !g_gc_verifying) {
        mal_gc_count_minor_survivors(g_gc->grey + start, count);
    }
    if (count == 1) {
        mal_gc_trace_cell(g_gc->grey[--g_gc->grey_count]);
        return;
    }
    for (usize i = end; i > start; --i) {
        mal_gc_trace_cell(g_gc->grey[i - 1]);
    }
    usize discovered = g_gc->grey_count - end;
    if (discovered != 0) {
        memmove(g_gc->grey + start, g_gc->grey + end, discovered * sizeof(*g_gc->grey));
    }
    g_gc->grey_count -= count;
}

static usize mal_gc_trace_grey_batch(usize limit) {
    usize count = g_gc->grey_count;
    if (count > limit) count = limit;
    if (count > MAL_GC_PARKED_TRACE_BATCH_SIZE) count = MAL_GC_PARKED_TRACE_BATCH_SIZE;
    if (count == 0) return 0;
    if (g_gc->worker_limit == 0) {
        mal_gc_trace_serial_batch(count);
        return count;
    }
    if (g_gc->batch_capacity < count) {
        MalHeapHeader **batch = realloc(g_gc->batch,
            count * sizeof(MalHeapHeader *));
        if (batch == nullptr) abort();
        g_gc->batch = batch;
        g_gc->batch_capacity = count;
    }
    for (usize i = 0; i < count; ++i) {
        g_gc->batch[i] = g_gc->grey[--g_gc->grey_count];
    }
    mal_gc_trace_parked_batch(count, limit == (usize) -1);
    return count;
}

/** Drain the grey worklist, tracing each cell's strong edges. */
static void mal_gc_drain(void) {
    while (g_gc->grey_count > 0) {
        mal_gc_trace_grey_batch((usize) -1);
    }
}

/* Transfer unclaimed snapshot values to the grey queue without tracing payloads. */
static void mal_gc_drain_satb(void) {
    while (g_gc->satb_drained < g_gc->satb_count) {
        MalValue v = g_gc->satb[g_gc->satb_drained++];
        mal_gc_mark_value(v);
    }
}

typedef struct MalGcPendingEphemeron {
    MalHeapHeader *key;
    MalValue value;
    usize next;
} MalGcPendingEphemeron;

typedef struct MalGcEphemeronIndex {
    usize *buckets;
    usize bucket_count;
    MalGcPendingEphemeron *entries;
    usize count;
    usize capacity;
} MalGcEphemeronIndex;

static usize mal_gc_ephemeron_bucket(MalHeapHeader *key, usize bucket_count) {
    u64 bits = (u64) (uptr) key;
    bits ^= bits >> 30;
    bits *= 0xbf58476d1ce4e5b9ull;
    bits ^= bits >> 27;
    bits *= 0x94d049bb133111ebull;
    bits ^= bits >> 31;
    return (usize) bits & (bucket_count - 1);
}

static void mal_gc_ephemeron_resize(MalGcEphemeronIndex *index, usize bucket_count) {
    usize *buckets = calloc(bucket_count, sizeof(usize));
    if (buckets == nullptr) abort();
    if (g_gc->stats_enabled) {
        usize bytes = index->capacity * sizeof(MalGcPendingEphemeron)
            + (index->bucket_count + bucket_count) * sizeof(usize);
        if (bytes > g_gc->weak_pending_peak_bytes) g_gc->weak_pending_peak_bytes = bytes;
    }
    for (usize i = 0; i < index->count; ++i) {
        MalGcPendingEphemeron *entry = &index->entries[i];
        if (entry->key == nullptr) continue;
        usize bucket = mal_gc_ephemeron_bucket(entry->key, bucket_count);
        entry->next = buckets[bucket];
        buckets[bucket] = i + 1;
    }
    free(index->buckets);
    index->buckets = buckets;
    index->bucket_count = bucket_count;
}

static void mal_gc_ephemeron_wait(MalGcEphemeronIndex *index, MalHeapHeader *key,
        MalValue value) {
    if (index->bucket_count == 0 || index->count == index->bucket_count * 2) {
        mal_gc_ephemeron_resize(index,
            index->bucket_count == 0 ? 16 : index->bucket_count * 2);
    }
    if (index->count == index->capacity) {
        usize capacity = index->capacity == 0 ? 16 : index->capacity * 2;
        MalGcPendingEphemeron *entries = realloc(index->entries,
            capacity * sizeof(MalGcPendingEphemeron));
        if (entries == nullptr) abort();
        index->entries = entries;
        index->capacity = capacity;
        if (g_gc->stats_enabled) {
            usize bytes = index->capacity * sizeof(MalGcPendingEphemeron)
                + index->bucket_count * sizeof(usize);
            if (bytes > g_gc->weak_pending_peak_bytes) g_gc->weak_pending_peak_bytes = bytes;
        }
    }
    usize bucket = mal_gc_ephemeron_bucket(key, index->bucket_count);
    index->entries[index->count] = (MalGcPendingEphemeron) {
        .key = key, .value = value, .next = index->buckets[bucket]
    };
    index->buckets[bucket] = ++index->count;
}

static void mal_gc_ephemeron_activate(MalGcEphemeronIndex *index, MalHeapHeader *key) {
    if (index->bucket_count == 0) return;
    usize bucket = mal_gc_ephemeron_bucket(key, index->bucket_count);
    usize *link = &index->buckets[bucket];
    while (*link != 0) {
        MalGcPendingEphemeron *entry = &index->entries[*link - 1];
        if (g_gc->stats_enabled) g_gc->weak_pending_links_visited++;
        if (entry->key != key) {
            link = &entry->next;
            continue;
        }
        *link = entry->next;
        entry->key = nullptr;
        if (!mal_gc_is_marked(entry->value)) {
            mal_gc_mark_value(entry->value);
            if (g_gc->stats_enabled) g_gc->weak_activated_values++;
        }
    }
}

/* Marks what the reached weak maps retain through live keys, draining to a fixpoint.
 * The main mark is parked here, so newly activated keys can be observed as each grey
 * cell is popped without sharing this temporary index with workers. A weak key is an
 * object or a symbol, never one of the leaves that are claimed without being queued. */
static void mal_gc_ephemeron_fixpoint(void) {
    u64 start_ns = g_gc->stats_enabled ? mal_monotonic_now_ns() : 0;
    MalGcEphemeronIndex index = {0};
    usize indexed_maps = 0;
    while (indexed_maps < g_gc->weak_maps_count || g_gc->grey_count > 0) {
        while (indexed_maps < g_gc->weak_maps_count) {
            MalWeakStorage *entries = g_gc->weak_maps[indexed_maps++]->entries;
            MalWeakMapIter iter;
            mal_weak_map_iter_init(&iter, entries);
            MalValue key, value;
            while (mal_weak_map_iter_next(&iter, &key, &value)) {
                if (g_gc->stats_enabled) g_gc->weak_entry_visits++;
                if (mal_gc_is_marked(key)) {
                    mal_gc_mark_value(value);
                } else if (mal_value_is_heap(value) &&
                        mal_value_to_heap(value) != mal_value_to_heap(key) &&
                        !mal_gc_is_marked(value)) {
                    mal_gc_ephemeron_wait(&index, mal_value_to_heap(key), value);
                }
            }
        }
        if (g_gc->grey_count > 0) {
            MalHeapHeader *cell = g_gc->grey[--g_gc->grey_count];
            mal_gc_ephemeron_activate(&index, cell);
            mal_gc_trace_cell(cell);
        }
    }
    if (g_gc->stats_enabled) {
        usize bytes = index.capacity * sizeof(MalGcPendingEphemeron)
            + index.bucket_count * sizeof(usize);
        if (bytes > g_gc->weak_pending_peak_bytes) g_gc->weak_pending_peak_bytes = bytes;
    }
    free(index.entries);
    free(index.buckets);
    if (start_ns != 0) g_gc->weak_pass_ns += mal_monotonic_now_ns() - start_ns;
}

/* Drops the weak edges to cells the completed mark left unmarked. */
static void mal_gc_weak_cleanup(void) {
    u64 start_ns = g_gc->stats_enabled ? mal_monotonic_now_ns() : 0;
    // Collector-owned deletion of dead weak entries must not put those edges back
    // into SATB after the ephemeron fixpoint has completed.
    mal_gc_set_marking(false);

    MalGcSources *sources = g_gc_sources;
    if (sources != nullptr) {
        for (usize i = 0; i < sources->weak_count; ++i) {
            sources->weak[i].fn(g_gc_vm, sources->weak[i].data, mal_gc_is_marked);
        }
    }

    for (usize i = 0; i < g_gc->weak_maps_count; ++i) {
        MalWeakMapObject *map = g_gc->weak_maps[i];
        if (g_gc->stats_enabled) g_gc->weak_cleanup_visits += mal_weak_map_object_size(map);
        mal_weak_map_storage_retain(map->entries, mal_gc_is_marked);
    }

    for (usize i = 0; i < g_gc->weak_sets_count; i++) {
        MalWeakSetObject *set = g_gc->weak_sets[i];
        if (g_gc->stats_enabled) g_gc->weak_cleanup_visits += mal_weak_set_object_size(set);
        mal_weak_set_storage_retain(set->entries, mal_gc_is_marked);
    }

    // WeakRef: null any target that did not otherwise survive, so a later deref()
    // sees undefined rather than a reclaimed cell.
    for (usize i = 0; i < g_gc->weak_refs_count; ++i) {
        if (!mal_gc_is_marked(g_gc->weak_refs[i]->target)) {
            g_gc->weak_refs[i]->target = mal_value_new_undefined();
        }
    }

    // FinalizationRegistry: for each cell whose target was reclaimed, enqueue a
    // cleanup job (callback(heldValue) — never the dead target) and unlink the
    // cell. The held value was marked strongly above, so it survives to the job.
    for (usize i = 0; i < g_gc->fin_regs_count; ++i) {
        MalFinalizationRegistryObject *reg = g_gc->fin_regs[i];
        MalFinRegCell **link = &reg->cells;
        while (*link != nullptr) {
            MalFinRegCell *fc = *link;
            if (!mal_gc_is_marked(fc->target)) {
                mal_vm_enqueue_reaction_job(g_gc_vm, reg->cleanup_callback, false,
                    mal_value_new_undefined(), mal_value_new_undefined(), fc->held_value);
                *link = fc->next;
                mal_finalization_registry_cell_recycle(g_gc_vm, fc);
            } else {
                // [[UnregisterToken]] is weak independently of the target. A
                // live target can therefore outlast an otherwise unreachable
                // token; clear that dead edge before sweep so the registry never
                // retains a dangling MalValue.
                if (mal_value_is_heap(fc->unregister_token) &&
                    !mal_gc_is_marked(fc->unregister_token)) {
                    fc->unregister_token = mal_value_new_undefined();
                }
                link = &fc->next;
            }
        }
    }
    if (start_ns != 0) g_gc->weak_pass_ns += mal_monotonic_now_ns() - start_ns;
}

static void mal_gc_weak_pass(void) {
    mal_gc_ephemeron_fixpoint();
    mal_gc_weak_cleanup();
}

// --- Generational state ----------------------------------------------------
//
// Remembered set: old cells written with a young pointer, recorded by the card barrier
// (gc.h). A minor collection scans roots + traces each remembered cell to reach
// its young children, WITHOUT re-marking the old generation — that is the work it
// saves over a full mark. The set is rebuilt every collection.

// Kept out of line: inlined by LTO, its collector thread-local was hoisted into a
// _tlv_get_addr call at the top of every array constructor on Darwin.
__attribute__((noinline)) void mal_gc_remember(MalHeapHeader *owner) {
    if (owner->type == MAL_HEAP_ARRAY_OBJECT) {
        ((MalArrayObject *) owner)->minor_scan_start = 0;
    }
    if (owner->dirty != MAL_REMEMBERED_CLEAN) {
        owner->dirty = MAL_REMEMBERED_FULL;
        return;
    }
    if (g_gc->remembered_count == g_gc->remembered_capacity) {
        usize capacity = g_gc->remembered_capacity == 0 ? 256 : g_gc->remembered_capacity * 2;
        MalHeapHeader **remembered = realloc(g_gc->remembered,
            capacity * sizeof(MalHeapHeader *));
        if (remembered == nullptr) abort();
        g_gc->remembered = remembered;
        g_gc->remembered_capacity = capacity;
    }
    owner->dirty = MAL_REMEMBERED_FULL;
    g_gc->remembered[g_gc->remembered_count++] = owner;
}

void mal_gc_array_card_slow(MalHeapHeader *owner, u32 index, MalValue value) {
    if (!mal_heap_mark_is_old(owner->mark) || owner->dirty == MAL_REMEMBERED_FULL ||
        !mal_value_is_heap(value) || mal_heap_mark_is_old(mal_value_to_heap(value)->mark)) return;
    MalArrayObject *array = (MalArrayObject *) owner;
    u32 start = array->minor_scan_start;
    if (index < start) start = index;
    if (owner->dirty == MAL_REMEMBERED_CLEAN) {
        mal_gc_remember(owner);
        // A partial card remains upgradeable by an unindexed store in the same epoch.
        owner->dirty = MAL_REMEMBERED_ARRAY_RANGE;
    }
    array->minor_scan_start = start;
}

// Clear the remembered set after a collection: drop the dirty flag on each member
// (a later write re-records it) and empty the list.
static void mal_gc_clear_remembered(void) {
    for (usize i = 0; i < g_gc->remembered_count; ++i) {
        g_gc->remembered[i]->dirty = 0;
    }
    g_gc->remembered_count = 0;
}

static u64 mal_gc_remembered_table_slots(const MalTable *table) {
    if (table == nullptr) return 0;
    return mal_table_size(table) * 4;
}

static u64 mal_gc_remembered_object_slots(const MalObject *object) {
    u64 slots = mal_object_fields(object) == nullptr ? 0
        : (u64) mal_object_shape(object)->inline_count + mal_object_shape(object)->slot_end;
    return slots + mal_gc_remembered_table_slots(mal_object_overflow(object));
}

static void mal_gc_memory_sample(MalVm *vm, const char *moment, bool major) {
    MalHeapUsage usage = mal_heap_usage(&vm->heap);
    MalHeapCurrentUsage current = mal_heap_current_usage(&vm->heap);
    usize snapshots = 0;
    snapshots = g_gc->batch_edges_capacity * sizeof(MalValue) +
        g_gc->batch_edge_meta_capacity * 2 * sizeof(usize);
    fprintf(stderr,
        "[gc-memory] schema=1 sample=%llu moment=%s kind=%s phase=%d major_complete=%d "
        "survivor_baseline_bytes=%zu managed_owned_bytes=%zu raw_owned_bytes=%zu "
        "managed_large_bytes=%zu managed_free_cell_bytes=%zu raw_free_cell_bytes=%zu "
        "raw_warm_block_bytes=%zu bump_free_bytes=%zu recycled_block_bytes=%zu "
        "decommitted_block_bytes=%zu unclaimed_chunk_bytes=%zu chunk_mapped_bytes=%zu "
        "array_buffer_bytes=%zu code_bytes=%zu "
        "snapshot_reserved_bytes=%zu process_reserved_bytes=%zu nursery_max_bytes=%zu\n",
        (unsigned long long) g_gc->memory_sample, moment, major ? "major" : "minor",
        (int) g_gc->phase, moment[0] == 'a' && major && g_gc->phase == MAL_GC_PHASE_IDLE,
        vm->heap.live_bytes, usage.managed_owned_bytes, usage.raw_owned_bytes,
        usage.managed_large_bytes, usage.managed_free_cell_bytes, usage.raw_free_cell_bytes,
        usage.raw_warm_block_bytes, usage.bump_free_bytes, usage.recycled_block_bytes,
        usage.decommitted_block_bytes, usage.unclaimed_chunk_bytes, usage.chunk_mapped_bytes,
        current.array_buffer_bytes, current.code_bytes,
        snapshots, mal_gc_process_bytes(), g_gc->nursery_max_bytes);
}

static u64 mal_gc_pause_begin(MalVm *vm, bool major) {
    MAL_OPERATION_COLLECTION(vm);
    if (g_gc->memory_trace_interval != 0) {
        g_gc->memory_sample++;
        if ((g_gc->memory_sample - 1) % g_gc->memory_trace_interval == 0) {
            mal_gc_memory_sample(vm, "before", major);
        }
    }
    u64 start_ns = g_gc->stats_enabled ? mal_monotonic_now_ns() : 0;
    mal_profile_event(vm, MAL_PROFILE_RECORD_GC_BEGIN, major ? 1 : 0);
    return start_ns;
}

static void mal_gc_pause_end(MalVm *vm, bool major, MalGcPauseReason reason, u64 start_ns) {
    mal_profile_event(vm, MAL_PROFILE_RECORD_GC_END, major ? 1 : 0);
    u64 end_ns = g_gc->stats_enabled ? mal_monotonic_now_ns() : 0;
    if (g_gc->memory_trace_interval != 0 &&
        ((g_gc->memory_sample - 1) % g_gc->memory_trace_interval == 0 ||
         (major && g_gc->phase == MAL_GC_PHASE_IDLE))) {
        mal_gc_memory_sample(vm, "after", major);
    }
    if (!g_gc->stats_enabled) return;
    u64 elapsed_ns = end_ns - start_ns;
    g_gc->pause_count++;
    g_gc->total_ns += elapsed_ns;
    mal_gc_record_latency(&g_gc->pause_latency[reason], elapsed_ns);
    if (elapsed_ns > g_gc->max_pause_ns) g_gc->max_pause_ns = elapsed_ns;
    if (!major) {
        g_gc->minor_pause_ns += elapsed_ns;
        if (elapsed_ns > g_gc->max_minor_pause_ns) g_gc->max_minor_pause_ns = elapsed_ns;
        mal_gc_record_quantile(&g_gc->minor_pause_quantiles, elapsed_ns);
    }
}

static void mal_gc_stat_peak_live(MalVm *vm) {
    if (g_gc->stats_enabled) {
        g_gc->allocated_bytes = vm->heap.bytes_allocated;
        if (vm->heap.live_bytes > g_gc->peak_live_bytes) {
            g_gc->peak_live_bytes = vm->heap.live_bytes;
        }
    }
}

// --- Deferred finalization of minor garbage ----------------------------------

/* A minor leaves dead owners for safepoint steps paced by allocation: every cell
 * refill requests the next step while some remain. A step finalizes at least this many,
 * a whole block at a time. */
#define MAL_GC_DEFERRED_CELLS_PER_STEP 256

/* The backing-store trigger's baseline was taken while dead owners still held their
 * stores. Once every deferred finalizer has run, lower it by what they released, to
 * the value a sweep that finalized them in the pause would have recorded. */
static void mal_gc_rebase_backing_store_trigger(MalVm *vm) {
    usize released = g_gc->deferred_backing_store_released;
    g_gc->deferred_backing_store_released = 0;
    if (released == 0 || vm->heap.next_backing_store_gc_at == SIZE_MAX) return;
    usize buffers = g_gc->last_collection_backing_store_bytes > released
        ? g_gc->last_collection_backing_store_bytes - released : 0;
    g_gc->last_collection_backing_store_bytes = buffers;
    usize headroom = buffers > MAL_GC_MIN_INCREMENT ? buffers : MAL_GC_MIN_INCREMENT;
    vm->heap.next_backing_store_gc_at = headroom > SIZE_MAX - buffers ? SIZE_MAX : buffers + headroom;
}

static void mal_gc_finalize_deferred_counted(MalHeap *heap, MalHeapHeader *cell) {
    usize raw_before = heap->current_usage.raw_owned_bytes;
    bool sample = --g_gc->deferred_sample_countdown == 0;
    u64 start_ns = 0;
    if (sample) {
        g_gc->deferred_sample_countdown = MAL_GC_DEFERRED_SAMPLE_EVERY;
        start_ns = mal_monotonic_now_ns();
    }
    // The clock starts before the finalizer reads the cell, so a sample includes any miss.
    mal_gc_finalize_cell(heap, cell);
    MalGcDeferredTypeStats *stats = &g_gc->deferred_types[cell->type];
    if (sample) {
        stats->sampled_ns += mal_monotonic_now_ns() - start_ns;
        stats->sampled++;
    }
    stats->cells++;
    if (heap->current_usage.raw_owned_bytes < raw_before) {
        stats->owning++;
        stats->raw_bytes += raw_before - heap->current_usage.raw_owned_bytes;
    }
}

/* Finalizers run with the snapshot barrier off, as in the sweep that deferred them: a
 * dead young cell's edges belong to no major snapshot, and the cells they reach may
 * already be reclaimed and reused. Returns the owners finalized. */
static usize mal_gc_sweep_deferred(MalVm *vm, usize max_cells) {
    usize cells = vm->heap.deferred_cells;
    usize buffers = mal_heap_backing_store_bytes(&vm->heap);
    bool marking = mal_gc_marking_active;
    mal_gc_set_marking(false);
    bool done = mal_heap_sweep_deferred(&vm->heap,
        g_gc->stats_enabled ? mal_gc_finalize_deferred_counted : mal_gc_finalize_cell,
        mal_gc_prefetch_owned, max_cells);
    mal_gc_set_marking(marking);
    if (mal_heap_backing_store_bytes(&vm->heap) < buffers) {
        g_gc->deferred_backing_store_released += buffers - mal_heap_backing_store_bytes(&vm->heap);
    }
    if (done) mal_gc_rebase_backing_store_trigger(vm);
    return cells - vm->heap.deferred_cells;
}

static void mal_gc_deferred_sweep_pause(MalVm *vm, usize max_cells, u64 *finalized) {
    u64 start_ns = g_gc->stats_enabled ? mal_monotonic_now_ns() : 0;
    mal_profile_event(vm, MAL_PROFILE_RECORD_GC_BEGIN, 0);
    usize cells = mal_gc_sweep_deferred(vm, max_cells);
    mal_profile_event(vm, MAL_PROFILE_RECORD_GC_END, 0);
    if (!g_gc->stats_enabled) return;
    u64 elapsed = mal_monotonic_now_ns() - start_ns;
    *finalized += cells;
    g_gc->deferred_blocks = vm->heap.deferred_blocks_swept;
    g_gc->deferred_steps++;
    g_gc->deferred_sweep_ns += elapsed;
    g_gc->pause_count++;
    g_gc->total_ns += elapsed;
    mal_gc_record_latency(&g_gc->pause_latency[MAL_GC_PAUSE_DEFERRED_SWEEP], elapsed);
    mal_gc_record_quantile(&g_gc->deferred_sweep_quantiles, elapsed);
    if (elapsed > g_gc->max_pause_ns) g_gc->max_pause_ns = elapsed;
}

// --- Synchronous (stop-the-world) collection -------------------------------

uptr mal_gc_loop_boundary(const MalVm *vm) {
    const MalGcState *g = vm->gc;
    if (g == nullptr || g->boundary_frame == 0 || g->boundary_is_host ||
            g->boundary_fiber != vm->current_fiber)
        return UINTPTR_MAX;
    return g->boundary_frame;
}

static void mal_gc_clear_boundary(MalVm *vm) {
    if (g_gc->boundary_frame == 0) return;
    g_gc->boundary_frame = 0;
    g_gc->boundary_fiber = nullptr;
    mal_vm_sync_entry_stack_limit(vm);
}

void mal_gc_retire_boundary_stack(MalVm *vm, const MalFiber *fiber) {
    MalGcState *g = vm->gc;
    if (g == nullptr || g->boundary_frame == 0 || g->boundary_fiber != fiber) return;
    vm->heap.next_gc_at = g->boundary_soft_at;
    mal_gc_clear_boundary(vm);
    mal_gc_request_safepoint(g->poll_target);
}

/* Collect again only after twice the live set of allocation, with a floor. */
static usize mal_gc_advance_trigger(MalVm *vm, usize minor_budget) {
    mal_gc_clear_boundary(vm);
    g_gc->trigger_base = vm->heap.bytes_allocated;
    usize grow = vm->heap.live_bytes > SIZE_MAX / 2 ? SIZE_MAX : vm->heap.live_bytes * 2;
    if (grow < minor_budget) grow = minor_budget;
    if (g_gc->nursery_max_bytes != 0 && grow > g_gc->nursery_max_bytes)
        grow = g_gc->nursery_max_bytes;
    if (grow < MAL_GC_MIN_INCREMENT) {
        grow = MAL_GC_MIN_INCREMENT;
    }
    if (vm->heap.next_gc_at != (usize) -1) {
        vm->heap.next_gc_at = grow > SIZE_MAX - vm->heap.bytes_allocated
            ? SIZE_MAX : vm->heap.bytes_allocated + grow;
    }
    if (vm->heap.next_backing_store_gc_at != SIZE_MAX) {
        usize buffers = mal_heap_backing_store_bytes(&vm->heap);
        g_gc->last_collection_backing_store_bytes = buffers;
        g_gc->deferred_backing_store_released = 0;
        // Reset to surviving occupancy so freed buffers return all their headroom.
        usize headroom = buffers > MAL_GC_MIN_INCREMENT ? buffers : MAL_GC_MIN_INCREMENT;
        vm->heap.next_backing_store_gc_at = headroom > SIZE_MAX - buffers ? SIZE_MAX : buffers + headroom;
    }
    return grow;
}

/* A major flips color; a minor traces young cells from roots and remembered owners. */
/* Charges the time since `since_ns` to a minor phase, less the survivor census it ran.
 * Returns the clock reading that starts the next phase. */
static u64 mal_gc_minor_lap(u64 *phase_total, u64 since_ns, u64 *census_ns) {
    u64 now = mal_monotonic_now_ns();
    u64 census = g_gc->minor_census_ns - *census_ns;
    *census_ns = g_gc->minor_census_ns;
    *phase_total += now - since_ns - census;
    return now;
}

/* Traces one remembered owner as a minor does and charges it to its kind. Returns the
 * clock reading at its end. */
static u64 mal_gc_trace_remembered_counted(MalHeapHeader *owner, u64 start_ns) {
    MalGcRememberedKind kind = MAL_GC_REMEMBERED_OTHER;
    u64 slots = 0;
    switch (owner->type) {
        case MAL_HEAP_ARRAY_OBJECT: {
            MalArrayObject *array = (MalArrayObject *) owner;
            u32 scan_start = array->minor_scan_start <= array->dense_count
                ? array->minor_scan_start : 0;
            kind = MAL_GC_REMEMBERED_ARRAY;
            slots = mal_gc_remembered_object_slots(&array->object) +
                (array->elements == nullptr || array->dense_pointer_free
                    ? 0 : array->dense_count - scan_start);
            break;
        }
        case MAL_HEAP_MAP_OBJECT: {
            MalMapObject *map = (MalMapObject *) owner;
            kind = MAL_GC_REMEMBERED_COLLECTION;
            slots = mal_gc_remembered_object_slots(&map->object) +
                mal_map_storage_traced_slots(map->entries);
            break;
        }
        case MAL_HEAP_SET_OBJECT: {
            MalSetObject *set = (MalSetObject *) owner;
            kind = MAL_GC_REMEMBERED_COLLECTION;
            slots = mal_gc_remembered_object_slots(&set->object) +
                mal_set_storage_traced_slots(set->entries);
            break;
        }
        case MAL_HEAP_WEAK_MAP_OBJECT:
        case MAL_HEAP_WEAK_SET_OBJECT:
            kind = MAL_GC_REMEMBERED_COLLECTION;
            slots = mal_gc_remembered_object_slots((MalObject *) owner);
            break;
        case MAL_HEAP_OBJECT:
            kind = MAL_GC_REMEMBERED_OBJECT;
            slots = mal_gc_remembered_object_slots((MalObject *) owner);
            break;
        case MAL_HEAP_ENV:
            kind = MAL_GC_REMEMBERED_ENV;
            slots = (u64) ((MalEnv *) owner)->slot_count;
            break;
        default:
            break;
    }
    usize grey_before = g_gc->grey_count;
    mal_gc_trace_cell(owner);
    u64 end_ns = mal_monotonic_now_ns();
    MalGcRememberedKindStats *stats = &g_gc->minor_remembered_kinds[kind];
    stats->owners++;
    stats->slots += slots;
    stats->discoveries += g_gc->grey_count - grey_before;
    stats->ns += end_ns - start_ns;
    return end_ns;
}

static void mal_gc_keep_cycle_young(MalGcThreadContext *ctx, const struct MalGcMarkLists *major);

/* Amortize an effective pause over the work that produced its garbage. The delay
 * measures how far a turn ran past the ordinary trigger, so small turns cannot
 * keep inflating the budget just because several of them fit between collections. */
static usize mal_gc_boundary_budget(MalVm *vm, usize freed, usize promoted) {
    const usize allocated = vm->heap.bytes_allocated;
    const usize delayed = allocated - g_gc->boundary_soft_at;
    const usize sampled = delayed < MAL_GC_BOUNDARY_MARGIN ? delayed : MAL_GC_BOUNDARY_MARGIN;
    const usize span = allocated - g_gc->trigger_base;
    g_gc->boundary_delay = g_gc->last_boundary_at != g_gc->trigger_base ? sampled
        : (3 * g_gc->boundary_delay + sampled) / 4;
    g_gc->last_boundary_at = allocated;

    usize budget = MAL_GC_MIN_INCREMENT + 2 * g_gc->boundary_delay;
    if (budget > MAL_GC_BOUNDARY_BUDGET_MAX) budget = MAL_GC_BOUNDARY_BUDGET_MAX;
    if (span < budget && span * 3 / 2 < budget) budget = span * 3 / 2;
    if (freed == 0) return 0;
    const double efficiency = (double) freed / ((double) freed + 4.0 * (double) promoted);
    return (usize) ((double) budget * efficiency);
}

static void mal_gc_collect_sync(MalVm *vm, bool major, bool at_boundary) {
    usize live_before = vm->heap.live_bytes;
    u64 minor_mark_start = g_gc->stats_enabled && !major ? mal_monotonic_now_ns() : 0;
    g_gc->grey_count = 0;
    g_gc->weak_maps_count = 0;
    g_gc->weak_sets_count = 0;
    g_gc->weak_refs_count = 0;
    g_gc->fin_regs_count = 0;
    g_gc->major_collection = major;

    if (major) {
        mal_gc_clear_remembered();
        mal_heap_begin_major(&vm->heap);
    }
    mal_gc_bind_claim(&g_gc_thread);
    // Both collection kinds promote their survivors to old.

    u64 phase_ns = minor_mark_start;
    u64 census_ns = g_gc->minor_census_ns;
    mal_gc_scan_roots(vm);
    mal_gc_note_rooted_jobs(&vm->next_ticks);
    mal_gc_note_rooted_jobs(&vm->microtasks);
    if (minor_mark_start != 0) {
        phase_ns = mal_gc_minor_lap(&g_gc->minor_root_ns, phase_ns, &census_ns);
    }
    if (!major) {
        // Trace each remembered old cell's edges to reach (and mark) its young
        // children; the old cell itself stays claimed, so the old
        // generation is not re-marked. mal_gc_trace_cell also (re-)registers weak
        // collections it reaches, so a dirtied old WeakMap's dead young keys are
        // still cleaned this cycle.
        bool marked_owners_only = g_gc->remark_minor;
        u8 color = vm->heap.mark_color;
        if (!g_gc->stats_enabled) {
            MalGcThreadContext *ctx = &g_gc_thread;
            for (usize i = 0; i < g_gc->remembered_count; ++i) {
                MalHeapHeader *owner = g_gc->remembered[i];
                if (marked_owners_only &&
                        !mal_heap_mark_is_current(mal_heap_mark_load(owner), color)) continue;
                mal_gc_trace_any_cell_in(ctx, owner);
            }
        } else {
            u64 lap_ns = mal_monotonic_now_ns();
            for (usize i = 0; i < g_gc->remembered_count; ++i) {
                MalHeapHeader *owner = g_gc->remembered[i];
                if (marked_owners_only &&
                        !mal_heap_mark_is_current(mal_heap_mark_load(owner), color)) {
                    g_gc->remark_dead_owners++;
                    continue;
                }
                lap_ns = mal_gc_trace_remembered_counted(owner, lap_ns);
            }
        }
        if (g_gc->cycle_lists != nullptr) mal_gc_keep_cycle_young(&g_gc_thread, g_gc->cycle_lists);
        if (minor_mark_start != 0) {
            phase_ns = mal_gc_minor_lap(&g_gc->minor_remembered_ns, phase_ns, &census_ns);
        }
    }
    mal_gc_drain();
    if (minor_mark_start != 0) {
        phase_ns = mal_gc_minor_lap(&g_gc->minor_drain_ns, phase_ns, &census_ns);
    }

    mal_gc_weak_pass();
    if (minor_mark_start != 0) mal_gc_minor_lap(&g_gc->minor_weak_ns, phase_ns, &census_ns);

    u64 minor_sweep_start = g_gc->stats_enabled && !major ? mal_monotonic_now_ns() : 0;
    if (minor_sweep_start != 0) g_gc->minor_mark_ns += minor_sweep_start - minor_mark_start;

    usize freed = 0;
    if (!major) {
        freed = mal_heap_sweep_minor(&vm->heap, mal_gc_finalize_cell);
        if (g_gc->stats_enabled) {
            g_gc->minor_cells_inspected = vm->heap.minor_cells_inspected;
            g_gc->minor_blocks_inspected = vm->heap.minor_blocks_inspected;
        }
    } else
    {
        mal_heap_sweep(&vm->heap, mal_gc_finalize_cell);
    }
    if (minor_sweep_start != 0) {
        g_gc->minor_sweep_ns += mal_monotonic_now_ns() - minor_sweep_start;
    }
    usize promoted = 0;
    if (major) {
        g_gc->last_major_live_bytes = vm->heap.live_bytes;
        g_gc->last_major_raw_owned_bytes = vm->heap.current_usage.raw_owned_bytes;
        g_gc->last_major_backing_store_bytes = mal_heap_backing_store_bytes(&vm->heap);
        g_gc->promotion_debt = 0;
    } else if (vm->heap.live_bytes > live_before) {
        promoted = vm->heap.live_bytes - live_before;
        g_gc->promotion_debt += promoted;
        g_gc->promoted_bytes += promoted;
    }

    mal_gc_clear_remembered();
    g_gc->major_collection = false;
    mal_gc_bind_claim(&g_gc_thread);

    // A minor inside a marking cycle leaves that cycle's marks partial; it verifies at its end.
    if (g_gc->verify_enabled && g_gc->phase == MAL_GC_PHASE_IDLE) {
        mal_gc_verify(vm);
    }
    if (g_gc->census_enabled && major) mal_gc_print_census(vm, "major");

    g_gc->last_minor_promoted = promoted;
    mal_gc_advance_trigger(vm, at_boundary ? mal_gc_boundary_budget(vm, freed, promoted) : 0);

	if (g_gc->stats_enabled) {
        g_gc->collections++;
        mal_gc_stat_peak_live(vm);
        if (major) {
            g_gc->major_count++;
        } else {
            g_gc->minor_count++;
        }
	}
}


// The mutator owns roots, weak processing, and sweep; eligible major-mark tasks
// may run on native workers between safepoints. A minor during marking joins those
// workers before tracing young cells inline. Roots are SATB-exempt: init-mark and
// remark scan them while their owner is parked.

/* The worklists a marking cycle keeps across its steps; a minor inside the cycle
 * needs empty ones of its own. */
typedef struct MalGcMarkLists {
    MalHeapHeader **grey;
    usize grey_count;
    usize grey_capacity;
    MalWeakSetObject **weak_sets;
    usize weak_sets_count;
    usize weak_sets_capacity;
    MalWeakMapObject **weak_maps;
    usize weak_maps_count;
    usize weak_maps_capacity;
    MalWeakRefObject **weak_refs;
    usize weak_refs_count;
    usize weak_refs_capacity;
    MalFinalizationRegistryObject **fin_regs;
    usize fin_regs_count;
    usize fin_regs_capacity;
} MalGcMarkLists;

static MalGcMarkLists mal_gc_swap_mark_lists(MalGcMarkLists lists) {
    MalGcMarkLists previous = {
        g_gc->grey, g_gc->grey_count, g_gc->grey_capacity,
        g_gc->weak_sets, g_gc->weak_sets_count, g_gc->weak_sets_capacity,
        g_gc->weak_maps, g_gc->weak_maps_count, g_gc->weak_maps_capacity,
        g_gc->weak_refs, g_gc->weak_refs_count, g_gc->weak_refs_capacity,
        g_gc->fin_regs, g_gc->fin_regs_count, g_gc->fin_regs_capacity,
    };
    g_gc->grey = lists.grey;
    g_gc->grey_count = lists.grey_count;
    g_gc->grey_capacity = lists.grey_capacity;
    g_gc->weak_sets = lists.weak_sets;
    g_gc->weak_sets_count = lists.weak_sets_count;
    g_gc->weak_sets_capacity = lists.weak_sets_capacity;
    g_gc->weak_maps = lists.weak_maps;
    g_gc->weak_maps_count = lists.weak_maps_count;
    g_gc->weak_maps_capacity = lists.weak_maps_capacity;
    g_gc->weak_refs = lists.weak_refs;
    g_gc->weak_refs_count = lists.weak_refs_count;
    g_gc->weak_refs_capacity = lists.weak_refs_capacity;
    g_gc->fin_regs = lists.fin_regs;
    g_gc->fin_regs_count = lists.fin_regs_count;
    g_gc->fin_regs_capacity = lists.fin_regs_capacity;
    return previous;
}

/*
 * A cycle's snapshot includes the young cells alive when it began. Until the cycle's
 * first minor settles them, the major's worklists can hold young cells it will still
 * trace, or whose liveness its weak pass will test, even once nothing else reaches
 * them; that minor keeps them. Cells born later carry the cycle's color, so the major
 * never queues them.
 */
static void mal_gc_keep_cycle_young(MalGcThreadContext *ctx, const MalGcMarkLists *major) {
    for (usize i = 0; i < major->grey_count; ++i) mal_gc_shade_in(ctx, major->grey[i]);
    for (usize i = 0; i < major->weak_sets_count; ++i) {
        mal_gc_shade_in(ctx, (MalHeapHeader *) major->weak_sets[i]);
    }
    for (usize i = 0; i < major->weak_maps_count; ++i) {
        mal_gc_shade_in(ctx, (MalHeapHeader *) major->weak_maps[i]);
    }
    for (usize i = 0; i < major->weak_refs_count; ++i) {
        mal_gc_shade_in(ctx, (MalHeapHeader *) major->weak_refs[i]);
    }
    for (usize i = 0; i < major->fin_regs_count; ++i) {
        mal_gc_shade_in(ctx, (MalHeapHeader *) major->fin_regs[i]);
    }
    for (usize i = g_gc->satb_drained; i < g_gc->satb_count; ++i) {
        mal_gc_mark_value_in(ctx, g_gc->satb[i]);
    }
    for (usize i = 0; i < g_gc->handback_count; ++i) mal_gc_shade_in(ctx, g_gc->handback[i]);
}

/* Mark steps poll on every claim while a cycle marks, so the minor trigger is kept
 * apart from the heap trigger until the cycle finishes. */
static void mal_gc_park_minor_trigger(MalVm *vm) {
    g_gc->cycle_minor_at = vm->heap.next_gc_at;
    if (vm->heap.next_gc_at != (usize) -1) vm->heap.next_gc_at = vm->heap.bytes_allocated;
}

/*
 * A minor while a major cycle marks. Cells born during marking carry the current
 * color, so the major neither traces them nor records them in its snapshot. The
 * minor promotes their survivors already marked and reclaims the rest, so garbage
 * allocated during a long cycle no longer becomes old. The cycle's first minor also
 * settles the young cells its snapshot began with.
 */
static void mal_gc_minor_during_cycle(MalVm *vm) {
    // Outside its own helper batches the minor writes young marks without atomics.
    mal_gc_workers_collect_batch(g_gc, true);
    MalGcMarkLists major = mal_gc_swap_mark_lists((MalGcMarkLists) {0});
    if (g_gc->cycle_young) g_gc->cycle_lists = &major;
    mal_gc_collect_sync(vm, false, false);
    g_gc->cycle_lists = nullptr;
    g_gc->cycle_young = false;
    // The minor's weak pass ends the barrier as a remark would; the cycle still marks.
    mal_gc_set_marking(true);
    MalGcMarkLists minor = mal_gc_swap_mark_lists(major);
    free(minor.grey);
    free(minor.weak_sets);
    free(minor.weak_maps);
    free(minor.weak_refs);
    free(minor.fin_regs);
    g_gc->major_collection = true;
    mal_gc_bind_claim(&g_gc_thread);
    mal_gc_park_minor_trigger(vm);
}

/*
 * Flipping the major color makes old marks stale without a heap-wide reset. The
 * cycle starts without a minor: the major marks young cells with old ones, so a
 * young cell only a dead old cell retains dies with it instead of being promoted.
 * The remembered set stays, since the cycle's first minor still needs it.
 */
static void mal_gc_cycle_begin(MalVm *vm) {
    // Keep another nursery's allocation headroom beyond the next minor, so a
    // marking minor can run before the backstop.
    mal_gc_advance_trigger(vm, 0);
    usize grow = vm->heap.next_gc_at - vm->heap.bytes_allocated;
    g_gc->backstop_at = grow > SIZE_MAX - vm->heap.next_gc_at
        ? SIZE_MAX : vm->heap.next_gc_at + grow;
    u64 start_ns = g_gc->stats_enabled ? mal_monotonic_now_ns() : 0;
    g_gc->grey_count = 0;
    g_gc->weak_maps_count = 0;
    g_gc->weak_sets_count = 0;
    g_gc->weak_refs_count = 0;
    g_gc->fin_regs_count = 0;
    g_gc->satb_count = 0;
    g_gc->satb_drained = 0;

    mal_heap_begin_major(&vm->heap);
    g_gc->major_collection = true;
    mal_gc_bind_claim(&g_gc_thread);
    g_gc->cycle_young = true;

    // Enable the SATB deletion barrier, THEN snapshot the roots. Ordering: with marking
    // active, any store the mutator makes after this shades its old value; the root
    // scan captures the current roots. A cell reachable at this instant is either
    // marked now (root-reachable) or preserved by the barrier for the rest of the
    // cycle. Cells born while marking carry the current color, so the major treats
    // them as marked, and the cycle's minors settle them.
    mal_gc_set_marking(true);
    mal_heap_set_black_alloc(&vm->heap, false);
    mal_gc_scan_roots(vm);

    g_gc->phase = MAL_GC_PHASE_MARK;
    g_gc->cycle_start_allocated = vm->heap.bytes_allocated;
    mal_gc_park_minor_trigger(vm);
    g_gc->bytes_at_last_step = vm->heap.bytes_allocated;

    if (g_gc->stats_enabled) {
        u64 elapsed = mal_monotonic_now_ns() - start_ns;
        g_gc->cycles++;
        g_gc->init_mark_ns = elapsed;
        g_gc->init_mark_total_ns += elapsed;
    }
}

/* The remark pause: drain the remaining SATB + grey to empty, re-scan roots (they
 * are SATB-exempt), run the weak/ephemeron pass, then clear marking and hand off
 * to the incremental sweep. O(roots + floating snapshot), not O(heap). */
static void mal_gc_cycle_remark(MalVm *vm) {
    u64 start_ns = g_gc->stats_enabled ? mal_monotonic_now_ns() : 0;
    u64 wait_start = g_gc->stats_enabled && g_gc->worker_batch_active
        ? mal_monotonic_now_ns() : 0;
    u64 worker_wait_before = g_gc->worker_wait_ns;
    mal_gc_workers_collect_batch(g_gc, true);
    if (wait_start != 0) {
        g_gc->remark_join_ns += mal_monotonic_now_ns() - wait_start;
        g_gc->remark_wait_ns += g_gc->worker_wait_ns - worker_wait_before;
    }
    // The mutator is parked from here on, so handed-back cells join the ordinary drain.
    while (g_gc->handback_count > 0) {
        mal_gc_grey_push_in(&g_gc_thread, g_gc->handback[--g_gc->handback_count]);
    }

    // Re-scan roots: a value that moved from a (SATB-exempt) root into an already
    // black object during marking is caught here.
    mal_gc_scan_roots(vm);
    // Drain to a joint fixpoint: draining grey can append to SATB (a shaded frame),
    // and draining SATB shades new grey. Loop until both are empty.
    do {
        mal_gc_drain();
        mal_gc_drain_satb();
    } while (g_gc->grey_count > 0);

    // Cells that only live weak-map entries retain are live too: mark them before the
    // last minor reads the major's marks.
    mal_gc_ephemeron_fixpoint();

    // The last minor settles the young cells before the major weak cleanup and
    // sweep, which then see only marked or old cells. With the mark complete, it
    // ignores remembered owners the major left unmarked.
    u64 remark_minor_start_ns = g_gc->stats_enabled ? mal_monotonic_now_ns() : 0;
    g_gc->remark_minor = true;
    mal_gc_minor_during_cycle(vm);
    g_gc->remark_minor = false;
    u64 remark_weak_start_ns = g_gc->stats_enabled ? mal_monotonic_now_ns() : 0;
    mal_gc_weak_cleanup();
    if (g_gc->stats_enabled) {
        g_gc->remark_minor_total_ns += remark_weak_start_ns - remark_minor_start_ns;
        g_gc->remark_weak_total_ns += mal_monotonic_now_ns() - remark_weak_start_ns;
    }

    // Marking is complete: stop the barrier (further stores need no snapshot) and
    // hand off to the sweep. Allocation is black through the sweep so a cell born
    // in a block ahead of the cursor is retained.
    mal_heap_set_black_alloc(&vm->heap, true);
    mal_gc_set_marking(false);
    g_gc->satb_count = 0;
    g_gc->satb_drained = 0;

    // Bump the epoch BEFORE any cell can be reused (the sweep reclaims cells): the
    // call-site caches treat a changed epoch as an invalidation (ABA guard).
    mal_heap_sweep_begin(&vm->heap);
    g_gc->phase = MAL_GC_PHASE_SWEEP;

    if (g_gc->stats_enabled) {
        u64 elapsed = mal_monotonic_now_ns() - start_ns;
        g_gc->remark_ns = elapsed;
        g_gc->remark_total_ns += elapsed;
        g_gc->remarks++;
    }
}

/* Finish an in-flight cycle's sweep and close it out: reset the sticky flag,
 * clear the remembered set, disable black allocation, run verify (cycle end), and
 * advance the trigger. Called both by the incremental sweep on completion and by
 * the synchronous-finish path (which sweeps everything remaining first). */
static void mal_gc_cycle_finish_sweep(MalVm *vm) {
    g_gc->cycle_allocated_bytes += vm->heap.bytes_allocated - g_gc->cycle_start_allocated;
    mal_gc_clear_remembered();
    mal_heap_set_black_alloc(&vm->heap, false);
    g_gc->phase = MAL_GC_PHASE_IDLE;
    g_gc->major_collection = false;
    mal_gc_bind_claim(&g_gc_thread);
    g_gc->last_major_live_bytes = vm->heap.live_bytes;
    g_gc->last_major_raw_owned_bytes = vm->heap.current_usage.raw_owned_bytes;
    g_gc->last_major_backing_store_bytes = mal_heap_backing_store_bytes(&vm->heap);
    g_gc->promotion_debt = 0;

    if (g_gc->verify_enabled) {
        mal_gc_verify(vm);
    }
    if (g_gc->census_enabled) mal_gc_print_census(vm, "major");
    mal_gc_advance_trigger(vm, 0);

    if (g_gc->stats_enabled) {
        g_gc->collections++;
        g_gc->major_count++; // an incremental cycle is always a major
        mal_gc_stat_peak_live(vm);
    }
}

/* Cells helpers could not read consistently are traced here, between mutations. A
 * handed-back cell is never dispatched again, so a cell the mutator keeps restructuring
 * cannot hold the cycle back. */
static usize mal_gc_trace_handback(usize budget) {
    usize worked = 0;
    while (worked < budget && g_gc->handback_count > 0) {
        mal_gc_trace_cell(g_gc->handback[--g_gc->handback_count]);
        worked++;
    }
    if (g_gc->stats_enabled) g_gc->handback_traces += worked;
    return worked;
}

/* Storage that old objects and arrays release during a batch is retired until the
 * batch is collected and counts toward the footprint meanwhile. Past this many bytes,
 * a mark step stops the helpers at their next cell instead of waiting for the batch. */
#define MAL_GC_RETIRED_RAW_LIMIT ((usize) 4 << 20)

/* Helpers that trace objects keep up with most mutators on their own; the mutator joins
 * in once the cycle has used half its allocation headroom, so the backstop stays rare. */
static bool mal_gc_mark_assist_due(const MalVm *vm) {
    if (!g_gc->concurrent_objects) return true;
    usize headroom = g_gc->backstop_at - g_gc->cycle_start_allocated;
    return vm->heap.bytes_allocated - g_gc->cycle_start_allocated >= headroom / 2;
}

/* One incremental mark step: drain up to `budget` grey/SATB entries. Returns true
 * when marking is drained to empty (time to remark). */
static bool mal_gc_mark_step(MalVm *vm, usize budget) {
    u64 start_ns = g_gc->stats_enabled ? mal_monotonic_now_ns() : 0;
    if (g_gc->stats_enabled) g_gc->in_mark_step = true;
    usize worked = 0;
    bool batch_collected = mal_gc_workers_collect_batch(g_gc, false);
    if (!batch_collected && vm->heap.retired_raw_bytes >= MAL_GC_RETIRED_RAW_LIMIT) {
        batch_collected = mal_gc_workers_collect_batch(g_gc, true);
        if (g_gc->stats_enabled) g_gc->retired_raw_joins++;
    }
    worked += mal_gc_trace_handback(budget);
    if (!batch_collected) {
        if (mal_gc_mark_assist_due(vm)) {
            usize assisted = 0;
            while (worked < budget && assisted < 256 && g_gc->grey_count > 0) {
                mal_gc_trace_cell(g_gc->grey[--g_gc->grey_count]);
                worked++;
                assisted++;
            }
            if (g_gc->stats_enabled) g_gc->mutator_assist_traces += assisted;
        }
        goto finish_mark_step;
    }
    while (worked < budget) {
        if (g_gc->grey_count > 0) {
            usize batch_work = 0;
            bool dispatched = mal_gc_trace_concurrent_batch(budget - worked, &batch_work);
            worked += batch_work;
            if (dispatched) goto finish_mark_step;
            if (batch_work > 0) continue;
        }
        if (g_gc->grey_count > 0) {
            worked += mal_gc_trace_grey_batch(budget - worked);
        } else if (g_gc->satb_drained < g_gc->satb_count) {
            mal_gc_mark_value(g_gc->satb[g_gc->satb_drained++]);
            worked++;
        } else {
            break; // nothing left to do this step
        }
    }
finish_mark_step:
    bool drained = g_gc->grey_count == 0 && g_gc->satb_drained >= g_gc->satb_count;
    drained = drained && !g_gc->worker_batch_active && g_gc->handback_count == 0;
    g_gc->bytes_at_last_step = vm->heap.bytes_allocated;
    if (g_gc->stats_enabled) {
        u64 elapsed = mal_monotonic_now_ns() - start_ns;
        mal_gc_record_latency(&g_gc->mark_step_latency, elapsed);
        if (elapsed > g_gc->max_mark_step_ns) {
            g_gc->max_mark_step_ns = elapsed;
        }
        g_gc->in_mark_step = false;
    }
    return drained;
}

#define MAL_GC_SWEEP_BLOCKS_PER_STEP 16

/* One incremental sweep step: reclaim up to N blocks. Returns true when the whole
 * heap is swept (the cycle is done). */
static bool mal_gc_sweep_step(MalVm *vm) {
    u64 start_ns = g_gc->stats_enabled ? mal_monotonic_now_ns() : 0;
    bool done = mal_heap_sweep_step(&vm->heap, mal_gc_finalize_cell, MAL_GC_SWEEP_BLOCKS_PER_STEP);
    if (g_gc->stats_enabled) {
        u64 elapsed = mal_monotonic_now_ns() - start_ns;
        g_gc->sweep_step_total_ns += elapsed;
        g_gc->sweep_steps++;
        if (elapsed > g_gc->max_sweep_step_ns) {
            g_gc->max_sweep_step_ns = elapsed;
        }
    }
    return done;
}

/* Finish an in-flight cycle when the allocation backstop or explicit gc() needs
 * a completed collection before the next bounded safepoint step. */
static void mal_gc_cycle_finish_sync(MalVm *vm) {
    if (g_gc->phase == MAL_GC_PHASE_MARK) {
        mal_gc_cycle_remark(vm); // drains SATB+grey, weak pass, opens the sweep
    }
    if (g_gc->phase == MAL_GC_PHASE_SWEEP) {
        // Sweep everything remaining in one shot.
        while (!mal_heap_sweep_step(&vm->heap, mal_gc_finalize_cell, (usize) -1)) {
            // loop until the whole heap is swept
        }
        mal_gc_cycle_finish_sweep(vm);
    }
}

/* Every pause that scans roots starts here from mutator code. Spilling the
 * callee-saved registers into this frame puts register-held values on the stack
 * the conservative scan reads, which ends below this frame's locals. */
static __attribute__((noinline)) void mal_gc_pause_with_native_roots(
    MalVm *vm, void (*pause)(MalVm *, uptr), uptr frame
) {
    __builtin_unwind_init();
    uptr marker = 0;
    __asm__ volatile("" : : "r"(&marker) : "memory");
    uptr previous = g_gc->conservative_stack_low;
    if (previous == 0) {
        g_gc->conservative_stack_low = (uptr) &marker;
#if MAL_NATIVE_FRAME_WALK
        g_gc->conservative_stack_frame = (uptr) __builtin_frame_address(0);
#endif
    }
    pause(vm, frame);
    g_gc->conservative_stack_low = previous;
}

static void mal_gc_finish_pending_pause(MalVm *vm, uptr frame) {
    (void) frame;
    u64 start_ns = mal_gc_pause_begin(vm, true);
    mal_gc_cycle_finish_sync(vm);
    mal_gc_pause_end(vm, true, MAL_GC_PAUSE_FINISH_PENDING, start_ns);
}

bool mal_gc_cycle_active(const MalVm *vm) {
    return vm->gc != nullptr && vm->gc->phase != MAL_GC_PHASE_IDLE;
}

bool mal_gc_finish_pending_cycle(MalVm *vm) {
    if (g_gc_vm != vm) abort();
    if (vm->gc_native_frames != 0) return false;
    if (g_gc->phase == MAL_GC_PHASE_IDLE) {
        if (vm->heap.deferred_blocks == nullptr) {
            mal_heap_return_kept_pages(&vm->heap);
            return false;
        }
        // Idle time releases the storage of deferred owners before the mutator blocks.
        mal_gc_deferred_sweep_pause(vm, (usize) -1, &g_gc->deferred_idle_cells);
        return true;
    }
    mal_gc_pause_with_native_roots(vm, mal_gc_finish_pending_pause, 0);
    return true;
}

/* The explicit "collect now, completely and synchronously" entry (host gc() hook,
 * teardown). A complete collection is what the caller expects: if a cycle is
 * mid-flight, finish it synchronously FIRST — but that cycle's snapshot may retain
 * objects that died after it began (SATB floating garbage) — and then run a fresh
 * synchronous major, which snapshots the CURRENT roots and reclaims that floating
 * garbage too. So gc() matches the STW collector's "reclaim everything dead now". */
static void mal_gc_collect_pause(MalVm *vm, uptr frame) {
    (void) frame;
    u64 start_ns = mal_gc_pause_begin(vm, true);
    g_gc->collection_index++;
    if (g_gc->phase != MAL_GC_PHASE_IDLE) {
        mal_gc_cycle_finish_sync(vm);
    }
    mal_gc_collect_sync(vm, true, false); // fresh full major over the current snapshot
    mal_gc_pause_end(vm, true, MAL_GC_PAUSE_EXPLICIT, start_ns);
}

void mal_gc_expect_explicit_collections(MalVm *vm) {
    vm->gc->explicit_collections = true;
}

void mal_gc_collect(MalVm *vm) {
    if (g_gc_vm != vm) abort();
    mal_gc_expect_explicit_collections(vm);
    mal_gc_pause_with_native_roots(vm, mal_gc_collect_pause, 0);
}

/* Advance an in-flight cycle by one step, or (if idle) decide whether a collection
 * is due and start one. Returns having done at most one bounded unit of GC work.
 * The pacer: the assist budget is proportional to bytes allocated since the last
 * mark step, so marking outruns allocation; the hard backstop finishes the cycle
 * synchronously if allocation reaches the heap trigger first. */
static MalGcPauseReason mal_gc_cycle_advance(MalVm *vm, usize mark_budget) {
    switch (g_gc->phase) {
        case MAL_GC_PHASE_MARK: {
            // Exhausting the cycle's allocation headroom forces a synchronous finish.
            if (vm->heap.bytes_allocated >= g_gc->backstop_at) {
                mal_gc_cycle_finish_sync(vm);
                if (g_gc->stats_enabled) g_gc->sync_backstop++;
                return MAL_GC_PAUSE_BACKSTOP;
            }
            if (mal_gc_mark_step(vm, mark_budget)) {
                mal_gc_cycle_remark(vm); // marking drained → remark + open the sweep
            }
            return MAL_GC_PAUSE_MAJOR_SLICE;
        }
        case MAL_GC_PHASE_SWEEP: {
            if (mal_gc_sweep_step(vm)) {
                mal_gc_cycle_finish_sweep(vm);
            }
            return MAL_GC_PAUSE_MAJOR_SLICE;
        }
        default:
            return MAL_GC_PAUSE_MAJOR_SLICE;
    }
}

/* The assist budget for the next mark step: grey/SATB entries to trace, ∝ bytes
 * allocated since the last step (so a faster mutator does proportionally more
 * marking). A floor keeps progress even under a quiet mutator. */
static usize mal_gc_mark_budget(MalVm *vm) {
    usize delta = vm->heap.bytes_allocated - g_gc->bytes_at_last_step;
    usize budget = (delta / 64) * MAL_GC_ASSIST_RATIO;
    if (budget < 4096) {
        budget = 4096; // floor: always make real progress per gated safepoint
    }
    if (g_gc->process_pressure && budget <= SIZE_MAX / 2) budget *= 2;
    return budget;
}

/* Where compiled code allocates, stress has two things to expose. A root that is missing
 * there shows when the allocation collects, which it does only when it calls the runtime.
 * A field that the code forgets to write shows when it takes a poisoned cell itself, which
 * needs one at hand: the collection returned them all. So each collection decides anew
 * which of the two the next allocation does. The golden ratio spreads the answers evenly
 * over any stride, so a loop meets both at each of its allocations, however many
 * collections it takes to go round. */
static void mal_gc_stress_choose_cells(MalVm *vm) {
    if (g_gc->stress_interval != 1) return;
    bool watched = ((g_gc->collection_index * 0x9e3779b9u) >> 31) == 0;
    mal_heap_set_cells_watched(&vm->heap, watched);
    if (!watched) mal_heap_offer_cells(&vm->heap);
}

#define MAL_GC_BOUNDARY_BACKOFF_MAX ((usize) 1024 * 1024 * 1024)

static usize mal_gc_allocation_after(usize at, usize bytes) {
    return bytes > SIZE_MAX - at ? SIZE_MAX : at + bytes;
}

#if MAL_NATIVE_FRAME_WALK
/* Frame ordering is valid up to this stack's top, including when a fiber suspended
 * another compiled loop. Only the running stack can deliver the deferred poll. */
__attribute__((no_sanitize("address", "thread")))
static bool mal_gc_wait_for_boundary(MalVm *vm, uptr reached) {
    if (!vm->native_boundary_polls || g_gc->conservative_stack_frame == 0) return false;

    const uptr top = mal_gc_fiber_stack_top(vm, vm->current_fiber);
    if (top < 2 * sizeof(uptr)) return false;
    uptr selected = 0;
    bool host = false;
    for (const MalGcHostTurn *turn = g_gc->host_turn; turn != nullptr; turn = turn->previous) {
        if (turn->fiber == vm->current_fiber) {
            selected = turn->frame;
            host = true;
        }
    }

    uptr candidate = 0;
    if (!host) {
        // With little promotion an ordinary pause already reuses the nursery. Probe
        // a loop only when that pause carried enough young data into the old heap.
        const bool kept_a_boundary = g_gc->last_boundary_at != 0 &&
            g_gc->last_boundary_at == g_gc->trigger_base;
        if (!kept_a_boundary && g_gc->last_minor_promoted < MAL_GC_MIN_INCREMENT / 64) return false;
        uptr frame = g_gc->conservative_stack_frame;
        uptr resumes = 0;
        while (frame <= top - 2 * sizeof(uptr) && frame % sizeof(uptr) == 0) {
            const MalNativeReturn *site = vm->native_return(vm, resumes);
            if (site != nullptr && site->in_loop) {
                selected = frame;
                candidate = resumes;
            }
            const uptr *record = (const uptr *) frame;
            if (record[0] <= frame) break;
            frame = record[0];
            resumes = record[1];
        }
    }

    const usize allocated = vm->heap.bytes_allocated;
    if (selected <= reached ||
            (candidate == g_gc->boundary_backoff_return && allocated < g_gc->boundary_backoff_until))
        return false;
    const usize soft = vm->heap.next_gc_at;
    const usize budget = soft > g_gc->trigger_base ? soft - g_gc->trigger_base : 0;
    const usize margin = budget > MAL_GC_BOUNDARY_MARGIN ? budget : MAL_GC_BOUNDARY_MARGIN;
    usize hard = mal_gc_allocation_after(soft, margin);
    if (g_gc->nursery_max_bytes != 0) {
        const usize cap = mal_gc_allocation_after(g_gc->trigger_base, g_gc->nursery_max_bytes);
        if (hard > cap) hard = cap;
    }
    if (allocated >= hard) return false;
    g_gc->boundary_frame = selected;
    g_gc->boundary_fiber = vm->current_fiber;
    g_gc->boundary_is_host = host;
    g_gc->boundary_return = candidate;
    g_gc->boundary_soft_at = soft;
    g_gc->boundary_waits++;
    vm->heap.next_gc_at = hard;
    mal_vm_sync_entry_stack_limit(vm);
    return true;
}
#else
static bool mal_gc_wait_for_boundary(MalVm *vm, uptr reached) {
    (void) vm;
    (void) reached;
    return false;
}
#endif

static void mal_gc_boundary_backoff(usize allocated) {
    const uptr site = g_gc->boundary_return;
    usize bytes = MAL_GC_BOUNDARY_MARGIN;
    if (site == g_gc->boundary_backoff_return && g_gc->boundary_backoff_bytes != 0) {
        bytes = g_gc->boundary_backoff_bytes * 2;
        if (bytes > MAL_GC_BOUNDARY_BACKOFF_MAX) bytes = MAL_GC_BOUNDARY_BACKOFF_MAX;
    }
    g_gc->boundary_backoff_return = site;
    g_gc->boundary_backoff_bytes = bytes;
    g_gc->boundary_backoff_until = mal_gc_allocation_after(allocated, bytes);
}

static bool mal_gc_boundary_reached(const MalVm *vm, uptr frame) {
    const MalGcState *g = vm->gc;
    return g->boundary_frame != 0 && frame >= g->boundary_frame && g->boundary_fiber == vm->current_fiber;
}

static void mal_gc_incremental_safepoint(MalVm *vm, uptr frame) {
    if (g_gc_vm != vm) abort();
    bool polled = mal_gc_poll;
    if (g_gc->stress_interval == 0) {
        // Clear before taking pressure so a concurrent request keeps its next poll.
        polled = atomic_exchange_explicit(&mal_gc_poll, false, memory_order_acquire);
    }
    bool pressure = mal_gc_process_take_pressure(g_gc->process);
    if (pressure) g_gc->process_pressure = true;

    // A major sweep in progress finalizes deferred owners as it reaches their blocks.
    if (vm->heap.deferred_blocks != nullptr && g_gc->phase != MAL_GC_PHASE_SWEEP) {
        mal_gc_deferred_sweep_pause(vm, MAL_GC_DEFERRED_CELLS_PER_STEP, &g_gc->deferred_step_cells);
    }

    // Stress collection completes at each selected safepoint, preserving the
    // diagnostic's ability to expose a missing root at that exact boundary.
    if (g_gc->stress_interval != 0) {
        if (++g_gc->stress_counter >= g_gc->stress_interval) {
            g_gc->stress_counter = 0;
            bool major = (g_gc->collection_index++ % g_gc->major_every) == 0;
            u64 start_ns = mal_gc_pause_begin(vm, major);
            mal_gc_collect_sync(vm, major, false);
            mal_gc_pause_end(vm, major,
                major ? MAL_GC_PAUSE_STRESS_MAJOR : MAL_GC_PAUSE_STRESS_MINOR, start_ns);
            mal_gc_stress_choose_cells(vm);
        }
        return;
    }

    // A due backstop finishes the cycle, whose remark runs the minor anyway.
    if (g_gc->phase == MAL_GC_PHASE_MARK && !pressure &&
            vm->heap.bytes_allocated >= g_gc->cycle_minor_at &&
            vm->heap.bytes_allocated < g_gc->backstop_at) {
        u64 minor_start = mal_gc_pause_begin(vm, false);
        mal_gc_minor_during_cycle(vm);
        if (g_gc->stats_enabled) g_gc->marking_minors++;
        mal_gc_pause_end(vm, false, MAL_GC_PAUSE_MINOR, minor_start);
    }
    if (g_gc->phase != MAL_GC_PHASE_IDLE) {
        u64 start_ns = mal_gc_pause_begin(vm, true);
        MalGcPauseReason reason;
        if (pressure) {
            // Native reservations can grow without reaching the heap's allocation backstop.
            mal_gc_cycle_finish_sync(vm);
            if (g_gc->stats_enabled) g_gc->sync_backstop++;
            reason = MAL_GC_PAUSE_BACKSTOP;
        } else {
            reason = mal_gc_cycle_advance(vm, mal_gc_mark_budget(vm));
        }
        if (g_gc->phase == MAL_GC_PHASE_IDLE) g_gc->process_pressure = false;
        mal_gc_pause_end(vm, true, reason, start_ns);
        return;
    }

    const bool arrived = mal_gc_boundary_reached(vm, frame);
    if (!polled && !pressure && !arrived) return;
    bool buffers_due = mal_heap_backing_store_bytes(&vm->heap) >= vm->heap.next_backing_store_gc_at;
    if (!pressure && !buffers_due && !arrived && vm->heap.bytes_allocated < vm->heap.next_gc_at) {
        if (g_gc->boundary_frame != 0) mal_vm_sync_entry_stack_limit(vm);
        return;
    }
    // The decision below reads storage that deferred finalizers release.
    if (vm->heap.deferred_blocks != nullptr) {
        mal_gc_deferred_sweep_pause(vm, (usize) -1, &g_gc->deferred_deadline_cells);
        buffers_due = mal_heap_backing_store_bytes(&vm->heap) >= vm->heap.next_backing_store_gc_at;
        if (!pressure && !buffers_due && !arrived && vm->heap.bytes_allocated < vm->heap.next_gc_at) {
            if (g_gc->boundary_frame != 0) mal_vm_sync_entry_stack_limit(vm);
            return;
        }
    }

    // Promotions and growing side buffers can both add old garbage. A cycle reclaims
    // what was born while it marked, so the last major's live set is accurate, and the
    // next major waits until minors have promoted as much again. Pressure also
    // accounts for net RAW growth since the last major, while a stable live set
    // above the process budget does not repeatedly force a major.
    usize major_debt = g_gc->last_major_live_bytes;
    usize required_debt = major_debt > MAL_GC_MIN_MAJOR_DEBT ? major_debt
        : pressure ? 0 : MAL_GC_MIN_MAJOR_DEBT;
    usize raw_growth = vm->heap.current_usage.raw_owned_bytes > g_gc->last_major_raw_owned_bytes
        ? vm->heap.current_usage.raw_owned_bytes - g_gc->last_major_raw_owned_bytes : 0;
    // Minor survivors can own much more external storage than their managed cells. Their
    // growth owes a major whatever clock brought this collection: a stream whose queue
    // outlives each minor promotes dead buffers while allocation, not the buffer
    // trigger, paces the minors, and that trigger resets to twice the dead bytes.
    usize last_major_buffers = g_gc->last_major_backing_store_bytes;
    usize surviving_buffers = g_gc->last_collection_backing_store_bytes;
    usize buffer_growth = surviving_buffers > last_major_buffers ? surviving_buffers - last_major_buffers : 0;
    usize buffer_major_debt = last_major_buffers > MAL_GC_MIN_INCREMENT ? last_major_buffers : MAL_GC_MIN_INCREMENT;
    bool major = g_gc->major_cadence_fixed
        ? (pressure && g_gc->promotion_debt >= major_debt) ||
            (g_gc->collection_index % g_gc->major_every) == 0
        : g_gc->collection_index == 0 || g_gc->promotion_debt >= required_debt ||
            buffer_growth >= buffer_major_debt ||
            (pressure && raw_growth >= required_debt - g_gc->promotion_debt);
    if (!major) {
        if (g_gc->boundary_frame == 0 && !pressure && !buffers_due && !mal_gc_termination &&
                mal_gc_wait_for_boundary(vm, frame)) return;
        if (g_gc->boundary_frame != 0) {
            if (arrived) g_gc->boundary_collections++;
            else if (vm->heap.bytes_allocated >= vm->heap.next_gc_at) {
                g_gc->boundary_forced++;
                mal_gc_boundary_backoff(vm->heap.bytes_allocated);
            }
        }
        g_gc->process_pressure = false;
        g_gc->collection_index++;
        u64 start_ns = mal_gc_pause_begin(vm, false);
        mal_gc_collect_sync(vm, false, arrived && !pressure && !buffers_due);
        mal_gc_pause_end(vm, false, MAL_GC_PAUSE_MINOR, start_ns);
        return;
    }

    g_gc->collection_index++;
    u64 start_ns = mal_gc_pause_begin(vm, true);
    mal_gc_cycle_begin(vm);
    mal_gc_pause_end(vm, true, MAL_GC_PAUSE_MAJOR_SLICE, start_ns);
}

static void gc_safepoint_step(MalVm *vm, uptr frame);

static void mal_gc_safepoint_at(MalVm *vm, uptr frame) {
    mal_gc_pause_with_native_roots(vm, gc_safepoint_step, frame);
    // Preemption: this is a safe point to switch fibers (no un-rooted native frame is
    // live — the gate in the step). It runs after the pause so a collection never
    // scans one fiber's stack from another's captured boundary.
    if (vm->gc_native_frames == 0 && mal_gc_preempt_hook != nullptr) {
        mal_gc_preempt_hook(vm);
    }
    // Every path through the step may consume the poll; termination must stay observable.
    if (mal_gc_termination) mal_isolate_request_poll(mal_isolate_locals());
}

void mal_gc_safepoint(MalVm *vm) {
    mal_gc_safepoint_at(vm, 0);
}

void mal_gc_safepoint_at_loop(MalVm *vm, uptr frame) {
    if (mal_gc_entry_poll_due()) mal_gc_safepoint_at(vm, frame);
    mal_vm_sync_entry_stack_limit(vm);
}

void mal_gc_enter_host_turn(MalVm *vm, MalGcHostTurn *turn, uptr frame) {
    *turn = (MalGcHostTurn) { vm->gc->host_turn, vm->current_fiber, frame };
    vm->gc->host_turn = turn;
}

void mal_gc_host_turn_boundary(MalVm *vm, const MalGcHostTurn *turn, bool service_poll) {
    if ((service_poll && mal_gc_poll) || mal_gc_boundary_reached(vm, turn->frame))
        mal_gc_safepoint_at(vm, turn->frame);
}

void mal_gc_leave_host_turn(MalVm *vm, MalGcHostTurn *turn) {
    mal_gc_host_turn_boundary(vm, turn, false);
    vm->gc->host_turn = turn->previous;
}

static void gc_safepoint_step(MalVm *vm, uptr frame) {
    // An unrooted builtin may hold a derived pointer after losing its owner.
    // Wait until it returns or publishes roots for the temporaries it retains.
	if (vm->gc_native_frames != 0) {
		return;
	}
	mal_profile_safepoint(vm);
    if (g_gc_stats_owner && g_gc_stats_snapshot_requested != 0) {
        g_gc_stats_snapshot_requested = 0;
        mal_gc_print_stats_now();
        if (g_gc->census_enabled) mal_gc_print_census(vm, "signal");
    }
    if (mal_heap_over_limit(&vm->heap) && !mal_gc_termination) {
#if MAL_REALMS
        if (vm->runtime_source != nullptr) vm->runtime_source->trim(vm);
#endif
        // A fresh major retires unused cursor cells and reclaims floating garbage
        // from an in-flight cycle before we judge the surviving heap.
        mal_gc_collect_pause(vm, 0);
        if (mal_heap_over_limit(&vm->heap)) {
            vm->heap.heap_limit_exceeded = true;
            mal_gc_request_termination(mal_gc_current_termination_target(), mal_gc_current_poll_target());
        }
        return;
    }
    mal_gc_incremental_safepoint(vm, frame);
}

/* Teardown helper: free EVERY cell's owned side allocations (overflow tables,
 * Map/Set entries, ArrayBuffer data, array elements, Rust regexp/Intl handles,
 * slots buffers) regardless of liveness, so a process that tears its VM down
 * leaves no shutdown leak for `leaks` / Guard Malloc to report. The per-cell
 * finalizer is idempotent (nulls each field), and gc_free_raw'd buffers that
 * live in the heap's RAW blocks / LOS are reclaimed by the following
 * mal_heap_free; this only covers the plain-malloc'd and Rust-owned memory that
 * mal_heap_free does not. Managed large cells are included in the heap walk.
 * Call once, immediately before mal_heap_free. */
void mal_gc_finalize_all(MalVm *vm) {
    if (g_gc_vm != vm) abort();
    mal_heap_finalize_all(&vm->heap, mal_gc_finalize_cell);
}

/* Free the per-isolate collector state's growable buffers + the struct itself.
 * Call at VM teardown (after mal_gc_finalize_all, before/after mal_heap_free — the
 * buffers are plain malloc'd, independent of the heap). */
void mal_gc_state_free(MalVm *vm) {
    MalGcState *g = vm->gc;
    if (g == nullptr) {
        return;
    }
    mal_gc_process_unregister(g->process);
    g->process = nullptr;
    free(g->grey);
    free(g->batch);
    free(g->batch_edges);
    free(g->batch_edge_offsets);
    free(g->batch_edge_counts);
    free(g->handback);
    if (g->worker_sync_initialized) {
        // Idempotent after begin_teardown; required when teardown skipped it.
        mal_executor_client_free(&g->helpers);
        for (usize i = 0; i <= MAL_GC_WORKER_COUNT; ++i) {
            free(g->workers[i].discovered);
            free(g->workers[i].handback);
        }
        pthread_cond_destroy(&g->worker_done);
        pthread_mutex_destroy(&g->worker_mutex);
    }
    free(g->weak_maps);
    free(g->weak_sets);
    free(g->weak_refs);
    free(g->fin_regs);
    free(g->remembered);
    free(g->satb);
    // Snapshot the stats before freeing so the atexit printer (MAL_GC_STATS) still
    // reports after an explicit teardown; the snapshot's buffer pointers are stale
    // but the printer touches only scalar counters.
    mal_gc_stats_release(vm, g);
    free(g);
    vm->gc = nullptr;
    if (g_gc == g) {
        mal_gc_set_marking(false);
        g_gc = nullptr;
        g_gc_vm = nullptr;
        mal_heap_set_black_alloc(&vm->heap, false);
        mal_gc_poll = false;
    }
}
