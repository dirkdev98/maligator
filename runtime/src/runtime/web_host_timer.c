#include "web_host_timer.h"

#include <stdio.h>
#include <stdlib.h>
#include <math.h>
#include <stdatomic.h>

#include "async_context.h"
#include "node_async_hooks.h"
#include "gc.h"
#include "function_object.h"
#include "heap_symbol.h"
#include "shape.h"
#include "host.h"
#include "intrinsics.h"
#include "microtask.h"
#include "node_warning.h"
#include "object.h"
#include "object_ops.h"
#include "property_store.h"
#include "value_ops.h"
#include "vm.h"
#include "vm_ops.h"

// Registration dedups on the drain function, so one isolate holds at most one slot per
// drain function in the runtime. Fixed storage stays valid while a drain's JavaScript
// registers another subsystem; overflow means the runtime outgrew this bound.
#define MAL_HOST_MAX_MACROTASK_DRAINS 64
#define MAL_HOST_REACTOR_POLL_INTERVAL 32
static_assert(MAL_HOST_MAX_MACROTASK_DRAINS <= 64, "a u64 marks the drains tried in one turn");

typedef struct MalHostDrainSlot {
    MalHostMacrotaskDrain drain;
    MalHostMacrotaskPeek peek;
    /* The turn of a private drain without a peek: the arrival clock when the loop
     * last found it unasked, or zero once asked. */
    u64 turn;
    MalHostDrainKind kind;
} MalHostDrainSlot;

// Checkpoint hooks belong to the isolate whose mutator registered them. Priority
// drains come first.
static MAL_ISOLATE_LOCAL MalHostDrainSlot mal_host_drains[MAL_HOST_MAX_MACROTASK_DRAINS];
static MAL_ISOLATE_LOCAL i32 mal_host_drain_count;
static MAL_ISOLATE_LOCAL i32 mal_host_priority_drain_count;
static MAL_ISOLATE_LOCAL i32 mal_host_shared_cursor;
static MAL_ISOLATE_LOCAL MalHostImmediateDrain mal_host_immediate_drain;
static MAL_ISOLATE_LOCAL bool (*mal_host_has_referenced_immediate)(MalVm *vm);
static MAL_ISOLATE_LOCAL MalHostPollDrain mal_host_poll_drain;
static MAL_ISOLATE_LOCAL MalHostIdleNotify mal_host_idle_notify;
static MAL_ISOLATE_LOCAL MalHostExitNotify mal_host_exit_notify;
static MAL_ISOLATE_LOCAL MalHostTerminationCheck mal_host_termination_check;
// A retired record can serve a timer with as many or fewer arguments.
// Keep at most one record and bound its argument storage to the header size.
static MAL_ISOLATE_LOCAL MalHostTimer *spare_timer;

enum {
    TIMEOUT_ID, TIMEOUT_CALLBACK, TIMEOUT_DELAY_REF, TIMEOUT_ARGS,
};

static MAL_ISOLATE_LOCAL struct {
    MalVm *vm;
    MalValue prototype;
    MalValue keys[TIMEOUT_ARGS + 1];
    MalValue detached_key;
    // The heap's transition tree retains the private keys in these shapes.
    MalShape *id_shape;
    MalShape *shape;
    MalShape *args_shape;
} timeout_state;

static inline bool timeout_has_schedule_shape(const MalObject *object) {
    return mal_object_shape(object) == timeout_state.shape || mal_object_shape(object) == timeout_state.args_shape;
}

static MalValue *timeout_slot(MalObject *object, u32 index) {
    if (timeout_has_schedule_shape(object)) {
        if (index == TIMEOUT_ARGS && mal_object_shape(object) == timeout_state.shape) return nullptr;
        return (MalValue *) mal_object_fields_nonempty(object) + index;
    }
    if (mal_object_shape(object) == timeout_state.id_shape) return nullptr;
    return mal_object_private_value_slot(object, mal_value_to_symbol(timeout_state.keys[index]));
}

static void timeout_drop_callback(MalObject *object) {
    if (mal_object_shape(object) == timeout_state.shape) {
        mal_object_field_store_shaped(object, TIMEOUT_CALLBACK, MAL_VALUE_UNDEFINED);
        return;
    }
    MalValue *callback = timeout_slot(object, TIMEOUT_CALLBACK);
    if (callback == nullptr) return;
    mal_gc_write_barrier(*callback);
    *callback = MAL_VALUE_UNDEFINED;
    MalValue *args = timeout_slot(object, TIMEOUT_ARGS);
    if (args != nullptr) {
        mal_gc_write_barrier(*args);
        *args = MAL_VALUE_UNDEFINED;
    }
}

// Normalized delays are positive i32s, so the sign can hold the ref bit.
static void timeout_store_ref(MalValue handle, bool referenced) {
    if (!mal_value_is_object(handle)) return;
    MalValue *slot = timeout_slot(mal_value_to_object(handle), TIMEOUT_DELAY_REF);
    if (slot == nullptr) return;
    i32 delay_ref = mal_value_to_i32(*slot);
    if ((delay_ref > 0) != referenced) *slot = mal_value_from_i32(-delay_ref);
}

void mal_host_schedule_check(MalHost *host, MalHostCheckJob *job, MalWaker waker) {
    job->waker = waker;
    job->previous = host->check_tail;
    job->next = nullptr;
    if (host->check_tail != nullptr) host->check_tail->next = job;
    else host->check_head = job;
    host->check_tail = job;
}

void mal_host_cancel_check(MalHost *host, MalHostCheckJob *job) {
    if (job->waker.fn == nullptr) return;
    if (job->previous != nullptr) job->previous->next = job->next;
    else host->check_head = job->next;
    if (job->next != nullptr) job->next->previous = job->previous;
    else host->check_tail = job->previous;
    job->waker.fn = nullptr;
}

void mal_host_set_immediate_drain(MalHostImmediateDrain drain, bool (*has_referenced)(MalVm *vm)) {
    mal_host_immediate_drain = drain;
    mal_host_has_referenced_immediate = has_referenced;
}

void mal_host_set_poll_drain(MalHostPollDrain drain) {
    mal_host_poll_drain = drain;
}

