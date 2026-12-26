#include "node_timers_promises.h"

#include "builtin_promise.h"
#include "function_object.h"
#include "gc.h"
#include "intrinsics.h"
#include "microtask.h"
#include "node_immediate.h"
#include "node_module.h"
#include "object.h"
#include "promise_object.h"
#include "value_ops.h"
#include "vm_ops.h"
#include "web_events_object.h"
#include "web_host_timer.h"

#define TP_VISIBLE \
    (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE)

typedef enum TpTimerKind {
    TP_TIMEOUT,
    TP_IMMEDIATE,
} TpTimerKind;

/* Slots of a pending timeout or immediate's native callbacks. */
enum {
    TP_PENDING_PROMISE,
    TP_PENDING_VALUE,
    TP_PENDING_SIGNAL,
    TP_PENDING_HANDLE,
    TP_PENDING_LISTENER,
    TP_PENDING_KIND,
    TP_PENDING_SLOTS,
};

/* Slots of a setInterval iterator's state object, kept in its methods' slot 0. */
enum {
    TP_INTERVAL_DELAY,
    TP_INTERVAL_VALUE,
    TP_INTERVAL_OPTIONS,
    TP_INTERVAL_SIGNAL,
    TP_INTERVAL_HANDLE,
    TP_INTERVAL_LISTENER,
    TP_INTERVAL_HEAD,
    TP_INTERVAL_TAIL,
    TP_INTERVAL_COUNT,
    TP_INTERVAL_STARTED,
    TP_INTERVAL_BUSY,
    TP_INTERVAL_DONE,
    TP_INTERVAL_FAILED,
    TP_INTERVAL_ERROR,
    TP_INTERVAL_SLOTS,
};

static MalValue tp_global(MalVm *vm, const char *name) {
    MalValue value = mal_value_new_undefined();
    mal_vm_get_property(vm, vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS],
        mal_intrinsic_string_key(vm, (const byte *) name), &value);
    return value;
}

static void tp_call_method(MalVm *vm, MalValue target, const char *name, const MalValue *args, i32 argc) {
    MalValue method;
    if (!mal_vm_get_property(vm, target, mal_intrinsic_string_key(vm, (const byte *) name), &method)
        || !mal_value_is_callable(method)) {
        return;
    }
    MalCompletion completion = mal_vm_call_value(vm, method, target, args, argc);
    if (completion.kind == MAL_COMPLETION_THROW) vm->completion = completion;
}

static MalValue tp_new_promise(MalVm *vm) {
    MalValue promise, resolve, reject;
    mal_promise_new_direct_capability(vm, &promise, &resolve, &reject);
    return promise;
}

static void tp_settle(MalVm *vm, MalValue promise, bool rejected, MalValue value) {
    if (!mal_value_is_promise_object(promise)
        || mal_value_to_promise_object(promise)->state != MAL_PROMISE_PENDING) {
        return;
    }
    mal_promise_settle_direct(
        vm, promise, vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR], rejected, value);
}

static MalValue tp_rejected(MalVm *vm, MalValue reason) {
    MalValue roots[] = {reason, tp_new_promise(vm)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    tp_settle(vm, roots[1], true, roots[0]);
    mal_gc_unroot(&root);
    return roots[1];
}

static MalValue tp_take_throw(MalVm *vm) {
    MalValue error = vm->completion.value;
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    return error;
}

/* Validates (delay, options) as lib/timers/promises.js does; false leaves the error pending. */
static bool tp_options(MalVm *vm, MalValue delay, bool check_delay, MalValue options,
    MalValue *signal, bool *ref) {
    *signal = mal_value_new_undefined();
    *ref = true;
    if (check_delay && !mal_value_is_undefined(delay) && !mal_node_validate_number(vm, delay, "delay")) {
        return false;
    }
    if (mal_value_is_undefined(options)) return true;
    if (!mal_value_is_object(options) || mal_value_is_callable(options) || mal_value_is_array_object(options)) {
        mal_node_throw_invalid_arg_type(vm, "options", "of type object", options);
        return false;
    }
    MalValue value;
    if (!mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, (const byte *) "signal"), &value)) {
        return false;
    }
    if (!mal_value_is_undefined(value)) {
        if (!mal_value_is_event_target_object(value)
            || !mal_value_to_event_target_object(value)->is_abort_signal) {
            mal_node_throw_invalid_arg_type(vm, "options.signal", "an instance of AbortSignal", value);
            return false;
        }
        *signal = value;
    }
    if (!mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, (const byte *) "ref"), &value)) {
        return false;
    }
    if (!mal_value_is_undefined(value)) {
        if (!mal_value_is_boolean(value)) {
            mal_node_throw_invalid_arg_type(vm, "options.ref", "of type boolean", value);
            return false;
        }
        *ref = mal_value_is_truthy(value);
    }
    return true;
}

