#include "microtask.h"

#include <stdint.h>
#include <stdlib.h>

#include "async_context.h"
#include "builtin_async_generator.h"
#include "builtin_disposable_stack.h"
#include "builtin_iterator.h"
#include "builtin_promise.h"
#include "gc.h"
#include "generator_object.h"
#include "perf_stats.h"
#include "promise_object.h"
#include "value_ops.h"
#include "vm.h"

// Diagnostic counters describe the isolate on the current mutator thread.
#define g_job_allocations (mal_isolate_locals()->job_allocations)
#define g_reaction_allocations (mal_isolate_locals()->reaction_allocations)
#define g_job_reuses (mal_isolate_locals()->job_reuses)
#define g_reaction_reuses (mal_isolate_locals()->reaction_reuses)

// Six blocks hold 4,092 jobs, matching the old 4,096-node pool's 192 KiB budget.
#define MAL_PROMISE_JOB_RETAINED_BLOCK_LIMIT 6

u64 mal_promise_job_allocation_count(void) {
    return g_job_allocations;
}

u64 mal_promise_reaction_allocation_count(void) {
    return g_reaction_allocations;
}

u64 mal_promise_job_reuse_count(void) {
    return g_job_reuses;
}

u64 mal_promise_reaction_reuse_count(void) {
    return g_reaction_reuses;
}

