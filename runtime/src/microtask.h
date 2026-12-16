#pragma once

#include "./defaults.h"
#include "value.h"

typedef struct MalVm MalVm;
typedef struct MalAsyncContext MalAsyncContext;

/** A queued runtime continuation, without a JavaScript function object. */
typedef void (*MalHostJobFn)(MalVm *vm, void *data, MalValue argument, bool is_reject);

/**
 * Promise reactions and typed async continuations, pending or queued.
 */
typedef enum MalJobKind : u8 {
    MAL_JOB_PROMISE_REACTION,
    MAL_JOB_PROMISE_COMBINATOR,
    MAL_JOB_PROMISE_RESOLVE_THENABLE,
    MAL_JOB_ASYNC_AWAIT,
    MAL_JOB_ASYNC_GENERATOR_RETURN,
    MAL_JOB_ASYNC_FROM_SYNC,
    MAL_JOB_DISPOSE_RESOURCES,
    MAL_JOB_HOST_CALLBACK,
    MAL_JOB_REPEATED_TICK,
} MalJobKind;

/**
 * A pending reaction owns its future microtask record until settlement.
 * Queued jobs are drained FIFO at a baseline frame count by
 * mal_vm_drain_microtasks; running one may enqueue further jobs (the queue
 * grows during the drain and the loop continues until it empties).
 */
typedef struct MalJob {
    struct MalJob *next;
    MalJobKind kind;
    bool is_reject;
    bool iterator_done;
    bool close_on_rejection;
    bool await_iterator_value;
    /** The job captured a context, held in its block's `async_contexts`. */
    bool has_async_context;
    /** Position in the owning block, fixed when the slot is first carved. */
    u16 block_index;
    union {
        /** Promise reaction or typed continuation payload. */
        struct {
            MalValue handler;
            /* An empty resolve tag retains the constructor for a deferred dependent. */
            MalValue cap_resolve;
            MalValue cap_reject;
            /** A pending ordinary reaction keeps its rejection handler here. */
            MalValue argument;
        } reaction;
        /** NewPromiseResolveThenableJob payload. */
        struct {
            MalValue then;
            MalValue thenable;
            MalValue resolve_fn;
            MalValue reject_fn;
        } thenable;
        /** Host continuation; only `argument` is a traced value. */
        struct {
            MalHostJobFn fn;
            void *data;
            MalValue argument;
            union {
                /* Tick callbacks carry the trigger low word in data. */
                u64 tick_id;
                u64 repeat_count;
            };
#if UINTPTR_MAX < UINT64_MAX
            u32 tick_trigger_high;
#endif
        } host;
    } as;
} MalJob;

static_assert(sizeof(MalJob) == 48, "MalJob must remain a 48-byte pooled node");

#define MAL_PROMISE_JOB_BLOCK_SIZE 32768

/**
 * Jobs are carved from aligned blocks, so a job finds its block by masking its
 * address. The execution context a job captured at registration lives in the
 * block's `async_contexts` at the job's `block_index`, not in `MalJob`: only
 * programs that create an AsyncLocalStorage context allocate the array, and
 * every other program keeps the 48-byte job and tests one byte of it. An entry
 * is null while its job holds no context, and is traced as a field of that job.
 */
typedef struct MalJobBlock {
    struct MalJobBlock *next;
    struct MalJobBlock *previous;
    // Links among the isolate's spare blocks while `spare` is set.
    struct MalJobBlock *spare_next;
    struct MalJobBlock *spare_previous;
    MalJob *free_list;
    MalAsyncContext **async_contexts;
    u32 next_unused;
    u32 live_count;
    bool spare;
    MalJob jobs[];
} MalJobBlock;

static_assert(
    (MAL_PROMISE_JOB_BLOCK_SIZE & (MAL_PROMISE_JOB_BLOCK_SIZE - 1)) == 0,
    "Promise job block size must be a power of two");

#define MAL_PROMISE_JOBS_PER_BLOCK \
    ((u32) ((MAL_PROMISE_JOB_BLOCK_SIZE - sizeof(MalJobBlock)) / sizeof(MalJob)))

static_assert(MAL_PROMISE_JOBS_PER_BLOCK <= UINT16_MAX, "MalJob.block_index is 16 bits");

static inline MalJobBlock *mal_job_block(const MalJob *job) {
    return (MalJobBlock *) ((uintptr_t) job & ~((uintptr_t) MAL_PROMISE_JOB_BLOCK_SIZE - 1));
}

/**
 * The context `job` captured when it was registered, or null. Collector workers
 * call this while the mutator runs, so it tolerates seeing the flag before the
 * array that the flag's store followed.
 */