static MalValue tp_slot(MalValue callee, i32 index) {
    return mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), index);
}

static MalValue tp_function(MalVm *vm, const char *name, i32 length, MalNativeFunctionCallback callback,
    const MalValue *slots, i32 slot_count) {
    return mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) name), length, callback, slots, slot_count));
}

static void tp_pending_unlisten(MalVm *vm, MalNativeFunctionObject *state) {
    MalValue signal = mal_native_function_object_get_slot(state, TP_PENDING_SIGNAL);
    MalValue listener = mal_native_function_object_get_slot(state, TP_PENDING_LISTENER);
    mal_native_function_object_set_slot(state, TP_PENDING_SIGNAL, MAL_VALUE_UNDEFINED);
    mal_native_function_object_set_slot(state, TP_PENDING_LISTENER, MAL_VALUE_UNDEFINED);
    mal_abort_signal_unlisten(vm, signal, listener);
}

static void tp_clear_pending(MalVm *vm, MalNativeFunctionObject *state) {
    MalValue handle = mal_native_function_object_get_slot(state, TP_PENDING_HANDLE);
    mal_native_function_object_set_slot(state, TP_PENDING_HANDLE, MAL_VALUE_UNDEFINED);
    TpTimerKind kind = (TpTimerKind) mal_value_to_i32(mal_native_function_object_get_slot(state, TP_PENDING_KIND));
    if (kind == TP_IMMEDIATE) mal_node_clear_immediate_handle(vm, handle);
    else mal_host_clear_timer_handle(vm, handle);
    tp_pending_unlisten(vm, state);
}