static MalCompletion mal_completion_normal(void) {
    return (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
}

static bool mal_job_block_has_capacity(const MalJobBlock *block) {
    return block->free_list != nullptr || block->next_unused < MAL_PROMISE_JOBS_PER_BLOCK;
}

/*
 * Allocation takes slots only from the active block, so a spare never fills up:
 * every block with a free slot is the active block or a spare. Pending jobs can
 * keep thousands of blocks full, as ticks do while for await drains a synchronous
 * stream, and allocation and release must not walk them.
 */
static void mal_job_spare_add(MalVm *vm, MalJobBlock *block) {
    if (block->spare) return;
    block->spare = true;
    block->spare_previous = nullptr;
    block->spare_next = vm->job_spare_blocks;
    if (block->spare_next != nullptr) block->spare_next->spare_previous = block;
    vm->job_spare_blocks = block;
}

static void mal_job_spare_remove(MalVm *vm, MalJobBlock *block) {
    if (!block->spare) return;
    block->spare = false;
    if (block->spare_previous != nullptr) block->spare_previous->spare_next = block->spare_next;
    else vm->job_spare_blocks = block->spare_next;
    if (block->spare_next != nullptr) block->spare_next->spare_previous = block->spare_previous;
}

static void mal_job_activate(MalVm *vm, MalJobBlock *block) {
    MalJobBlock *active = vm->job_active_block;
    if (active == block) return;
    if (active != nullptr && mal_job_block_has_capacity(active)) mal_job_spare_add(vm, active);
    mal_job_spare_remove(vm, block);
    vm->job_active_block = block;
}

static MalJobBlock *mal_job_find_block(MalVm *vm) {
    MalJobBlock *block = vm->job_active_block;
    if (block != nullptr && mal_job_block_has_capacity(block)) {
        return block;
    }
    block = vm->job_spare_blocks;
    if (block != nullptr) {
        mal_job_spare_remove(vm, block);
        vm->job_active_block = block;
        return block;
    }

    block = aligned_alloc(MAL_PROMISE_JOB_BLOCK_SIZE, MAL_PROMISE_JOB_BLOCK_SIZE);
    block->next = vm->job_blocks;
    block->previous = nullptr;
    if (block->next != nullptr) block->next->previous = block;
    block->spare_next = nullptr;
    block->spare_previous = nullptr;
    block->spare = false;
    block->free_list = nullptr;
    block->async_contexts = nullptr;
    block->next_unused = 0;
    block->live_count = 0;
    vm->job_blocks = block;
    vm->job_active_block = block;
    MAL_PERF_COUNT(promise_job_slab_block_allocations);
    return block;
}

// Out of line so the allocation call does not cost mal_job_new registers.
static __attribute__((noinline)) MalAsyncContext **mal_job_block_new_async_contexts(
    MalJobBlock *block) {
    block->async_contexts = calloc(MAL_PROMISE_JOBS_PER_BLOCK, sizeof(*block->async_contexts));
    if (block->async_contexts == nullptr) abort();
    return block->async_contexts;
}

static MalJob *mal_job_new(MalVm *vm, MalJobKind kind, bool pending) {
    MalJobBlock *block = mal_job_find_block(vm);
    if (block->live_count == 0 && block->next_unused != 0) {
        vm->job_idle_block_count--;
    }

    MalJob *job;
    if (block->free_list == nullptr) {
        job = &block->jobs[block->next_unused];
        job->block_index = (u16) block->next_unused++;
        if (pending) vm->isolate->reaction_allocations++;
        else vm->isolate->job_allocations++;
        MAL_PERF_COUNT(promise_job_slab_fresh_slots);
    } else {
        job = block->free_list;
        block->free_list = job->next;
        if (pending) vm->isolate->reaction_reuses++;
        else vm->isolate->job_reuses++;
        MAL_PERF_COUNT(promise_job_slab_hits);
    }
    block->live_count++;
    job->next = nullptr;
    job->kind = kind;
    job->is_reject = false;
    job->iterator_done = false;
    job->close_on_rejection = false;
    job->await_iterator_value = false;
    job->has_async_context = false;
    if (vm->async_context != nullptr) {
        MalAsyncContext **contexts = block->async_contexts;
        if (contexts == nullptr) {
            contexts = mal_job_block_new_async_contexts(block);
        }
        contexts[job->block_index] = vm->async_context;
        job->has_async_context = true;
    }
    return job;
}

static void mal_job_release(MalVm *vm, MalJob *job) {
    MalJobBlock *block = mal_job_block(job);
    job->next = block->free_list;
    block->free_list = job;
    block->live_count--;
    mal_job_activate(vm, block);
    if (block->live_count != 0) {
        return;
    }

    if (vm->job_idle_block_count < MAL_PROMISE_JOB_RETAINED_BLOCK_LIMIT) {
        vm->job_idle_block_count++;
        u64 retained_bytes =
            (u64) vm->job_idle_block_count * MAL_PROMISE_JOB_BLOCK_SIZE;
        if (mal_perf_stats_enabled &&
            retained_bytes > mal_perf_stats.promise_job_slab_peak_retained_bytes) {
            mal_perf_stats.promise_job_slab_peak_retained_bytes = retained_bytes;
        }
        return;
    }

    // The released block is the active one, so it is no spare.
    if (block->previous != nullptr) block->previous->next = block->next;
    else vm->job_blocks = block->next;
    if (block->next != nullptr) block->next->previous = block->previous;
    vm->job_active_block = nullptr;
    free(block->async_contexts);
    free(block);
    MAL_PERF_COUNT(promise_job_slab_block_frees);
}

static void mal_job_clear_context(MalJob *job, bool marking) {
    if (job->has_async_context) {
        MalAsyncContext **context = &mal_job_block(job)->async_contexts[job->block_index];
        if (marking) {
            mal_gc_satb_record(mal_value_from_heap(&(*context)->header));
        }
        *context = nullptr;
        job->has_async_context = false;
    }
}

static void mal_job_clear(MalVm *vm, MalJob *job) {
    // A job and its captured context are cleared without a safepoint between stores.
    bool marking = vm->isolate->gc_marking_active;
    if (job->kind == MAL_JOB_PROMISE_REACTION ||
        job->kind == MAL_JOB_PROMISE_COMBINATOR ||
        job->kind == MAL_JOB_ASYNC_AWAIT ||
        job->kind == MAL_JOB_ASYNC_GENERATOR_RETURN ||
        job->kind == MAL_JOB_ASYNC_FROM_SYNC ||
        job->kind == MAL_JOB_DISPOSE_RESOURCES) {
        if (marking) {
            mal_gc_satb_record(job->as.reaction.handler);
            mal_gc_satb_record(job->as.reaction.cap_resolve);
            mal_gc_satb_record(job->as.reaction.cap_reject);
            mal_gc_satb_record(job->as.reaction.argument);
        }
        job->as.reaction.handler = mal_value_new_undefined();
        job->as.reaction.cap_resolve = mal_value_new_undefined();
        job->as.reaction.cap_reject = mal_value_new_undefined();
        job->as.reaction.argument = mal_value_new_undefined();
    } else if (job->kind == MAL_JOB_HOST_CALLBACK || job->kind == MAL_JOB_REPEATED_TICK) {
        if (marking) mal_gc_satb_record(job->as.host.argument);
        job->as.host.fn = nullptr;
        job->as.host.data = nullptr;
        job->as.host.argument = mal_value_new_undefined();
    } else {
        if (marking) {
            mal_gc_satb_record(job->as.thenable.then);
            mal_gc_satb_record(job->as.thenable.thenable);
            mal_gc_satb_record(job->as.thenable.resolve_fn);
            mal_gc_satb_record(job->as.thenable.reject_fn);
        }
        job->as.thenable.then = mal_value_new_undefined();
        job->as.thenable.thenable = mal_value_new_undefined();
        job->as.thenable.resolve_fn = mal_value_new_undefined();
        job->as.thenable.reject_fn = mal_value_new_undefined();
    }
    mal_job_clear_context(job, marking);
}

static void mal_job_recycle(MalVm *vm, MalJob *job) {
    mal_job_clear(vm, job);
    vm->active_job = nullptr;
    mal_job_release(vm, job);
}

MalJob *mal_vm_new_pending_job(MalVm *vm, MalJobKind kind) {
    return mal_job_new(vm, kind, true);
}

void mal_vm_free_pending_jobs(MalVm *vm, MalJob *list) {
    while (list != nullptr) {
        MalJob *next = list->next;
        mal_job_clear(vm, list);
        mal_job_release(vm, list);
        list = next;
    }
}

void mal_vm_free_job_pool(MalVm *vm) {
    MalJobBlock *block = vm->job_blocks;
    while (block != nullptr) {
        MalJobBlock *next = block->next;
        free(block->async_contexts);
        free(block);
        MAL_PERF_COUNT(promise_job_slab_block_frees);
        block = next;
    }
    vm->job_blocks = nullptr;
    vm->job_active_block = nullptr;
    vm->job_spare_blocks = nullptr;
    vm->job_idle_block_count = 0;
}

static void mal_job_enqueue(MalJobQueue *queue, MalJob *job) {
    if (queue->tail == nullptr) {
        queue->head = job;
    } else {
        queue->tail->next = job;
    }
    queue->tail = job;
}

void mal_vm_enqueue_pending_job(MalVm *vm, MalJob *job, bool is_reject, MalValue argument) {
    // Settlement shaded the list's old edges before detaching it. Until now an
    // ordinary reaction's argument field holds its rejection handler.
    if (job->kind == MAL_JOB_PROMISE_REACTION && is_reject) {
        job->as.reaction.handler = job->as.reaction.argument;
    }
    job->as.reaction.argument = argument;
    job->is_reject = is_reject;
    job->next = nullptr;
    if (job->kind == MAL_JOB_ASYNC_AWAIT) MAL_PERF_COUNT(promise_await_typed_jobs);
    else if (job->kind == MAL_JOB_PROMISE_COMBINATOR) MAL_PERF_COUNT(promise_combinator_typed_jobs);
    mal_job_enqueue(&vm->microtasks, job);
}

void mal_vm_enqueue_async_from_sync_job(
    MalVm *vm, MalValue sync_iterator, MalValue result_promise, MalValue realm_anchor,
    bool done, bool close_on_rejection, bool is_reject, MalValue argument
) {
    MalJob *job = mal_job_new(vm, MAL_JOB_ASYNC_FROM_SYNC, false);
    job->as.reaction.handler = sync_iterator;
    job->as.reaction.cap_resolve = result_promise;
    job->as.reaction.cap_reject = realm_anchor;
    job->as.reaction.argument = argument;
    job->is_reject = is_reject;
    job->iterator_done = done;
    job->close_on_rejection = close_on_rejection;
    mal_job_enqueue(&vm->microtasks, job);
}

void mal_vm_enqueue_dispose_resources_job(
    MalVm *vm, MalValue stack, MalValue result_promise, MalValue realm_anchor,
    bool is_reject, MalValue argument
) {
    MalJob *job = mal_job_new(vm, MAL_JOB_DISPOSE_RESOURCES, false);
    job->as.reaction.handler = stack;
    job->as.reaction.cap_resolve = result_promise;
    job->as.reaction.cap_reject = realm_anchor;
    job->as.reaction.argument = argument;
    job->is_reject = is_reject;
    mal_job_enqueue(&vm->microtasks, job);
}

void mal_vm_enqueue_reaction_job(
    MalVm *vm, MalValue handler, bool is_reject, MalValue cap_resolve,
    MalValue cap_reject, MalValue argument
) {
    MalJob *job = mal_job_new(vm, MAL_JOB_PROMISE_REACTION, false);
    job->as.reaction.handler = handler;
    job->as.reaction.cap_resolve = cap_resolve;
    job->as.reaction.cap_reject = cap_reject;
    job->as.reaction.argument = argument;
    job->is_reject = is_reject;
    mal_job_enqueue(&vm->microtasks, job);
}

void mal_vm_enqueue_promise_combinator_job(MalVm *vm, MalValue state, u32 index, MalValue realm_anchor, bool is_reject, MalValue argument) {
    MalJob *job = mal_job_new(vm, MAL_JOB_PROMISE_COMBINATOR, false);
    job->as.reaction.handler = state;
    job->as.reaction.cap_resolve = mal_value_from_u32(index);
    job->as.reaction.cap_reject = realm_anchor;
    job->as.reaction.argument = argument;
    job->is_reject = is_reject;
    MAL_PERF_COUNT(promise_combinator_typed_jobs);
    mal_job_enqueue(&vm->microtasks, job);
}

static void mal_enqueue_await_job(
    MalVm *vm, MalValue state, bool is_reject, bool iterator_value, MalValue argument
) {
    MalJob *job = mal_job_new(vm, MAL_JOB_ASYNC_AWAIT, false);
    job->as.reaction.handler = state;
    job->as.reaction.cap_resolve = MAL_VALUE_UNDEFINED;
    job->as.reaction.cap_reject = MAL_VALUE_UNDEFINED;
    job->as.reaction.argument = argument;
    job->is_reject = is_reject;
    job->await_iterator_value = iterator_value;
    MAL_PERF_COUNT(promise_await_typed_jobs);
    mal_job_enqueue(&vm->microtasks, job);
}

void mal_vm_enqueue_await_job(MalVm *vm, MalValue state, bool is_reject, MalValue argument) {
    mal_enqueue_await_job(vm, state, is_reject, false, argument);
}

void mal_vm_enqueue_await_iterator_value_job(MalVm *vm, MalValue state, MalValue value) {
    mal_enqueue_await_job(vm, state, false, true, value);
}

void mal_vm_enqueue_async_generator_return_job(
    MalVm *vm, MalValue generator, MalValue realm_anchor, bool is_reject, MalValue argument
) {
    MalJob *job = mal_job_new(vm, MAL_JOB_ASYNC_GENERATOR_RETURN, false);
    job->as.reaction.handler = generator;
    job->as.reaction.cap_resolve = realm_anchor;
    job->as.reaction.cap_reject = MAL_VALUE_UNDEFINED;
    job->as.reaction.argument = argument;
    job->is_reject = is_reject;
    mal_job_enqueue(&vm->microtasks, job);
}

static MalJob *mal_host_job_new(
    MalVm *vm, MalHostJobFn fn, void *data, bool is_reject, MalValue argument
) {
    MalJob *job = mal_job_new(vm, MAL_JOB_HOST_CALLBACK, false);
    job->is_reject = is_reject;
    job->as.host.fn = fn;
    job->as.host.data = data;
    job->as.host.argument = argument;
    return job;
}

void mal_vm_enqueue_host_job(
    MalVm *vm, MalHostJobFn fn, void *data, bool is_reject, MalValue argument
) {
    mal_job_enqueue(&vm->microtasks, mal_host_job_new(vm, fn, data, is_reject, argument));
}

static MalJob *mal_next_tick_slot(MalVm *vm) {
    MalJobQueue *queue = &vm->next_ticks;
    if (queue->head != nullptr || queue->tail == nullptr) {
        MalJob *job = mal_job_new(vm, MAL_JOB_HOST_CALLBACK, false);
        mal_job_enqueue(queue, job);
        return job;
    }
    MalJob *job = queue->tail;
    queue->head = job;
    if (vm->async_context != nullptr) {
        MalJobBlock *block = mal_job_block(job);
        MalAsyncContext **contexts = block->async_contexts;
        if (contexts == nullptr) contexts = mal_job_block_new_async_contexts(block);
        contexts[job->block_index] = vm->async_context;
        job->has_async_context = true;
    }
    vm->isolate->job_reuses++;
    MAL_PERF_COUNT(promise_job_slab_hits);
    return job;
}

void mal_vm_enqueue_tick_callback(MalVm *vm, MalHostJobFn fn, MalValue callback, u64 id, u64 trigger) {
    MalJob *job = mal_next_tick_slot(vm);
    job->as.host.fn = fn;
    job->as.host.data = (void *) (uptr) trigger;
    job->as.host.argument = callback;
    job->as.host.tick_id = id;
#if UINTPTR_MAX < UINT64_MAX
    job->as.host.tick_trigger_high = (u32) (trigger >> 32);
#endif
}

void mal_vm_enqueue_next_tick_job(MalVm *vm, MalHostJobFn fn, void *data, MalValue argument) {
    MalJob *job = mal_next_tick_slot(vm);
    job->as.host.fn = fn;
    job->as.host.data = data;
    job->as.host.argument = argument;
    job->as.host.tick_id = 0;
}

void mal_vm_enqueue_repeatable_next_tick_job(MalVm *vm, MalHostJobFn fn, void *data, MalValue argument) {
    MalJobQueue *queue = &vm->next_ticks;
    MalJob *tail = queue->tail;
    if (queue->head != nullptr && tail->kind == MAL_JOB_REPEATED_TICK && tail->as.host.fn == fn
        && tail->as.host.data == data && tail->as.host.argument == argument
        && mal_job_async_context(tail) == vm->async_context && tail->as.host.repeat_count != UINT64_MAX) {
        tail->as.host.repeat_count++;
        return;
    }
    MalJob *job = mal_next_tick_slot(vm);
    job->kind = MAL_JOB_REPEATED_TICK;
    job->as.host.fn = fn;
    job->as.host.data = data;
    job->as.host.argument = argument;
    job->as.host.repeat_count = 1;
}

static void mal_run_next_tick(MalVm *vm, void *data, MalValue callback, bool is_reject) {
    (void) data;
    (void) is_reject;
    mal_vm_call_value(vm, callback, MAL_VALUE_UNDEFINED, nullptr, 0);
}

void mal_vm_enqueue_next_tick(MalVm *vm, MalValue callback) {
    mal_vm_enqueue_next_tick_job(vm, mal_run_next_tick, nullptr, callback);
}

void mal_vm_enqueue_thenable_job(
    MalVm *vm, MalValue then, MalValue thenable, MalValue resolve_fn, MalValue reject_fn
) {
    MalJob *job = mal_job_new(vm, MAL_JOB_PROMISE_RESOLVE_THENABLE, false);
    job->as.thenable.then = then;
    job->as.thenable.thenable = thenable;
    job->as.thenable.resolve_fn = resolve_fn;
    job->as.thenable.reject_fn = reject_fn;
    mal_job_enqueue(&vm->microtasks, job);
}

void mal_vm_enqueue_promise_adoption_job(
    MalVm *vm, MalValue captured_then, MalValue source, MalValue target,
    MalValue target_constructor
) {
    MalJob *job = mal_job_new(vm, MAL_JOB_PROMISE_RESOLVE_THENABLE, false);
    job->as.thenable.then = captured_then;
    job->as.thenable.thenable = source;
    job->as.thenable.resolve_fn = target;
    job->as.thenable.reject_fn = target_constructor;
    mal_job_enqueue(&vm->microtasks, job);
}

bool mal_vm_has_pending_jobs(const MalVm *vm) {
    return vm->microtasks.head != nullptr || vm->next_ticks.head != nullptr;
}

/**
 * Invoke a capability's resolve/reject function with one argument, clearing any
 * pending throw first so the call is not poisoned by the just-finished handler.
 */
static void mal_vm_call_capability_function(MalVm *vm, MalValue cap_fn, MalValue argument) {
    if (!mal_value_is_callable(cap_fn)) {
        return;
    }
    vm->completion = mal_completion_normal();
    mal_vm_call_value(vm, cap_fn, mal_value_new_undefined(), &argument, 1);
}

static void mal_vm_settle_reaction_capability(
    MalVm *vm,
    MalValue cap_resolve,
    MalValue cap_reject,
    bool is_reject,
    MalValue argument
) {
    // Exact-intrinsic Promise.prototype.then stores its target Promise where a
    // callable resolve would otherwise live. The second field is the exact
    // constructor and therefore also restores the omitted function's realm.
    if (mal_value_is_promise_object(cap_resolve)) {
        vm->completion = mal_completion_normal();
        mal_promise_settle_direct(
            vm, cap_resolve, cap_reject, is_reject, argument);
        return;
    }

    mal_vm_call_capability_function(
        vm, is_reject ? cap_reject : cap_resolve, argument);
}

static __attribute__((cold, noinline)) MalValue mal_vm_restore_promise_dependent(
    MalVm *vm, MalValue constructor
) {
#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, constructor));
#else
    (void) constructor;
#endif
    MalValue promise = mal_value_from_promise_object(mal_promise_object_new_unobserved(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE])));