void mal_host_set_termination_check(MalHostTerminationCheck check) {
    mal_host_termination_check = check;
}

void mal_host_register_macrotask_drain(
    MalHostMacrotaskDrain drain, MalHostMacrotaskPeek peek, MalHostDrainKind kind) {
    for (i32 i = 0; i < mal_host_drain_count; i++) {
        if (mal_host_drains[i].drain == drain) return;
    }
    if (mal_host_drain_count >= MAL_HOST_MAX_MACROTASK_DRAINS) {
        fprintf(stderr, "maligator: too many host macrotask drains (max %d)\n", MAL_HOST_MAX_MACROTASK_DRAINS);
        abort();
    }
    MalHostDrainSlot slot = {.drain = drain, .peek = kind == MAL_HOST_DRAIN_PRIVATE ? peek : nullptr, .kind = kind};
    if (kind == MAL_HOST_DRAIN_PRIORITY) {
        for (i32 i = mal_host_drain_count; i > 0; i--) mal_host_drains[i] = mal_host_drains[i - 1];
        mal_host_drains[0] = slot;
        mal_host_drain_count++;
        mal_host_priority_drain_count++;
        return;
    }
    mal_host_drains[mal_host_drain_count++] = slot;
}

void mal_host_register_idle_notify(MalHostIdleNotify notify) {
    mal_host_idle_notify = notify;
}

void mal_host_register_exit_notify(MalHostExitNotify notify) {
    mal_host_exit_notify = notify;
}

int mal_host_finish_process(MalVm *vm, int default_code) {
    mal_gc_set_mutator_busy(vm, true);
    int code = mal_host_exit_notify != nullptr
        ? mal_host_exit_notify(vm, default_code) : default_code;
    mal_host_send_before_exit(mal_host(vm));
    mal_gc_set_mutator_busy(vm, false);
    return code;
}

static bool mal_host_run_priority_macrotask(MalVm *vm) {
    for (i32 i = 0; i < mal_host_priority_drain_count; i++) {
        if (mal_host_drains[i].drain(vm)) return true;
    }
    return false;
}

/* The shared queue's head belongs to one drain, which the others leave alone. */
static bool mal_host_run_shared_head(MalVm *vm) {
    i32 count = mal_host_drain_count - mal_host_priority_drain_count;
    for (i32 offset = 0; offset < count; offset++) {
        i32 index = mal_host_priority_drain_count + (mal_host_shared_cursor + offset) % count;
        MalHostDrainSlot *slot = &mal_host_drains[index];
        if (slot->kind != MAL_HOST_DRAIN_SHARED || !slot->drain(vm)) continue;
        // The next head most likely has the same owner.
        mal_host_shared_cursor = index - mal_host_priority_drain_count;
        return true;
    }
    return false;
}

/*
 * Runs the host task that arrived first, from the shared queue or a private one, if it
 * arrived before `before`. The order is libuv's: a completion queued before a poll, such
 * as a write the reactor sent first, reaches JavaScript before what that poll found, such
 * as the peer's answer to the write; per-subsystem queues taken in rotation would let
 * either go first.
 */
static bool mal_host_run_runtime_macrotask(MalVm *vm, u64 before) {
    MalHostTasks *tasks = &mal_host(vm)->tasks;
    u64 tried = 0;
    bool shared_tried = false;
    for (;;) {
        u64 oldest = shared_tried ? MAL_HOST_ARRIVAL_NONE : mal_host_tasks_head_arrival(tasks);
        i32 chosen = -1;
        for (i32 i = mal_host_priority_drain_count; i < mal_host_drain_count; i++) {
            MalHostDrainSlot *slot = &mal_host_drains[i];
            if (slot->kind != MAL_HOST_DRAIN_PRIVATE || (tried & (UINT64_C(1) << i)) != 0) continue;
            u64 arrival;
            if (slot->peek != nullptr) {
                arrival = slot->peek(vm);
            } else {
                if (slot->turn == 0) slot->turn = mal_host_tasks_arrival(tasks);
                arrival = slot->turn;
            }
            if (arrival < oldest) {
                oldest = arrival;
                chosen = i;
            }
        }
        if (oldest >= before) return false;
        if (chosen < 0) {
            if (mal_host_run_shared_head(vm)) return true;
            // No drain owns the head; the private queues still go on.
            shared_tried = true;
            continue;
        }
        MalHostDrainSlot *slot = &mal_host_drains[chosen];
        slot->turn = 0;
        if (slot->drain(vm)) return true;
        tried |= UINT64_C(1) << chosen;
    }
}

/* Reactor waker: the timer's deadline passed. It is already off the reactor heap;
 * mark the task ready so the event loop's macrotask phase runs its callback. */
static void mal_host_timer_waker(void *data) {
    MalHostTimer *t = data;
    MalHost *host = mal_host(t->vm);
    t->ready = true;
    t->ready_next = nullptr;
    if (host->ready_timers_tail == nullptr) {
        host->ready_timers = t;
    } else {
        host->ready_timers_tail->ready_next = t;
    }
    host->ready_timers_tail = t;
}

static void mal_host_unlink_timer(MalHost *host, MalHostTimer *t) {
    if (t->previous == nullptr) {
        host->timers = t->next;
    } else {
        t->previous->next = t->next;
    }
    if (t->next == nullptr) {
        host->timers_tail = t->previous;
    } else {
        t->next->previous = t->previous;
    }
}

static MalHostTimer *mal_host_add_timer_at(
    MalVm *vm, MalValue callback, i64 delay, i64 deadline_ns, const MalValue *args, i32 arg_count,
    bool repeating, u64 id) {
    MalHostTimer *t;
    if (spare_timer != nullptr && arg_count <= spare_timer->arg_count) {
        t = spare_timer;
        spare_timer = nullptr;
    } else {
        t = malloc(sizeof(*t) + (usize) arg_count * sizeof(MalValue));
    }
    if (t == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return nullptr;
    }
    *t = (MalHostTimer) {
        .id = (i64) id,
        .trigger_async_id = vm->async_execution.id,
        .callback = callback, .handle = MAL_VALUE_UNDEFINED,
        .arg_count = arg_count,
        .async_context = vm->async_context,
        .repeating = repeating, .referenced = true, .delay_ms = delay,
        .vm = vm, .previous = mal_host(vm)->timers_tail,
        .timer = {
            .deadline_ns = deadline_ns,
            .waker = {.fn = mal_host_timer_waker, .data = t},
            .heap_index = -1,
        },
    };
    for (i32 i = 0; i < arg_count; i++) t->args[i] = args[i];
    if (mal_host(vm)->timers_tail == nullptr) {
        mal_host(vm)->timers = t;
    } else {
        mal_host(vm)->timers_tail->next = t;
    }
    mal_host(vm)->timers_tail = t;
    mal_reactor_add_timer(&mal_host(vm)->reactor, &t->timer);
    return t;
}

