#include "builtin_members.h"
#include "web_readable_stream_object.h"

#include <math.h>
#include <stdlib.h>

#include "async_context.h"
#include "builtin_promise.h"
#include "function_object.h"
#include "gc.h"
#include "intrinsics.h"
#include "microtask.h"
#include "promise_object.h"
#include "value.h"
#include "vm.h"
#include "vm_ops.h"
#include "web_events_object.h"

static void ws_advance_queue(MalVm *vm, MalReadableStreamObject *controller);

static MalCompletion ws_normal(void) {
    return (MalCompletion) {.kind = MAL_COMPLETION_NORMAL,
        .value = mal_value_new_undefined()};
}

static MalValue ws_take_type_error(MalVm *vm, const byte *message) {
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message);
    MalValue error = vm->completion.value;
    vm->completion = ws_normal();
    return error;
}

static MalValue ws_take_range_error(MalVm *vm, const byte *message) {
    mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, message);
    MalValue error = vm->completion.value;
    vm->completion = ws_normal();
    return error;
}

static MalReadableStreamObject *ws_new(
    MalVm *vm, MalReadableStreamKind kind, MalObject *prototype) {
    MalReadableStreamObject *object = mal_heap_alloc(
        &vm->heap, sizeof(MalReadableStreamObject), MAL_HEAP_READABLE_STREAM_OBJECT);
    mal_object_init(&vm->heap, &object->object,
        MAL_HEAP_READABLE_STREAM_OBJECT, prototype);
    object->kind = kind;
    return object;
}

static bool ws_is_kind(MalValue value, MalReadableStreamKind kind) {
    return mal_value_is_readable_stream_object(value) &&
        mal_value_to_readable_stream_object(value)->kind == kind;
}

static MalReadableStreamObject *ws_require(
    MalVm *vm, MalValue value, MalReadableStreamKind kind, const byte *message) {
    if (!ws_is_kind(value, kind)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message);
        return nullptr;
    }
    return mal_value_to_readable_stream_object(value);
}

static MalPromiseObject *ws_new_promise(MalVm *vm) {
    return mal_promise_object_new(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE]));
}

static MalValue ws_settled_promise(MalVm *vm, MalValue value, bool rejected) {
    MalValue roots[2] = {value, mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    roots[1] = mal_value_from_promise_object(ws_new_promise(vm));
    if (rejected) {
        mal_promise_reject(vm, mal_value_to_promise_object(roots[1]), roots[0]);
    } else {
        mal_promise_fulfill(vm, mal_value_to_promise_object(roots[1]), roots[0]);
    }
    mal_gc_unroot(&span);
    return roots[1];
}

static MalValue ws_resolved_promise(MalVm *vm) {
    return ws_settled_promise(vm, mal_value_new_undefined(), false);
}

static MalValue ws_rejected_promise(MalVm *vm, MalValue reason) {
    return ws_settled_promise(vm, reason, true);
}

static MalValue ws_rejected_type_error(MalVm *vm, const byte *message) {
    return ws_rejected_promise(vm, ws_take_type_error(vm, message));
}

static void ws_settle_promise(MalVm *vm, MalValue promise, bool rejected, MalValue value) {
    MalPromiseObject *object = mal_value_to_promise_object(promise);
    if (object->state != MAL_PROMISE_PENDING) return;
    if (rejected) mal_promise_reject(vm, object, value);
    else mal_promise_fulfill(vm, object, value);
}

static MalValue ws_callback_with_slots(
    MalVm *vm, MalNativeFunctionCallback callback, const MalValue *slots, i32 slot_count) {
    MalObject *fn_proto =
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    return mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
        &vm->heap, fn_proto, mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_EMPTY),
        callback, slots, slot_count));
}

static MalValue ws_callback(
    MalVm *vm, MalNativeFunctionCallback callback, MalValue slot) {
    return ws_callback_with_slots(vm, callback, &slot, 1);
}

static MalValue ws_slot(MalValue callee, i32 index) {
    return mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), index);
}

/*
 * Returns the reaction handler cached in `cache`, creating it on first use. Promise
 * reactions never expose their handlers to user code, so one closure bound to `owner`
 * serves every reaction attached on its behalf. The caller keeps `owner` rooted.
 */
static MalValue ws_owned_callback(MalVm *vm, MalReadableStreamObject *owner, MalValue *cache,
    MalNativeFunctionCallback callback) {
    if (mal_value_is_undefined(*cache)) {
        MalValue created = ws_callback(vm, callback, mal_value_from_readable_stream_object(owner));
        *cache = created;
        mal_gc_card(&owner->object.header, created);
    }
    return *cache;
}

static MalObject *ws_instance_prototype(
    MalVm *vm, MalValue new_target, MalIntrinsic fallback) {
    MalObject *prototype;
    if (!mal_vm_get_prototype_from_constructor(vm, new_target, fallback, &prototype)) {
        return nullptr;
    }
    return prototype;
}

static bool ws_get_method(
    MalVm *vm, MalValue object, const byte *name, MalValue *out) {
    if (!mal_vm_get_property(vm, object, mal_intrinsic_string_key(vm, name), out)) {
        return false;
    }
    if (!mal_value_is_undefined(*out) && !mal_value_is_callable(*out)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "WritableStream underlying sink method is not callable");
        return false;
    }
    return true;
}

static MalReadableStreamObject *ws_controller_for(MalReadableStreamObject *stream) {
    return mal_value_to_readable_stream_object(stream->as.writable_stream.controller);
}

static MalReadableStreamObject *ws_stream_for(MalReadableStreamObject *controller) {
    return mal_value_to_readable_stream_object(controller->as.writable_controller.stream);
}

static MalReadableStreamObject *ws_writer_for(MalReadableStreamObject *stream) {
    if (mal_value_is_undefined(stream->as.writable_stream.writer)) return nullptr;
    return mal_value_to_readable_stream_object(stream->as.writable_stream.writer);
}

static void ws_store(MalReadableStreamObject *owner, MalValue *field, MalValue value) {
    mal_gc_write_barrier(*field);
    *field = value;
    mal_gc_card(&owner->object.header, value);
}

static bool ws_close_queued_or_in_flight(MalReadableStreamObject *stream) {
    return ws_controller_for(stream)->as.writable_controller.close_requested;
}

static void ws_clear_ready_reaction(MalReadableStreamObject *writer) {
    ws_store(writer, &writer->as.writer.ready_on_fulfilled, mal_value_new_undefined());
    ws_store(writer, &writer->as.writer.ready_on_rejected, mal_value_new_undefined());
    ws_store(writer, &writer->as.writer.ready_context, mal_value_new_undefined());
}

/*
 * writer.[[readyPromise]], created when first read. Each write under backpressure
 * replaces a settled ready promise with a pending one that the write's completion
 * settles, and a pipe's writer is never read: its pump waits without a promise.
 */
static MalValue ws_ready(MalVm *vm, MalReadableStreamObject *writer) {
    if (!mal_value_is_undefined(writer->as.writer.ready_promise)) return writer->as.writer.ready_promise;
    MalValue promise = mal_value_from_promise_object(ws_new_promise(vm));
    ws_store(writer, &writer->as.writer.ready_promise, promise);
    if (!writer->as.writer.ready_pending) {
        mal_promise_fulfill(vm, mal_value_to_promise_object(promise), mal_value_new_undefined());
    } else if (!mal_value_is_undefined(writer->as.writer.ready_on_fulfilled)) {
        // The waiting reaction keeps the context it was registered in.
        MalValue context = writer->as.writer.ready_context;
        MalAsyncContextScope scope;
        mal_async_context_scope_enter(vm, &scope,
            mal_value_is_undefined(context) ? nullptr : (MalAsyncContext *) mal_value_to_heap(context));
        mal_promise_perform_then(vm, promise, writer->as.writer.ready_on_fulfilled,
            writer->as.writer.ready_on_rejected, mal_value_new_undefined(), mal_value_new_undefined());
        mal_async_context_scope_exit(vm, &scope);
        ws_clear_ready_reaction(writer);
    }
    return promise;
}