#if MAL_REALMS
    mal_vm_realm_switch_to(vm, saved_realm);
#endif
    return promise;
}

/* False when the callback threw and there is no dependent promise to reject. */
static bool mal_vm_run_reaction_job(MalVm *vm, MalJob *job) {
    MalCompletion result;
    if (mal_value_is_callable(job->as.reaction.handler)) {
        vm->completion = mal_completion_normal();
        result = mal_vm_call_value(
            vm,
            job->as.reaction.handler,
            mal_value_new_undefined(),
            &job->as.reaction.argument,
            1
        );
        if (__builtin_expect(vm->async_hook_flags != 0, 0) &&
            mal_value_is_empty(job->as.reaction.cap_resolve)) {
            job->as.reaction.cap_resolve =
                mal_vm_restore_promise_dependent(vm, job->as.reaction.cap_reject);
        }
        if (result.kind == MAL_COMPLETION_THROW &&
            (mal_value_is_empty(job->as.reaction.cap_resolve) ||
             (mal_value_is_undefined(job->as.reaction.cap_resolve) &&
              mal_value_is_undefined(job->as.reaction.cap_reject)))) {
            vm->completion = result;
            return false;
        }
    } else if (job->is_reject) {
        // Default reject handler rethrows the reason.
        result = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = job->as.reaction.argument};
    } else if (mal_value_is_empty(job->as.reaction.handler)) {
        // The internal async-dispose fulfillment continuation discards the
        // awaited return value without allocating a native callback object.
        result = (MalCompletion) {
            .kind = MAL_COMPLETION_NORMAL,
            .value = mal_value_new_undefined(),
        };
    } else {
        // Default fulfill handler passes the value through.
        result = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = job->as.reaction.argument};
    }

    mal_vm_settle_reaction_capability(
        vm, job->as.reaction.cap_resolve, job->as.reaction.cap_reject,
        result.kind == MAL_COMPLETION_THROW, result.value);
    return true;
}

