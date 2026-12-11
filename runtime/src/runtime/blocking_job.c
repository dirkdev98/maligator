#include "blocking_job.h"

#include <stdlib.h>

#include "async_context.h"
#include "gc.h"
#include "host.h"
#include "web_host_timer.h"

typedef struct BlockingJobPending {
    // Links in the pending list, or `next` alone in the waiting queue.
    struct BlockingJobPending *next;
    struct BlockingJobPending *previous;
    struct BlockingJobPending *bucket_next;
    MalVm *vm;
    MalHostHandle operation;
    MalBlockingJobSettle settle;
    u32 tag;
    MalValue values[MAL_BLOCKING_JOB_VALUES];
    MalAsyncContext *async_context;
#if MAL_REALMS
    MalRealm *realm;
#endif
    // The payload ran on the mutator, so its task holds the payload itself, not a pool wrapper.
    bool ran_inline;
    // The work itself, kept only while the job waits for pool capacity.
    MalBlockingWorkRun run;
    MalHostTaskDestroy destroy;
    void *data;
    usize footprint;
    MalBlockingWorkReservation reservation;
} BlockingJobPending;

// Pending jobs and their root registration belong to this mutator's isolate.
static MAL_ISOLATE_LOCAL BlockingJobPending *blocking_job_pending;
static MAL_ISOLATE_LOCAL usize blocking_job_pending_count;
/* Pending jobs by operation, so the drain finds the job of the task at the queue's head
 * without walking every job in flight. Operation handles are unique across hosts. */
static MAL_ISOLATE_LOCAL BlockingJobPending **blocking_job_buckets;
static MAL_ISOLATE_LOCAL usize blocking_job_bucket_count;
// Jobs waiting for pool capacity, oldest first, like libuv's unbounded work queue.
static MAL_ISOLATE_LOCAL BlockingJobPending *blocking_job_waiting;
static MAL_ISOLATE_LOCAL BlockingJobPending *blocking_job_waiting_tail;
static MAL_ISOLATE_LOCAL bool blocking_job_installed;

static void blocking_job_mark(MalVm *vm, BlockingJobPending *list) {
    for (BlockingJobPending *state = list; state != nullptr; state = state->next) {
        if (state->vm != vm) continue;
        for (usize i = 0; i < MAL_BLOCKING_JOB_VALUES; i++) mal_gc_mark_value(state->values[i]);
        mal_gc_mark_value(mal_async_internal_value((MalHeapHeader *) state->async_context));
    }
}

static void blocking_job_scan_roots(MalVm *vm, void *data) {
    (void) data;
    blocking_job_mark(vm, blocking_job_pending);
    blocking_job_mark(vm, blocking_job_waiting);
}

#define BLOCKING_JOB_INITIAL_BUCKETS 64

static BlockingJobPending **blocking_job_bucket(
    BlockingJobPending **buckets, usize count, MalHostHandle operation) {
    u64 hash = operation * UINT64_C(0x9e3779b97f4a7c15);
    return &buckets[(usize) (hash >> 32) & (count - 1)];
}

static bool blocking_job_buckets_resize(usize count) {
    BlockingJobPending **buckets = calloc(count, sizeof(*buckets));
    if (buckets == nullptr) return false;
    for (BlockingJobPending *state = blocking_job_pending; state != nullptr; state = state->next) {
        BlockingJobPending **bucket = blocking_job_bucket(buckets, count, state->operation);
        state->bucket_next = *bucket;
        *bucket = state;
    }
    free(blocking_job_buckets);
    blocking_job_buckets = buckets;
    blocking_job_bucket_count = count;
    return true;
}

// Linking cannot fail once work has started, so a job's buckets exist before it does.
static bool blocking_job_buckets_reserve(void) {
    return blocking_job_bucket_count != 0 || blocking_job_buckets_resize(BLOCKING_JOB_INITIAL_BUCKETS);
}

static void blocking_job_link_pending(BlockingJobPending *state) {
    // Growth is best effort: a failed resize leaves longer chains.
    if (blocking_job_pending_count >= blocking_job_bucket_count && blocking_job_bucket_count <= SIZE_MAX / 4) {
        (void) blocking_job_buckets_resize(blocking_job_bucket_count * 2);
    }
    state->previous = nullptr;
    state->next = blocking_job_pending;
    if (blocking_job_pending != nullptr) blocking_job_pending->previous = state;
    blocking_job_pending = state;
    blocking_job_pending_count++;
    BlockingJobPending **bucket =
        blocking_job_bucket(blocking_job_buckets, blocking_job_bucket_count, state->operation);
    state->bucket_next = *bucket;
    *bucket = state;
}

