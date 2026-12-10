#include "blocking_job.h"

#include <stdlib.h>

#include "async_context.h"
#include "gc.h"
#include "host.h"
#include "web_host_timer.h"

typedef struct BlockingJobPending {
    struct BlockingJobPending *next;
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

static BlockingJobPending *blocking_job_unlink_waiting(
    BlockingJobPending **link, BlockingJobPending *previous) {
    BlockingJobPending *state = *link;
    *link = state->next;
    if (blocking_job_waiting_tail == state) blocking_job_waiting_tail = previous;
    return state;
}

static void blocking_job_free(MalVm *vm) {
    BlockingJobPending **link = &blocking_job_pending;
    while (*link != nullptr) {
        BlockingJobPending *state = *link;
        if (state->vm != vm) {
            link = &state->next;
            continue;
        }
        *link = state->next;
        free(state);
    }
    BlockingJobPending *previous = nullptr;
    link = &blocking_job_waiting;
    while (*link != nullptr) {
        if ((*link)->vm != vm) {
            previous = *link;
            link = &previous->next;
            continue;
        }
        BlockingJobPending *state = blocking_job_unlink_waiting(link, previous);
        mal_blocking_work_reservation_release(&state->reservation);
        state->destroy(state->data);
        free(state);
    }
}

static bool blocking_job_submit(MalVm *vm, BlockingJobPending *state,
    MalBlockingWorkReservation *reservation) {
    bool reserved = reservation->active
        || mal_blocking_work_reserve(mal_host(vm), state->footprint, reservation);
    if (!reserved || !mal_blocking_work_start(mal_host(vm), state->run, state->data,
            state->destroy, reservation, &state->operation, false)) return false;
    state->next = blocking_job_pending;
    blocking_job_pending = state;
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
    BlockingJobPending **link = &blocking_job_pending;
    while (*link != nullptr && ((*link)->vm != vm || (*link)->operation != task.operation)) {
        link = &(*link)->next;
    }
    BlockingJobPending *state = *link;
    if (state == nullptr || !mal_host_next_task(&host->tasks, &task)) return false;
    *link = state->next;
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
        mal_host_register_macrotask_drain(blocking_job_drain, false);
        blocking_job_installed = true;
    }
    return mal_vm_register_runtime_cleanup(vm, blocking_job_free);
}

static BlockingJobPending *blocking_job_pending_new(MalVm *vm, const MalBlockingJob *job) {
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
    state->next = blocking_job_pending;
    blocking_job_pending = state;
    if (!mal_host_operation_complete(&host->tasks, operation, MAL_HOST_TERMINAL_OK, job->data, job->destroy)) {
        // The task did not take the payload; the cancellation settles the job without it.
        job->destroy(job->data);
        (void) mal_host_operation_cancel(&host->tasks, operation);
    }
    return MAL_BLOCKING_JOB_STARTED;
}