static MalHostTimer *mal_host_add_timer(
    MalVm *vm, MalValue callback, i64 delay_ms, const MalValue *args, i32 arg_count,
    bool repeating, u64 id) {
    i64 delay = delay_ms < 0 ? 0 : delay_ms;
    return mal_host_add_timer_at(
        vm, callback, delay, mal_reactor_now_ns() + delay * 1000000, args, arg_count, repeating, id);
}

i64 mal_host_set_timeout_at(MalVm *vm, MalValue callback, i64 deadline_ns) {
    MalHostTimer *t = mal_host_add_timer_at(vm, callback, 0, deadline_ns, nullptr, 0, false, vm->async_next_id++);
    return t == nullptr ? 0 : t->id;
}

i64 mal_host_set_timeout(
    MalVm *vm, MalValue callback, i64 delay_ms, MalValue *args, i32 arg_count) {
    MalHostTimer *t = mal_host_add_timer(vm, callback, delay_ms, args, arg_count, false, vm->async_next_id++);
    if (args != nullptr) free(args);
    return t == nullptr ? 0 : t->id;
}

i64 mal_host_set_interval(
    MalVm *vm, MalValue callback, i64 period_ms, MalValue *args, i32 arg_count) {
    MalHostTimer *t = mal_host_add_timer(vm, callback, period_ms, args, arg_count, true, vm->async_next_id++);
    if (args != nullptr) free(args);
    return t == nullptr ? 0 : t->id;
}

static MalHostTimer *mal_host_find_timer(MalVm *vm, i64 id) {
    for (MalHostTimer *t = mal_host(vm)->timers; t != nullptr; t = t->next) {
        if (t->id == id) return t;
    }
    return nullptr;
}

static inline void mal_host_recycle_timer(MalHostTimer *timer) {
    if (timer->arg_count <= sizeof(*timer) / sizeof(*timer->args)) {
        MalHostTimer *previous = spare_timer;
        spare_timer = timer;
        timer = previous;
    }
    if (timer != nullptr) free(timer);
}

static inline void mal_host_cancel_timer(MalHost *host, MalHostTimer *t) {
    if (t->ready) {
        t->cancelled = true;
    } else {
        mal_reactor_cancel_timer(&host->reactor, &t->timer);
        mal_host_unlink_timer(host, t);
        mal_host_recycle_timer(t);
    }
}

void mal_host_clear_timeout(MalVm *vm, i64 id) {
    MalHostTimer *timer = mal_host_find_timer(vm, id);
    if (timer == nullptr) return;
    if (mal_value_is_object(timer->handle))
        timeout_drop_callback(mal_value_to_object(timer->handle));
    mal_host_cancel_timer(mal_host(vm), timer);
}

void mal_host_timer_set_referenced(MalVm *vm, i64 id, bool referenced) {
    MalHostTimer *timer = mal_host_find_timer(vm, id);
    if (timer == nullptr || timer->cancelled) return;
    timer->referenced = referenced;
    timeout_store_ref(timer->handle, referenced);
}

/* Run one fired-but-not-run timer callback (a macrotask). Returns false when none
 * are ready. Runs at most one per call so the caller drains microtasks between
 * macrotasks (HTML event-loop ordering). */
static bool mal_host_run_one_ready(MalVm *vm) {
    MalHost *host = mal_host(vm);
    while (host->ready_timers != nullptr) {
        MalHostTimer *t = host->ready_timers;
        host->ready_timers = t->ready_next;
        if (host->ready_timers == nullptr) {
            host->ready_timers_tail = nullptr;
        }
        if (t->cancelled) {
            mal_host_unlink_timer(host, t);
            free(t);
            continue;
        }
        // Clearing a ready timer only marks it. The list roots its handle and
        // arguments until the callback and its hooks have returned.
        t->running = true;
        MalAsyncExecution execution = {(u64) t->id, t->trigger_async_id, t->handle};
        mal_host_call_timer(vm, execution, t->async_context, t->callback, t->args, t->arg_count);
        t->running = false;
        if ((t->repeating || t->refreshed) && !t->cancelled) {
            if (t->repeating)
                t->timer.deadline_ns = mal_reactor_now_ns() + t->delay_ms * 1000000;
            t->refreshed = false;
            t->ready = false;
            t->timer.heap_index = -1;
            mal_reactor_add_timer(&host->reactor, &t->timer);
        } else {
            mal_host_unlink_timer(host, t);
            mal_host_recycle_timer(t);
        }
        return true;
    }
    return false;
}

static bool mal_host_has_referenced_work(MalVm *vm) {
    MalHost *host = mal_host(vm);
    i32 unreferenced = host->reactor.unreferenced_timers;
    for (MalHostTimer *timer = host->timers; timer != nullptr; timer = timer->next) {
        if (timer->cancelled) continue;
        if (timer->referenced) return true;
        if (timer->timer.heap_index >= 0) unreferenced++;
    }
    return host->reactor.timer_count > unreferenced
        || host->reactor.pending_ops > host->reactor.unreferenced_ops
        || atomic_load_explicit(&host->reactor.retained_work, memory_order_acquire) > 0
        || atomic_load_explicit(&host->reactor.wake_pending, memory_order_acquire)
        || (mal_host_has_referenced_immediate != nullptr && mal_host_has_referenced_immediate(vm));
}

static bool mal_host_drain_ready_timer(MalVm *vm) {
    return mal_host(vm)->ready_timers != nullptr &&
        mal_host_has_referenced_work(vm) && mal_host_run_one_ready(vm);
}

