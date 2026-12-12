#include "builtin_async_generator.h"

#include <stdlib.h>

#include "async_function.h"

#include "builtin_eval.h"
#include "builtin_iterator.h"
#include "builtin_promise.h"
#include "function_object.h"
#include "generator_object.h"
#include "intrinsics.h"
#include "microtask.h"
#include "object.h"
#include "perf_stats.h"
#include "promise_object.h"
#include "value.h"
#include "vm.h"
#include "vm_ops.h"

#define MAL_ASYNC_GENERATOR_REQUEST_POOL_LIMIT 4096

u64 mal_async_generator_request_allocation_count(void) {
    return mal_isolate_locals()->async_generator_request_allocations;
}

u64 mal_async_generator_request_reuse_count(void) {
    return mal_isolate_locals()->async_generator_request_reuses;
}

static MalAsyncGeneratorRequest *mal_agen_request_new(MalVm *vm) {
    MalAsyncGeneratorRequest *request = vm->async_generator_request_pool;
    if (request == nullptr) {
        request = malloc(sizeof(MalAsyncGeneratorRequest));
        vm->isolate->async_generator_request_allocations++;
    } else {
        vm->async_generator_request_pool = request->next;
        vm->async_generator_request_pool_count--;
        vm->isolate->async_generator_request_reuses++;
    }
    request->next = nullptr;
    return request;
}

static void mal_agen_request_recycle(MalVm *vm, MalAsyncGeneratorRequest *request) {
    // One marking test covers the three cleared references; no safepoint separates them.
    if (vm->isolate->gc_marking_active) {
        mal_gc_satb_record(request->promise);
        mal_gc_satb_record(request->promise_constructor);
        mal_gc_satb_record(request->value);
    }
    request->promise = mal_value_new_undefined();
    request->promise_constructor = mal_value_new_undefined();
    request->value = mal_value_new_undefined();
    request->mode = MAL_GENERATOR_RESUME_NEXT;

    if (vm->async_generator_request_pool_count >= MAL_ASYNC_GENERATOR_REQUEST_POOL_LIMIT) {
        free(request);
        return;
    }
    request->next = vm->async_generator_request_pool;
    vm->async_generator_request_pool = request;
    vm->async_generator_request_pool_count++;
}

void mal_async_generator_free_requests(MalVm *vm, MalAsyncGeneratorRequest *request) {
    while (request != nullptr) {
        MalAsyncGeneratorRequest *next = request->next;
        mal_agen_request_recycle(vm, request);
        request = next;
    }
}

void mal_async_generator_free_request_pool(MalVm *vm) {
    MalAsyncGeneratorRequest *request = vm->async_generator_request_pool;
    while (request != nullptr) {
        MalAsyncGeneratorRequest *next = request->next;
        free(request);
        request = next;
    }
    vm->async_generator_request_pool = nullptr;
    vm->async_generator_request_pool_count = 0;
}

static MalCompletion mal_agen_normal(void) {
    return (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
}

/** Consume the oldest request and preserve its Promise constructor anchor. */
static bool mal_agen_dequeue(
    MalVm *vm,
    MalGeneratorObject *agen,
    MalValue *out_promise,
    MalValue *out_promise_constructor,
    i32 *out_mode,
    MalValue *out_value
) {
#if !MAL_REALMS
    MalGeneratorAsyncData *data = agen->activation.async_data;
    MalValue bound = data->bound_next;
    if (!mal_value_is_undefined(bound)) {
        if (vm->isolate->gc_marking_active) mal_gc_satb_record(bound);
        data->bound_next = MAL_VALUE_UNDEFINED;
        *out_promise = bound;
        *out_promise_constructor = vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR];
        *out_mode = MAL_GENERATOR_RESUME_NEXT;
        *out_value = MAL_VALUE_UNDEFINED;
        return true;
    }
#endif
    MalAsyncGeneratorRequest *req = agen->activation.async_data->queue_head;
    if (req == nullptr) {
        return false;
    }
    agen->activation.async_data->queue_head = req->next;
    if (agen->activation.async_data->queue_head == nullptr) {
        agen->activation.async_data->queue_tail = nullptr;
    }
    *out_promise = req->promise;
    *out_promise_constructor = req->promise_constructor;
    *out_mode = req->mode;
    *out_value = req->value;
    mal_agen_request_recycle(vm, req);
    return true;
}

