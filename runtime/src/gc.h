#pragma once

#include "./defaults.h"
#include "isolate.h"
#include "value.h"

#if !defined(__wasi__)
#include <stdatomic.h>
#endif

typedef struct MalVm MalVm;
struct MalEnv;

#if !defined(__wasi__)
/* Native tests can pause workers at a controlled edge-read boundary. */
extern void (*mal_gc_test_trace_env_hook)(struct MalEnv *env);
extern void (*mal_gc_test_trace_snapshot_hook)(MalHeapHeader *cell);
/* Runs in a helper between reading an object's or array's layout and its slots. */
extern void (*mal_gc_test_trace_object_hook)(MalHeapHeader *cell);
/* Allows a paused test tracer to finish after teardown has stopped the pool. */
extern void (*mal_gc_test_before_worker_join_hook)(void);
/* Tests can select a scheduler capacity before VM initialization. */
extern usize (*mal_gc_test_worker_limit_hook)(void);
/* Tests can make a worker start fail before the first batch is published. */
extern bool (*mal_gc_test_worker_start_failure_hook)(usize index);
/* Runtime-only C fixtures that root every value precisely can skip the conservative
 * stack scan, so stale locals do not keep their deterministic reclamation from
 * happening. Compiled JavaScript relies on the scan and must never set this. */
extern bool mal_gc_test_precise_stack_roots;
#endif

/* Clears stack below the caller that popped frames left behind. The event loop calls it
 * between tasks, when no JavaScript frame is live, so stale words in that region cannot
 * keep a previous task's dead values alive for conservative native roots. */
void mal_gc_clear_unused_native_stack(void);
bool mal_gc_native_stack_clear_due(MalVm *vm);
/** A program that can request collections expects them to find its garbage promptly. */
void mal_gc_expect_explicit_collections(MalVm *vm);

typedef struct MalGcState MalGcState;

#if !defined(__wasi__)
/* Worker capacity reflects CPU availability at VM initialization. */
usize mal_gc_worker_limit(MalVm *vm);
#endif

/* The flags, root chains, and hooks below belong to the isolate pinned to the current
 * mutator thread. Collector helpers never read or write their own copies. */


/* Poll sites only choose whether to enter mal_gc_safepoint, whose exchange acquires the
 * request; a sequentially consistent read would order every loop backedge and call return.
 * A loop without calls can look up its isolate once and poll that record. */
static inline __attribute__((always_inline)) bool mal_gc_poll_requested_in(MalIsolateLocals *isolate) {
#if defined(__wasi__)
    return isolate->gc_poll;
#else
    return atomic_load_explicit(&isolate->gc_poll, memory_order_relaxed);
#endif
}

static inline __attribute__((always_inline)) bool mal_gc_poll_requested(void) {
    return mal_gc_poll_requested_in(mal_isolate_locals());
}

typedef struct MalGcPollTarget MalGcPollTarget;
/* Async-signal-safe and thread-safe: request a safepoint on the isolate owning `target`. */
void mal_gc_request_safepoint(MalGcPollTarget *target);
/* The current mutator's target; stable for the isolate's lifetime on its pinned thread. */
MalGcPollTarget *mal_gc_current_poll_target(void);

void mal_gc_set_mutator_busy(MalVm *vm, bool busy);
void mal_gc_set_mutator_waker(MalVm *vm, void (*wake)(void *), void *data);

typedef struct MalGcTerminationTarget MalGcTerminationTarget;
MalGcTerminationTarget *mal_gc_current_termination_target(void);
/* Thread-safe: set the sticky flag, then request a safepoint on the same isolate. */
void mal_gc_request_termination(MalGcTerminationTarget *termination, MalGcPollTarget *poll);
static inline bool mal_gc_terminating(void) {
    return mal_gc_termination;
}
/* Compiled entries service polls that call returns no longer take. A stressed collector
 * keeps every request pending, so entries collect only on every stride's entry; at each
 * one a deep recursion would otherwise rescan its whole stack for every frame. */
#define MAL_GC_STRESS_ENTRY_STRIDE 64u
bool mal_gc_entry_poll_due(void);

/* At a JS poll site after mal_gc_safepoint: when terminating, leave a throw completion
 * and return true so the caller routes to its throw path. Catch entries refuse it. */
bool mal_gc_poll_termination(MalVm *vm);

