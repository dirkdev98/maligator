#pragma once

#include <stdatomic.h>

#include "./defaults.h"
#include "value.h"

struct MalVm;
struct MalObject;
struct MalRootSpan;
struct MalObjectSetSite;

#define MAL_PROTOTYPE_ANCESTRY_BITS 10
#define MAL_PROTOTYPE_ANCESTRY_COUNT (1u << MAL_PROTOTYPE_ANCESTRY_BITS)
#define MAL_PROTOTYPE_ANCESTRY_STAMP_SHIFT 48u

typedef struct MalPrototypeAncestry {
    u64 stamp;
    u32 members;
} MalPrototypeAncestry;

/**
 * Isolate-local state that generated code and hot runtime paths read on nearly every
 * call. On macOS every thread-local is reached through its own lookup call, so these
 * share one record and a function that touches several pays one lookup.
 */
typedef struct MalStackPollLimits {
    _Atomic(uptr) entry;
    _Atomic(uptr) boundary;
} MalStackPollLimits;

/* Both directions have to see a request, including requests from a signal handler. */
static inline void mal_stack_poll_limits_set(MalStackPollLimits *limits, uptr entry, uptr boundary) {
    atomic_store_explicit(&limits->entry, entry, memory_order_relaxed);
    atomic_store_explicit(&limits->boundary, boundary, memory_order_relaxed);
}

typedef struct MalIsolateLocals {
    /* Innermost explicit root span; see mal_gc_root. */
    struct MalRootSpan *root_span_head;
    /* Current prototype-chain validity epoch. Zero permanently disables exact-chain
     * caching after the theoretical u64 version space is exhausted. */
    u64 prototype_chain_epoch;
    /* %Array.prototype%, set at intrinsics init, so the inline array index store fast
     * path can confirm an array is on the default prototype without a vm handle. */
    struct MalObject *array_prototype_object;
    MalValue (*array_values_callback)(
        struct MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count,
        MalValue new_target, MalValue callee);
    MalValue (*array_iterator_next_callback)(
        struct MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count,
        MalValue new_target, MalValue callee);
    /* The mutator's safepoint request. Helpers and process signal handlers set the owning
     * mutator's flag through mal_gc_request_safepoint, never through their own copy. */
    /* Sticky cooperative termination of the owning isolate (worker terminate/process.exit).
     * Never cleared while the isolate runs. A safepoint re-arms gc_poll while it is set,
     * so every later poll observes it; loop/call poll sites then raise an uncatchable
     * throw through mal_gc_poll_termination. */
    _Atomic bool gc_poll;
    _Atomic bool gc_termination;
    /* The running VM's poll limits, or null until its image can service these requests. */
    _Atomic(MalStackPollLimits *) stack_poll_limits;
    /* A VM withdrawing its limits waits for requests that could still address them. */
    _Atomic(u32) stack_poll_requests;
    /* Set during an incremental major mark cycle (init-mark → remark). */
    bool gc_marking_active;
    /* True while the inherited chains of default-prototype arrays and primitive
     * strings hold no integer-index property: a fresh-index store cannot hit an
     * inherited setter, and an absent index reads undefined. */
    bool array_elements_protector;
    /* This thread's mal_object_set site table, bound on first use. */
    struct MalObjectSetSite *object_set_sites;
    /* This thread's rows of how the objects of a constructor begin, bound on first use. */
    struct MalPocLayout *constructions;
    /* Object slot storage statistics that every shaped allocation bumps, reported by
     * MAL_GC_STATS. */
    u64 object_slot_coallocations;
    u64 object_slot_grow_migrations;
    u64 object_slot_dictionary_migrations;
    /* Suspendable-frame buffer, microtask, and promise statistics that every generator,
     * job, and capability bumps, reported by MAL_COROUTINE_STATS and MAL_GC_STATS. */
    u64 coroutine_buffer_requests;
    u64 coroutine_buffer_allocations;
    u64 coroutine_buffer_reuses;
    u64 coroutine_buffer_releases;
    u64 coroutine_buffer_pooled;
    u64 coroutine_buffer_dropped;
    u64 coroutine_buffer_frees;
    u64 coroutine_buffer_peak_retained_bytes;
    u64 job_allocations;
    u64 reaction_allocations;
    u64 job_reuses;
    u64 reaction_reuses;
    u64 async_generator_request_allocations;
    u64 async_generator_request_reuses;
    u64 promise_direct_capabilities;
    u64 promise_direct_fallback_pairs;
    u64 promise_direct_intrinsic_creations;
    u64 promise_direct_async_results;
    /* Weak summaries of the ordinary suffix above a receiver's immediate prototype. */
    MalPrototypeAncestry *prototype_ancestry;
    struct MalNativeCallPosition *native_call_position;
} MalIsolateLocals;