/**
 * A for-await next() in progress: it made its request without a Promise and is
 * still driving the generator, so the loop has not awaited the request yet.
 */
typedef struct MalAsyncGeneratorAwaitedNext {
    struct MalAsyncGeneratorAwaitedNext *outer;
    /** The request Promise, made once the request settles during the drive. */
    MalValue promise;
} MalAsyncGeneratorAwaitedNext;

/**
 * Settle a request's target: its Promise, or for a request a for-await made, EMPTY
 * while that next() still runs and the awaiting coroutine once it suspended.
 */
static void mal_agen_settle_target(
    MalVm *vm,
    MalValue target,
    MalValue promise_constructor,
    bool is_reject,
    MalValue value
) {
    if (mal_value_is_promise_object(target)) {
        mal_promise_settle_direct(vm, target, promise_constructor, is_reject, value);
        return;
    }
    if (!mal_value_is_empty(target)) {
        mal_promise_settle_awaiter(
            vm, mal_value_to_heap(target), promise_constructor, is_reject, value);
        return;
    }
    // Only the innermost driving next() can see its request settle: an outer
    // one's generator body is on the stack beneath it until that next() returns.
    // The loop then awaits this settled Promise, as it would the ordinary one.
    MalValue roots[2] = {promise_constructor, value};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
#if MAL_REALMS
    MalValue prototype =
        mal_vm_callee_realm(vm, promise_constructor)->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE];
#else
    MalValue prototype = vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE];
#endif
    MalAsyncGeneratorAwaitedNext *awaited = vm->async_generator_awaited_next;
    awaited->promise = mal_value_from_promise_object(
        mal_promise_object_new(&vm->heap, mal_value_to_object(prototype)));
    mal_promise_settle_direct(vm, awaited->promise, roots[0], is_reject, roots[1]);
    mal_gc_unroot(&span);
}

static void mal_agen_settle(
    MalVm *vm,
    MalValue promise,
    MalValue promise_constructor,
    bool is_reject,
    MalValue value
) {
    MalValue roots[3] = {promise, promise_constructor, value};
    MalRootSpan span;
    mal_gc_root(&span, roots, 3);
    vm->completion = mal_agen_normal();
    mal_agen_settle_target(vm, roots[0], roots[1], is_reject, roots[2]);
    vm->completion = mal_agen_normal();
    mal_gc_unroot(&span);
}

static void mal_agen_resolve_result(
    MalVm *vm,
    MalValue promise,
    MalValue promise_constructor,
    MalValue value,
    bool done
) {
    if (!done && !mal_value_is_empty(promise) && !mal_value_is_promise_object(promise) &&
        mal_promise_try_settle_iterator_value(vm, mal_value_to_heap(promise), value)) {
        vm->completion = mal_agen_normal();
        return;
    }
    MalValue roots[3] = {promise, promise_constructor, value};
    MalRootSpan span;
    mal_gc_root(&span, roots, 3);
    MalValue result = mal_vm_create_iter_result(vm, roots[2], done);
    // Settlement roots the fresh result before anything it does can collect.
    vm->completion = mal_agen_normal();
    mal_agen_settle_target(vm, roots[0], roots[1], false, result);
    vm->completion = mal_agen_normal();
    mal_gc_unroot(&span);
}

/** Await the front return completion without removing it from the FIFO queue. */
static void mal_agen_await_return(MalVm *vm, MalGeneratorObject *agen) {
    MalValue return_value = agen->activation.async_data->queue_head->value;
    // AsyncGeneratorAwaitReturn cannot expose the PromiseResolve wrapper for a
    // primitive completion. Keep the required turn by queueing its typed
    // fulfillment continuation directly.
    if (!mal_value_is_object(return_value)) {
        agen->activation.agen_running = true;
        mal_vm_enqueue_async_generator_return_job(
            vm,
            mal_value_from_object((MalObject *) agen),
            vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR],
            false,
            return_value);
        return;
    }

    MalValue promise;
    if (!mal_promise_resolve_value(vm, return_value, &promise)) {
        MalValue error = vm->completion.value;
        vm->completion = mal_agen_normal();
        agen->activation.agen_running = false;

        MalValue request_promise;
        MalValue promise_constructor;
        i32 mode;
        MalValue request_value;
        mal_agen_dequeue(
            vm,
            agen,
            &request_promise,
            &promise_constructor,
            &mode,
            &request_value);
        mal_agen_settle(vm, request_promise, promise_constructor, true, error);
        mal_async_generator_resume_next(vm, agen);
        return;
    }

    // This is the runtime's draining-queue state: later requests remain queued
    // until the typed Promise reaction completes this return request.
    agen->activation.agen_running = true;
    mal_promise_perform_async_generator_return(vm, promise, agen);
}