/* Retain an overwritten heap edge until an incremental major reaches remark. */
void mal_gc_satb_record(MalValue old_value);
/* Retain an active lexical chain, including a compact display's owning closure. */
void mal_gc_satb_record_env(struct MalEnv *env);

typedef struct MalVmFrame MalVmFrame;

/* SATB teardown shade for a coroutine activation whose frame is about to leave the
 * traced graph. At completion the tracer stops following the frame (a COMPLETED
 * generator's frame is skipped) AND the register buffer is freed as the frame is
 * popped, so a value held only by the dying frame would vanish from an in-flight
 * snapshot. Shades exactly what a frame trace keeps. Call BEFORE freeing the
 * buffers, guarded by `mal_gc_marking_active` so the call folds out off-cycle. It
 * stays out of line so the frame walk does not widen its callers' register frames. */
__attribute__((cold, noinline)) void mal_gc_satb_shade_frame(MalVmFrame *frame);

/* The mutator publishes its roots before service. Keep the collector and scheduler
 * out of generated loops even when link-time optimization sees their bodies. */
__attribute__((cold, noinline)) void mal_gc_safepoint(MalVm *vm);

/* Preemption hook. Null in a plain
 * run; the scheduler installs one so a safepoint can yield the running fiber (a context switch is
 * safe exactly where a collection is — same gate). Called at the end of
 * mal_gc_safepoint. */
extern MAL_ISOLATE_LOCAL void (*mal_gc_preempt_hook)(MalVm *vm);

/* Mark a value (and, transitively, everything it reaches) as a live root. The
 * public marking API for external root sources — the host/runtime layers call it
 * from their registered scanner. Safe only during a collection's root scan. */
void mal_gc_mark_value(MalValue value);
void mal_gc_mark_values(const MalValue *values, i32 count);

/* Root-source hook: how the host/runtime layers contribute GC roots the engine
 * cannot see the types of (e.g. pending setTimeout callbacks). The registered fn
 * is invoked during root scanning and marks its live values via mal_gc_mark_value.
 * This keeps the engine's collector free of any host/runtime type knowledge. */
typedef void (*MalGcRootSourceFn)(MalVm *vm, void *data);
void mal_gc_register_root_source(MalGcRootSourceFn fn, void *data);

/* External weak tables must stop exposing dead cells after the ephemeron fixpoint,
 * before sweep can reclaim them. Like root sources, registrations persist across
 * sequential VMs. Cleanup may remove weak entries, but must not allocate managed
 * objects, publish heap edges, invoke JS, or destroy resources. */
typedef void (*MalGcWeakSourceFn)(MalVm *vm, void *data, bool (*is_live)(MalValue));
void mal_gc_register_weak_source(MalGcWeakSourceFn fn, void *data);

/* Per-type finalizer hook: the host/runtime layers register a finalizer for a heap
 * type they define (e.g. the fetch Response/Request body buffers), so the engine's
 * sweep frees their owned memory without a compile-time dependency on those types.
 * Invoked once per dead cell of that type, before the common object cleanup; must be
 * idempotent (null-after-free) — it also runs at teardown. A finalizer may release
 * owned resources but must not allocate from MalHeap, publish heap edges, invoke JS,
 * or reenter collection: sweep has selected dead cells, and teardown discards
 * the heap. A minor defers the finalizers of young cells to later safepoints, where
 * other cells the dead one references may already be reclaimed and reused, so a
 * finalizer must not dereference another managed cell. Finalizers always run with the
 * snapshot barrier off. */
typedef void (*MalGcFinalizer)(MalHeapHeader *cell);
void mal_gc_register_finalizer(MalHeapType type, MalGcFinalizer fn);

/* Per-type tracer hook: for host/runtime types that hold MalValue edges the engine
 * can't see (e.g. the fetch Headers name/value list). Invoked while tracing a live
 * cell of that type, after the common object edges; marks the type's extra
 * references via mal_gc_mark_value (box strings with mal_value_from_string). */
typedef void (*MalGcTracer)(MalHeapHeader *cell);
void mal_gc_register_tracer(MalHeapType type, MalGcTracer fn);

/* The heap of the vm this mutator's collector serves (set once at mal_gc_init, live
 * for the vm's lifetime). Lets mutator code that only has an object in hand — not a
 * heap — reach the allocator for gc_free_raw / gc_realloc_raw of owner buffers (the
 * array dense-element vector's grow/free/deopt paths). */