/* WritableStreamDefaultWriterEnsureReadyPromiseRejected and ...EnsureClosedPromiseRejected. */
static void ws_ensure_writer_promise_rejected(MalVm *vm,
    MalReadableStreamObject *writer, MalValue *slot, MalValue reason) {
    if (slot == &writer->as.writer.ready_promise) {
        // A waiting pump's reaction moves to the pending promise this rejects.
        if (writer->as.writer.ready_pending) ws_ready(vm, writer);
        writer->as.writer.ready_pending = false;
        if (mal_value_is_undefined(*slot)) ws_store(writer, slot, mal_value_from_promise_object(ws_new_promise(vm)));
    }
    MalPromiseObject *promise = mal_value_to_promise_object(*slot);
    if (promise->state != MAL_PROMISE_PENDING) {
        promise = ws_new_promise(vm);
        mal_gc_write_barrier(*slot);
        *slot = mal_value_from_promise_object(promise);
        mal_gc_card(&writer->object.header, *slot);
    }
    // Streams marks the writer's monitoring promises handled even without JS observers.
    mal_promise_mark_handled(vm, promise);
    mal_promise_reject(vm, promise, reason);
}

/* Sets writer.[[readyPromise]] to a new pending promise, unless it already is one. */
static void ws_set_ready_pending(MalReadableStreamObject *stream) {
    MalReadableStreamObject *writer = ws_writer_for(stream);
    if (writer == nullptr) return;
    MalValue ready = writer->as.writer.ready_promise;
    if (mal_value_is_undefined(ready) ? writer->as.writer.ready_pending
                                      : mal_value_to_promise_object(ready)->state == MAL_PROMISE_PENDING) {
        return;
    }
    ws_store(writer, &writer->as.writer.ready_promise, mal_value_new_undefined());
    writer->as.writer.ready_pending = true;
}

/* Resolves writer.[[readyPromise]] with undefined. */
static void ws_set_ready_fulfilled(MalVm *vm, MalReadableStreamObject *stream) {
    MalReadableStreamObject *writer = ws_writer_for(stream);
    if (writer == nullptr) return;
    MalValue ready = writer->as.writer.ready_promise;
    if (!mal_value_is_undefined(ready)) {
        if (mal_value_to_promise_object(ready)->state == MAL_PROMISE_PENDING) {
            mal_promise_fulfill(vm, mal_value_to_promise_object(ready), mal_value_new_undefined());
        }
        return;
    }
    writer->as.writer.ready_pending = false;
    if (mal_value_is_undefined(writer->as.writer.ready_on_fulfilled)) return;
    // The reaction job the fulfilled promise would have queued.
    MalValue context = writer->as.writer.ready_context;
    MalAsyncContextScope scope;
    mal_async_context_scope_enter(vm, &scope,
        mal_value_is_undefined(context) ? nullptr : (MalAsyncContext *) mal_value_to_heap(context));
    mal_vm_enqueue_reaction_job(vm, writer->as.writer.ready_on_fulfilled, false, mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined());
    mal_async_context_scope_exit(vm, &scope);
    ws_clear_ready_reaction(writer);
}

/* WritableStreamDefaultControllerGetBackpressure. */
static bool ws_get_backpressure(MalReadableStreamObject *controller) {
    return controller->as.writable_controller.high_water_mark -
        controller->as.writable_controller.queue_total_size <= 0;
}

/* WritableStreamUpdateBackpressure. */
static void ws_update_backpressure(MalVm *vm, MalReadableStreamObject *stream, bool backpressure) {
    if (backpressure != stream->as.writable_stream.backpressure) {
        if (backpressure) ws_set_ready_pending(stream);
        else ws_set_ready_fulfilled(vm, stream);
    }
    stream->as.writable_stream.backpressure = backpressure;
}

/*
 * WritableStreamDefaultControllerClearAlgorithms. The sink goes too: nothing calls it
 * once its algorithms are gone.
 */
static void ws_clear_algorithms(MalReadableStreamObject *controller) {
    ws_store(controller, &controller->as.writable_controller.underlying_sink, mal_value_new_undefined());
    ws_store(controller, &controller->as.writable_controller.write_method, mal_value_new_undefined());
    ws_store(controller, &controller->as.writable_controller.close_method, mal_value_new_undefined());
    ws_store(controller, &controller->as.writable_controller.abort_method, mal_value_new_undefined());
    ws_store(controller, &controller->as.writable_controller.size_algorithm, mal_value_new_undefined());
}

static void ws_free_request(MalReadableStreamObject *controller, MalWritableStreamWriteRequest *request) {
    mal_gc_write_barrier(request->chunk);
    mal_gc_write_barrier(request->promise);
    if (controller->as.writable_controller.spare_request == nullptr) {
        controller->as.writable_controller.spare_request = request;
    } else {
        free(request);
    }
}

static void ws_record_pipe_write(MalReadableStreamObject *controller,
    MalWritableStreamWriteRequest *pending, bool rejected, MalValue error) {
    controller->as.writable_controller.pipe_write = pending;
    controller->as.writable_controller.pipe_write_rejected = rejected;
    ws_store(controller, &controller->as.writable_controller.pipe_write_error, error);
}

/* Settles a write or close request, then recycles it. */
static void ws_settle_request(MalVm *vm, MalReadableStreamObject *controller,
    MalWritableStreamWriteRequest *request, bool rejected, MalValue reason) {
    if (request == controller->as.writable_controller.pipe_write) {
        ws_record_pipe_write(controller, nullptr, rejected,
            rejected ? reason : mal_value_new_undefined());
    }
    if (!mal_value_is_undefined(request->promise)) {
        ws_settle_promise(vm, request->promise, rejected, reason);
    }
    ws_free_request(controller, request);
}

static MalWritableStreamWriteRequest *ws_dequeue(MalReadableStreamObject *controller) {
    MalWritableStreamWriteRequest *request = controller->as.writable_controller.queue_head;
    controller->as.writable_controller.queue_head = request->next;
    if (request->next == nullptr) controller->as.writable_controller.queue_tail = nullptr;
    request->next = nullptr;
    return request;
}

/* WritableStreamRejectCloseAndClosedPromiseIfNeeded. */
static void ws_reject_close_and_closed_if_needed(MalVm *vm, MalReadableStreamObject *stream) {
    MalReadableStreamObject *controller = ws_controller_for(stream);
    MalValue error = stream->as.writable_stream.stored_error;
    MalRootSpan span;
    mal_gc_root(&span, &error, 1);
    // An errored stream's queue holds at most its close request.
    if (controller->as.writable_controller.close_requested
        && controller->as.writable_controller.queue_head != nullptr) {
        controller->as.writable_controller.close_requested = false;
        ws_settle_request(vm, controller, ws_dequeue(controller), true, error);
    }
    MalReadableStreamObject *writer = ws_writer_for(stream);
    if (writer != nullptr) {
        MalPromiseObject *closed = mal_value_to_promise_object(writer->as.writer.closed_promise);
        if (closed->state == MAL_PROMISE_PENDING) mal_promise_reject(vm, closed, error);
        mal_promise_mark_handled(vm, closed);
    }
    mal_gc_unroot(&span);
}

/* Slots: the stream, then the pending abort request's promise. */
static MalValue ws_abort_steps_fulfilled(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    ws_settle_promise(vm, ws_slot(callee, 1), false, mal_value_new_undefined());
    ws_reject_close_and_closed_if_needed(vm, mal_value_to_readable_stream_object(ws_slot(callee, 0)));
    return mal_value_new_undefined();
}

static MalValue ws_abort_steps_rejected(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    ws_settle_promise(vm, ws_slot(callee, 1), true, argc >= 1 ? args[0] : mal_value_new_undefined());
    ws_reject_close_and_closed_if_needed(vm, mal_value_to_readable_stream_object(ws_slot(callee, 0)));
    return mal_value_new_undefined();
}

/* The controller's [[AbortSteps]]: a promise for the sink's abort(reason). */
static MalValue ws_abort_steps(MalVm *vm, MalReadableStreamObject *controller, MalValue reason) {
    MalValue roots[4] = {
        mal_value_from_readable_stream_object(controller), reason,
        controller->as.writable_controller.abort_method,
        controller->as.writable_controller.underlying_sink,
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 4);
    MalValue result;
    if (mal_value_is_undefined(roots[2])) {
        result = ws_resolved_promise(vm);
    } else {
        MalCompletion call = mal_vm_call_value(vm, roots[2], roots[3], &roots[1], 1);
        if (call.kind == MAL_COMPLETION_THROW) {
            vm->completion = ws_normal();
            result = ws_rejected_promise(vm, call.value);
        } else if (!mal_promise_resolve_value(vm, call.value, &result)) {
            MalValue error = vm->completion.value;
            vm->completion = ws_normal();
            result = ws_rejected_promise(vm, error);
        }
    }
    ws_clear_algorithms(controller);
    mal_gc_unroot(&span);
    return result;
}