// Every task that arrives later than this poll returned belongs to a later poll phase.
static void mal_host_mark_poll(MalHost *host, u64 *poll_bound, u64 *next_poll_bound) {
    u64 now = mal_host_tasks_arrival(&host->tasks);
    if (*poll_bound == 0) *poll_bound = now;
    else *next_poll_bound = now;
}

bool mal_host_recover_uncaught(MalVm *vm) {
    if (vm->completion.kind != MAL_COMPLETION_THROW) return true;
    if (vm->uncaught_reported) return false;
    return mal_vm_report_uncaught(vm, false);
}

void mal_host_run_event_loop_until(MalVm *vm, bool (*stop)(MalVm *, void *), void *data) {
    mal_gc_set_mutator_busy(vm, true);
    MalGcHostTurn turn;
    mal_gc_enter_host_turn(vm, &turn, (uptr) __builtin_frame_address(0));
    // Tracks whether the loop did anything since the last idle notification, so a
    // `beforeExit` listener that schedules new work is notified again next time
    // the loop drains, while one that schedules nothing does not spin forever.
    // Seeded true so the first drain always notifies.
    bool progressed = true;
    bool prefer_reactor = false;
    i64 immediate_cutoff = 0;
    bool native_checks_ran = false;
    bool poll_drain_finished = false;
    u64 poll_drain_cutoff = 0;
    i32 macrotasks_since_poll = MAL_HOST_REACTOR_POLL_INTERVAL;
    /* The poll phase: the host tasks that arrived before a poll returned run ahead of
     * the check phase, as libuv runs every callback one poll found before setImmediate's.
     * A poll during the phase bounds the next one, so steady I/O cannot hold off the
     * check phase. Zero when no phase is pending. */
    u64 poll_bound = 0;
    u64 next_poll_bound = 0;
    MalHost *host = mal_host(vm);
    for (;;) {
        if (mal_gc_native_stack_clear_due(vm)) mal_gc_clear_unused_native_stack();
        // A prior macrotask's uncaught throw must survive the next microtask checkpoint.
        if (!mal_host_recover_uncaught(vm)) break;
        if (mal_gc_terminating()) break;
        if (mal_host_termination_check != nullptr && mal_host_termination_check(vm)) break;
        mal_vm_drain_microtasks(vm);
        if (stop != nullptr && stop(vm, data)) break;
        if (!mal_vm_check_entry_evaluation(vm)) break;
        if (!mal_host_recover_uncaught(vm)) break;
        if (mal_host_termination_check != nullptr && mal_host_termination_check(vm)) break;
        if (mal_host_run_priority_macrotask(vm)) {
            progressed = true;
            macrotasks_since_poll++;
            mal_gc_host_turn_boundary(vm, &turn, true);
            continue;
        }
        bool timer_due = host->reactor.timer_count > 0 &&
            host->reactor.timers[0]->deadline_ns <= mal_reactor_now_ns();
        bool poll_batch_active = !poll_drain_finished && poll_drain_cutoff != 0;
        if (!poll_batch_active && (macrotasks_since_poll >= MAL_HOST_REACTOR_POLL_INTERVAL || timer_due)) {
            mal_reactor_poll(&host->reactor);
            macrotasks_since_poll = 0;
            mal_host_mark_poll(host, &poll_bound, &next_poll_bound);
            // Server wakers can enter JS, so their jobs precede the next macrotask.
            continue;
        }
        // A check phase in progress finishes first.
        if (!poll_batch_active && poll_bound != 0 && immediate_cutoff == 0 && !native_checks_ran) {
            if (mal_host_run_runtime_macrotask(vm, poll_bound)) {
                progressed = true;
                prefer_reactor = true;
                macrotasks_since_poll++;
                mal_gc_host_turn_boundary(vm, &turn, true);
                continue;
            }
            poll_bound = next_poll_bound;
            next_poll_bound = 0;
        }
        if (!poll_drain_finished && mal_host_poll_drain != nullptr) {
            if (mal_host_poll_drain(vm, &poll_drain_cutoff)) {
                progressed = true;
                prefer_reactor = true;
                macrotasks_since_poll++;
                mal_gc_host_turn_boundary(vm, &turn, true);
                continue;
            }
            poll_drain_finished = true;
        }
        if (immediate_cutoff == 0 && !native_checks_ran && host->check_head != nullptr) {
            // Node drains native completions, then their microtasks, then JS immediates.
            // A write started by those microtasks belongs to the next check phase.
            do {
                MalHostCheckJob *job = host->check_head;
                MalWaker waker = job->waker;
                mal_host_cancel_check(host, job);
                waker.fn(waker.data);
                macrotasks_since_poll++;
                mal_gc_host_turn_boundary(vm, &turn, true);
            } while (host->check_head != nullptr && vm->completion.kind != MAL_COMPLETION_THROW && !mal_gc_terminating());
            native_checks_ran = true;
            progressed = true;
            continue;
        }
        if (mal_host_immediate_drain != nullptr
            && (immediate_cutoff != 0 || native_checks_ran || poll_drain_cutoff != 0
                || mal_host_has_referenced_work(vm))
            && mal_host_immediate_drain(vm, &immediate_cutoff)) {
            progressed = true;
            macrotasks_since_poll++;
            mal_gc_host_turn_boundary(vm, &turn, true);
            continue;
        }
        bool finished_immediates = immediate_cutoff != 0 || native_checks_ran;
        bool finished_poll_batch = poll_drain_cutoff != 0;
        poll_drain_finished = false;
        poll_drain_cutoff = 0;
        native_checks_ran = false;
        immediate_cutoff = 0;
        if (prefer_reactor && mal_host_drain_ready_timer(vm)) {
            progressed = true;
            prefer_reactor = false;
            macrotasks_since_poll++;
            mal_gc_host_turn_boundary(vm, &turn, true);
            continue;
        }
        if (mal_host_run_runtime_macrotask(vm, MAL_HOST_ARRIVAL_NONE)) {
            progressed = true;
            prefer_reactor = true;
            macrotasks_since_poll++;
            mal_gc_host_turn_boundary(vm, &turn, true);
            continue;
        }
        if (mal_host_drain_ready_timer(vm)) {
            progressed = true;
            prefer_reactor = false;
            macrotasks_since_poll++;
            mal_gc_host_turn_boundary(vm, &turn, true);
            continue;
        }
        // A nested immediate or a message outside the batch needs another turn.
        if (finished_immediates || finished_poll_batch) continue;
        mal_gc_host_turn_boundary(vm, &turn, false);
        if (mal_gc_finish_pending_cycle(vm)) {
            continue;
        }
        // No callback is ready. If the reactor still holds timers/fd ops, block
        // until the next fires; otherwise the isolate is idle.
		if (mal_host_has_referenced_work(vm)) {
			progressed = true;
            mal_gc_set_mutator_busy(vm, false);
			mal_reactor_wait(&mal_host(vm)->reactor);
            macrotasks_since_poll = 0;
            // Nothing was runnable, so no earlier poll phase is pending.
            poll_bound = mal_host_tasks_arrival(&host->tasks);
            next_poll_bound = 0;
            mal_gc_set_mutator_busy(vm, true);
			mal_gc_host_turn_boundary(vm, &turn, true);
			continue;
        }
        if (stop != nullptr || !progressed || mal_host_idle_notify == nullptr) {
            break;
        }
        progressed = false;
        if (!mal_host_idle_notify(vm)) {
            break;
        }
        mal_gc_host_turn_boundary(vm, &turn, true);
    }
    if (spare_timer != nullptr) {
        free(spare_timer);
        spare_timer = nullptr;
    }
    mal_gc_leave_host_turn(vm, &turn);
    mal_gc_set_mutator_busy(vm, false);
}