MalHeap *mal_gc_current_heap(void);

/* Temporarily changes an already-enabled stress cadence and returns the previous
 * interval. A zero current interval is left disabled, so a scoped diagnostic can
 * relax stress but cannot accidentally enable it in a normal execution. */
i32 mal_gc_swap_stress_interval(i32 interval);

/* Run a full stop-the-world mark/sweep collection now: shade roots, drain the
 * grey worklist tracing reachable cells, then finalize and reclaim the rest.
 * Invoked explicitly (the gc() host hook); never from the allocator. */
void mal_gc_collect(MalVm *vm);

/* Collect fully, then return every free heap block to the OS (see
 * mal_heap_release_free_blocks). For an isolate that leaves an allocation-heavy phase
 * and mostly waits afterwards. Returns the bytes released. */
usize mal_gc_release_memory(MalVm *vm);

/* Complete an in-flight cycle, or the finalizers a minor deferred, before the mutator
 * idles; never starts a new cycle. Returns whether it did any work. */
bool mal_gc_finish_pending_cycle(MalVm *vm);
/* Whether an incremental major cycle is marking or sweeping. */
bool mal_gc_cycle_active(const MalVm *vm);

u64 mal_gc_allocated_bytes(MalVm *vm);
u64 mal_gc_collection_count(MalVm *vm);

/* Allocate the per-isolate collector state and read diagnostic/pacing settings.
 * Runs before mal_heap_init, so it must not read or write `vm->heap`. */
void mal_gc_init(MalVm *vm);
/* Install the collector policy after mal_heap_init has reset the heap fields. */
void mal_gc_configure_heap(MalVm *vm);
/* Stop collection before VM teardown releases roots and program tables. */
void mal_gc_begin_teardown(MalVm *vm);

/* Free the per-isolate collector state (vm->gc) and its growable buffers after
 * mal_gc_begin_teardown has joined workers. Call once at VM teardown. */
void mal_gc_state_free(MalVm *vm);

/* Free every cell's owned side allocations regardless of liveness, for a clean
 * VM teardown (no shutdown leak of overflow tables, Map entries, ArrayBuffer
 * data, Rust handles, ...). Call once immediately before mal_heap_free; the
 * collector must not run afterwards. Used by mal_vm_free and the leak-audit
 * exit path (MAL_GC_AT_EXIT). Call mal_gc_begin_teardown first so no worker can
 * still read the VM while live cells are finalized. */
void mal_gc_finalize_all(MalVm *vm);

/*
 * SATB deletion write barrier: call BEFORE overwriting a heap cell's MalValue
 * field, passing the field's current contents. Stores into root containers — value stack, frame registers,
 * globals — do NOT use this; they are caught by root re-scanning at remark.
 */
static inline void mal_gc_write_barrier(MalValue old_value) {
    if (mal_gc_marking_active) {
        mal_gc_satb_record(old_value);
    }
}

static inline void mal_gc_write_barrier_env(struct MalEnv *env) {
    if (mal_gc_marking_active) {
        mal_gc_satb_record_env(env);
    }
}

/*
 * Generational card / remembered-set barrier. A cell that survives a collection
 * gains the OLD bit; fresh allocations are young. A minor scans roots plus the
 * remembered set without re-tracing the whole old generation, so
 * any old->young pointer MUST be recorded here or the young target is swept while
 * still reachable. `mal_gc_remember` links an old cell on the remembered set
 * (idempotent via the `dirty` flag); the inline helpers below are the call sites'
 * fast path.
 */
void mal_gc_remember(MalHeapHeader *owner);
void mal_gc_array_card_slow(MalHeapHeader *owner, u32 index, MalValue value);

/* Remember `owner` if it is old and not already on the set. Used
 * for aggregate payloads (a generator frame, a promise's reaction list) where the
 * young target is not a single inspectable value — the minor collector traces the
 * whole cell, so unconditional remembering of an old owner is correct. */
static inline void mal_gc_remember_if_old(MalHeapHeader *owner) {
    if (owner != nullptr && mal_heap_mark_is_old(mal_heap_mark_load(owner)) &&
            owner->dirty != MAL_REMEMBERED_FULL) {
        mal_gc_remember(owner);
    }
}