/* The timer fired: settle with the value and stop watching the signal. */
static MalValue tp_pending_fire(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) args, (void) argc, (void) new_target;
    MalNativeFunctionObject *self = mal_value_to_native_function_object(callee);
    MalValue state = mal_native_function_object_get_slot(self, 0);
    MalNativeFunctionObject *owner = mal_value_to_native_function_object(state);
    MalValue roots[] = {state, mal_native_function_object_get_slot(owner, TP_PENDING_PROMISE),
        mal_native_function_object_get_slot(owner, TP_PENDING_VALUE)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    tp_pending_unlisten(vm, owner);
    tp_settle(vm, roots[1], false, roots[2]);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

/* The signal aborted first: clear the timer and reject with an AbortError. */
static MalValue tp_pending_abort(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) args, (void) argc, (void) new_target;
    MalNativeFunctionObject *self = mal_value_to_native_function_object(callee);
    MalValue signal = mal_native_function_object_get_slot(self, TP_PENDING_SIGNAL);
    if (!mal_abort_signal_is_aborted(signal)) return MAL_VALUE_UNDEFINED;
    MalValue roots[] = {mal_native_function_object_get_slot(self, TP_PENDING_PROMISE),
        signal, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    tp_clear_pending(vm, self);
    roots[2] = mal_node_abort_error(vm, mal_abort_signal_reason(roots[1]));
    tp_settle(vm, roots[0], true, roots[2]);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue tp_schedule(MalVm *vm, TpTimerKind kind, MalValue delay, MalValue value, MalValue options) {
    MalValue signal;
    bool ref;
    if (!tp_options(vm, delay, kind == TP_TIMEOUT, options, &signal, &ref)) {
        return tp_rejected(vm, tp_take_throw(vm));
    }
    MalValue roots[TP_PENDING_SLOTS + 1];
    for (usize i = 0; i < countof(roots); i++) roots[i] = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[TP_PENDING_SIGNAL] = signal;
    if (mal_value_is_object(signal) && mal_abort_signal_is_aborted(signal)) {
        roots[TP_PENDING_SLOTS] = tp_rejected(vm, mal_node_abort_error(vm, mal_abort_signal_reason(signal)));
        mal_gc_unroot(&root);
        return roots[TP_PENDING_SLOTS];
    }
    roots[TP_PENDING_PROMISE] = tp_new_promise(vm);
    roots[TP_PENDING_VALUE] = value;
    roots[TP_PENDING_KIND] = mal_value_from_i32((i32) kind);
    // The abort listener doubles as the shared state the fire callback reads.
    roots[TP_PENDING_LISTENER] = tp_function(vm, "", 0, tp_pending_abort, roots, TP_PENDING_SLOTS);
    MalNativeFunctionObject *state = mal_value_to_native_function_object(roots[TP_PENDING_LISTENER]);
    roots[TP_PENDING_SLOTS] = tp_function(vm, kind == TP_IMMEDIATE ? "immediate" : "timeout", 0,
        tp_pending_fire, &roots[TP_PENDING_LISTENER], 1);
    MalValue schedule_args[] = {roots[TP_PENDING_SLOTS], mal_value_is_undefined(delay) ? mal_value_from_i32(1) : delay};
    roots[TP_PENDING_HANDLE] = kind == TP_IMMEDIATE
        ? mal_node_schedule_immediate_handle(vm, schedule_args[0])
        : mal_host_schedule_timer_handle(vm, schedule_args, countof(schedule_args), false);
    mal_native_function_object_set_slot(state, TP_PENDING_HANDLE, roots[TP_PENDING_HANDLE]);
    if (!ref && mal_value_is_object(roots[TP_PENDING_HANDLE])) tp_call_method(vm, roots[TP_PENDING_HANDLE], "unref", nullptr, 0);
    if (mal_value_is_object(signal) && vm->completion.kind != MAL_COMPLETION_THROW) {
        mal_native_function_object_set_slot(state, TP_PENDING_LISTENER, roots[TP_PENDING_LISTENER]);
        if (mal_abort_signal_listen_resistant(vm, signal, roots[TP_PENDING_LISTENER])
            && mal_abort_signal_is_aborted(signal)) {
            tp_pending_abort(vm, signal, nullptr, 0, MAL_VALUE_UNDEFINED, roots[TP_PENDING_LISTENER]);
        }
    }
    MalValue result = roots[TP_PENDING_PROMISE];
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        roots[TP_PENDING_SLOTS] = tp_take_throw(vm);
        tp_clear_pending(vm, state);
        tp_settle(vm, result, true, roots[TP_PENDING_SLOTS]);
    }
    mal_gc_unroot(&root);
    return result;
}

static MalValue tp_set_timeout(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    return tp_schedule(vm, TP_TIMEOUT, argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(), argc > 2 ? args[2] : mal_value_new_undefined());
}

static MalValue tp_set_immediate(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    return tp_schedule(vm, TP_IMMEDIATE, mal_value_new_undefined(),
        argc > 0 ? args[0] : mal_value_new_undefined(), argc > 1 ? args[1] : mal_value_new_undefined());
}

static MalValue tp_scheduler_wait(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    return tp_schedule(vm, TP_TIMEOUT, argc > 0 ? args[0] : mal_value_new_undefined(),
        mal_value_new_undefined(), argc > 1 ? args[1] : mal_value_new_undefined());
}

static MalValue tp_scheduler_yield(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) args, (void) argc, (void) new_target, (void) callee;
    return tp_schedule(vm, TP_IMMEDIATE, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined());
}

enum {
    TP_REQUEST_PROMISE,
    TP_REQUEST_RETURN,
    TP_REQUEST_VALUE,
    TP_REQUEST_NEXT,
    TP_REQUEST_SLOTS,
};