void mal_async_generator_await_return_complete(
    MalVm *vm,
    MalGeneratorObject *agen,
    bool is_reject,
    MalValue value
) {
    agen->activation.agen_running = false;

    MalValue promise;
    MalValue promise_constructor;
    i32 mode;
    MalValue request_value;
    if (mal_agen_dequeue(
            vm, agen, &promise, &promise_constructor, &mode, &request_value)) {
        if (is_reject) {
            mal_agen_settle(vm, promise, promise_constructor, true, value);
        } else {
            mal_agen_resolve_result(vm, promise, promise_constructor, value, true);
        }
    }

    mal_async_generator_resume_next(vm, agen);
}

void mal_async_generator_resume_next(MalVm *vm, MalGeneratorObject *agen) {
    if (agen->activation.agen_running) {
        return;
    }

    while (agen->activation.async_data->queue_head != nullptr) {
        // return()/throw() on a not-yet-started generator completes it.
        if (agen->activation.state == MAL_GENERATOR_SUSPENDED_START &&
            agen->activation.async_data->queue_head->mode != MAL_GENERATOR_RESUME_NEXT) {
            mal_generator_release_frame(vm, agen);
            agen->activation.state = MAL_GENERATOR_COMPLETED;
        }

        if (agen->activation.state == MAL_GENERATOR_COMPLETED) {
            if (agen->activation.async_data->queue_head->mode == MAL_GENERATOR_RESUME_RETURN) {
                mal_agen_await_return(vm, agen);
                return;
            }

            MalValue promise;
            MalValue promise_constructor;
            i32 mode;
            MalValue value;
            mal_agen_dequeue(
                vm, agen, &promise, &promise_constructor, &mode, &value);
            if (mode == MAL_GENERATOR_RESUME_THROW) {
                mal_agen_settle(vm, promise, promise_constructor, true, value);
            } else {
                // next() on a done generator yields { undefined, true }.
                mal_agen_resolve_result(
                    vm,
                    promise,
                    promise_constructor,
                    mal_value_new_undefined(),
                    true);
            }
            continue;
        }

        // Run the body for the front request. It either suspends at an await
        // (agen_running stays true; a microtask resumes it and a later yield/
        // return/throw settles this request) or settles synchronously through
        // the yield/return/throw hooks below (which recurse into resume_next).
        agen->activation.agen_running = true;
        mal_vm_resume_coroutine(
            vm,
            &agen->object.header,
            agen->activation.async_data->queue_head->value,
            agen->activation.async_data->queue_head->mode);
        return;
    }
}

static void mal_agen_yield_value(MalVm *vm, MalGeneratorObject *agen, MalValue yielded) {
    agen->activation.agen_running = false;

    MalValue promise;
    MalValue promise_constructor;
    i32 mode;
    MalValue value;
    if (mal_agen_dequeue(
            vm, agen, &promise, &promise_constructor, &mode, &value)) {
        mal_agen_resolve_result(vm, promise, promise_constructor, yielded, false);
    }

    if (agen->activation.async_data->queue_head != nullptr) mal_async_generator_resume_next(vm, agen);
}

void mal_async_generator_yield(MalVm *vm, MalGeneratorObject *agen) {
    MalValue yielded = agen->activation.yielded_value;
    mal_gc_write_barrier(yielded);
    agen->activation.yielded_value = mal_value_new_undefined();
    mal_agen_yield_value(vm, agen, yielded);
}