/* Takes stream.[[pendingAbortRequest]]'s promise off the stream; undefined when none is pending. */
static MalValue ws_take_pending_abort(MalReadableStreamObject *stream) {
    MalValue promise = stream->as.writable_stream.pending_abort_promise;
    if (mal_value_is_undefined(promise)) return promise;
    ws_store(stream, &stream->as.writable_stream.pending_abort_promise, mal_value_new_undefined());
    ws_store(stream, &stream->as.writable_stream.pending_abort_reason, mal_value_new_undefined());
    stream->as.writable_stream.pending_abort_was_erroring = false;
    return promise;
}

/* WritableStreamFinishErroring. */
static void ws_finish_erroring(MalVm *vm, MalReadableStreamObject *stream) {
    MalValue roots[5] = {
        mal_value_from_readable_stream_object(stream), stream->as.writable_stream.stored_error,
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 5);
    stream->as.writable_stream.state = MAL_READABLE_STREAM_ERRORED;
    MalReadableStreamObject *controller = ws_controller_for(stream);
    // [[ErrorSteps]] resets the queue, then each write request rejects. The close request
    // waits for WritableStreamRejectCloseAndClosedPromiseIfNeeded.
    MalWritableStreamWriteRequest *request = controller->as.writable_controller.queue_head;
    MalWritableStreamWriteRequest *close = nullptr;
    controller->as.writable_controller.queue_head = nullptr;
    controller->as.writable_controller.queue_tail = nullptr;
    controller->as.writable_controller.queue_total_size = 0;
    while (request != nullptr) {
        MalWritableStreamWriteRequest *next = request->next;
        if (request->close) {
            request->next = nullptr;
            close = request;
        } else {
            ws_settle_request(vm, controller, request, true, roots[1]);
        }
        request = next;
    }
    if (close != nullptr) {
        controller->as.writable_controller.queue_head = close;
        controller->as.writable_controller.queue_tail = close;
    }
    roots[2] = stream->as.writable_stream.pending_abort_promise;
    if (mal_value_is_undefined(roots[2])) {
        ws_reject_close_and_closed_if_needed(vm, stream);
        mal_gc_unroot(&span);
        return;
    }
    roots[3] = stream->as.writable_stream.pending_abort_reason;
    bool was_already_erroring = stream->as.writable_stream.pending_abort_was_erroring;
    ws_take_pending_abort(stream);
    if (was_already_erroring) {
        ws_settle_promise(vm, roots[2], true, roots[1]);
        ws_reject_close_and_closed_if_needed(vm, stream);
        mal_gc_unroot(&span);
        return;
    }
    roots[4] = ws_abort_steps(vm, controller, roots[3]);
    MalValue slots[2] = {roots[0], roots[2]};
    roots[1] = ws_callback_with_slots(vm, ws_abort_steps_fulfilled, slots, 2);
    roots[3] = ws_callback_with_slots(vm, ws_abort_steps_rejected, slots, 2);
    mal_promise_perform_then(vm, roots[4], roots[1], roots[3],
        mal_value_new_undefined(), mal_value_new_undefined());
    mal_gc_unroot(&span);
}

/* WritableStreamStartErroring. */
static void ws_start_erroring(MalVm *vm, MalReadableStreamObject *stream, MalValue reason) {
    MalValue roots[2] = {mal_value_from_readable_stream_object(stream), reason};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    MalReadableStreamObject *controller = ws_controller_for(stream);
    stream->as.writable_stream.state = MAL_WRITABLE_STREAM_ERRORING;
    ws_store(stream, &stream->as.writable_stream.stored_error, roots[1]);
    MalReadableStreamObject *writer = ws_writer_for(stream);
    if (writer != nullptr) {
        ws_ensure_writer_promise_rejected(vm, writer, &writer->as.writer.ready_promise, roots[1]);
    }
    if (!controller->as.writable_controller.in_flight && controller->as.writable_controller.started) {
        ws_finish_erroring(vm, stream);
    }
    mal_gc_unroot(&span);
}

/* WritableStreamDealWithRejection. */
static void ws_deal_with_rejection(MalVm *vm, MalReadableStreamObject *stream, MalValue error) {
    if (stream->as.writable_stream.state == MAL_READABLE_STREAM_READABLE) {
        ws_start_erroring(vm, stream, error);
    } else {
        ws_finish_erroring(vm, stream);
    }
}

/* WritableStreamDefaultControllerErrorIfNeeded. */
static void ws_controller_error_if_needed(MalVm *vm, MalReadableStreamObject *controller, MalValue error) {
    MalReadableStreamObject *stream = ws_stream_for(controller);
    if (stream->as.writable_stream.state != MAL_READABLE_STREAM_READABLE) return;
    ws_clear_algorithms(controller);
    ws_start_erroring(vm, stream, error);
}

/* WritableStreamFinishInFlightClose. */
static void ws_finish_in_flight_close(MalVm *vm, MalReadableStreamObject *controller,
    MalWritableStreamWriteRequest *request) {
    MalReadableStreamObject *stream = ws_stream_for(controller);
    ws_settle_request(vm, controller, request, false, mal_value_new_undefined());
    controller->as.writable_controller.close_requested = false;
    if (stream->as.writable_stream.state == MAL_WRITABLE_STREAM_ERRORING) {
        ws_store(stream, &stream->as.writable_stream.stored_error, mal_value_new_undefined());
        MalValue abort = ws_take_pending_abort(stream);
        if (!mal_value_is_undefined(abort)) {
            MalRootSpan span;
            mal_gc_root(&span, &abort, 1);
            ws_settle_promise(vm, abort, false, mal_value_new_undefined());
            mal_gc_unroot(&span);
        }
    }
    stream->as.writable_stream.state = MAL_READABLE_STREAM_CLOSED;
    MalReadableStreamObject *writer = ws_writer_for(stream);
    if (writer != nullptr) {
        ws_settle_promise(vm, writer->as.writer.closed_promise, false, mal_value_new_undefined());
    }
}