/** Run an await continuation, returning true when it became a new queued job. */
static bool mal_vm_run_await_job(MalVm *vm, MalJob *job) {
    vm->completion = mal_completion_normal();
    MalHeapHeader *state = mal_value_to_heap(job->as.reaction.handler);
    MalCoroutineActivation *activation = mal_coroutine_activation(state);
    if (activation->await_yields) {
        activation->await_yields = false;
        if (!job->is_reject) {
            if (!job->has_async_context) {
                MalValue target = mal_async_generator_take_bound_yield(vm, (MalGeneratorObject *) state);
                if (!mal_value_is_undefined(target)) {
                    // Await and delivery occupy distinct turns. Reuse this job's
                    // payload slot and append it at delivery's FIFO position.
                    if (vm->isolate->gc_marking_active) mal_gc_satb_record(job->as.reaction.handler);
                    job->as.reaction.handler = target;
                    job->await_iterator_value = true;
                    job->next = nullptr;
                    vm->active_job = nullptr;
                    MAL_PERF_COUNT(promise_await_typed_jobs);
                    mal_job_enqueue(&vm->microtasks, job);
                    return true;
                }
            }
            mal_async_generator_yield_awaited(
                vm, (MalGeneratorObject *) state, job->as.reaction.argument);
            return false;
        }
        // A rejected operand throws at the yield, where the body is suspended.
    }
    mal_vm_resume_coroutine(
        vm,
        state,
        job->as.reaction.argument,
        job->await_iterator_value ? MAL_GENERATOR_RESUME_ITERATOR_VALUE :
            job->is_reject ? MAL_GENERATOR_RESUME_THROW : MAL_GENERATOR_RESUME_NEXT);
    return false;
}