void mal_host_run_event_loop(MalVm *vm) {
    mal_host_run_event_loop_until(vm, nullptr, nullptr);
}

void mal_host_timers_free(MalVm *vm) {
    MalHostTimer *t = mal_host(vm)->timers;
    while (t != nullptr) {
        MalHostTimer *next = t->next;
        free(t);
        t = next;
    }
    mal_host(vm)->timers = nullptr;
    mal_host(vm)->timers_tail = nullptr;
    mal_host(vm)->ready_timers = nullptr;
    mal_host(vm)->ready_timers_tail = nullptr;
}

static void mal_host_warn_timer_delay(MalVm *vm, f64 delay, const char *name, const char *suffix) {
    MalValue roots[] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[0] = mal_value_from_string(mal_ops_to_string(&vm->heap, mal_ops_number_value(delay)));
    roots[1] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) suffix));
    roots[0] = mal_vm_concat_primitive_strings(vm, roots[0], roots[1]);
    roots[1] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) name));
    MalValue process = vm->intrinsics[MAL_INTRINSIC_NODE_PROCESS_MODULE];
    if (mal_value_is_object(process)) {
        if (mal_vm_get_property(vm, process, mal_intrinsic_string_key(vm, "emitWarning"), &roots[2]))
            mal_vm_call_value(vm, roots[2], process, roots, 2);
    } else {
        // The global timers are also installed in programs that never import process.
        mal_node_queue_warning(vm, roots[0], roots[1]);
    }
    mal_gc_unroot(&root);
}

static i64 timeout_delay(MalVm *vm, MalValue value) {
    i64 delay = 1;
    if (!mal_value_is_undefined(value)) {
        f64 d;
        if (!mal_vm_to_number(vm, value, &d)) return -1;
        MalHost *host = mal_host(vm);
        if (d >= 1 && d <= INT32_MAX) {
            delay = (i64) d;
        } else if (d > INT32_MAX) {
            mal_host_warn_timer_delay(vm, d, "TimeoutOverflowWarning",
                " does not fit into a 32-bit signed integer.\nTimeout duration was set to 1.");
        } else if (d < 0 && !host->warned_negative_delay) {
            host->warned_negative_delay = true;
            mal_host_warn_timer_delay(vm, d, "TimeoutNegativeWarning",
                " is a negative number.\nTimeout duration was set to 1.");
        } else if (isnan(d) && !host->warned_nan_delay) {
            host->warned_nan_delay = true;
            mal_host_warn_timer_delay(vm, d, "TimeoutNaNWarning",
                " is not a number.\nTimeout duration was set to 1.");
        }
        if (vm->completion.kind == MAL_COMPLETION_THROW) return -1;
    }
    return delay;
}

static MalHostTimer *mal_host_schedule_native(MalVm *vm, const MalValue *args, i32 arg_count, bool repeat) {
    if (arg_count < 1 || !mal_value_is_callable(args[0])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Timer callback must be a function");
        return nullptr;
    }
    i64 delay = timeout_delay(vm, arg_count >= 2 ? args[1] : MAL_VALUE_UNDEFINED);
    if (delay < 0) return nullptr;
    i32 extra = arg_count > 2 ? arg_count - 2 : 0;
    return mal_host_add_timer(vm, args[0], delay, extra ? args + 2 : nullptr, extra, repeat, vm->async_next_id++);
}

/* Root source: pending timer callbacks + their args must survive until they run.
 * Registered with the engine so the collector roots them without knowing the type. */
static void mal_host_timers_scan_roots(MalVm *vm, void *data) {
    (void) data;
    if (vm == timeout_state.vm) {
        mal_gc_mark_value(timeout_state.prototype);
        mal_gc_mark_value(timeout_state.detached_key);
    }
    MalHost *host = mal_host(vm);
    if (host == nullptr) return;
    for (MalHostTimer *t = host->timers; t != nullptr; t = t->next) {
        mal_gc_mark_value(t->callback);
        mal_gc_mark_value(t->handle);
        mal_gc_mark_values(t->args, t->arg_count);
        mal_gc_mark_value(
            mal_async_internal_value((MalHeapHeader *) t->async_context));
    }
}

static MalKey timeout_id_key(void) {
    return (MalKey) {.kind = MAL_KEY_SYMBOL, .value = timeout_state.keys[TIMEOUT_ID]};
}