void mal_async_generator_await_yield(MalVm *vm, MalGeneratorObject *agen) {
    MalValue awaited = agen->activation.yielded_value;
    // The await owns the operand now; agen_running stays set, so later requests
    // keep queueing until the yield settles the front one.
    mal_gc_write_barrier(awaited);
    agen->activation.yielded_value = mal_value_new_undefined();
    agen->activation.await_yields = true;
    if (!mal_value_is_object(awaited)) {
        MAL_PERF_COUNT(promise_await_typed_continuations);
        mal_vm_enqueue_await_job(vm, mal_value_from_heap(&agen->object.header), false, awaited);
        return;
    }
    MalRootSpan span;
    mal_gc_root(&span, &awaited, 1);
    mal_async_function_await(vm, &agen->object.header, awaited);
    mal_gc_unroot(&span);
}

void mal_async_generator_yield_awaited(MalVm *vm, MalGeneratorObject *agen, MalValue value) {
#if MAL_REALMS
    // The yield belongs to the generator's execution, which a body resume would enter.
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, agen->activation.frame.realm);
#endif
    mal_agen_yield_value(vm, agen, value);
#if MAL_REALMS
    mal_vm_realm_switch_to(vm, saved_realm);
#endif
}

MalValue mal_async_generator_take_bound_yield(MalVm *vm, MalGeneratorObject *agen) {
    MalGeneratorAsyncData *data = agen->activation.async_data;
    if (!mal_vm_watched_methods_intact(vm) || vm->async_hook_flags != 0) return MAL_VALUE_UNDEFINED;
#if !MAL_REALMS
    MalValue bound = data->bound_next;
    if (!mal_value_is_undefined(bound)) {
        if (data->queue_head != nullptr || mal_value_is_empty(bound) ||
            mal_value_is_promise_object(bound)) return MAL_VALUE_UNDEFINED;
        if (vm->isolate->gc_marking_active) mal_gc_satb_record(bound);
        data->bound_next = MAL_VALUE_UNDEFINED;
        agen->activation.agen_running = false;
        return bound;
    }
#endif
    MalAsyncGeneratorRequest *request = data->queue_head;
    if (request == nullptr || request->next != nullptr) {
        return MAL_VALUE_UNDEFINED;
    }
    MalValue target = request->promise;
    if (mal_value_is_empty(target) || mal_value_is_promise_object(target)) {
        return MAL_VALUE_UNDEFINED;
    }

    // Both Promise settlement and its `then` lookup have no observer, and
    // there is no queued request to drive before yielding back to the caller.
    data->queue_head = nullptr;
    data->queue_tail = nullptr;
    agen->activation.agen_running = false;
    mal_agen_request_recycle(vm, request);
    return target;
}

void mal_async_generator_return(MalVm *vm, MalGeneratorObject *agen, MalValue value) {
    agen->activation.state = MAL_GENERATOR_COMPLETED;
    agen->activation.agen_running = false;

    MalValue promise;
    MalValue promise_constructor;
    i32 mode;
    MalValue request_value;
    if (mal_agen_dequeue(
            vm, agen, &promise, &promise_constructor, &mode, &request_value)) {
        mal_agen_resolve_result(vm, promise, promise_constructor, value, true);
    }

    mal_async_generator_resume_next(vm, agen);
}

void mal_async_generator_throw_done(MalVm *vm, MalGeneratorObject *agen, MalValue reason) {
    agen->activation.state = MAL_GENERATOR_COMPLETED;
    agen->activation.agen_running = false;

    MalValue promise;
    MalValue promise_constructor;
    i32 mode;
    MalValue request_value;
    if (mal_agen_dequeue(
            vm, agen, &promise, &promise_constructor, &mode, &request_value)) {
        mal_agen_settle(vm, promise, promise_constructor, true, reason);
    }

    mal_async_generator_resume_next(vm, agen);
}

// --- Prototype methods -------------------------------------------------------