static MalValue tp_iterator_self(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) vm, (void) args, (void) argc, (void) new_target, (void) callee;
    return receiver;
}

static void tp_interval_stop(MalVm *vm, MalNativeFunctionObject *state) {
    MalValue handle = mal_native_function_object_get_slot(state, TP_INTERVAL_HANDLE);
    MalValue signal = mal_native_function_object_get_slot(state, TP_INTERVAL_SIGNAL);
    MalValue listener = mal_native_function_object_get_slot(state, TP_INTERVAL_LISTENER);
    mal_host_clear_timer_handle(vm, handle);
    mal_native_function_object_set_slot(state, TP_INTERVAL_HANDLE, MAL_VALUE_UNDEFINED);
    mal_native_function_object_set_slot(state, TP_INTERVAL_SIGNAL, MAL_VALUE_UNDEFINED);
    mal_native_function_object_set_slot(state, TP_INTERVAL_LISTENER, MAL_VALUE_UNDEFINED);
    mal_abort_signal_unlisten(vm, signal, listener);
}

static void tp_interval_close(MalVm *vm, MalNativeFunctionObject *state) {
    tp_interval_stop(vm, state);
    mal_native_function_object_set_slot(state, TP_INTERVAL_DONE, mal_value_new_boolean(true));
    mal_native_function_object_set_slot(state, TP_INTERVAL_FAILED, mal_value_new_boolean(false));
    mal_native_function_object_set_slot(state, TP_INTERVAL_ERROR, MAL_VALUE_UNDEFINED);
    mal_native_function_object_set_slot(state, TP_INTERVAL_VALUE, MAL_VALUE_UNDEFINED);
    mal_native_function_object_set_slot(state, TP_INTERVAL_OPTIONS, MAL_VALUE_UNDEFINED);
}