/* The timer id a Timeout object records, or 0 when `value` is not one. */
static i64 timeout_id(MalVm *vm, MalValue value) {
    if (vm != timeout_state.vm || !mal_value_is_object(value)) return 0;
    MalObject *object = mal_value_to_object(value);
    if (timeout_has_schedule_shape(object) || mal_object_shape(object) == timeout_state.id_shape)
        return (i64) mal_ops_number_as_f64(mal_object_field_load_shaped(object, TIMEOUT_ID));
    MalPropertyLookup id = mal_object_get_own(object, timeout_id_key());
    return id.present ? (i64) mal_ops_number_as_f64(id.desc.value) : 0;
}

/* The pending timer behind a Timeout receiver, or nullptr once it ran or was cleared. */
static inline __attribute__((always_inline)) MalHostTimer *timeout_timer(MalVm *vm, MalValue self) {
    i64 id = timeout_id(vm, self);
    MalHostTimer *timer = id == 0 ? nullptr : mal_host_find_timer(vm, id);
    return timer != nullptr && !timer->cancelled ? timer : nullptr;
}

// A directly constructed Timeout can survive without a reactor entry until refresh().
static MalArrayObject *timeout_detached(MalValue handle) {
    MalValue data;
    if (!mal_value_is_symbol(timeout_state.detached_key) || !mal_value_is_object(handle) ||
        !mal_object_get_private(mal_value_to_object(handle), mal_value_to_symbol(timeout_state.detached_key), &data))
        return nullptr;
    return mal_value_to_array_object(data);
}

static bool timeout_detached_ref(MalArrayObject *detached) {
    MalValue value;
    return mal_array_object_dense_get(detached, 1, &value) && mal_value_is_truthy(value);
}

static MalValue timeout_set_ref(MalVm *vm, MalValue handle, bool referenced) {
    MalHostTimer *timer = timeout_timer(vm, handle);
    if (timer != nullptr) timer->referenced = referenced;
    if (vm == timeout_state.vm) timeout_store_ref(handle, referenced);
    MalArrayObject *detached = timeout_detached(handle);
    if (detached != nullptr)
        mal_array_object_store(detached, mal_key_index(1), mal_value_new_boolean(referenced));
    return handle;
}

static MalValue timeout_ref(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    return timeout_set_ref(vm, self, true);
}

static MalValue timeout_unref(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    return timeout_set_ref(vm, self, false);
}

static MalValue timeout_has_ref(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalHostTimer *timer = timeout_timer(vm, self);
    if (timer != nullptr) return mal_value_new_boolean(timer->referenced);
    if (vm == timeout_state.vm && mal_value_is_object(self)) {
        MalObject *object = mal_value_to_object(self);
        const MalValue *callback = timeout_slot(object, TIMEOUT_CALLBACK);
        if (callback != nullptr)
            return mal_value_new_boolean(!mal_value_is_undefined(*callback) &&
                mal_value_to_i32(*timeout_slot(object, TIMEOUT_DELAY_REF)) > 0);
    }
    MalArrayObject *detached = timeout_detached(self);
    return mal_value_new_boolean(detached != nullptr && timeout_detached_ref(detached));
}

static MalValue timeout_save_args(MalVm *vm, const MalHostTimer *timer) {
    return mal_value_from_array_object(mal_array_object_new_from_values(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), timer->args, (u32) timer->arg_count));
}

static __attribute__((cold, noinline)) void timeout_start_detached(MalVm *vm, MalValue handle, MalArrayObject *detached) {
    MalValue roots[4] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    static const char *const fields[] = {"_onTimeout", "_timerArgs", "_idleTimeout", "_repeat"};
    for (usize i = 0; i < countof(fields); i++) {
        if (!mal_vm_get_property(vm, handle, mal_intrinsic_static_string_key(vm, fields[i]), &roots[i])) goto done;
    }
    if (!mal_value_is_callable(roots[0])) goto done;
    i64 delay = timeout_delay(vm, roots[2]);
    if (delay < 0) goto done;
    MalValue small[4], *items = small;
    i32 count = 0;
    if (!mal_value_is_undefined(roots[1]) &&
        !mal_vm_create_list_from_array_like(vm, roots[1], small, countof(small), &items, &count)) goto done;
    MalRootSpan args_root;
    mal_gc_root(&args_root, items, count);
    MalValue value;
    mal_array_object_dense_get(detached, 0, &value);
    MalAsyncResourceState *state = mal_async_resource_state_from_value(value);
    MalHostTimer *timer = mal_host_add_timer(vm, roots[0], delay, items, count,
        mal_value_is_truthy(roots[3]), state->async_id);
    if (timer != nullptr) {
        timer->trigger_async_id = state->trigger_async_id;
        timer->async_context = state->context;
        timer->referenced = timeout_detached_ref(detached);
        timer->handle = handle;
        if (!timer->repeating) {
            // A directly constructed one-shot acquires restart data on its first insertion.
            MalObject *object = mal_value_to_object(handle);
            mal_object_add_private(object, mal_key_from_value(timeout_state.keys[TIMEOUT_CALLBACK]), timer->callback);
            mal_object_add_private(object, mal_key_from_value(timeout_state.keys[TIMEOUT_DELAY_REF]),
                mal_value_from_i32((i32) (timer->referenced ? delay : -delay)));
            if (count != 0) {
                roots[1] = timeout_save_args(vm, timer);
                mal_object_add_private(object, mal_key_from_value(timeout_state.keys[TIMEOUT_ARGS]), roots[1]);
            }
        }
    }
    mal_gc_unroot(&args_root);
    if (items != small) free(items);
done:
    mal_gc_unroot(&root);
}

static __attribute__((cold, noinline)) void timeout_restart(MalVm *vm, MalValue handle) {
    MalObject *object = mal_value_to_object(handle);
    const MalValue *callback = timeout_slot(object, TIMEOUT_CALLBACK);
    if (callback == nullptr) {
        MalArrayObject *detached = timeout_detached(handle);
        if (detached != nullptr) timeout_start_detached(vm, handle, detached);
        return;
    }
    if (mal_value_is_undefined(*callback)) return;
    i32 delay_ref = mal_value_to_i32(*timeout_slot(object, TIMEOUT_DELAY_REF));
    const MalValue *saved = timeout_slot(object, TIMEOUT_ARGS);
    MalArrayObject *args = saved == nullptr ? nullptr : mal_value_to_array_object(*saved);
    // Reactivation starts a fresh async resource in the caller's context.
    MalHostTimer *timer = mal_host_add_timer(vm, *callback, abs(delay_ref),
        args == nullptr ? nullptr : args->elements, args == nullptr ? 0 : (i32) args->dense_count,
        false, vm->async_next_id++);
    if (timer == nullptr) return;
    timer->handle = handle;
    timer->referenced = delay_ref > 0;
    *timeout_slot(object, TIMEOUT_ID) = mal_value_from_f64((f64) timer->id);
    if (vm->async_hook_flags & (1u << HOOK_INIT))
        mal_async_emit_init(vm, "Timeout", (MalAsyncExecution) {(u64) timer->id, timer->trigger_async_id, handle});
}