/** AsyncGeneratorAwaitReturn's realm-capturing fulfillment/rejection closure. */
static void mal_vm_run_async_generator_return_job(MalVm *vm, MalJob *job) {
#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(
        vm, mal_vm_callee_realm(vm, job->as.reaction.cap_resolve));
#endif
    vm->completion = mal_completion_normal();
    mal_async_generator_await_return_complete(
        vm,
        (MalGeneratorObject *) mal_value_to_heap(job->as.reaction.handler),
        job->is_reject,
        job->as.reaction.argument);
#if MAL_REALMS
    mal_vm_realm_switch_to(vm, saved_realm);
#endif
}

/** AsyncFromSyncIteratorContinuation without materialized JS callbacks. */
static void mal_vm_run_async_from_sync_job(MalVm *vm, MalJob *job) {
#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(
        vm, mal_vm_callee_realm(vm, job->as.reaction.cap_reject));
#endif
    vm->completion = mal_completion_normal();
    if (job->is_reject) {
        MalValue reason = job->as.reaction.argument;
        if (!job->iterator_done && job->close_on_rejection) {
            MalIteratorRecord record = {
                .iterator = job->as.reaction.handler,
                .next_method = mal_value_new_undefined(),
            };
            vm->completion = (MalCompletion) {
                .kind = MAL_COMPLETION_THROW,
                .value = reason,
            };
            mal_vm_iterator_close(vm, &record);
            reason = vm->completion.value;
        }
        vm->completion = mal_completion_normal();
        mal_promise_settle_direct(
            vm,
            job->as.reaction.cap_resolve,
            job->as.reaction.cap_reject,
            true,
            reason);
    } else {
        MalValue result = mal_vm_create_iter_result(
            vm, job->as.reaction.argument, job->iterator_done);
        MalRootSpan result_root;
        mal_gc_root(&result_root, &result, 1);
        mal_promise_settle_direct(
            vm,
            job->as.reaction.cap_resolve,
            job->as.reaction.cap_reject,
            false,
            result);
        mal_gc_unroot(&result_root);
    }