static void tp_interval_complete(MalVm *vm, MalNativeFunctionObject *state, MalValue value, bool rejected, bool done) {
    MalValue request = mal_native_function_object_get_slot(state, TP_INTERVAL_HEAD);
    MalValue roots[] = {value, tp_slot(request, TP_REQUEST_PROMISE)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (rejected) tp_interval_close(vm, state);
    MalValue next = tp_slot(request, TP_REQUEST_NEXT);
    mal_native_function_object_set_slot(state, TP_INTERVAL_HEAD, next);
    if (mal_value_is_undefined(next)) {
        mal_native_function_object_set_slot(state, TP_INTERVAL_TAIL, MAL_VALUE_UNDEFINED);
    }
    if (!rejected) roots[0] = mal_vm_create_iter_result(vm, roots[0], done);
    tp_settle(vm, roots[1], rejected, roots[0]);
    mal_gc_unroot(&root);
}

static void tp_interval_pump(MalVm *vm, MalValue owner);

static MalValue tp_interval_resume(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target;
    MalValue owner = tp_slot(callee, 0);
    MalNativeFunctionObject *state = mal_value_to_native_function_object(owner);
    bool rejected = mal_value_is_truthy(tp_slot(callee, 1));
    bool done = mal_value_is_truthy(mal_native_function_object_get_slot(state, TP_INTERVAL_DONE));
    tp_interval_complete(vm, state, argc > 0 ? args[0] : MAL_VALUE_UNDEFINED, rejected, done);
    mal_native_function_object_set_slot(state, TP_INTERVAL_BUSY, mal_value_new_boolean(false));
    tp_interval_pump(vm, owner);
    return MAL_VALUE_UNDEFINED;
}

static bool tp_interval_await_value(MalVm *vm, MalValue owner, MalValue value) {
    MalValue roots[] = {value, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = mal_promise_resolve_value(vm, roots[0], &roots[1]);
    if (ok) {
        MalValue slots[] = {owner, mal_value_new_boolean(false)};
        roots[2] = tp_function(vm, "", 1, tp_interval_resume, slots, countof(slots));
        slots[1] = mal_value_new_boolean(true);
        roots[3] = tp_function(vm, "", 1, tp_interval_resume, slots, countof(slots));
        mal_promise_perform_then(vm, roots[1], roots[2], roots[3], MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED);
    }
    mal_gc_unroot(&root);
    return ok;
}

static MalValue tp_interval_tick(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) args, (void) argc, (void) new_target;
    MalValue owner = tp_slot(callee, 0);
    MalNativeFunctionObject *state = mal_value_to_native_function_object(owner);
    f64 count = mal_ops_number_as_f64(mal_native_function_object_get_slot(state, TP_INTERVAL_COUNT));
    mal_native_function_object_set_slot(state, TP_INTERVAL_COUNT, mal_value_from_f64(count + 1));
    tp_interval_pump(vm, owner);
    return MAL_VALUE_UNDEFINED;
}

static void tp_interval_resume_abort(MalVm *vm, void *data, MalValue owner, bool is_reject) {
    (void) data; (void) is_reject;
    MalNativeFunctionObject *state = mal_value_to_native_function_object(owner);
    mal_native_function_object_set_slot(state, TP_INTERVAL_BUSY, mal_value_new_boolean(false));
    tp_interval_pump(vm, owner);
}

static MalValue tp_interval_abort(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) args, (void) argc, (void) new_target;
    MalValue owner = tp_slot(callee, 0);
    MalNativeFunctionObject *state = mal_value_to_native_function_object(owner);
    MalValue signal = mal_native_function_object_get_slot(state, TP_INTERVAL_SIGNAL);
    if (!mal_abort_signal_is_aborted(signal)) return MAL_VALUE_UNDEFINED;
    MalValue error = mal_node_abort_error(vm, mal_abort_signal_reason(signal));
    mal_native_function_object_set_slot(state, TP_INTERVAL_ERROR, error);
    mal_native_function_object_set_slot(state, TP_INTERVAL_FAILED, mal_value_new_boolean(true));
    bool suspended = !mal_value_is_truthy(mal_native_function_object_get_slot(state, TP_INTERVAL_BUSY))
        && !mal_value_is_undefined(mal_native_function_object_get_slot(state, TP_INTERVAL_HEAD));
    if (suspended) {
        // A pending next() resumes after the abort dispatch, like an async generator awaiting a tick.
        mal_native_function_object_set_slot(state, TP_INTERVAL_BUSY, mal_value_new_boolean(true));
        mal_vm_enqueue_host_job(vm, tp_interval_resume_abort, nullptr, false, owner);
    }
    tp_interval_stop(vm, state);
    return MAL_VALUE_UNDEFINED;
}