static MalAsyncGeneratorRequest *mal_agen_enqueue(
    MalVm *vm,
    MalGeneratorObject *agen,
    MalValue promise,
    MalValue promise_constructor,
    i32 mode,
    MalValue value
) {
    MalAsyncGeneratorRequest *request = mal_agen_request_new(vm);
    request->promise = promise;
    request->promise_constructor = promise_constructor;
    request->mode = mode;
    request->value = value;

    if (agen->activation.async_data->queue_tail == nullptr) {
        mal_generator_note_owned_storage(agen);
        agen->activation.async_data->queue_head = request;
    } else {
        agen->activation.async_data->queue_tail->next = request;
    }
    agen->activation.async_data->queue_tail = request;
    // An old async generator gaining a queued request with young Promise,
    // constructor, or value refs: remember it so the minor traces the queue.
    mal_gc_remember_if_old(&agen->object.header);
    return request;
}

static MalValue mal_agen_enqueue_and_drive(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, i32 mode) {
    MalValue promise_constructor =
        vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR];
    MalPromiseObject *promise = mal_promise_object_new(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE]));
    MalValue promise_value = mal_value_from_promise_object(promise);
    MalRootSpan promise_root;
    mal_gc_root(&promise_root, &promise_value, 1);
    MAL_PERF_COUNT(promise_async_generator_direct_requests);

    // A non-async-generator receiver rejects the returned promise (not throws).
    if (!mal_value_is_generator_object(this_value) || !((MalGeneratorObject *) mal_value_to_heap(this_value))->activation.is_async_generator) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Receiver is not an async generator");
        MalValue error = vm->completion.value;
        mal_agen_settle(vm, promise_value, promise_constructor, true, error);
        mal_gc_unroot(&promise_root);
        return promise_value;
    }

    MalGeneratorObject *agen = (MalGeneratorObject *) mal_value_to_heap(this_value);
    mal_agen_enqueue(
        vm,
        agen,
        promise_value,
        promise_constructor,
        mode,
        arg_count >= 1 ? args[0] : mal_value_new_undefined());
    mal_async_generator_resume_next(vm, agen);
    mal_gc_unroot(&promise_root);
    return promise_value;
}

MalValue mal_agen_next(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    return mal_agen_enqueue_and_drive(vm, this_value, args, arg_count, MAL_GENERATOR_RESUME_NEXT);
}

static MalValue mal_agen_throw(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    return mal_agen_enqueue_and_drive(vm, this_value, args, arg_count, MAL_GENERATOR_RESUME_THROW);
}

static MalValue mal_agen_return(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    return mal_agen_enqueue_and_drive(vm, this_value, args, arg_count, MAL_GENERATOR_RESUME_RETURN);
}

static MalAwaitedNext mal_async_generator_next_awaited(
    MalVm *vm,
    MalValue next_method,
    MalValue iterator,
    MalHeapHeader *awaiter
) {
    MalAwaitedNext declined = {.kind = MAL_AWAITED_NEXT_DECLINED};
    if (!mal_value_is_generator_object(iterator) ||
        !((MalGeneratorObject *) mal_value_to_heap(iterator))->activation.is_async_generator ||
        vm->async_hook_flags != 0 || vm->async_context != nullptr) {
        return declined;
    }
#if MAL_REALMS
    if (mal_vm_callee_realm(vm, next_method) != vm->current_realm) return declined;
#endif
    MAL_PERF_COUNT(promise_async_generator_direct_requests);
    MalGeneratorObject *agen = (MalGeneratorObject *) mal_value_to_heap(iterator);
    MalValue promise_constructor = vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR];
    MalAsyncGeneratorRequest *request = nullptr;
#if !MAL_REALMS
    MalGeneratorAsyncData *data = agen->activation.async_data;
    // The reserved request uses this isolate's only Promise constructor. A
    // competing next()/return()/throw() still appends to the normal FIFO.
    bool reserve_front = !agen->activation.agen_running && data->queue_head == nullptr &&
        agen->activation.state != MAL_GENERATOR_COMPLETED;
    if (!reserve_front)
#endif
        request = mal_agen_enqueue(
            vm, agen, MAL_VALUE_EMPTY, promise_constructor, MAL_GENERATOR_RESUME_NEXT,
            mal_value_new_undefined());

    MalAsyncGeneratorAwaitedNext awaited = {
        .outer = vm->async_generator_awaited_next,
        .promise = MAL_VALUE_EMPTY,
    };
    MalRootSpan span;
    mal_gc_root(&span, &awaited.promise, 1);
    vm->async_generator_awaited_next = &awaited;