#if MAL_REALMS
    mal_vm_realm_switch_to(vm, saved_realm);
#endif
}

static void mal_vm_run_dispose_resources_job(MalVm *vm, MalJob *job) {
#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(
        vm, mal_vm_callee_realm(vm, job->as.reaction.cap_reject));
#endif
    mal_disposable_stack_async_resume(
        vm,
        job->as.reaction.handler,
        job->as.reaction.cap_resolve,
        job->as.reaction.cap_reject,
        job->is_reject,
        job->as.reaction.argument);
#if MAL_REALMS
    mal_vm_realm_switch_to(vm, saved_realm);
#endif
}

/** PromiseResolveThenableJob: call then(thenable, resolve, reject), routing a throw to reject. */
static void mal_vm_run_thenable_job(MalVm *vm, MalJob *job) {
    // Exact native adoption uses the otherwise-impossible non-callable resolve
    // field to retain the direct target capability without materialized callbacks.
    if (mal_value_is_promise_object(job->as.thenable.resolve_fn)) {
        if (mal_promise_try_perform_native_adoption(
                vm,
                job->as.thenable.then,
                job->as.thenable.thenable,
                job->as.thenable.resolve_fn,
                job->as.thenable.reject_fn)) {
            return;
        }

        // Promise Resolve Functions captured `then` before this job was queued,
        // but constructor/species mutations before execution remain observable.
        MAL_PERF_COUNT(promise_native_adoption_guard_fallbacks);
        MalValue resolve_fn;
        MalValue reject_fn;
#if MAL_REALMS
        MalRealm *saved_realm = vm->current_realm;
        mal_vm_realm_switch_to(
            vm, mal_vm_callee_realm(vm, job->as.thenable.reject_fn));
#endif
        mal_promise_create_resolving(
            vm, job->as.thenable.resolve_fn, &resolve_fn, &reject_fn);
#if MAL_REALMS
        mal_vm_realm_switch_to(vm, saved_realm);
#endif
        MalValue args[2] = {resolve_fn, reject_fn};
        MalRootSpan span;
        mal_gc_root(&span, args, 2);
        vm->completion = mal_completion_normal();
        MalCompletion result = mal_vm_call_value(
            vm, job->as.thenable.then, job->as.thenable.thenable, args, 2);
        if (result.kind == MAL_COMPLETION_THROW) {
            mal_vm_call_capability_function(vm, reject_fn, result.value);
        }
        mal_gc_unroot(&span);
        return;
    }

    MalValue args[2] = {job->as.thenable.resolve_fn, job->as.thenable.reject_fn};
    vm->completion = mal_completion_normal();
    MalCompletion result = mal_vm_call_value(
        vm, job->as.thenable.then, job->as.thenable.thenable, args, 2);
    if (result.kind == MAL_COMPLETION_THROW) {
        mal_vm_call_capability_function(vm, job->as.thenable.reject_fn, result.value);
    }
}

/*
 * Promise chains normally capture the context already installed by the preceding
 * reaction, so a checkpoint keeps one rooted scope across that run of jobs and
 * restores its caller's context only when the capture changes or the queue
 * empties. The scope opens at the first job that has or finds a context, so
 * programs without AsyncLocalStorage never open it. A scope that opens late was
 * preceded only by null contexts, unless an earlier job installed one with
 * enterWith(), which must not outlive that job.
 */
static void mal_vm_enter_job_context(
    MalVm *vm, const MalJob *job, MalAsyncContextScope *scope, bool *scope_active,
    MalAsyncContext *caller_context) {
    MalAsyncContext *context = mal_job_async_context(job);
    if (!*scope_active) {
        vm->async_context = caller_context;
        mal_async_context_scope_enter(vm, scope, context);
        *scope_active = true;
    } else if (context != vm->async_context) {
        mal_async_context_scope_exit(vm, scope);
        mal_async_context_scope_enter(vm, scope, context);
    }
}