extern MAL_ISOLATE_LOCAL MalIsolateLocals mal_isolate;

#if defined(__APPLE__)
/* Even one record costs a lookup call per function on macOS. While no other isolate
 * thread runs, the only isolate's record is also published here. */
extern _Atomic(MalIsolateLocals *) mal_sole_isolate;

/* Out of line, so a select cannot compute the thread-local address on every access.
 * It saves the registers it uses, so a caller keeps nothing in callee-saved registers
 * across this cold call and its hot path needs a smaller frame. */
#if defined(__clang__) && __has_attribute(preserve_most)
__attribute__((preserve_most))
#endif
MalIsolateLocals *mal_isolate_locals_of_thread(void);

static inline __attribute__((always_inline)) MalIsolateLocals *mal_isolate_locals(void) {
    MalIsolateLocals *sole = atomic_load_explicit(&mal_sole_isolate, memory_order_relaxed);
    return __builtin_expect(sole != nullptr, 1) ? sole : mal_isolate_locals_of_thread();
}
#else
#define mal_isolate_locals() (&mal_isolate)
#endif

/** Register the calling root and publish its record when it is the sole known root. */
void mal_isolate_claim_sole(void);
/** Call before starting an isolate thread that is never joined; each isolate then reads its own record. */
void mal_isolate_release_sole(void);
/**
 * Bracket an isolate thread that its parent joins: starting withdraws the sole record,
 * and joining the last such thread restores it only for a unique registered root.
 */
void mal_isolate_thread_starting(void);
/** Mark a counted child before it initializes isolate state. */
void mal_isolate_thread_entered(void);
void mal_isolate_thread_joined(void);

#define mal_root_span_head (mal_isolate_locals()->root_span_head)
#define mal_prototype_chain_epoch (mal_isolate_locals()->prototype_chain_epoch)
#define mal_array_prototype_object (mal_isolate_locals()->array_prototype_object)
#define mal_array_values_callback (mal_isolate_locals()->array_values_callback)
#define mal_array_iterator_next_callback (mal_isolate_locals()->array_iterator_next_callback)
#define mal_gc_poll (mal_isolate_locals()->gc_poll)

/* Async-signal-safe: request the isolate's next safepoint at a poll or compiled entry. */
static inline void mal_isolate_request_poll(MalIsolateLocals *isolate) {
    atomic_store_explicit(&isolate->gc_poll, true, memory_order_release);
    // Either the detach sees this request counted, or the request sees the limits withdrawn.
    atomic_fetch_add(&isolate->stack_poll_requests, 1);
    MalStackPollLimits *limits = atomic_load(&isolate->stack_poll_limits);
    if (limits != nullptr) mal_stack_poll_limits_set(limits, UINTPTR_MAX, 0);
    atomic_fetch_sub_explicit(&isolate->stack_poll_requests, 1, memory_order_release);
}
#define mal_gc_termination (mal_isolate_locals()->gc_termination)
#define mal_gc_marking_active (mal_isolate_locals()->gc_marking_active)
#define mal_array_elements_protector (mal_isolate_locals()->array_elements_protector)
#define mal_object_slot_coallocations (mal_isolate_locals()->object_slot_coallocations)
#define mal_object_slot_grow_migrations (mal_isolate_locals()->object_slot_grow_migrations)
#define mal_object_slot_dictionary_migrations \
    (mal_isolate_locals()->object_slot_dictionary_migrations)