#if !MAL_REALMS
    if (reserve_front) {
        data->bound_next = MAL_VALUE_EMPTY;
        agen->activation.agen_running = true;
        mal_vm_resume_coroutine(vm, &agen->object.header, MAL_VALUE_UNDEFINED, MAL_GENERATOR_RESUME_NEXT);
    } else
#endif
        mal_async_generator_resume_next(vm, agen);
    vm->async_generator_awaited_next = awaited.outer;

    MalValue awaitable;
    if (!mal_value_is_empty(awaited.promise)) {
        // The request settled while the body ran; the loop awaits its Promise.
        awaitable = awaited.promise;
    } else {
        MalValue target;
        if (!mal_vm_watched_methods_intact(vm) || vm->async_hook_flags != 0 ||
            vm->async_context != nullptr) {
            // The body may have made Await's PromiseResolve observable.
            awaitable = mal_value_from_promise_object(mal_promise_object_new(
                &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE])));
            target = awaitable;
        } else {
            // Bound: settlement queues the awaiter's resumption without a Promise.
            awaitable = MAL_VALUE_EMPTY;
            target = mal_value_from_heap(awaiter);
        }
#if !MAL_REALMS
        if (reserve_front) data->bound_next = target;
        else
#endif
            request->promise = target;
        mal_gc_remember_if_old(&agen->object.header);
    }
    mal_gc_unroot(&span);
    return (MalAwaitedNext) {.kind = MAL_AWAITED_NEXT_PERFORMED, .awaitable = awaitable};
}

MalAwaitedNext mal_async_iterator_next_awaited(
    MalVm *vm,
    MalValue next_method,
    MalValue iterator,
    MalHeapHeader *awaiter
) {
    MalNativeFunctionCallback callback =
        mal_native_function_object_callback(mal_value_to_native_function_object(next_method));
    if (callback == mal_agen_next) {
        return mal_async_generator_next_awaited(vm, next_method, iterator, awaiter);
    }
    if (callback == vm->readable_stream_iterator_next) {
        return vm->readable_stream_iterator_next_awaited(vm, next_method, iterator, awaiter);
    }
    return vm->node_stream_iterator_next_awaited(vm, next_method, iterator, awaiter);
}

static MalValue mal_agen_async_iterator(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) vm;
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;
    return this_value;
}

// The AsyncGeneratorFunction constructor: assembles
// `(async function* anonymous(...){...})` and compiles it through the
// dynamic-function path, producing an async generator function with the proper
// %AsyncGeneratorFunction.prototype% wiring.
static MalValue mal_agen_function_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    MalRootSpan args_span;
    mal_gc_root(&args_span, (MalValue *) args, arg_count);
    mal_gc_native_rooted_begin(vm);
    MalValue result = mal_vm_construct_function(
        vm, args, arg_count, MAL_DYNAMIC_FUNCTION_ASYNC_GENERATOR, new_target, callee);
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&args_span);
    return result;
}

static MalValue mal_async_iterator_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) args;
    (void) arg_count;
    (void) callee;
    // Abstract: only constructable as a subclass super().
    if (mal_value_is_undefined(new_target) || new_target == vm->intrinsics[MAL_INTRINSIC_ASYNC_ITERATOR_CONSTRUCTOR]) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Abstract class AsyncIterator not directly constructable");
        return mal_value_new_undefined();
    }
    MalObject *prototype;
    if (!mal_vm_get_prototype_from_constructor(
            vm, new_target, MAL_INTRINSIC_ASYNC_ITERATOR_PROTOTYPE, &prototype)) {
        return mal_value_new_undefined();
    }
    return mal_value_from_object(mal_object_new(&vm->heap, prototype));
}

static MalValue mal_async_iterator_dispose_reject(
    MalVm *vm,
    MalValue promise,
    MalValue promise_constructor
) {
    MalValue reason = vm->completion.value;
    vm->completion = (MalCompletion) {
        .kind = MAL_COMPLETION_NORMAL,
        .value = mal_value_new_undefined(),
    };
    mal_promise_settle_direct(
        vm, promise, promise_constructor, true, reason);
    vm->completion = (MalCompletion) {
        .kind = MAL_COMPLETION_NORMAL,
        .value = mal_value_new_undefined(),
    };
    return promise;
}