static void blocking_job_unlink_pending(BlockingJobPending *state) {
    if (state->previous == nullptr) blocking_job_pending = state->next;
    else state->previous->next = state->next;
    if (state->next != nullptr) state->next->previous = state->previous;
    BlockingJobPending **link =
        blocking_job_bucket(blocking_job_buckets, blocking_job_bucket_count, state->operation);
    while (*link != state) link = &(*link)->bucket_next;
    *link = state->bucket_next;
    blocking_job_pending_count--;
}

static BlockingJobPending *blocking_job_find(MalVm *vm, MalHostHandle operation) {
    if (blocking_job_bucket_count == 0) return nullptr;
    BlockingJobPending *state =
        *blocking_job_bucket(blocking_job_buckets, blocking_job_bucket_count, operation);
    while (state != nullptr && (state->operation != operation || state->vm != vm)) {
        state = state->bucket_next;
    }
    return state;
}

static BlockingJobPending *blocking_job_unlink_waiting(
    BlockingJobPending **link, BlockingJobPending *previous) {
    BlockingJobPending *state = *link;
    *link = state->next;
    if (blocking_job_waiting_tail == state) blocking_job_waiting_tail = previous;
    return state;
}

static void blocking_job_free(MalVm *vm) {
    BlockingJobPending *state = blocking_job_pending;
    while (state != nullptr) {
        BlockingJobPending *next = state->next;
        if (state->vm == vm) {
            blocking_job_unlink_pending(state);
            free(state);
        }
        state = next;
    }
    BlockingJobPending *previous = nullptr;
    BlockingJobPending **link = &blocking_job_waiting;
    while (*link != nullptr) {
        if ((*link)->vm != vm) {
            previous = *link;
            link = &previous->next;
            continue;
        }
        BlockingJobPending *waiting = blocking_job_unlink_waiting(link, previous);
        mal_blocking_work_reservation_release(&waiting->reservation);
        waiting->destroy(waiting->data);
        free(waiting);
    }
    if (blocking_job_pending == nullptr && blocking_job_waiting == nullptr) {
        free(blocking_job_buckets);
        blocking_job_buckets = nullptr;
        blocking_job_bucket_count = 0;
    }
}

static bool blocking_job_submit(MalVm *vm, BlockingJobPending *state,
    MalBlockingWorkReservation *reservation) {
    bool reserved = reservation->active
        || mal_blocking_work_reserve(mal_host(vm), state->footprint, reservation);
    if (!reserved || !mal_blocking_work_start(mal_host(vm), state->run, state->data,
            state->destroy, reservation, &state->operation, false)) return false;
    blocking_job_link_pending(state);
    return true;
}

static bool blocking_job_running(MalVm *vm) {
    for (BlockingJobPending *state = blocking_job_pending; state != nullptr; state = state->next) {
        if (state->vm == vm) return true;
    }
    return false;
}

static bool blocking_job_has_waiting(MalVm *vm) {
    for (BlockingJobPending *state = blocking_job_waiting; state != nullptr; state = state->next) {
        if (state->vm == vm) return true;
    }
    return false;
}

static void blocking_job_settle(MalVm *vm, BlockingJobPending *state, void *data, bool cancelled) {
#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_realm_switch(vm, state->realm);
#endif
    MalValue values[MAL_BLOCKING_JOB_VALUES];
    for (usize i = 0; i < MAL_BLOCKING_JOB_VALUES; i++) values[i] = state->values[i];
    MalRootSpan root;
    mal_gc_root(&root, values, MAL_BLOCKING_JOB_VALUES);
    MalAsyncContextScope async_scope;
    mal_async_context_scope_enter(vm, &async_scope, state->async_context);
    MalBlockingJobSettle settle = state->settle;
    u32 tag = state->tag;
    free(state);
    settle(vm, data, cancelled, tag, values);
    mal_async_context_scope_exit(vm, &async_scope);
    mal_gc_unroot(&root);
#if MAL_REALMS
    mal_realm_switch(vm, saved_realm);
#endif
}

/* Start this VM's waiting jobs while the pool takes them. Jobs that would wait with
 * nothing left running settle as cancelled, since no completion would start them. */
static void blocking_job_start_waiting(MalVm *vm) {
    BlockingJobPending *previous = nullptr;
    BlockingJobPending **link = &blocking_job_waiting;
    while (*link != nullptr) {
        if ((*link)->vm != vm) {
            previous = *link;
            link = &previous->next;
            continue;
        }
        BlockingJobPending *state = *link;
        MalBlockingWorkReservation reservation = state->reservation;
        state->reservation = (MalBlockingWorkReservation) {0};
        BlockingJobPending *next = state->next;
        if (!blocking_job_submit(vm, state, &reservation)) {
            state->reservation = reservation;
            break;
        }
        *link = next;
        if (blocking_job_waiting_tail == state) blocking_job_waiting_tail = previous;
    }
    while (!blocking_job_running(vm) && blocking_job_has_waiting(vm)) {
        previous = nullptr;
        link = &blocking_job_waiting;
        while ((*link)->vm != vm) {
            previous = *link;
            link = &previous->next;
        }
        BlockingJobPending *state = blocking_job_unlink_waiting(link, previous);
        mal_blocking_work_reservation_release(&state->reservation);
        state->destroy(state->data);
        blocking_job_settle(vm, state, nullptr, true);
    }
}