static inline __attribute__((always_inline)) bool mal_vm_run_promise_job(MalVm *vm, MalJob *job, bool reaction) {
    MalAsyncResourceScope scope;
    bool entered = false;
    if (__builtin_expect((vm->async_hook_flags & MAL_ASYNC_PROMISE_CONTEXT) != 0, 0)) {
        if (reaction && mal_value_is_empty(job->as.reaction.cap_resolve)) {
            job->as.reaction.cap_resolve =
                mal_vm_restore_promise_dependent(vm, job->as.reaction.cap_reject);
        }
        MalValue target = mal_promise_capability_target(
            reaction ? job->as.reaction.cap_resolve : job->as.thenable.resolve_fn);
        if (mal_value_is_promise_object(target)) {
            mal_async_resource_enter(vm, &scope, target);
            entered = true;
        }
    }
    bool completed = !entered || vm->completion.kind != MAL_COMPLETION_THROW;
    if (completed) {
        if (reaction) completed = mal_vm_run_reaction_job(vm, job);
        else mal_vm_run_thenable_job(vm, job);
    }
    if (entered) mal_async_resource_leave(vm, &scope);
    else if (__builtin_expect((vm->async_hook_flags & (1u << HOOK_AFTER)) != 0, 0) &&
             vm->completion.kind != MAL_COMPLETION_THROW) {
        // A hook enabled by this reaction sees its after event in the caller's scope.
        MalValue target = mal_promise_capability_target(
            reaction ? job->as.reaction.cap_resolve : job->as.thenable.resolve_fn);
        if (mal_value_is_promise_object(target)) mal_async_promise_emit(vm, target, HOOK_AFTER);
    }
    return completed;
}

static inline void mal_vm_run_combinator_job(MalVm *vm, MalJob *job) {
#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, job->as.reaction.cap_reject));
#endif
    MalAsyncResourceScope scope;
    MalRootSpan root;
    MalValue dependent = MAL_VALUE_UNDEFINED;
    bool entered = __builtin_expect((vm->async_hook_flags & MAL_ASYNC_PROMISE_CONTEXT) != 0, 0);
    vm->completion = mal_completion_normal();
    if (entered) {
        dependent = mal_vm_restore_promise_dependent(vm, job->as.reaction.cap_reject);
        mal_gc_root(&root, &dependent, 1);
        mal_async_resource_enter(vm, &scope, dependent);
    }
    if (!entered || vm->completion.kind != MAL_COMPLETION_THROW) {
        mal_promise_combinator_continue(
            vm, job->as.reaction.handler,
            (u32) mal_ops_number_as_f64(job->as.reaction.cap_resolve),
            job->is_reject, job->as.reaction.argument);
        if (entered) {
            mal_promise_fulfill(vm, mal_value_to_promise_object(dependent), MAL_VALUE_UNDEFINED);
        } else if (__builtin_expect(vm->async_hook_flags != 0, 0)) {
            dependent = mal_vm_restore_promise_dependent(vm, job->as.reaction.cap_reject);
            mal_gc_root(&root, &dependent, 1);
            mal_promise_fulfill(vm, mal_value_to_promise_object(dependent), MAL_VALUE_UNDEFINED);
            if (vm->completion.kind != MAL_COMPLETION_THROW &&
                (vm->async_hook_flags & (1u << HOOK_AFTER)) != 0) {
                mal_async_promise_emit(vm, dependent, HOOK_AFTER);
            }
            mal_gc_unroot(&root);
        }
    }
    if (entered) {
        mal_async_resource_leave(vm, &scope);
        mal_gc_unroot(&root);
    }
#if MAL_REALMS
    mal_vm_realm_switch_to(vm, saved_realm);
#endif
}

/* Generated code polls only at loop back-edges, so work that advances one job at a
 * time, such as a stream moving each chunk through ticks and promise reactions, would
 * otherwise allocate until the queue empties without ever collecting. Between jobs the
 * dequeued job is recycled and the drain's own values are rooted. */
static inline void mal_vm_job_safepoint(MalVm *vm) {
    if (mal_gc_poll_requested()) mal_gc_safepoint(vm);
}

static void mal_vm_drain_queue(MalVm *vm, MalJobQueue *queue) {
    MalAsyncContext *caller_context = vm->async_context;
    MalAsyncContextScope async_scope;
    bool async_scope_active = false;
    // A terminating isolate runs no further JS; queued jobs are freed at teardown.
    while (queue->head != nullptr && !mal_gc_terminating()) {
        MalJob *job = queue->head;
        queue->head = job->next;
        if (queue->head == nullptr) {
            queue->tail = nullptr;
        }
        if (queue->rooted == job) queue->rooted = nullptr;

        // Keep the dequeued job's MalValues reachable: the handler can trigger a
        // collection, and its capabilities are settled afterwards.
        vm->active_job = job;
        if (job->has_async_context || async_scope_active || vm->async_context != nullptr) {
            mal_vm_enter_job_context(vm, job, &async_scope, &async_scope_active, caller_context);
        }
        bool completed = true;
        bool rejected = false;
        switch (job->kind) {
            case MAL_JOB_PROMISE_REACTION:
                completed = mal_vm_run_promise_job(vm, job, true);
                break;
            case MAL_JOB_PROMISE_COMBINATOR:
                mal_vm_run_combinator_job(vm, job);
                break;
            case MAL_JOB_PROMISE_RESOLVE_THENABLE:
                completed = mal_vm_run_promise_job(vm, job, false);
                break;
            case MAL_JOB_ASYNC_AWAIT:
                if (mal_vm_run_await_job(vm, job)) goto job_complete;
                break;
            case MAL_JOB_ASYNC_GENERATOR_RETURN:
                mal_vm_run_async_generator_return_job(vm, job);
                break;
            case MAL_JOB_ASYNC_FROM_SYNC:
                mal_vm_run_async_from_sync_job(vm, job);
                break;
            case MAL_JOB_DISPOSE_RESOURCES:
                mal_vm_run_dispose_resources_job(vm, job);
                break;
            case MAL_JOB_HOST_CALLBACK:
            case MAL_JOB_REPEATED_TICK:
                rejected = job->is_reject;
                job->as.host.fn(vm, job->as.host.data, job->as.host.argument, job->is_reject);
                completed = vm->completion.kind != MAL_COMPLETION_THROW;
                break;
        }
        mal_job_recycle(vm, job);
job_complete:

        if (vm->completion.kind == MAL_COMPLETION_THROW && !completed &&
            !mal_vm_report_uncaught(vm, rejected)) break;

        // A job must not leave a pending throw behind to poison the next job's
        // calls; settlement of dependents has already captured anything it
        // needed.
        vm->completion = mal_completion_normal();
        mal_vm_job_safepoint(vm);
    }
    if (async_scope_active) {
        mal_async_context_scope_exit(vm, &async_scope);
    } else {
        vm->async_context = caller_context;
    }
}