/** %AsyncIteratorPrototype%[@@asyncDispose] closes and awaits the iterator. */
static MalValue mal_async_iterator_prototype_async_dispose(
    MalVm *vm,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count,
    MalValue new_target,
    MalValue callee
) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;

    MalValue roots[7] = {
        mal_value_new_undefined(),
        mal_value_new_undefined(),
        mal_value_new_undefined(),
        this_value,
        mal_value_new_undefined(),
        mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));

    mal_promise_new_direct_capability(vm, &roots[0], &roots[1], &roots[2]);

    if (!mal_vm_get_property(
            vm,
            roots[3],
            mal_intrinsic_string_key(vm, "return"),
            &roots[4])) {
        MalValue promise = mal_async_iterator_dispose_reject(vm, roots[0], roots[2]);
        mal_gc_unroot(&span);
        return promise;
    }
    if (!mal_value_is_nil(roots[4]) && !mal_value_is_callable(roots[4])) {
        mal_vm_throw_error(
            vm,
            MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Async iterator return is not a function"
        );
        MalValue promise = mal_async_iterator_dispose_reject(vm, roots[0], roots[2]);
        mal_gc_unroot(&span);
        return promise;
    }

    if (mal_value_is_nil(roots[4])) {
        mal_promise_settle_direct(
            vm, roots[0], roots[2], false, mal_value_new_undefined());
        MalValue promise = roots[0];
        mal_gc_unroot(&span);
        return promise;
    }

    MalCompletion completion =
        mal_vm_call_value(vm, roots[4], roots[3], nullptr, 0);
    if (completion.kind == MAL_COMPLETION_THROW) {
        MalValue promise = mal_async_iterator_dispose_reject(vm, roots[0], roots[2]);
        mal_gc_unroot(&span);
        return promise;
    }
    roots[5] = completion.value;
    if (!mal_promise_resolve_value(vm, roots[5], &roots[6])) {
        MalValue promise = mal_async_iterator_dispose_reject(vm, roots[0], roots[2]);
        mal_gc_unroot(&span);
        return promise;
    }

    mal_promise_perform_async_dispose(
        vm,
        roots[6],
        roots[1],
        roots[2]
    );
    MalValue promise = roots[0];
    mal_gc_unroot(&span);
    return promise;
}

// The AsyncFunction constructor: assembles `(async function anonymous(...){...})`
// and compiles it through the dynamic-function path, producing an async function
// with the proper %AsyncFunction.prototype% wiring.
static MalValue mal_async_function_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    MalRootSpan args_span;
    mal_gc_root(&args_span, (MalValue *) args, arg_count);
    mal_gc_native_rooted_begin(vm);
    MalValue result = mal_vm_construct_function(
        vm, args, arg_count, MAL_DYNAMIC_FUNCTION_ASYNC, new_target, callee);
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&args_span);
    return result;
}

static void mal_agen_define_tag(MalVm *vm, MalObject *object, const byte *tag) {
    MalPropertyDesc desc = mal_intrinsic_data_desc(
        mal_value_from_string(mal_intrinsic_ascii(vm, tag)),
        MAL_PROPERTY_CONFIGURABLE
    );
    mal_object_define_own(object, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG), &desc);
}