static __attribute__((cold, noinline)) void timeout_refresh_ready(MalHost *host, MalHostTimer *timer) {
    i64 deadline = mal_reactor_now_ns() + timer->delay_ms * 1000000;
    if (timer->running) {
        timer->timer.deadline_ns = deadline;
        timer->refreshed = true;
        return;
    }
    MalHostTimer *previous = nullptr;
    MalHostTimer **link = &host->ready_timers;
    while (*link != timer) {
        previous = *link;
        link = &previous->ready_next;
    }
    *link = timer->ready_next;
    if (host->ready_timers_tail == timer) host->ready_timers_tail = previous;
    timer->ready = false;
    timer->timer.deadline_ns = deadline;
    mal_reactor_add_timer(&host->reactor, &timer->timer);
}

static MalValue timeout_refresh(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalHostTimer *timer = timeout_timer(vm, self);
    if (timer == nullptr) {
        if (vm == timeout_state.vm && mal_value_is_object(self)) timeout_restart(vm, self);
    } else if (timer->ready) {
        timeout_refresh_ready(mal_host(vm), timer);
    } else {
        MalReactor *reactor = &mal_host(vm)->reactor;
        mal_reactor_cancel_timer(reactor, &timer->timer);
        timer->timer.deadline_ns = mal_reactor_now_ns() + timer->delay_ms * 1000000;
        mal_reactor_add_timer(reactor, &timer->timer);
    }
    return self;
}

static __attribute__((cold, noinline)) void timeout_clear_detached(MalVm *vm, MalValue handle) {
    if (timeout_detached(handle) != nullptr) {
        mal_vm_set_property(vm, handle, mal_intrinsic_string_key(vm, "_onTimeout"), mal_value_new_null(), handle);
        mal_vm_set_property(vm, handle, mal_intrinsic_string_key(vm, "_destroyed"), mal_value_new_boolean(true), handle);
    }
}

static inline void timeout_clear_handle(MalVm *vm, MalValue handle, i64 id) {
    MalObject *object = mal_value_to_object(handle);
    timeout_drop_callback(object);
    MalHostTimer *timer = mal_host_find_timer(vm, id);
    if (timer != nullptr) mal_host_cancel_timer(mal_host(vm), timer);
    if (!timeout_has_schedule_shape(object) && mal_object_shape(object) != timeout_state.id_shape)
        timeout_clear_detached(vm, handle);
}

static MalValue timeout_close(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    i64 id = timeout_id(vm, self);
    if (id != 0) timeout_clear_handle(vm, self, id);
    return self;
}

/* The numeric id keeps arithmetic on handles and clearTimeout(Number(handle)) working. */
static MalValue timeout_to_primitive(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    i64 id = timeout_id(vm, self);
    if (id == 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Receiver is not a Timeout");
        return mal_value_new_undefined();
    }
    return mal_value_from_f64((f64) id);
}

static void timeout_runtime_cleanup(MalVm *vm) {
    if (timeout_state.vm != vm) return;
    timeout_state.vm = nullptr;
    timeout_state.prototype = mal_value_new_undefined();
    for (u32 i = 0; i < countof(timeout_state.keys); i++) timeout_state.keys[i] = MAL_VALUE_UNDEFINED;
    timeout_state.id_shape = nullptr;
    timeout_state.args_shape = nullptr;
    timeout_state.detached_key = MAL_VALUE_UNDEFINED;
    timeout_state.shape = nullptr;
}

static __attribute__((cold, noinline)) MalValue timeout_construct(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
                                  MalValue new_target, MalValue callee) {
    (void) receiver; (void) callee;
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Class constructor Timeout cannot be invoked without 'new'");
        return MAL_VALUE_UNDEFINED;
    }
    MalObject *proto;
    if (!mal_vm_get_prototype_from_constructor(vm, new_target, MAL_INTRINSIC_OBJECT_PROTOTYPE, &proto))
        return MAL_VALUE_UNDEFINED;
    i64 delay = timeout_delay(vm, argc > 1 ? args[1] : MAL_VALUE_UNDEFINED);
    if (delay < 0) return MAL_VALUE_UNDEFINED;
    // new Timeout initializes an idle handle. setTimeout also inserts it into the timer queue.
    MalAsyncResourceState *state = mal_async_resource_state_new(vm);
    MalValue slots[] = {mal_value_from_heap(&state->header), mal_value_new_boolean(argc > 4 && mal_value_is_truthy(args[4]))};
    MalRootSpan slots_root;
    mal_gc_root(&slots_root, slots, countof(slots));
    MalValue numeric_id = mal_value_from_f64((f64) state->async_id);
    MalValue value = mal_value_from_object(mal_object_new_shaped(&vm->heap, proto, timeout_state.id_shape, &numeric_id, 1));
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    if (!mal_value_is_symbol(timeout_state.detached_key))
        timeout_state.detached_key = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
    slots[0] = mal_value_from_array_object(mal_array_object_new_from_values(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), slots, countof(slots)));
    MalObject *timer = mal_value_to_object(value);
    mal_object_add_private(timer, mal_key_from_value(timeout_state.detached_key), slots[0]);
    static const char *const names[] = {
        "_idleTimeout", "_idlePrev", "_idleNext", "_idleStart", "_onTimeout", "_timerArgs", "_repeat", "_destroyed",
    };
    MalValue duration = mal_value_from_f64((f64) delay);
    MalValue fields[] = {
        duration, value, value, mal_value_new_null(), argc > 0 ? args[0] : MAL_VALUE_UNDEFINED,
        argc > 2 ? args[2] : MAL_VALUE_UNDEFINED,
        argc > 3 && mal_value_is_truthy(args[3]) ? duration : mal_value_new_null(), mal_value_new_boolean(false),
    };
    static_assert(countof(names) == countof(fields));
    for (usize i = 0; i < countof(names); i++)
        mal_intrinsic_define_data(vm, timer, names[i], fields[i],
            MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    if (vm->async_hook_flags & (1u << HOOK_INIT))
        mal_async_emit_init(vm, "Timeout", (MalAsyncExecution) {state->async_id, state->trigger_async_id, value});
    mal_gc_unroot(&root);
    mal_gc_unroot(&slots_root);
    return value;
}

