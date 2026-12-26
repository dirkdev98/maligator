#pragma once

#include "./defaults.h"
#include "host_task.h"
#include "reactor.h"
#include "vm.h"

typedef struct MalVm MalVm;
typedef struct MalObject MalObject;
typedef struct MalAsyncContext MalAsyncContext;
typedef bool (*MalHostMacrotaskDrain)(MalVm *vm);
// A zero cutoff opens a check phase. Nested immediates belong to the next phase.
typedef bool (*MalHostImmediateDrain)(MalVm *vm, i64 *cutoff);
void mal_host_set_immediate_drain(MalHostImmediateDrain drain, bool (*has_referenced)(MalVm *vm));

/* Runs one callback from a ready batch before the check phase. The drain sets the
 * zero-initialized cutoff on entry and returns false at the batch boundary. */
typedef bool (*MalHostPollDrain)(MalVm *vm, u64 *cutoff);
void mal_host_set_poll_drain(MalHostPollDrain drain);
typedef bool (*MalHostIdleNotify)(MalVm *vm);
typedef int (*MalHostExitNotify)(MalVm *vm, int default_code);
typedef bool (*MalHostTerminationCheck)(MalVm *vm);

/*
 * Host timers (the JS-visible surface of the reactor).
 *
 * `setTimeout(cb, ms, ...args)` registers a one-shot reactor timer; when it fires,
 * the callback becomes a runnable macrotask. The host event loop
 * (mal_host_run_event_loop) drives the standard shape: run a macrotask, drain the
 * microtask queue, block in the reactor for the next timer/fd, repeat — until no
 * timers, fd ops, or microtasks remain.
 *
 * Callbacks run on the main execution context (not a worker fiber), matching the
 * single-threaded event-loop semantics of the web platform; actors/fibers are a
 * separate concern. Each pending task holds its callback + extra args, which the
 * collector roots (mal_host_timers_scan_roots) so they survive until the task runs.
 */

typedef struct MalHostTimer {
    i64 id;
    MalTimer timer; /* reactor timer; removed from the heap when it fires */
    MalValue callback;
    MalValue handle;
    i32 arg_count;
    MalAsyncContext *async_context;
    i64 delay_ms;   /* normalized delay, which Timeout.refresh() restarts */
    u64 trigger_async_id;
    bool repeating; /* distinguishes zero-delay intervals from one-shot timers */
    bool ready;     /* timer fired; callback awaits the macrotask phase */
    bool cancelled; /* clearTimeout'd before it fired/ran */
    bool running;   /* refresh requests during the callback take effect on return */
    bool refreshed; /* Timeout.refresh() re-arms it once that callback returns */
    bool referenced;
    MalVm *vm;      /* back-ref for the reactor waker */
    struct MalHostTimer *previous;
    struct MalHostTimer *next;
    struct MalHostTimer *ready_next;
    MalValue args[];
} MalHostTimer;

static inline __attribute__((always_inline)) void mal_host_call_timer(
    MalVm *vm, MalAsyncExecution execution, MalAsyncContext *context,
    MalValue callback, const MalValue *args, i32 argc
) {
    if (context != nullptr || vm->async_context != nullptr || vm->async_execution.id != 0 ||
        (vm->async_hook_flags & (1u << HOOK_BEFORE))) {
        mal_async_call_resource(vm, execution, context, callback, args, argc);
        return;
    }
    // The first observation can happen inside the callback, including enabling
    // an after hook or entering a store.
    if (!mal_value_is_undefined(execution.resource)) vm->async_execution = execution;
    mal_vm_call_cached_checked(vm, callback, execution.resource, args, argc);
    if (__builtin_expect((vm->async_hook_flags & (1u << HOOK_AFTER)) != 0, 0) &&
        !mal_value_is_undefined(execution.resource) && vm->completion.kind != MAL_COMPLETION_THROW) {
        mal_async_resource_emit_id(vm, HOOK_AFTER, execution.id);
    }
    vm->async_execution = (MalAsyncExecution) {.resource = MAL_VALUE_UNDEFINED};
    vm->async_context = nullptr;
}