/* WritableStreamFinishInFlightCloseWithError. */
static void ws_finish_in_flight_close_with_error(MalVm *vm, MalReadableStreamObject *controller,
    MalWritableStreamWriteRequest *request, MalValue error) {
    MalReadableStreamObject *stream = ws_stream_for(controller);
    MalValue roots[2] = {error, mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    ws_settle_request(vm, controller, request, true, roots[0]);
    controller->as.writable_controller.close_requested = false;
    roots[1] = ws_take_pending_abort(stream);
    if (!mal_value_is_undefined(roots[1])) ws_settle_promise(vm, roots[1], true, roots[0]);
    ws_deal_with_rejection(vm, stream, roots[0]);
    mal_gc_unroot(&span);
}

/* The sink write's or close's fulfillment. */
static MalValue ws_operation_fulfilled(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    MalValue controller_value = ws_slot(callee, 0);
    if (!ws_is_kind(controller_value, MAL_WRITABLE_STREAM_DEFAULT_CONTROLLER)) {
        return mal_value_new_undefined();
    }
    MalReadableStreamObject *controller = mal_value_to_readable_stream_object(controller_value);
    if (!controller->as.writable_controller.in_flight) return mal_value_new_undefined();
    controller->as.writable_controller.in_flight = false;
    MalWritableStreamWriteRequest *request = ws_dequeue(controller);
    if (request->close) {
        ws_finish_in_flight_close(vm, controller, request);
        return mal_value_new_undefined();
    }
    MalReadableStreamObject *stream = ws_stream_for(controller);
    f64 size = request->size;
    ws_settle_request(vm, controller, request, false, mal_value_new_undefined());
    controller->as.writable_controller.queue_total_size -= size;
    if (controller->as.writable_controller.queue_total_size < 0) {
        controller->as.writable_controller.queue_total_size = 0;
    }
    if (!controller->as.writable_controller.close_requested
        && stream->as.writable_stream.state == MAL_READABLE_STREAM_READABLE) {
        ws_update_backpressure(vm, stream, ws_get_backpressure(controller));
    }
    ws_advance_queue(vm, controller);
    return mal_value_new_undefined();
}

/* The sink write's or close's rejection. */
static MalValue ws_operation_rejected(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    MalValue controller_value = ws_slot(callee, 0);
    if (!ws_is_kind(controller_value, MAL_WRITABLE_STREAM_DEFAULT_CONTROLLER)) {
        return mal_value_new_undefined();
    }
    MalReadableStreamObject *controller = mal_value_to_readable_stream_object(controller_value);
    if (!controller->as.writable_controller.in_flight) return mal_value_new_undefined();
    controller->as.writable_controller.in_flight = false;
    MalValue reason = argc >= 1 ? args[0] : mal_value_new_undefined();
    MalWritableStreamWriteRequest *request = ws_dequeue(controller);
    if (request->close) {
        ws_finish_in_flight_close_with_error(vm, controller, request, reason);
        return mal_value_new_undefined();
    }
    MalReadableStreamObject *stream = ws_stream_for(controller);
    if (stream->as.writable_stream.state == MAL_READABLE_STREAM_READABLE) ws_clear_algorithms(controller);
    // The chunk leaves the queue's total when FinishErroring resets it.
    ws_settle_request(vm, controller, request, true, reason);
    ws_deal_with_rejection(vm, stream, reason);
    return mal_value_new_undefined();
}

/*
 * WritableStreamDefaultControllerProcessWrite or ...ProcessClose for the queue's head,
 * which stays queued while in flight.
 */
static void ws_process_head(MalVm *vm, MalReadableStreamObject *controller) {
    MalWritableStreamWriteRequest *request = controller->as.writable_controller.queue_head;
    bool close = request->close;
    MalValue method = close
        ? controller->as.writable_controller.close_method
        : controller->as.writable_controller.write_method;
    MalValue roots[7] = {
        mal_value_from_readable_stream_object(controller),
        controller->as.writable_controller.underlying_sink,
        method, request->chunk, mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 7);
    controller->as.writable_controller.in_flight = true;
    bool threw = false;
    if (!mal_value_is_undefined(method)) {
        MalCompletion call;
        if (close) {
            call = mal_vm_call_value(vm, roots[2], roots[1], nullptr, 0);
        } else {
            MalValue call_args[2] = {roots[3], roots[0]};
            call = mal_vm_call_value(vm, roots[2], roots[1], call_args, 2);
        }
        threw = call.kind == MAL_COMPLETION_THROW;
        if (threw) vm->completion = ws_normal();
        roots[4] = call.value;
        if (!threw && !close && controller->as.writable_controller.sink_settles_writes
            && mal_value_is_undefined(roots[4])) {
            mal_gc_unroot(&span);
            return;
        }
    }
    if (close) ws_clear_algorithms(controller);
    roots[5] = ws_owned_callback(vm, controller,
        &controller->as.writable_controller.operation_fulfilled, ws_operation_fulfilled);
    roots[6] = ws_owned_callback(vm, controller,
        &controller->as.writable_controller.operation_rejected, ws_operation_rejected);
    if (!threw && !mal_value_is_object(roots[4])) {
        // PromiseResolve fulfills a primitive at once, and reacting to a fulfilled
        // promise only queues this job.
        mal_vm_enqueue_reaction_job(vm, roots[5], false, mal_value_new_undefined(),
            mal_value_new_undefined(), roots[4]);
        mal_gc_unroot(&span);
        return;
    }
    if (threw) {
        roots[4] = ws_rejected_promise(vm, roots[4]);
    } else if (!mal_promise_resolve_value(vm, roots[4], &roots[4])) {
        MalValue error = vm->completion.value;
        vm->completion = ws_normal();
        roots[4] = ws_rejected_promise(vm, error);
    }
    mal_promise_perform_then(vm, roots[4], roots[5], roots[6],
        mal_value_new_undefined(), mal_value_new_undefined());
    mal_gc_unroot(&span);
}

/* WritableStreamDefaultControllerAdvanceQueueIfNeeded. */
static void ws_advance_queue(MalVm *vm, MalReadableStreamObject *controller) {
    if (!controller->as.writable_controller.started || controller->as.writable_controller.in_flight) {
        return;
    }
    MalReadableStreamObject *stream = ws_stream_for(controller);
    MalReadableStreamState state = stream->as.writable_stream.state;
    if (state == MAL_WRITABLE_STREAM_ERRORING) {
        ws_finish_erroring(vm, stream);
        return;
    }
    if (state != MAL_READABLE_STREAM_READABLE || controller->as.writable_controller.queue_head == nullptr) {
        return;
    }
    ws_process_head(vm, controller);
}

static MalValue ws_start_fulfilled(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    MalValue value = ws_slot(callee, 0);
    if (ws_is_kind(value, MAL_WRITABLE_STREAM_DEFAULT_CONTROLLER)) {
        MalReadableStreamObject *controller = mal_value_to_readable_stream_object(value);
        controller->as.writable_controller.started = true;
        ws_advance_queue(vm, controller);
    }
    return mal_value_new_undefined();
}

static MalValue ws_start_rejected(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    MalValue value = ws_slot(callee, 0);
    if (ws_is_kind(value, MAL_WRITABLE_STREAM_DEFAULT_CONTROLLER)) {
        MalReadableStreamObject *controller = mal_value_to_readable_stream_object(value);
        controller->as.writable_controller.started = true;
        ws_deal_with_rejection(vm, ws_stream_for(controller), argc >= 1 ? args[0] : mal_value_new_undefined());
    }
    return mal_value_new_undefined();
}

static MalValue ws_constructor(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue new_target, MalValue callee) {
    (void) self;
    (void) callee;
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Constructor WritableStream requires 'new'");
        return mal_value_new_undefined();
    }
    MalValue roots[13] = {
        argc >= 1 ? args[0] : mal_value_new_undefined(),
        argc >= 2 ? args[1] : mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 13);
    if (!mal_value_is_nil(roots[1]) && !mal_value_is_object(roots[1])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "WritableStream strategy must be an object");
        goto fail;
    }
    f64 high_water_mark = 1;
    if (mal_value_is_object(roots[1])) {
        if (!mal_vm_get_property(vm, roots[1],
                mal_intrinsic_string_key(vm, (const byte *) "size"), &roots[6])) {
            goto fail;
        }
        if (!mal_value_is_undefined(roots[6]) && !mal_value_is_callable(roots[6])) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "WritableStream strategy size must be callable");
            goto fail;
        }
        MalValue hwm;
        if (!mal_vm_get_property(vm, roots[1],
                mal_intrinsic_string_key(vm, (const byte *) "highWaterMark"), &hwm)) {
            goto fail;
        }
        if (!mal_value_is_undefined(hwm)) {
            if (!mal_vm_to_number(vm, hwm, &high_water_mark)) goto fail;
            if (isnan(high_water_mark) || high_water_mark < 0) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                    "WritableStream highWaterMark must be non-negative");
                goto fail;
            }
        }
    }
    if (!mal_value_is_nil(roots[0]) && !mal_value_is_object(roots[0])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "WritableStream underlyingSink must be an object");
        goto fail;
    }
    roots[2] = mal_value_is_nil(roots[0]) ? mal_value_new_undefined() : roots[0];
    if (mal_value_is_object(roots[2])) {
        MalValue type;
        if (!mal_vm_get_property(vm, roots[2],
                mal_intrinsic_string_key(vm, (const byte *) "type"), &type)) goto fail;
        if (!mal_value_is_undefined(type)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                "WritableStream sink types are not supported");
            goto fail;
        }
        if (!ws_get_method(vm, roots[2], (const byte *) "start", &roots[3]) ||
            !ws_get_method(vm, roots[2], (const byte *) "write", &roots[4]) ||
            !ws_get_method(vm, roots[2], (const byte *) "close", &roots[5]) ||
            !ws_get_method(vm, roots[2], (const byte *) "abort", &roots[7])) {
            goto fail;
        }
    }
    MalObject *stream_proto = ws_instance_prototype(
        vm, new_target, MAL_INTRINSIC_WRITABLE_STREAM_PROTOTYPE);
    if (stream_proto == nullptr) goto fail;
    MalReadableStreamObject *stream = ws_new(vm, MAL_WRITABLE_STREAM, stream_proto);
    roots[8] = mal_value_from_readable_stream_object(stream);
    stream->as.writable_stream.state = MAL_READABLE_STREAM_READABLE;
    stream->as.writable_stream.controller = mal_value_new_undefined();
    stream->as.writable_stream.writer = mal_value_new_undefined();
    stream->as.writable_stream.stored_error = mal_value_new_undefined();
    stream->as.writable_stream.pending_abort_promise = mal_value_new_undefined();
    stream->as.writable_stream.pending_abort_reason = mal_value_new_undefined();
    stream->as.writable_stream.pending_abort_was_erroring = false;
    MalReadableStreamObject *controller = ws_new(vm,
        MAL_WRITABLE_STREAM_DEFAULT_CONTROLLER,
        mal_value_to_object(vm->intrinsics[
            MAL_INTRINSIC_WRITABLE_STREAM_DEFAULT_CONTROLLER_PROTOTYPE]));
    roots[9] = mal_value_from_readable_stream_object(controller);
    controller->as.writable_controller.stream = roots[8];
    controller->as.writable_controller.underlying_sink = roots[2];
    controller->as.writable_controller.write_method = roots[4];
    controller->as.writable_controller.close_method = roots[5];
    controller->as.writable_controller.abort_method = roots[7];
    controller->as.writable_controller.size_algorithm = roots[6];
    controller->as.writable_controller.operation_fulfilled = mal_value_new_undefined();
    controller->as.writable_controller.operation_rejected = mal_value_new_undefined();
    controller->as.writable_controller.signal = mal_value_new_undefined();
    controller->as.writable_controller.abort_reason = mal_value_new_undefined();
    controller->as.writable_controller.queue_head = nullptr;
    controller->as.writable_controller.queue_tail = nullptr;
    controller->as.writable_controller.spare_request = nullptr;
    controller->as.writable_controller.pipe_write = nullptr;
    controller->as.writable_controller.pipe_write_error = mal_value_new_undefined();
    controller->as.writable_controller.queue_total_size = 0;
    controller->as.writable_controller.high_water_mark = high_water_mark;
    controller->as.writable_controller.started = false;
    controller->as.writable_controller.in_flight = false;
    controller->as.writable_controller.close_requested = false;
    controller->as.writable_controller.aborted = false;
    controller->as.writable_controller.pipe_write_rejected = false;
    controller->as.writable_controller.sink_settles_writes = false;
    stream->as.writable_stream.controller = roots[9];
    mal_gc_card(&stream->object.header, roots[9]);
    // WritableStreamUpdateBackpressure without a writer only records the value.
    stream->as.writable_stream.backpressure = ws_get_backpressure(controller);
    if (!mal_value_is_undefined(roots[3])) {
        MalCompletion call = mal_vm_call_value(vm, roots[3], roots[2], &roots[9], 1);
        if (call.kind == MAL_COMPLETION_THROW) goto fail;
        roots[11] = call.value;
    }
    // WebIDL's "a promise resolved with" adopts a promise start result through a
    // resolve function instead of reusing it. The thenable job's ticks are observable:
    // a transform stream's readable.cancel() reaction must run before the writable
    // starts and finishes erroring.
    roots[10] = mal_value_from_promise_object(ws_new_promise(vm));
    mal_promise_settle_direct(
        vm, roots[10], vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR], false, roots[11]);
    roots[11] = ws_callback(vm, ws_start_fulfilled, roots[9]);
    roots[12] = ws_callback(vm, ws_start_rejected, roots[9]);
    mal_promise_perform_then(vm, roots[10], roots[11], roots[12],
        mal_value_new_undefined(), mal_value_new_undefined());
    MalValue result = roots[8];
    mal_gc_unroot(&span);
    return result;