// An empty checkpoint must not pay for the tick drain's rooted callback frame.
static __attribute__((noinline)) void mal_vm_drain_next_ticks(MalVm *vm) {
    MalJobQueue *queue = &vm->next_ticks;
    MalAsyncExecution caller = vm->async_execution;
    MalValue roots[] = {caller.resource, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    bool tick_rooted = false;
    MalAsyncContext *caller_context = vm->async_context;
    MalAsyncContextScope scope;
    bool scope_active = false;
    while (queue->head != nullptr && !mal_gc_terminating()) {
        MalJob *job = queue->head;
        bool repeated = job->kind == MAL_JOB_REPEATED_TICK;
        bool keep_head = repeated && --job->as.host.repeat_count != 0;
        // Leave the remaining ticks in FIFO order even if this one calls JS or throws.
        if (!keep_head) {
            queue->head = job->next;
            if (queue->rooted == job) queue->rooted = nullptr;
        }
        bool tick = !repeated && job->as.host.tick_id != 0;
        if (tick) {
            roots[1] = job->as.host.argument;
        } else {
            if (queue->head == nullptr) queue->tail = nullptr;
            vm->active_job = job;
        }
        bool needs_context = job->has_async_context || scope_active || vm->async_context != nullptr;
        // Job contexts can be popped and replaced during the drain. Their roots
        // must always sit above the root that lives for the whole tick drain.
        if (!tick_rooted && (tick || needs_context)) {
            mal_gc_root(&root, roots, countof(roots));
            tick_rooted = true;
        }
        if (needs_context)
            mal_vm_enter_job_context(vm, job, &scope, &scope_active, caller_context);
        MalHostJobFn run = job->as.host.fn;
        void *data = job->as.host.data;
        if (tick) {
            u64 trigger = (uptr) data;
#if UINTPTR_MAX < UINT64_MAX
            trigger |= (u64) job->as.host.tick_trigger_high << 32;
#endif
            vm->async_execution = (MalAsyncExecution) {job->as.host.tick_id, trigger, roots[1]};
            mal_gc_write_barrier(roots[1]);
            mal_job_clear_context(job, vm->isolate->gc_marking_active);
            // The rooted callback can hand its last queue slot to a successor.
            if (queue->head != nullptr) mal_job_release(vm, job);
            run(vm, data, roots[1], false);
            vm->async_execution = caller;
        } else {
            run(vm, data, job->as.host.argument, false);
            if (keep_head) vm->active_job = nullptr;
            else mal_job_recycle(vm, job);
        }
        if (vm->completion.kind == MAL_COMPLETION_THROW && !mal_vm_report_uncaught(vm, false)) break;
        vm->completion = mal_completion_normal();
        mal_vm_job_safepoint(vm);
    }
    if (queue->head == nullptr && queue->tail != nullptr) {
        mal_job_release(vm, queue->tail);
        queue->tail = nullptr;
    }
    if (scope_active) mal_async_context_scope_exit(vm, &scope);
    else vm->async_context = caller_context;
    if (tick_rooted) mal_gc_unroot(&root);
}

void mal_vm_finish_module_microtasks(MalVm *vm) {
    if (vm->microtasks.head != nullptr) mal_vm_drain_queue(vm, &vm->microtasks);
}

static __attribute__((noinline)) void mal_vm_run_pending_jobs(MalVm *vm) {
    // Ticks queued by microtasks wait for the entire microtask checkpoint.
    do {
        if (vm->completion.kind == MAL_COMPLETION_THROW || mal_gc_terminating()) break;
        if (vm->next_ticks.head != nullptr) {
            mal_vm_drain_next_ticks(vm);
        }
        if (vm->completion.kind == MAL_COMPLETION_THROW) break;
        if (vm->microtasks.head != nullptr) mal_vm_drain_queue(vm, &vm->microtasks);
        if ((vm->unhandled_rejections.count || vm->late_handled_rejections.count) && vm->next_ticks.head == nullptr && !mal_gc_terminating()) {
            mal_vm_report_unhandled_rejections(vm);
        }
    } while (mal_vm_has_pending_jobs(vm) || (vm->unhandled_rejections.count || vm->late_handled_rejections.count));
}

void mal_vm_drain_microtasks(MalVm *vm) {
    // Most reactor turns have no jobs, but still end the WeakRef keep-alive window.
    if (mal_vm_has_pending_jobs(vm) || (vm->unhandled_rejections.count || vm->late_handled_rejections.count)) mal_vm_run_pending_jobs(vm);
    mal_vm_clear_kept_objects(vm);
}