void mal_builtin_async_generator_install(MalVm *vm) {
    // %AsyncIteratorPrototype%: [Symbol.asyncIterator]() { return this }.
    MalObject *async_iterator_prototype = mal_object_new(&vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
    vm->intrinsics[MAL_INTRINSIC_ASYNC_ITERATOR_PROTOTYPE] = mal_value_from_object(async_iterator_prototype);
    mal_intrinsic_define_symbol_method(vm, async_iterator_prototype, MAL_INTRINSIC_SYMBOL_ASYNC_ITERATOR, "[Symbol.asyncIterator]", mal_agen_async_iterator);
    mal_intrinsic_define_symbol_method(vm, async_iterator_prototype, MAL_INTRINSIC_SYMBOL_ASYNC_DISPOSE, "[Symbol.asyncDispose]", mal_async_iterator_prototype_async_dispose);

    // %AsyncIterator% global (abstract constructor), with AsyncIterator.prototype.
    MalNativeFunctionObject *async_iterator = mal_native_function_object_new_arity(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, "AsyncIterator"),
        0,
        mal_async_iterator_constructor
    );
    vm->intrinsics[MAL_INTRINSIC_ASYNC_ITERATOR_CONSTRUCTOR] = mal_value_from_native_function_object(async_iterator);
    mal_intrinsic_define_data(vm, (MalObject *) async_iterator, "prototype", mal_value_from_object(async_iterator_prototype), MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, async_iterator_prototype, "constructor", mal_value_from_native_function_object(async_iterator), MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_agen_define_tag(vm, async_iterator_prototype, "AsyncIterator");

    // %AsyncGeneratorPrototype%: next/throw/return, inheriting %AsyncIteratorPrototype%.
    MalObject *prototype = mal_object_new(&vm->heap, async_iterator_prototype);
    vm->intrinsics[MAL_INTRINSIC_ASYNC_GENERATOR_PROTOTYPE] = mal_value_from_object(prototype);
    mal_intrinsic_define_method_n(vm, prototype, "next", 1, mal_agen_next);
    mal_intrinsic_define_method_n(vm, prototype, "throw", 1, mal_agen_throw);
    mal_intrinsic_define_method_n(vm, prototype, "return", 1, mal_agen_return);
    mal_agen_define_tag(vm, prototype, "AsyncGenerator");

    // %AsyncGenerator% (=AsyncGeneratorFunction.prototype), inheriting %Function.prototype%.
    MalObject *async_generator = mal_object_new(&vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]));
    vm->intrinsics[MAL_INTRINSIC_ASYNC_GENERATOR_FUNCTION_PROTOTYPE] = mal_value_from_object(async_generator);
    mal_agen_define_tag(vm, async_generator, "AsyncGeneratorFunction");
    mal_intrinsic_define_data(vm, async_generator, "prototype", mal_value_from_object(prototype), MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_data(vm, prototype, "constructor", mal_value_from_object(async_generator), MAL_PROPERTY_CONFIGURABLE);

    // %AsyncGeneratorFunction% constructor (inherits %Function%, length 1). Its
    // `prototype` (%AsyncGeneratorFunction.prototype%) is non-configurable.
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_CONSTRUCTOR]),
        mal_intrinsic_ascii(vm, "AsyncGeneratorFunction"),
        1,
        mal_agen_function_constructor
    );
    vm->intrinsics[MAL_INTRINSIC_ASYNC_GENERATOR_FUNCTION_CONSTRUCTOR] = mal_value_from_native_function_object(constructor);
    mal_intrinsic_define_data(vm, (MalObject *) constructor, "prototype", mal_value_from_object(async_generator), MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, async_generator, "constructor", mal_value_from_native_function_object(constructor), MAL_PROPERTY_CONFIGURABLE);

    // %AsyncFunction.prototype% / %AsyncFunction%: the [[Prototype]] of ordinary
    // async functions. No methods — async functions are not iterators.
    MalObject *async_function_prototype = mal_object_new(&vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]));
    vm->intrinsics[MAL_INTRINSIC_ASYNC_FUNCTION_PROTOTYPE] = mal_value_from_object(async_function_prototype);
    mal_agen_define_tag(vm, async_function_prototype, "AsyncFunction");

    // %AsyncFunction% constructor (inherits %Function%, length 1). Its
    // `prototype` (%AsyncFunction.prototype%) is non-configurable.
    MalNativeFunctionObject *async_function = mal_native_function_object_new_arity(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_CONSTRUCTOR]),
        mal_intrinsic_ascii(vm, "AsyncFunction"),
        1,
        mal_async_function_constructor
    );
    vm->intrinsics[MAL_INTRINSIC_ASYNC_FUNCTION_CONSTRUCTOR] = mal_value_from_native_function_object(async_function);
    mal_intrinsic_define_data(vm, (MalObject *) async_function, "prototype", mal_value_from_object(async_function_prototype), MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, async_function_prototype, "constructor", mal_value_from_native_function_object(async_function), MAL_PROPERTY_CONFIGURABLE);
}

#include "generated/known_native_builtin_async_generator_c.inc"