fail:
    mal_gc_unroot(&span);
    return mal_value_new_undefined();
}

static MalValue ws_get_locked(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalReadableStreamObject *stream = ws_require(vm, self, MAL_WRITABLE_STREAM,
        "WritableStream.locked called on incompatible receiver");
    if (stream == nullptr) return mal_value_new_undefined();
    return mal_value_new_boolean(!mal_value_is_undefined(stream->as.writable_stream.writer));
}

/* AcquireWritableStreamDefaultWriter with SetUpWritableStreamDefaultWriter. */
static MalReadableStreamObject *ws_acquire_writer(
    MalVm *vm, MalReadableStreamObject *stream, MalObject *prototype) {
    if (!mal_value_is_undefined(stream->as.writable_stream.writer)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "WritableStream is already locked");
        return nullptr;
    }
    MalValue roots[3] = {
        mal_value_from_readable_stream_object(stream),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 3);
    MalReadableStreamObject *writer =
        ws_new(vm, MAL_WRITABLE_STREAM_DEFAULT_WRITER, prototype);
    roots[1] = mal_value_from_readable_stream_object(writer);
    roots[2] = mal_value_from_promise_object(ws_new_promise(vm));
    writer->as.writer.stream = roots[0];
    writer->as.writer.closed_promise = roots[2];
    writer->as.writer.ready_promise = mal_value_new_undefined();
    writer->as.writer.ready_on_fulfilled = mal_value_new_undefined();
    writer->as.writer.ready_on_rejected = mal_value_new_undefined();
    writer->as.writer.ready_context = mal_value_new_undefined();
    writer->as.writer.ready_pending = false;
    MalValue reason = stream->as.writable_stream.stored_error;
    switch (stream->as.writable_stream.state) {
    case MAL_READABLE_STREAM_READABLE:
        writer->as.writer.ready_pending =
            !ws_close_queued_or_in_flight(stream) && stream->as.writable_stream.backpressure;
        break;
    case MAL_WRITABLE_STREAM_ERRORING:
        ws_ensure_writer_promise_rejected(vm, writer, &writer->as.writer.ready_promise, reason);
        break;
    case MAL_READABLE_STREAM_CLOSED:
        mal_promise_fulfill(vm, mal_value_to_promise_object(roots[2]), mal_value_new_undefined());
        break;
    case MAL_READABLE_STREAM_ERRORED:
        ws_ensure_writer_promise_rejected(vm, writer, &writer->as.writer.ready_promise, reason);
        ws_ensure_writer_promise_rejected(vm, writer, &writer->as.writer.closed_promise, reason);
        break;
    }
    stream->as.writable_stream.writer = roots[1];
    mal_gc_card(&stream->object.header, roots[1]);
    mal_gc_unroot(&span);
    return writer;
}

static MalValue ws_writer_constructor(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) self;
    (void) callee;
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Constructor WritableStreamDefaultWriter requires 'new'");
        return mal_value_new_undefined();
    }
    MalValue stream_value = argc >= 1 ? args[0] : mal_value_new_undefined();
    MalReadableStreamObject *stream = ws_require(vm, stream_value, MAL_WRITABLE_STREAM,
        "WritableStreamDefaultWriter requires a WritableStream");
    if (stream == nullptr) return mal_value_new_undefined();
    MalObject *prototype = ws_instance_prototype(vm, new_target,
        MAL_INTRINSIC_WRITABLE_STREAM_DEFAULT_WRITER_PROTOTYPE);
    if (prototype == nullptr) return mal_value_new_undefined();
    MalReadableStreamObject *writer = ws_acquire_writer(vm, stream, prototype);
    return writer == nullptr ? mal_value_new_undefined()
                             : mal_value_from_readable_stream_object(writer);
}

static MalValue ws_get_writer(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalReadableStreamObject *stream = ws_require(vm, self, MAL_WRITABLE_STREAM,
        "WritableStream.getWriter called on incompatible receiver");
    if (stream == nullptr) return mal_value_new_undefined();
    MalReadableStreamObject *writer = ws_acquire_writer(vm, stream,
        mal_value_to_object(vm->intrinsics[
            MAL_INTRINSIC_WRITABLE_STREAM_DEFAULT_WRITER_PROTOTYPE]));
    return writer == nullptr ? mal_value_new_undefined()
                             : mal_value_from_readable_stream_object(writer);
}

static MalReadableStreamObject *ws_require_writer(MalVm *vm, MalValue self) {
    return ws_require(vm, self, MAL_WRITABLE_STREAM_DEFAULT_WRITER,
        "WritableStreamDefaultWriter method called on incompatible receiver");
}

static MalValue ws_writer_get_closed(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalReadableStreamObject *writer = ws_require_writer(vm, self);
    return writer == nullptr ? mal_value_new_undefined() : writer->as.writer.closed_promise;
}

static MalValue ws_writer_get_ready(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalReadableStreamObject *writer = ws_require_writer(vm, self);
    return writer == nullptr ? mal_value_new_undefined() : ws_ready(vm, writer);
}

static MalValue ws_writer_get_desired_size(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalReadableStreamObject *writer = ws_require_writer(vm, self);
    if (writer == nullptr) return mal_value_new_undefined();
    if (mal_value_is_undefined(writer->as.writer.stream)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "WritableStreamDefaultWriter has been released");
        return mal_value_new_undefined();
    }
    MalReadableStreamObject *stream =
        mal_value_to_readable_stream_object(writer->as.writer.stream);
    switch (stream->as.writable_stream.state) {
    case MAL_READABLE_STREAM_ERRORED:
    case MAL_WRITABLE_STREAM_ERRORING:
        return mal_value_new_null();
    case MAL_READABLE_STREAM_CLOSED:
        return mal_value_from_i32(0);
    case MAL_READABLE_STREAM_READABLE:
        break;
    }
    MalReadableStreamObject *controller = ws_controller_for(stream);
    return mal_value_from_f64_convert_nan(
        controller->as.writable_controller.high_water_mark -
        controller->as.writable_controller.queue_total_size);
}

/*
 * A write rejected before it queues. A pipe's write keeps the error for its shutdown
 * instead of returning a promise.
 */