/* The precise card barrier: remember `owner` only when it is old and the value
 * being stored into it is a young heap cell (an old->young edge). Cheapest common
 * case — a non-heap or already-old value never dirties the owner. Call AT or just
 * after the store of `new_value` into a pointer field of `owner`. */
static inline void mal_gc_card(MalHeapHeader *owner, MalValue new_value) {
    // The decision depends only on the bits read, not on ordering with other accesses.
    // A sequentially consistent read would also wait for the slot store just before it.
    if (owner == nullptr || !mal_heap_mark_is_old(mal_heap_mark_load(owner)) ||
            owner->dirty == MAL_REMEMBERED_FULL) {
        return;
    }
    if (mal_value_is_heap(new_value) &&
        !mal_heap_mark_is_old(mal_heap_mark_load(mal_value_to_heap(new_value)))) {
        mal_gc_remember(owner);
    }
}

/*
 * Compiled root frame: a shadow-stack node holding the
 * GC-live MalValues of a compiled function that are live across a safepoint.
 * render-native-c declares one per such function, links it on entry, unlinks on every
 * exit; the collector walks the chain. The interpreter's MalVmFrame is the
 * sibling representation. `desc` is baked, static program-image data.
 */
typedef struct MalFrameDescriptor {
    i32 function_index;
    i32 slot_count;
} MalFrameDescriptor;

typedef struct MalEnv MalEnv;

typedef struct MalRootFrame {
    struct MalRootFrame *prev;
    const MalFrameDescriptor *desc;
    /* slot_count MalValues, owned by the compiled frame (a stack local there). */
    MalValue *slots;
    /* Uncovered slots remain active, including runtime-owned slots after the
     * compiler's root set. Tail words have static storage across suspension. */
    u64 inactive_slots;
    const u64 *inactive_slot_words;
    i32 inactive_slot_word_count;
    /* This activation's own captured-slot env (the compiled analogue of the
     * interpreter frame's env), or null when the function captures nothing. Its
     * slots hold values not yet reachable through any live closure, so the
     * collector must trace it while the function runs. */
    MalEnv *env;
} MalRootFrame;

static inline void mal_gc_root_frame_set_inactive(
    MalRootFrame *frame, u64 first_word, const u64 *tail_words, i32 tail_count) {
    frame->inactive_slots = first_word;
    frame->inactive_slot_words = tail_words;
    frame->inactive_slot_word_count = tail_count;
}

static inline u64 mal_gc_root_frame_inactive_word(const MalRootFrame *frame, i32 word) {
    return word == 0 ? frame->inactive_slots :
        frame->inactive_slot_words != nullptr && word <= frame->inactive_slot_word_count ?
            frame->inactive_slot_words[word - 1] : 0;
}

static inline bool mal_gc_root_frame_slot_is_inactive(const MalRootFrame *frame, i32 slot) {
    u64 inactive = mal_gc_root_frame_inactive_word(frame, slot / 64);
    return (inactive & (UINT64_C(1) << (slot % 64))) != 0;
}

/* Suspended native frames trace retained slots, so clear dead roots before transferring ownership. */
void mal_gc_clear_inactive_root_frame_slots(MalRootFrame *frame);


/*
 * Root span: makes a transient C buffer of live MalValues
 * (held across a GC-able call) a scanned root. Reachability != pointer stability,
 * so even a non-moving collector needs these or the values get swept.
 */
typedef struct MalRootSpan {
    struct MalRootSpan *prev;
    MalValue *slots;
    // A negative count identifies an embedded MalCalleeRoots and encodes ~argc.
    i32 count;
} MalRootSpan;

/** A call publishes its arguments and its fixed receiver, new.target and callee together. */
typedef struct MalCalleeRoots {
    MalRootSpan span;
    MalValue receiver_slots[3];
} MalCalleeRoots;


// The isolate record is an atomic load the compiler cannot merge, so read it once.
static inline void mal_gc_root(MalRootSpan *span, MalValue *slots, i32 count) {
    MalIsolateLocals *isolate = mal_isolate_locals();
    span->slots = slots;
    span->count = count;
    span->prev = isolate->root_span_head;
    isolate->root_span_head = span;
}

static inline void mal_gc_unroot(MalRootSpan *span) {
    mal_isolate_locals()->root_span_head = span->prev;
}