static bool tp_interval_start(MalVm *vm, MalValue owner) {
    MalNativeFunctionObject *state = mal_value_to_native_function_object(owner);
    mal_native_function_object_set_slot(state, TP_INTERVAL_STARTED, mal_value_new_boolean(true));
    MalValue delay = mal_native_function_object_get_slot(state, TP_INTERVAL_DELAY);
    MalValue options = mal_native_function_object_get_slot(state, TP_INTERVAL_OPTIONS);
    MalValue roots[] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ref;
    if (!tp_options(vm, delay, true, options, &roots[0], &ref)) goto done;
    mal_native_function_object_set_slot(state, TP_INTERVAL_OPTIONS, MAL_VALUE_UNDEFINED);
    mal_native_function_object_set_slot(state, TP_INTERVAL_SIGNAL, roots[0]);
    roots[1] = tp_function(vm, "", 0, tp_interval_abort, &owner, 1);
    if (!mal_abort_signal_is_aborted(roots[0])) {
        roots[2] = tp_function(vm, "tick", 0, tp_interval_tick, &owner, 1);
        MalValue args[] = {roots[2], mal_value_is_undefined(delay) ? mal_value_from_i32(1) : delay};
        MalValue handle = mal_host_schedule_timer_handle(vm, args, countof(args), true);
        mal_native_function_object_set_slot(state, TP_INTERVAL_HANDLE, handle);
        if (!ref && mal_value_is_object(handle)) tp_call_method(vm, handle, "unref", nullptr, 0);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        if (mal_value_is_object(roots[0])) {
            mal_native_function_object_set_slot(state, TP_INTERVAL_LISTENER, roots[1]);
            if (!mal_abort_signal_listen_resistant(vm, roots[0], roots[1])) goto done;
        }
    }
    if (mal_abort_signal_is_aborted(roots[0])) {
        tp_interval_abort(vm, roots[0], nullptr, 0, MAL_VALUE_UNDEFINED, roots[1]);
    }
done:
    mal_gc_unroot(&root);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

/* The head owns the next tick or return value while it awaits resolution. */
static void tp_interval_pump(MalVm *vm, MalValue owner) {
    MalNativeFunctionObject *state = mal_value_to_native_function_object(owner);
    if (mal_value_is_truthy(mal_native_function_object_get_slot(state, TP_INTERVAL_BUSY))) return;
    mal_native_function_object_set_slot(state, TP_INTERVAL_BUSY, mal_value_new_boolean(true));
    for (;;) {
        MalValue request = mal_native_function_object_get_slot(state, TP_INTERVAL_HEAD);
        if (mal_value_is_undefined(request)) break;
        if (mal_value_is_truthy(tp_slot(request, TP_REQUEST_RETURN))) {
            tp_interval_close(vm, state);
            if (tp_interval_await_value(vm, owner, tp_slot(request, TP_REQUEST_VALUE))) return;
        } else if (mal_value_is_truthy(mal_native_function_object_get_slot(state, TP_INTERVAL_DONE))) {
            tp_interval_complete(vm, state, MAL_VALUE_UNDEFINED, false, true);
            continue;
        } else if (mal_value_is_truthy(mal_native_function_object_get_slot(state, TP_INTERVAL_STARTED))
            || tp_interval_start(vm, owner)) {
            f64 count = mal_ops_number_as_f64(mal_native_function_object_get_slot(state, TP_INTERVAL_COUNT));
            if (count > 0) {
                mal_native_function_object_set_slot(state, TP_INTERVAL_COUNT, mal_value_from_f64(count - 1));
                if (tp_interval_await_value(vm, owner, mal_native_function_object_get_slot(state, TP_INTERVAL_VALUE))) return;
            } else if (mal_value_is_truthy(mal_native_function_object_get_slot(state, TP_INTERVAL_FAILED))) {
                MalValue error = mal_native_function_object_get_slot(state, TP_INTERVAL_ERROR);
                tp_interval_complete(vm, state, error, true, true);
                continue;
            } else {
                break;
            }
        }
        MalValue error = tp_take_throw(vm);
        tp_interval_complete(vm, state, error, true, true);
    }
    mal_native_function_object_set_slot(state, TP_INTERVAL_BUSY, mal_value_new_boolean(false));
}

static MalValue tp_interval_request(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target;
    MalValue owner = tp_slot(callee, 0);
    MalNativeFunctionObject *state = mal_value_to_native_function_object(owner);
    MalValue roots[] = {MAL_VALUE_UNDEFINED, tp_slot(callee, 1),
        argc > 0 ? args[0] : MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[TP_REQUEST_PROMISE] = tp_new_promise(vm);
    MalValue request = tp_function(vm, "", 0, tp_iterator_self, roots, TP_REQUEST_SLOTS);
    MalValue tail = mal_native_function_object_get_slot(state, TP_INTERVAL_TAIL);
    if (mal_value_is_undefined(tail)) {
        mal_native_function_object_set_slot(state, TP_INTERVAL_HEAD, request);
    } else {
        mal_native_function_object_set_slot(mal_value_to_native_function_object(tail), TP_REQUEST_NEXT, request);
    }
    mal_native_function_object_set_slot(state, TP_INTERVAL_TAIL, request);
    tp_interval_pump(vm, owner);
    mal_gc_unroot(&root);
    return roots[TP_REQUEST_PROMISE];
}

static MalValue tp_set_interval(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    MalValue roots[TP_INTERVAL_SLOTS + 3];
    for (usize i = 0; i < countof(roots); i++) roots[i] = MAL_VALUE_UNDEFINED;
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    enum { ITERATOR = TP_INTERVAL_SLOTS, STATE, FUNCTION };
    roots[TP_INTERVAL_DELAY] = argc > 0 ? args[0] : MAL_VALUE_UNDEFINED;
    roots[TP_INTERVAL_VALUE] = argc > 1 ? args[1] : MAL_VALUE_UNDEFINED;
    roots[TP_INTERVAL_OPTIONS] = argc > 2 ? args[2] : MAL_VALUE_UNDEFINED;
    roots[TP_INTERVAL_COUNT] = mal_value_from_i32(0);
    roots[STATE] = tp_function(vm, "", 0, tp_iterator_self, roots, TP_INTERVAL_SLOTS);
    roots[ITERATOR] = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalObject *iterator = mal_value_to_object(roots[ITERATOR]);
    MalValue slots[] = {roots[STATE], mal_value_new_boolean(false)};
    roots[FUNCTION] = tp_function(vm, "next", 0, tp_interval_request, slots, countof(slots));
    mal_intrinsic_define_data(vm, iterator, (const byte *) "next", roots[FUNCTION],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    slots[1] = mal_value_new_boolean(true);
    roots[FUNCTION] = tp_function(vm, "return", 1, tp_interval_request, slots, countof(slots));
    mal_intrinsic_define_data(vm, iterator, (const byte *) "return", roots[FUNCTION],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    roots[FUNCTION] = tp_function(vm, "[Symbol.asyncIterator]", 0, tp_iterator_self, nullptr, 0);
    MalPropertyDesc self = mal_intrinsic_data_desc(roots[FUNCTION], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(iterator, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ASYNC_ITERATOR), &self);
    MalValue result = roots[ITERATOR];
    mal_gc_unroot(&root);
    return result;
}

void mal_host_install_node_timers_promises(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    if (mal_node_module_install_cached(vm, "node:timers/promises", slots, count)) return;
    (void) launch;
    MalObject *global_this = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]);
    mal_host_timers_install(vm, global_this);
    MalValue roots[] = {
        mal_value_from_object(mal_intrinsic_new_object(vm)),
        mal_value_from_object(mal_intrinsic_new_object(vm)),
        mal_value_from_object(mal_intrinsic_new_object(vm)),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *module = mal_value_to_object(roots[0]);
    mal_intrinsic_define_visible_method_n(vm, module, (const byte *) "setTimeout", 2, tp_set_timeout);
    mal_intrinsic_define_visible_method_n(vm, module, (const byte *) "setImmediate", 1, tp_set_immediate);
    mal_intrinsic_define_visible_method_n(vm, module, (const byte *) "setInterval", 2, tp_set_interval);
    MalObject *scheduler_prototype = mal_value_to_object(roots[1]);
    mal_intrinsic_define_method_n(vm, scheduler_prototype, (const byte *) "yield", 0, tp_scheduler_yield);
    mal_intrinsic_define_method_n(vm, scheduler_prototype, (const byte *) "wait", 2, tp_scheduler_wait);
    roots[2] = mal_value_from_object(mal_object_new(&vm->heap, scheduler_prototype));
    mal_intrinsic_define_data(vm, module, (const byte *) "scheduler", roots[2], TP_VISIBLE);
    mal_node_module_publish(vm, "node:timers/promises", slots, count, roots[0]);
    mal_gc_unroot(&root);
}

void mal_host_install_node_timers(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    if (mal_node_module_install_cached(vm, "node:timers", slots, count)) return;
    mal_host_install_node_timers_promises(vm, nullptr, 0, launch);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    // node:timers re-exports the very global functions, so identity checks hold.
    static const char *const names[] = {"setTimeout", "clearTimeout", "setImmediate", "clearImmediate",
        "setInterval", "clearInterval"};
    for (usize i = 0; i < countof(names); i++) {
        roots[1] = tp_global(vm, names[i]);
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) names[i], roots[1], TP_VISIBLE);
    }
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "promises",
        mal_node_module_get_cached(vm, "node:timers/promises"), TP_VISIBLE);
    mal_node_module_publish(vm, "node:timers", slots, count, roots[0]);
    mal_gc_unroot(&root);
}