static MalValue ws_write_rejected(MalVm *vm, MalReadableStreamObject *controller,
    bool pipe, MalValue reason) {
    if (!pipe) return ws_rejected_promise(vm, reason);
    ws_record_pipe_write(controller, nullptr, true, reason);
    return mal_value_new_undefined();
}

static MalWritableStreamWriteRequest *ws_enqueue_request(MalReadableStreamObject *controller,
    MalValue chunk, MalValue promise, f64 size, bool close) {
    MalWritableStreamWriteRequest *request = controller->as.writable_controller.spare_request;
    if (request == nullptr) {
        request = malloc(sizeof *request);
        if (request == nullptr) abort();
    } else {
        controller->as.writable_controller.spare_request = nullptr;
    }
    *request = (MalWritableStreamWriteRequest) {0};
    request->chunk = chunk;
    request->promise = promise;
    request->size = size;
    request->close = close;
    if (controller->as.writable_controller.queue_tail == nullptr) {
        controller->as.writable_controller.queue_head = request;
    } else {
        controller->as.writable_controller.queue_tail->next = request;
    }
    controller->as.writable_controller.queue_tail = request;
    mal_gc_card(&controller->object.header, chunk);
    mal_gc_card(&controller->object.header, promise);
    return request;
}

/*
 * WritableStreamDefaultWriterWrite. Returns the request's promise, or undefined for a
 * pipe's write, which has none.
 */
static MalValue ws_write(MalVm *vm, MalReadableStreamObject *writer, MalValue chunk, bool pipe) {
    MalReadableStreamObject *stream = mal_value_to_readable_stream_object(writer->as.writer.stream);
    MalReadableStreamObject *controller = ws_controller_for(stream);
    MalValue roots[5] = {
        mal_value_from_readable_stream_object(stream), chunk,
        mal_value_new_undefined(), mal_value_from_readable_stream_object(controller),
        mal_value_from_readable_stream_object(writer),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 5);
    // WritableStreamDefaultControllerGetChunkSize; the size's validity is checked at enqueue.
    f64 chunk_size = 1;
    if (!mal_value_is_undefined(controller->as.writable_controller.size_algorithm)) {
        MalCompletion call = mal_vm_call_value(vm,
            controller->as.writable_controller.size_algorithm,
            mal_value_new_undefined(), &roots[1], 1);
        bool threw = call.kind == MAL_COMPLETION_THROW;
        if (threw) {
            vm->completion = ws_normal();
            roots[2] = call.value;
        } else if (!mal_vm_to_number(vm, call.value, &chunk_size)) {
            threw = true;
            roots[2] = vm->completion.value;
            vm->completion = ws_normal();
        }
        if (threw) {
            ws_controller_error_if_needed(vm, controller, roots[2]);
            chunk_size = 1;
        }
    }
    MalValue result;
    MalReadableStreamState state = stream->as.writable_stream.state;
    if (writer->as.writer.stream != roots[0]) {
        result = ws_write_rejected(vm, controller, pipe,
            ws_take_type_error(vm, "WritableStreamDefaultWriter was released during size calculation"));
    } else if (state == MAL_READABLE_STREAM_ERRORED) {
        result = ws_write_rejected(vm, controller, pipe, stream->as.writable_stream.stored_error);
    } else if (controller->as.writable_controller.close_requested || state == MAL_READABLE_STREAM_CLOSED) {
        result = ws_write_rejected(vm, controller, pipe,
            ws_take_type_error(vm, "WritableStream is closing or closed"));
    } else if (state == MAL_WRITABLE_STREAM_ERRORING) {
        result = ws_write_rejected(vm, controller, pipe, stream->as.writable_stream.stored_error);
    } else {
        // WritableStreamAddWriteRequest, then WritableStreamDefaultControllerWrite.
        if (!pipe) roots[2] = mal_value_from_promise_object(ws_new_promise(vm));
        bool valid = !isnan(chunk_size) && chunk_size >= 0 && chunk_size != INFINITY;
        MalWritableStreamWriteRequest *request =
            ws_enqueue_request(controller, roots[1], roots[2], valid ? chunk_size : 0, false);
        if (!valid) {
            // EnqueueValueWithSize threw: the request stays queued until FinishErroring
            // rejects it with the error.
            if (pipe) ws_record_pipe_write(controller, request, false, mal_value_new_undefined());
            ws_controller_error_if_needed(vm, controller,
                ws_take_range_error(vm, "WritableStream chunk size must be finite and non-negative"));
        } else {
            controller->as.writable_controller.queue_total_size += chunk_size;
            if (!controller->as.writable_controller.close_requested
                && stream->as.writable_stream.state == MAL_READABLE_STREAM_READABLE) {
                ws_update_backpressure(vm, stream, ws_get_backpressure(controller));
            }
            ws_advance_queue(vm, controller);
            // A pipe that the sink's write() shuts down still waits on its previous write,
            // as it would before this write returned its promise. The request is still
            // queued: the sink only runs it in flight, and nothing settles a write in
            // flight until the operation's reaction job.
            if (pipe) ws_record_pipe_write(controller, request, false, mal_value_new_undefined());
        }
        result = roots[2];
    }
    mal_gc_unroot(&span);
    return result;
}

static MalValue ws_writer_write(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    MalReadableStreamObject *writer = ws_require_writer(vm, self);
    if (writer == nullptr) return mal_value_new_undefined();
    if (mal_value_is_undefined(writer->as.writer.stream)) {
        return ws_rejected_type_error(vm, "WritableStreamDefaultWriter has been released");
    }
    return ws_write(vm, writer, argc >= 1 ? args[0] : mal_value_new_undefined(), false);
}