static bool blocking_job_drain(MalVm *vm) {
    MalHost *host = mal_host(vm);
    MalHostTask task;
    if (host == nullptr || !mal_host_peek_task(&host->tasks, &task)) return false;
    BlockingJobPending *state = blocking_job_find(vm, task.operation);
    if (state == nullptr || !mal_host_next_task(&host->tasks, &task)) return false;
    blocking_job_unlink_pending(state);
    blocking_job_settle(vm, state, state->ran_inline ? task.data : mal_blocking_work_result_data(task.data),
        task.result == MAL_HOST_TERMINAL_CANCELLED);
    // Releasing the task returns its capacity to the pool.
    mal_host_task_release(&host->tasks, &task);
    blocking_job_start_waiting(vm);
    return true;
}

bool mal_blocking_jobs_install(MalVm *vm) {
    if (!blocking_job_installed) {
        mal_gc_register_root_source(blocking_job_scan_roots, nullptr);
        mal_host_register_macrotask_drain(blocking_job_drain, nullptr, MAL_HOST_DRAIN_SHARED);
        blocking_job_installed = true;
    }
    return mal_vm_register_runtime_cleanup(vm, blocking_job_free);
}

static BlockingJobPending *blocking_job_pending_new(MalVm *vm, const MalBlockingJob *job) {
    if (!blocking_job_buckets_reserve()) return nullptr;
    BlockingJobPending *state = calloc(1, sizeof(*state));
    if (state == nullptr) return nullptr;
    *state = (BlockingJobPending) {
        .vm = vm,
        .settle = job->settle,
        .tag = job->tag,
        .async_context = mal_async_context_capture(vm),
#if MAL_REALMS
        .realm = vm->current_realm,
#endif
    };
    for (usize i = 0; i < MAL_BLOCKING_JOB_VALUES; i++) state->values[i] = job->values[i];
    return state;
}

MalBlockingJobStart mal_blocking_job_start(
    MalVm *vm, const MalBlockingJob *job, MalBlockingWorkReservation *reservation) {
    BlockingJobPending *state = blocking_job_pending_new(vm, job);
    if (state == nullptr) return MAL_BLOCKING_JOB_NO_MEMORY;
    state->run = job->run;
    state->destroy = job->destroy;
    state->data = job->data;
    state->footprint = job->footprint;
    // Later jobs queue behind waiting ones so the pool starts them in call order.
    if (!blocking_job_has_waiting(vm) && blocking_job_submit(vm, state, reservation)) {
        return MAL_BLOCKING_JOB_STARTED;
    }
    MalHost *host = mal_host(vm);
    if (host == nullptr || !mal_host_posted_accepting(&host->posted_tasks)
        || !blocking_job_running(vm)) {
        free(state);
        return MAL_BLOCKING_JOB_BUSY;
    }
    state->reservation = *reservation;
    *reservation = (MalBlockingWorkReservation) {0};
    if (blocking_job_waiting_tail == nullptr) blocking_job_waiting = state;
    else blocking_job_waiting_tail->next = state;
    blocking_job_waiting_tail = state;
    return MAL_BLOCKING_JOB_STARTED;
}

MalBlockingJobStart mal_blocking_job_complete(MalVm *vm, const MalBlockingJob *job) {
    MalHost *host = mal_host(vm);
    MalHostHandle operation = 0;
    if (host == nullptr || !mal_host_operation_start(&host->tasks, &operation)) return MAL_BLOCKING_JOB_BUSY;
    BlockingJobPending *state = blocking_job_pending_new(vm, job);
    if (state == nullptr || !mal_host_operation_activate(&host->tasks, operation)) {
        (void) mal_host_operation_abort_start(&host->tasks, operation);
        free(state);
        return state == nullptr ? MAL_BLOCKING_JOB_NO_MEMORY : MAL_BLOCKING_JOB_BUSY;
    }
    state->operation = operation;
    state->ran_inline = true;
    job->run(job->data);
    // Linked before the terminal is published, so the drain always finds the task's owner.
    blocking_job_link_pending(state);
    if (!mal_host_operation_complete(&host->tasks, operation, MAL_HOST_TERMINAL_OK, job->data, job->destroy)) {
        // The task did not take the payload; the cancellation settles the job without it.
        job->destroy(job->data);
        (void) mal_host_operation_cancel(&host->tasks, operation);
    }
    return MAL_BLOCKING_JOB_STARTED;
}