/* Register a setTimeout; returns its id. Takes ownership of `args`. A negative
 * `delay_ms` schedules the callback as soon as possible. */
i64 mal_host_set_timeout(MalVm *vm, MalValue callback, i64 delay_ms, MalValue *args, i32 arg_count);

/* Register a callback due at a reactor clock deadline, which may already have passed.
 * One added while the reactor fires due timers runs in deadline order with them. */
i64 mal_host_set_timeout_at(MalVm *vm, MalValue callback, i64 deadline_ns);

/* Register a repeating setInterval (re-armed each period until cleared). */
i64 mal_host_set_interval(MalVm *vm, MalValue callback, i64 period_ms, MalValue *args, i32 arg_count);

/* Cancel a pending timer by id (no-op if unknown / already run). Backs both
 * clearTimeout and clearInterval (shared id space). */
void mal_host_clear_timeout(MalVm *vm, i64 id);
void mal_host_timer_set_referenced(MalVm *vm, i64 id, bool referenced);

/* Handle-based timers share the scheduler and async resources used by the globals. */
MalValue mal_host_schedule_timer_handle(MalVm *vm, const MalValue *args, i32 argc, bool repeat);
void mal_host_clear_timer_handle(MalVm *vm, MalValue handle);

/* Drive the event loop until the isolate is idle (no timers, fd ops, or
 * microtasks). Runs after the top-level program's synchronous phase. */
void mal_host_run_event_loop(MalVm *vm);
/* Stops after a microtask checkpoint; intermediate module evaluation skips beforeExit. */
void mal_host_run_event_loop_until(MalVm *vm, bool (*stop)(MalVm *, void *), void *data);

/* The arrival (mal_host_tasks_arrival) of the task a private drain runs next, or
 * MAL_HOST_ARRIVAL_NONE when it holds none. */
typedef u64 (*MalHostMacrotaskPeek)(MalVm *vm);

typedef enum MalHostDrainKind {
    /* Runs the head of the host's shared task queue if it owns that task, and nothing
     * else; the loop offers each head to these drains in turn. */
    MAL_HOST_DRAIN_SHARED,
    /* Runs one task of a queue of its own. With a peek it runs in arrival order with
     * the shared queue; without one it gets a turn after the tasks that arrived before
     * the loop last asked it, like a queue whose producers cannot stamp. */
    MAL_HOST_DRAIN_PRIVATE,
    /* Polled before all others, so a host interrupt (a delivered POSIX signal) cannot
     * be starved by a setImmediate chain. */
    MAL_HOST_DRAIN_PRIORITY,
} MalHostDrainKind;

/* Register an optional runtime macrotask source without making the host loop
 * reference that runtime directly. Duplicate function pointers are ignored, and
 * `peek` applies only to a private drain. */
void mal_host_register_macrotask_drain(
    MalHostMacrotaskDrain drain, MalHostMacrotaskPeek peek, MalHostDrainKind kind);

/* Register the runtime's "the loop just went idle" notification (node:process's
 * `beforeExit`). It runs only when nothing else can make progress, and returns
 * true when it actually notified someone; the loop then gives the notified code
 * one more chance to schedule work before exiting. Same indirection rationale as
 * the macrotask drains: the host loop must not name a runtime module. */
void mal_host_register_idle_notify(MalHostIdleNotify notify);
void mal_host_register_exit_notify(MalHostExitNotify notify);
/* Isolate-local stop request (worker terminate / worker process.exit): the loop
 * returns at its next checkpoint once `check` reports true. */
void mal_host_set_termination_check(MalHostTerminationCheck check);
/* Gives a macrotask's pending throw to the uncaught handler, once. False leaves it pending,
 * for the loop to end the program on. A macrotask with work left after a listener threw
 * calls this itself, as Node carries on with an exception the program handled. */
bool mal_host_recover_uncaught(MalVm *vm);
int mal_host_finish_process(MalVm *vm, int default_code);

/* Free all remaining timer tasks (teardown). */
void mal_host_timers_free(MalVm *vm);

/* Install setTimeout / clearTimeout as own methods of `global_this`. */
void mal_host_timers_install(MalVm *vm, MalObject *global_this);