/* WritableStreamClose. */
static MalValue ws_close(MalVm *vm, MalReadableStreamObject *stream) {
    MalReadableStreamState state = stream->as.writable_stream.state;
    if (state == MAL_READABLE_STREAM_CLOSED || state == MAL_READABLE_STREAM_ERRORED) {
        return ws_rejected_type_error(vm, "WritableStream is closing or closed");
    }
    MalReadableStreamObject *controller = ws_controller_for(stream);
    MalValue roots[2] = {
        mal_value_from_readable_stream_object(stream),
        mal_value_from_promise_object(ws_new_promise(vm)),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    // The close request enqueues as WritableStreamDefaultControllerClose's close sentinel.
    ws_enqueue_request(controller, mal_value_new_undefined(), roots[1], 0, true);
    controller->as.writable_controller.close_requested = true;
    if (stream->as.writable_stream.backpressure && state == MAL_READABLE_STREAM_READABLE) {
        ws_set_ready_fulfilled(vm, stream);
    }
    ws_advance_queue(vm, controller);
    mal_gc_unroot(&span);
    return roots[1];
}

static MalValue ws_writer_close(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalReadableStreamObject *writer = ws_require_writer(vm, self);
    if (writer == nullptr) return mal_value_new_undefined();
    if (mal_value_is_undefined(writer->as.writer.stream)) {
        return ws_rejected_type_error(vm, "WritableStreamDefaultWriter has been released");
    }
    MalReadableStreamObject *stream = mal_value_to_readable_stream_object(writer->as.writer.stream);
    if (ws_close_queued_or_in_flight(stream)) {
        return ws_rejected_type_error(vm, "WritableStream is closing or closed");
    }
    return ws_close(vm, stream);
}

/*
 * "Signal abort" on the controller's [[abortController]]. Before anything reads the
 * signal no listener can observe it, so the abort only records its reason.
 */
static void ws_signal_abort(MalVm *vm, MalReadableStreamObject *controller, MalValue reason) {
    MalValue signal = controller->as.writable_controller.signal;
    if (!mal_value_is_undefined(signal)) {
        MalValue roots[2] = {signal, mal_value_from_readable_stream_object(controller)};
        MalRootSpan span;
        mal_gc_root(&span, roots, 2);
        mal_abort_signal_abort(vm, roots[0], reason);
        mal_gc_unroot(&span);
        return;
    }
    if (controller->as.writable_controller.aborted) return;
    controller->as.writable_controller.aborted = true;
    ws_store(controller, &controller->as.writable_controller.abort_reason, reason);
}

/* WritableStreamAbort. */
static MalValue ws_abort(MalVm *vm, MalReadableStreamObject *stream, MalValue reason) {
    MalReadableStreamState state = stream->as.writable_stream.state;
    if (state == MAL_READABLE_STREAM_CLOSED || state == MAL_READABLE_STREAM_ERRORED) {
        return ws_resolved_promise(vm);
    }
    MalValue roots[3] = {
        mal_value_from_readable_stream_object(stream), reason, mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 3);
    ws_signal_abort(vm, ws_controller_for(stream), roots[1]);
    // Signaling abort runs the page's listeners, which can change the state.
    state = stream->as.writable_stream.state;
    if (state == MAL_READABLE_STREAM_CLOSED || state == MAL_READABLE_STREAM_ERRORED) {
        roots[2] = ws_resolved_promise(vm);
    } else if (!mal_value_is_undefined(stream->as.writable_stream.pending_abort_promise)) {
        roots[2] = stream->as.writable_stream.pending_abort_promise;
    } else {
        bool was_already_erroring = state == MAL_WRITABLE_STREAM_ERRORING;
        if (was_already_erroring) roots[1] = mal_value_new_undefined();
        roots[2] = mal_value_from_promise_object(ws_new_promise(vm));
        ws_store(stream, &stream->as.writable_stream.pending_abort_promise, roots[2]);
        ws_store(stream, &stream->as.writable_stream.pending_abort_reason, roots[1]);
        stream->as.writable_stream.pending_abort_was_erroring = was_already_erroring;
        if (!was_already_erroring) ws_start_erroring(vm, stream, roots[1]);
    }
    MalValue result = roots[2];
    mal_gc_unroot(&span);
    return result;
}

static MalValue ws_writer_abort(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    MalReadableStreamObject *writer = ws_require_writer(vm, self);
    if (writer == nullptr) return mal_value_new_undefined();
    if (mal_value_is_undefined(writer->as.writer.stream)) {
        return ws_rejected_type_error(vm, "WritableStreamDefaultWriter has been released");
    }
    return ws_abort(vm, mal_value_to_readable_stream_object(writer->as.writer.stream),
        argc >= 1 ? args[0] : mal_value_new_undefined());
}

static MalValue ws_writer_release(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalReadableStreamObject *writer = ws_require_writer(vm, self);
    if (writer == nullptr) return mal_value_new_undefined();
    if (mal_value_is_undefined(writer->as.writer.stream)) return mal_value_new_undefined();
    MalValue roots[2] = {self,
        ws_take_type_error(vm, "WritableStreamDefaultWriter lock released")};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    MalReadableStreamObject *stream =
        mal_value_to_readable_stream_object(writer->as.writer.stream);
    ws_ensure_writer_promise_rejected(vm, writer, &writer->as.writer.ready_promise, roots[1]);
    ws_ensure_writer_promise_rejected(vm, writer, &writer->as.writer.closed_promise, roots[1]);
    mal_gc_write_barrier(stream->as.writable_stream.writer);
    stream->as.writable_stream.writer = mal_value_new_undefined();
    mal_gc_write_barrier(writer->as.writer.stream);
    writer->as.writer.stream = mal_value_new_undefined();
    mal_gc_unroot(&span);
    return mal_value_new_undefined();
}

bool mal_writable_stream_is_stream(MalValue value) {
    return ws_is_kind(value, MAL_WRITABLE_STREAM);
}

bool mal_writable_stream_is_locked(MalValue value) {
    return ws_is_kind(value, MAL_WRITABLE_STREAM) &&
        !mal_value_is_undefined(
            mal_value_to_readable_stream_object(value)->as.writable_stream.writer);
}

MalValue mal_writable_stream_acquire_default_writer(MalVm *vm, MalValue value) {
    MalReadableStreamObject *stream = ws_require(vm, value, MAL_WRITABLE_STREAM,
        "Expected a WritableStream");
    if (stream == nullptr) return mal_value_new_undefined();
    MalReadableStreamObject *writer = ws_acquire_writer(vm, stream,
        mal_value_to_object(vm->intrinsics[
            MAL_INTRINSIC_WRITABLE_STREAM_DEFAULT_WRITER_PROTOTYPE]));
    return writer == nullptr ? mal_value_new_undefined()
                             : mal_value_from_readable_stream_object(writer);
}

void mal_writable_stream_default_writer_react_to_ready(
    MalVm *vm, MalValue value, MalValue on_fulfilled, MalValue on_rejected) {
    MalReadableStreamObject *writer = mal_value_to_readable_stream_object(value);
    if (mal_value_is_undefined(writer->as.writer.ready_promise) && writer->as.writer.ready_pending
        && mal_value_is_undefined(writer->as.writer.ready_on_fulfilled)) {
        // Registered like a promise reaction, with the current async context.
        MalValue context = mal_async_internal_value((MalHeapHeader *) mal_async_context_capture(vm));
        ws_store(writer, &writer->as.writer.ready_on_fulfilled, on_fulfilled);
        ws_store(writer, &writer->as.writer.ready_on_rejected, on_rejected);
        ws_store(writer, &writer->as.writer.ready_context, context);
        return;
    }
    if (mal_value_is_undefined(writer->as.writer.ready_promise) && !writer->as.writer.ready_pending) {
        // The reaction job a fulfilled promise queues at once.
        mal_vm_enqueue_reaction_job(vm, mal_value_is_callable(on_fulfilled) ? on_fulfilled : mal_value_new_undefined(),
            false, mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined());
        return;
    }
    MalValue roots[3] = {value, on_fulfilled, on_rejected};
    MalRootSpan span;
    mal_gc_root(&span, roots, 3);
    MalValue ready = ws_ready(vm, writer);
    mal_promise_perform_then(vm, ready, roots[1], roots[2], mal_value_new_undefined(), mal_value_new_undefined());
    mal_gc_unroot(&span);
}

MalValue mal_writable_stream_default_writer_closed(MalValue value) {
    return mal_value_to_readable_stream_object(value)->as.writer.closed_promise;
}

bool mal_writable_stream_default_writer_is_writable(MalValue value) {
    MalReadableStreamObject *writer = mal_value_to_readable_stream_object(value);
    if (mal_value_is_undefined(writer->as.writer.stream)) return false;
    MalReadableStreamObject *stream =
        mal_value_to_readable_stream_object(writer->as.writer.stream);
    return stream->as.writable_stream.state == MAL_READABLE_STREAM_READABLE &&
        !ws_close_queued_or_in_flight(stream);
}

bool mal_writable_stream_close_queued_or_in_flight(MalValue value) {
    return ws_close_queued_or_in_flight(mal_value_to_readable_stream_object(value));
}

MalValue mal_writable_stream_default_writer_write(
    MalVm *vm, MalValue value, MalValue chunk) {
    return ws_writer_write(vm, value, &chunk, 1,
        mal_value_new_undefined(), mal_value_new_undefined());
}

void mal_writable_stream_default_writer_pipe_write(MalVm *vm, MalValue value, MalValue chunk) {
    (void) ws_write(vm, mal_value_to_readable_stream_object(value), chunk, true);
}

MalValue mal_writable_stream_default_writer_pipe_write_promise(MalVm *vm, MalValue value) {
    MalReadableStreamObject *writer = mal_value_to_readable_stream_object(value);
    MalReadableStreamObject *controller =
        ws_controller_for(mal_value_to_readable_stream_object(writer->as.writer.stream));
    MalWritableStreamWriteRequest *pending = controller->as.writable_controller.pipe_write;
    if (pending == nullptr) {
        return ws_settled_promise(vm, controller->as.writable_controller.pipe_write_error,
            controller->as.writable_controller.pipe_write_rejected);
    }
    if (mal_value_is_undefined(pending->promise)) {
        pending->promise = mal_value_from_promise_object(ws_new_promise(vm));
        mal_gc_card(&controller->object.header, pending->promise);
    }
    return pending->promise;
}

/* WritableStreamDefaultWriterCloseWithErrorPropagation. */
MalValue mal_writable_stream_default_writer_close_with_error_propagation(MalVm *vm, MalValue value) {
    MalReadableStreamObject *writer = mal_value_to_readable_stream_object(value);
    MalReadableStreamObject *stream = mal_value_to_readable_stream_object(writer->as.writer.stream);
    MalReadableStreamState state = stream->as.writable_stream.state;
    if (ws_close_queued_or_in_flight(stream) || state == MAL_READABLE_STREAM_CLOSED) {
        return ws_resolved_promise(vm);
    }
    if (state == MAL_READABLE_STREAM_ERRORED) {
        return ws_rejected_promise(vm, stream->as.writable_stream.stored_error);
    }
    return ws_close(vm, stream);
}

MalValue mal_writable_stream_default_writer_abort(
    MalVm *vm, MalValue value, MalValue reason) {
    return ws_writer_abort(vm, value, &reason, 1,
        mal_value_new_undefined(), mal_value_new_undefined());
}

void mal_writable_stream_default_writer_release(MalVm *vm, MalValue value) {
    (void) ws_writer_release(vm, value, nullptr, 0,
        mal_value_new_undefined(), mal_value_new_undefined());
}

static MalValue ws_stream_abort(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    MalReadableStreamObject *stream = ws_require(vm, self, MAL_WRITABLE_STREAM,
        "WritableStream.abort called on incompatible receiver");
    if (stream == nullptr) return mal_value_new_undefined();
    if (!mal_value_is_undefined(stream->as.writable_stream.writer)) {
        return ws_rejected_type_error(vm, "Cannot abort a locked WritableStream");
    }
    return ws_abort(vm, stream, argc >= 1 ? args[0] : mal_value_new_undefined());
}

static MalValue ws_stream_close(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalReadableStreamObject *stream = ws_require(vm, self, MAL_WRITABLE_STREAM,
        "WritableStream.close called on incompatible receiver");
    if (stream == nullptr) return mal_value_new_undefined();
    if (!mal_value_is_undefined(stream->as.writable_stream.writer)) {
        return ws_rejected_type_error(vm, "Cannot close a locked WritableStream");
    }
    if (ws_close_queued_or_in_flight(stream)) {
        return ws_rejected_type_error(vm, "WritableStream is closing or closed");
    }
    return ws_close(vm, stream);
}

static MalValue ws_controller_constructor(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "Illegal WritableStreamDefaultController constructor");
    return mal_value_new_undefined();
}