static void timeout_prototype_install(MalVm *vm) {
    if (timeout_state.vm == vm) return;
    MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm)), MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *prototype = mal_value_to_object(roots[0]);
    mal_async_define_resource_class(vm, roots[0], "Timeout", 5, timeout_construct);
    mal_intrinsic_define_method_n(vm, prototype, "ref", 0, timeout_ref);
    mal_intrinsic_define_method_n(vm, prototype, "unref", 0, timeout_unref);
    mal_intrinsic_define_method_n(vm, prototype, "hasRef", 0, timeout_has_ref);
    mal_intrinsic_define_method_n(vm, prototype, "refresh", 0, timeout_refresh);
    mal_intrinsic_define_method_n(vm, prototype, "close", 0, timeout_close);
    mal_intrinsic_define_symbol_method(vm, prototype, MAL_INTRINSIC_SYMBOL_TO_PRIMITIVE,
        (const byte *) "[Symbol.toPrimitive]", timeout_to_primitive);
    timeout_state.prototype = roots[0];
    MalShape *shape = mal_shape_root(&vm->heap);
    for (u32 i = 0; i < countof(timeout_state.keys); i++) {
        roots[1] = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
        shape = mal_shape_add_property(shape, mal_key_from_value(roots[1]), MAL_PROPERTY_NONE);
        timeout_state.keys[i] = roots[1];
        assert(shape->inline_count == i + 1);
        if (i == TIMEOUT_ID) timeout_state.id_shape = shape;
        if (i == TIMEOUT_DELAY_REF) timeout_state.shape = shape;
    }
    timeout_state.args_shape = shape;
    timeout_state.vm = vm;
    mal_gc_unroot(&root);
}

MalValue mal_host_schedule_timer_handle(
    MalVm *vm, const MalValue *args, i32 argc, bool repeat) {
    MalHostTimer *timer = mal_host_schedule_native(vm, args, argc, repeat);
    if (timer == nullptr) return MAL_VALUE_UNDEFINED;
    // Keep restart data in the handle's traced slots. Expiry only unlinks the host timer.
    MalValue slots[] = {
        mal_value_from_f64((f64) timer->id), timer->callback, mal_value_from_i32((i32) timer->delay_ms),
        MAL_VALUE_UNDEFINED,
    };
    MalObject *prototype = mal_value_to_object(timeout_state.prototype);
    MalObject *handle_object;
    if (repeat) {
        handle_object = mal_object_new_shaped(&vm->heap, prototype, timeout_state.id_shape, slots, 1);
    } else if (timer->arg_count == 0) {
        handle_object = mal_object_new_shaped(&vm->heap, prototype, timeout_state.shape, slots, TIMEOUT_ARGS);
    } else {
        slots[TIMEOUT_ARGS] = timeout_save_args(vm, timer);
        MalRootSpan root;
        mal_gc_root(&root, &slots[TIMEOUT_ARGS], 1);
        handle_object = mal_object_new_shaped(&vm->heap, prototype, timeout_state.args_shape, slots, countof(slots));
        mal_gc_unroot(&root);
    }
    timer->handle = mal_value_from_object(handle_object);
    MalValue handle = timer->handle;
    if (vm->async_hook_flags & (1u << HOOK_INIT))
        mal_async_emit_init(vm, "Timeout", (MalAsyncExecution) {(u64) timer->id, timer->trigger_async_id, handle});
    return handle;
}

static MalValue mal_host_set_timeout_native(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    return mal_host_schedule_timer_handle(vm, args, argc, false);
}

static MalValue mal_host_set_interval_native(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    return mal_host_schedule_timer_handle(vm, args, argc, true);
}

void mal_host_clear_timer_handle(MalVm *vm, MalValue handle) {
    i64 id = timeout_id(vm, handle);
    if (id != 0) timeout_clear_handle(vm, handle, id);
}

/* clearTimeout accepts a Timeout handle or its numeric id. */
static MalValue mal_host_clear_timeout_native(
    MalVm *vm, MalValue self, const MalValue *args, i32 arg_count, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    i64 id = arg_count >= 1 ? timeout_id(vm, args[0]) : 0;
    if (id != 0) {
        timeout_clear_handle(vm, args[0], id);
        return mal_value_new_undefined();
    }
    if (arg_count >= 1) {
        f64 d;
        if (mal_vm_to_number(vm, args[0], &d) && isfinite(d)
            && d >= 0 && d <= 9007199254740991.0) {
            mal_host_clear_timeout(vm, (i64) d);
        }
    }
    return mal_value_new_undefined();
}

MAL_RARELY_RUN void mal_host_timers_install(MalVm *vm, MalObject *global_this) {
    if (timeout_state.vm == vm) return;
    if (!mal_vm_register_runtime_cleanup(vm, timeout_runtime_cleanup)) {
        mal_vm_throw_allocation_error(vm);
        return;
    }
    mal_gc_register_root_source(mal_host_timers_scan_roots, nullptr);
    timeout_prototype_install(vm);
    mal_intrinsic_define_method_n(vm, global_this, "setTimeout", 2, mal_host_set_timeout_native);
    mal_intrinsic_define_method_n(vm, global_this, "setInterval", 2, mal_host_set_interval_native);
    mal_intrinsic_define_method_n(vm, global_this, "clearTimeout", 1, mal_host_clear_timeout_native);
    mal_intrinsic_define_method_n(vm, global_this, "clearInterval", 1, mal_host_clear_timeout_native);
}