static inline MalAsyncContext *mal_job_async_context(const MalJob *job) {
    if (!job->has_async_context) {
        return nullptr;
    }
    MalAsyncContext **contexts = mal_job_block(job)->async_contexts;
    return contexts == nullptr ? nullptr : contexts[job->block_index];
}

/** Process-wide Promise pool counters used by the benchmark tracker. */
u64 mal_promise_job_allocation_count(void);
u64 mal_promise_reaction_allocation_count(void);
u64 mal_promise_job_reuse_count(void);
u64 mal_promise_reaction_reuse_count(void);

/** Allocate a reaction in its future job representation; the promise roots it. */
MalJob *mal_vm_new_pending_job(MalVm *vm, MalJobKind kind);

/** Transfer a detached, barriered reaction into its FIFO job position. */
void mal_vm_enqueue_pending_job(MalVm *vm, MalJob *job, bool is_reject, MalValue argument);

/** Clear and release abandoned pending reactions without disturbing the active job. */
void mal_vm_free_pending_jobs(MalVm *vm, MalJob *list);

/** Free every VM-owned job block at teardown. */
void mal_vm_free_job_pool(MalVm *vm);

/** Queue `fn(vm, data, argument, is_reject)` where a promise reaction would run.
 * `argument` stays reachable until the job runs; `data` is owned by the caller. */
void mal_vm_enqueue_host_job(
    MalVm *vm, MalHostJobFn fn, void *data, bool is_reject, MalValue argument);

/** Queue a host tick with one traced argument and caller-owned data. */
void mal_vm_enqueue_tick_callback(MalVm *vm, MalHostJobFn fn, MalValue callback, u64 id, u64 trigger);

void mal_vm_enqueue_next_tick_job(MalVm *vm, MalHostJobFn fn, void *data, MalValue argument);

/** Queue a host tick that can share storage with adjacent ticks of the same identity and context. */
void mal_vm_enqueue_repeatable_next_tick_job(MalVm *vm, MalHostJobFn fn, void *data, MalValue argument);

/** Call a Node callback with no arguments when the next tick queue drains. */
void mal_vm_enqueue_next_tick(MalVm *vm, MalValue callback);

void mal_vm_enqueue_reaction_job(
    MalVm *vm,
    MalValue handler,
    bool is_reject,
    MalValue cap_resolve,
    MalValue cap_reject,
    MalValue argument
);

/** Append a typed async-await resumption job to the microtask queue. */
void mal_vm_enqueue_await_job(
    MalVm *vm,
    MalValue state,
    bool is_reject,
    MalValue argument
);

/** Deliver the value of an unobservable done:false result to a for-await loop. */
void mal_vm_enqueue_await_iterator_value_job(MalVm *vm, MalValue state, MalValue value);

/** Queue an intrinsic Promise combinator element without materializing a callable. */
void mal_vm_enqueue_promise_combinator_job(
    MalVm *vm, MalValue state, u32 index, MalValue realm_anchor, bool is_reject, MalValue argument);

/** Append an AsyncGeneratorAwaitReturn fulfillment/rejection continuation. */
void mal_vm_enqueue_async_generator_return_job(
    MalVm *vm,
    MalValue generator,
    MalValue realm_anchor,
    bool is_reject,
    MalValue argument
);

/** Append a typed AsyncFromSyncIterator continuation. */
void mal_vm_enqueue_async_from_sync_job(
    MalVm *vm,
    MalValue sync_iterator,
    MalValue result_promise,
    MalValue realm_anchor,
    bool done,
    bool close_on_rejection,
    bool is_reject,
    MalValue argument
);

/** Append a typed DisposeResources continuation. */
void mal_vm_enqueue_dispose_resources_job(
    MalVm *vm,
    MalValue stack,
    MalValue result_promise,
    MalValue realm_anchor,
    bool is_reject,
    MalValue argument
);

/** Append a resolve-thenable job to the microtask queue. */
void mal_vm_enqueue_thenable_job(
    MalVm *vm,
    MalValue then,
    MalValue thenable,
    MalValue resolve_fn,
    MalValue reject_fn
);

/** Append an exact native-Promise adoption job using the thenable payload. */
void mal_vm_enqueue_promise_adoption_job(
    MalVm *vm,
    MalValue captured_then,
    MalValue source,
    MalValue target,
    MalValue target_constructor
);

/** True when a tick or a microtask is queued. */
bool mal_vm_has_pending_jobs(const MalVm *vm);

/**
 * Drain ticks, then microtasks, repeating before reporting rejections. Call at a
 * baseline frame count so handlers re-enter the interpreter without nesting drains.
 */
void mal_vm_drain_microtasks(MalVm *vm);

/** Finish the checkpoint in which the ES module entry was evaluated before servicing ticks. */
void mal_vm_finish_module_microtasks(MalVm *vm);