static MalValue ws_controller_error(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    MalReadableStreamObject *controller = ws_require(vm, self,
        MAL_WRITABLE_STREAM_DEFAULT_CONTROLLER,
        "WritableStreamDefaultController.error called on incompatible receiver");
    if (controller == nullptr) return mal_value_new_undefined();
    ws_controller_error_if_needed(vm, controller, argc >= 1 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue ws_controller_get_signal(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalReadableStreamObject *controller = ws_require(vm, self, MAL_WRITABLE_STREAM_DEFAULT_CONTROLLER,
        "WritableStreamDefaultController.signal called on incompatible receiver");
    if (controller == nullptr) return mal_value_new_undefined();
    if (mal_value_is_undefined(controller->as.writable_controller.signal)) {
        MalValue signal = mal_abort_signal_create(vm);
        ws_store(controller, &controller->as.writable_controller.signal, signal);
        if (controller->as.writable_controller.aborted) {
            mal_abort_signal_abort(vm, signal, controller->as.writable_controller.abort_reason);
            ws_store(controller, &controller->as.writable_controller.abort_reason, mal_value_new_undefined());
        }
    }
    return controller->as.writable_controller.signal;
}

static void ws_define_getter(MalVm *vm, MalObject *prototype, const byte *name,
    const byte *display_name, MalNativeFunctionCallback callback) {
    MalObject *fn_proto =
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalPropertyDesc desc = {
        .flags = MAL_PROPERTY_ACCESSOR | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE,
        .value = mal_value_new_undefined(),
        .getter = mal_value_from_native_function_object(mal_native_function_object_new(
            &vm->heap, fn_proto, mal_intrinsic_ascii(vm, display_name), callback)),
        .setter = mal_value_new_undefined(),
    };
    mal_object_define_own(prototype, mal_intrinsic_string_key(vm, name), &desc);
}

static MAL_RARELY_RUN MalObject *ws_install_class(MalVm *vm, MalObject *global_this,
    const byte *name, i32 length, MalNativeFunctionCallback callback,
    MalIntrinsic constructor_slot, MalIntrinsic prototype_slot) {
    MalObject *prototype = mal_object_new(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
    vm->intrinsics[prototype_slot] = mal_value_from_object(prototype);
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, name), length, callback);
    mal_native_function_object_set_constructor(constructor);
    vm->intrinsics[constructor_slot] = mal_value_from_native_function_object(constructor);
    mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) "prototype",
        vm->intrinsics[prototype_slot], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, (const byte *) "constructor",
        vm->intrinsics[constructor_slot],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    MalPropertyDesc tag = mal_intrinsic_data_desc(
        mal_value_from_string(mal_intrinsic_ascii(vm, name)), MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(prototype,
        mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG), &tag);
    mal_intrinsic_define_data(vm, global_this, name, vm->intrinsics[constructor_slot],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    return prototype;
}

#define MAL_WRITABLE_STREAM_1(X) \
    X(writable_stream_1_locked, "locked", ws_define_getter, (const byte *) "get locked", ws_get_locked) \
    X(writable_stream_1_abort, "abort", mal_intrinsic_define_method_n, 1, ws_stream_abort) \
    X(writable_stream_1_close, "close", mal_intrinsic_define_method_n, 0, ws_stream_close) \
    X(writable_stream_1_getWriter, "getWriter", mal_intrinsic_define_method_n, 0, ws_get_writer)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(writable_stream_1, MAL_WRITABLE_STREAM_1)
#undef MAL_WRITABLE_STREAM_1

#define MAL_WRITABLE_STREAM_2(X) \
    X(writable_stream_2_signal, "signal", ws_define_getter, (const byte *) "get signal", ws_controller_get_signal) \
    X(writable_stream_2_error, "error", mal_intrinsic_define_method_n, 1, ws_controller_error)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(writable_stream_2, MAL_WRITABLE_STREAM_2)
#undef MAL_WRITABLE_STREAM_2

#define MAL_WRITABLE_STREAM_3(X) \
    X(writable_stream_3_closed, "closed", ws_define_getter, (const byte *) "get closed", ws_writer_get_closed) \
    X(writable_stream_3_desiredSize, "desiredSize", ws_define_getter, (const byte *) "get desiredSize", ws_writer_get_desired_size) \
    X(writable_stream_3_ready, "ready", ws_define_getter, (const byte *) "get ready", ws_writer_get_ready) \
    X(writable_stream_3_abort, "abort", mal_intrinsic_define_method_n, 1, ws_writer_abort) \
    X(writable_stream_3_close, "close", mal_intrinsic_define_method_n, 0, ws_writer_close) \
    X(writable_stream_3_releaseLock, "releaseLock", mal_intrinsic_define_method_n, 0, ws_writer_release)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(writable_stream_3, MAL_WRITABLE_STREAM_3)
#undef MAL_WRITABLE_STREAM_3

void mal_writable_stream_install(MalVm *vm, MalObject *global_this) {
    MalObject *stream_proto = ws_install_class(vm, global_this,
        (const byte *) "WritableStream", 0, ws_constructor,
        MAL_INTRINSIC_WRITABLE_STREAM_CONSTRUCTOR,
        MAL_INTRINSIC_WRITABLE_STREAM_PROTOTYPE);
    mal_builtin_members_define(vm, stream_proto, MAL_BUILTIN_MEMBER_writable_stream_1);

    MalObject *controller_proto = ws_install_class(vm, global_this,
        (const byte *) "WritableStreamDefaultController", 0,
        ws_controller_constructor,
        MAL_INTRINSIC_WRITABLE_STREAM_DEFAULT_CONTROLLER_CONSTRUCTOR,
        MAL_INTRINSIC_WRITABLE_STREAM_DEFAULT_CONTROLLER_PROTOTYPE);
    mal_builtin_members_define(vm, controller_proto, MAL_BUILTIN_MEMBER_writable_stream_2);

    MalObject *writer_proto = ws_install_class(vm, global_this,
        (const byte *) "WritableStreamDefaultWriter", 1,
        ws_writer_constructor,
        MAL_INTRINSIC_WRITABLE_STREAM_DEFAULT_WRITER_CONSTRUCTOR,
        MAL_INTRINSIC_WRITABLE_STREAM_DEFAULT_WRITER_PROTOTYPE);
    mal_builtin_members_define(vm, writer_proto, MAL_BUILTIN_MEMBER_writable_stream_3);
    mal_intrinsic_define_method_n(vm, writer_proto,
        (const byte *) "write", 1, ws_writer_write);
}

void mal_writable_stream_default_controller_write_settled(
    MalVm *vm, MalValue value, bool rejected, MalValue reason) {
    MalReadableStreamObject *controller = mal_value_to_readable_stream_object(value);
    MalValue roots[2] = {value, reason};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    MalValue handler = rejected
        ? ws_owned_callback(vm, controller, &controller->as.writable_controller.operation_rejected,
              ws_operation_rejected)
        : ws_owned_callback(vm, controller, &controller->as.writable_controller.operation_fulfilled,
              ws_operation_fulfilled);
    mal_vm_enqueue_reaction_job(vm, handler, rejected, mal_value_new_undefined(), mal_value_new_undefined(),
        roots[1]);
    mal_gc_unroot(&span);
}

void mal_writable_stream_default_controller_error_if_needed(MalVm *vm, MalValue controller, MalValue error) {
    ws_controller_error_if_needed(vm, mal_value_to_readable_stream_object(controller), error);
}
