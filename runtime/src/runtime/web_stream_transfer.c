#include "web_stream_transfer.h"

#include "builtin_promise.h"
#include "function_object.h"
#include "intrinsics.h"
#include "object.h"
#include "promise_object.h"
#include "vm_ops.h"
#include "web_events_object.h"
#include "web_readable_stream_object.h"
#include "web_surface.h"
#include "web_transform_stream.h"

/*
 * The cross-realm transform streams of the Streams standard
 * (SetUpCrossRealmTransformReadable/Writable). The readable end has a high-water
 * mark of 0, so it posts "pull" only for a pending read, and the writable end posts
 * a chunk only after a "pull": the source of a transferred stream is read just as
 * far ahead as an ordinary pipe into a one-chunk writable would read it.
 */

static MalValue st_function(MalVm *vm, MalNativeFunctionCallback callback, const MalValue *slots, i32 count) {
    return mal_value_from_native_function_object(mal_native_function_object_new_with_slots(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) ""), callback, slots, count));
}

static MalValue st_slot(MalValue callee, i32 index) {
    return mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), index);
}

static MalValue st_take_exception(MalVm *vm) {
    MalValue error = vm->completion.value;
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    return error;
}

static MalValue st_new_promise(MalVm *vm) {
    return mal_value_from_promise_object(mal_promise_object_new(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE])));
}

static MalValue st_data_clone_error(MalVm *vm, const char *message) {
    mal_dom_exception_throw(vm, (const byte *) message, (const byte *) "DataCloneError");
    return st_take_exception(vm);
}

// CrossRealmTransformSendError: the peer learns of the error if it can be cloned.
static void st_send_error(MalVm *vm, MalValue port, MalValue error) {
    if (!mal_workers_stream_port_post(vm, port, MAL_STREAM_MESSAGE_ERROR, error)) st_take_exception(vm);
}

// PackAndPostMessageHandlingError. On failure *error holds the thrown value, which
// the caller must keep rooted.
static bool st_post_handling_error(MalVm *vm, MalValue port, MalStreamMessage kind, MalValue value, MalValue *error) {
    if (mal_workers_stream_port_post(vm, port, kind, value)) return true;
    *error = st_take_exception(vm);
    st_send_error(vm, port, *error);
    return false;
}

static bool st_is_readable_side(MalValue port) {
    MalValue controller = mal_workers_stream_port_slot(port, MAL_STREAM_PORT_SLOT_CONTROLLER);
    return mal_value_is_readable_stream_object(controller) &&
        mal_value_to_readable_stream_object(controller)->kind == MAL_READABLE_STREAM_DEFAULT_CONTROLLER;
}

// A null-prototype bag, so constructing the stream reads nothing user code can patch.
static MalValue st_bag(MalVm *vm) {
    return mal_value_from_object(mal_object_new(&vm->heap, nullptr));
}

static void st_define(MalVm *vm, MalValue bag, const char *name, MalValue value) {
    mal_intrinsic_define_data(vm, mal_value_to_object(bag), (const byte *) name, value,
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
}

static MalValue st_store_controller(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) vm; (void) self; (void) nt;
    mal_workers_stream_port_set_slot(st_slot(callee, 0), MAL_STREAM_PORT_SLOT_CONTROLLER,
        argc > 0 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue st_source_pull(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue port = st_slot(callee, 0);
    if (!mal_workers_stream_port_post(vm, port, MAL_STREAM_MESSAGE_PULL, mal_value_new_undefined())) {
        st_take_exception(vm);
    }
    mal_workers_stream_port_wait(vm, port, true);
    return mal_value_new_undefined();
}

// The underlying source and sink turn a throw into a rejected promise.
static MalValue st_post_reason_and_disentangle(MalVm *vm, MalValue port, MalValue reason) {
    MalValue roots[] = {port, reason, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool posted = st_post_handling_error(vm, roots[0], MAL_STREAM_MESSAGE_ERROR, roots[1], &roots[2]);
    mal_workers_stream_port_disentangle(vm, roots[0]);
    if (!posted) vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = roots[2]};
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue st_source_cancel(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    return st_post_reason_and_disentangle(vm, st_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined());
}

static MalValue st_readable_new(MalVm *vm, MalValue port) {
    MalValue roots[] = {port, st_bag(vm), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    st_define(vm, roots[1], "start", st_function(vm, st_store_controller, &roots[0], 1));
    st_define(vm, roots[1], "pull", st_function(vm, st_source_pull, &roots[0], 1));
    st_define(vm, roots[1], "cancel", st_function(vm, st_source_cancel, &roots[0], 1));
    roots[2] = st_bag(vm);
    st_define(vm, roots[2], "highWaterMark", mal_value_from_i32(0));
    MalCompletion made = mal_vm_construct_value(
        vm, vm->intrinsics[MAL_INTRINSIC_READABLE_STREAM_CONSTRUCTOR], &roots[1], 2);
    mal_gc_unroot(&root);
    return made.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : made.value;
}

static MalValue st_sink_start(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    MalValue port = st_slot(callee, 0);
    MalRootSpan root;
    mal_gc_root(&root, &port, 1);
    mal_workers_stream_port_set_slot(port, MAL_STREAM_PORT_SLOT_BACKPRESSURE, st_new_promise(vm));
    mal_gc_unroot(&root);
    return st_store_controller(vm, self, args, argc, nt, callee);
}

// Slots: port, chunk, the write's result promise.
static MalValue st_sink_write_ready(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue roots[] = {st_slot(callee, 0), st_slot(callee, 1), st_slot(callee, 2), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    mal_workers_stream_port_set_slot(roots[0], MAL_STREAM_PORT_SLOT_BACKPRESSURE, st_new_promise(vm));
    mal_workers_stream_port_wait(vm, roots[0], false);
    MalPromiseObject *result = mal_value_to_promise_object(roots[2]);
    if (st_post_handling_error(vm, roots[0], MAL_STREAM_MESSAGE_CHUNK, roots[1], &roots[3])) {
        mal_promise_fulfill(vm, result, mal_value_new_undefined());
    } else {
        mal_workers_stream_port_disentangle(vm, roots[0]);
        mal_promise_reject(vm, result, roots[3]);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue st_sink_write(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[] = {
        st_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined(), st_new_promise(vm),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[3] = mal_workers_stream_port_slot(roots[0], MAL_STREAM_PORT_SLOT_BACKPRESSURE);
    if (!mal_value_is_promise_object(roots[3])) {
        roots[3] = st_new_promise(vm);
        mal_promise_fulfill(vm, mal_value_to_promise_object(roots[3]), mal_value_new_undefined());
    }
    roots[4] = st_function(vm, st_sink_write_ready, roots, 3);
    mal_promise_perform_then(vm, roots[3], roots[4], mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined());
    mal_workers_stream_port_wait(vm, roots[0], true);
    MalValue result = roots[2];
    mal_gc_unroot(&root);
    return result;
}

static MalValue st_sink_close(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue port = st_slot(callee, 0);
    MalRootSpan root;
    mal_gc_root(&root, &port, 1);
    if (!mal_workers_stream_port_post(vm, port, MAL_STREAM_MESSAGE_CLOSE, mal_value_new_undefined())) {
        st_take_exception(vm);
    }
    mal_workers_stream_port_disentangle(vm, port);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue st_sink_abort(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    return st_post_reason_and_disentangle(vm, st_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined());
}

static MalValue st_writable_new(MalVm *vm, MalValue port) {
    MalValue roots[] = {port, st_bag(vm), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    st_define(vm, roots[1], "start", st_function(vm, st_sink_start, &roots[0], 1));
    st_define(vm, roots[1], "write", st_function(vm, st_sink_write, &roots[0], 1));
    st_define(vm, roots[1], "close", st_function(vm, st_sink_close, &roots[0], 1));
    st_define(vm, roots[1], "abort", st_function(vm, st_sink_abort, &roots[0], 1));
    roots[2] = st_bag(vm);
    st_define(vm, roots[2], "highWaterMark", mal_value_from_i32(1));
    MalCompletion made = mal_vm_construct_value(
        vm, vm->intrinsics[MAL_INTRINSIC_WRITABLE_STREAM_CONSTRUCTOR], &roots[1], 2);
    mal_gc_unroot(&root);
    return made.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : made.value;
}

static void st_release_backpressure(MalVm *vm, MalValue port) {
    MalValue backpressure = mal_workers_stream_port_slot(port, MAL_STREAM_PORT_SLOT_BACKPRESSURE);
    if (!mal_value_is_promise_object(backpressure)) return;
    mal_workers_stream_port_set_slot(port, MAL_STREAM_PORT_SLOT_BACKPRESSURE, mal_value_new_undefined());
    MalRootSpan root;
    mal_gc_root(&root, &backpressure, 1);
    mal_promise_fulfill(vm, mal_value_to_promise_object(backpressure), mal_value_new_undefined());
    mal_gc_unroot(&root);
}

static void st_message(MalVm *vm, MalValue port, MalStreamMessage kind, MalValue value) {
    MalValue controller = mal_workers_stream_port_slot(port, MAL_STREAM_PORT_SLOT_CONTROLLER);
    if (st_is_readable_side(port)) {
        switch (kind) {
        case MAL_STREAM_MESSAGE_CHUNK:
            mal_readable_stream_default_controller_enqueue(vm, controller, value);
            mal_workers_stream_port_wait(vm, port, mal_readable_stream_controller_has_pending_reads(controller));
            break;
        case MAL_STREAM_MESSAGE_CLOSE:
            mal_readable_stream_default_controller_close(vm, controller);
            mal_workers_stream_port_disentangle(vm, port);
            break;
        case MAL_STREAM_MESSAGE_ERROR:
            mal_readable_stream_default_controller_error(vm, controller, value);
            mal_workers_stream_port_disentangle(vm, port);
            break;
        case MAL_STREAM_MESSAGE_PULL:
            break;
        }
        return;
    }
    if (kind == MAL_STREAM_MESSAGE_ERROR) {
        mal_writable_stream_default_controller_error_if_needed(vm, controller, value);
    }
    if (kind == MAL_STREAM_MESSAGE_ERROR || kind == MAL_STREAM_MESSAGE_PULL) st_release_backpressure(vm, port);
}

static void st_message_error(MalVm *vm, MalValue port) {
    MalValue error = st_data_clone_error(vm, "Internal transferred stream error");
    MalRootSpan root;
    mal_gc_root(&root, &error, 1);
    st_send_error(vm, port, error);
    MalValue controller = mal_workers_stream_port_slot(port, MAL_STREAM_PORT_SLOT_CONTROLLER);
    if (st_is_readable_side(port)) mal_readable_stream_default_controller_error(vm, controller, error);
    else mal_writable_stream_default_controller_error_if_needed(vm, controller, error);
    mal_workers_stream_port_disentangle(vm, port);
    mal_gc_unroot(&root);
}

static MalStreamTransferKind st_kind(MalValue value) {
    if (!mal_value_is_readable_stream_object(value)) return MAL_STREAM_TRANSFER_NONE;
    switch (mal_value_to_readable_stream_object(value)->kind) {
    case MAL_READABLE_STREAM:
        return MAL_STREAM_TRANSFER_READABLE;
    case MAL_WRITABLE_STREAM:
        return MAL_STREAM_TRANSFER_WRITABLE;
    case MAL_TRANSFORM_STREAM:
        return MAL_STREAM_TRANSFER_TRANSFORM;
    default:
        return MAL_STREAM_TRANSFER_NONE;
    }
}

static const char *st_refusal(MalValue value) {
    static const char readable[] = "Cannot transfer a locked ReadableStream";
    static const char writable[] = "Cannot transfer a locked WritableStream";
    MalReadableStreamObject *stream = mal_value_to_readable_stream_object(value);
    switch (stream->kind) {
    case MAL_READABLE_STREAM:
        return mal_readable_stream_is_locked(value) ? readable : nullptr;
    case MAL_WRITABLE_STREAM:
        return mal_writable_stream_is_locked(value) ? writable : nullptr;
    default:
        if (mal_readable_stream_is_locked(stream->as.transform.readable)) return readable;
        return mal_writable_stream_is_locked(stream->as.transform.writable) ? writable : nullptr;
    }
}

static bool st_transform_contains(MalValue transform, MalValue part) {
    MalReadableStreamObject *stream = mal_value_to_readable_stream_object(transform);
    return stream->kind == MAL_TRANSFORM_STREAM &&
        (stream->as.transform.readable == part || stream->as.transform.writable == part);
}

static bool st_shares(MalValue a, MalValue b) {
    return st_transform_contains(a, b) || st_transform_contains(b, a);
}

// ReadableStream transfer steps: pipe the stream into a cross-realm writable.
static void st_pipe_out(MalVm *vm, MalValue readable, MalValue port) {
    MalValue roots[] = {readable, st_writable_new(vm, port)};
    if (mal_value_is_undefined(roots[1])) return;
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    mal_readable_stream_pipe_to(vm, roots[0], roots[1]);
    mal_gc_unroot(&root);
}

// WritableStream transfer steps: pipe a cross-realm readable into the stream.
static void st_pipe_in(MalVm *vm, MalValue port, MalValue writable) {
    MalValue roots[] = {writable, st_readable_new(vm, port)};
    if (mal_value_is_undefined(roots[1])) return;
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    mal_readable_stream_pipe_to(vm, roots[1], roots[0]);
    mal_gc_unroot(&root);
}

static void st_commit(MalVm *vm, MalStreamTransferKind kind, MalValue stream, const MalValue *ports) {
    if (kind == MAL_STREAM_TRANSFER_READABLE) {
        st_pipe_out(vm, stream, ports[0]);
    } else if (kind == MAL_STREAM_TRANSFER_WRITABLE) {
        st_pipe_in(vm, ports[0], stream);
    } else {
        MalReadableStreamObject *transform = mal_value_to_readable_stream_object(stream);
        MalRootSpan root;
        mal_gc_root(&root, &stream, 1);
        st_pipe_out(vm, transform->as.transform.readable, ports[0]);
        if (vm->completion.kind != MAL_COMPLETION_THROW) st_pipe_in(vm, ports[1], transform->as.transform.writable);
        mal_gc_unroot(&root);
    }
}

static bool st_receive(MalVm *vm, MalStreamTransferKind kind, const MalValue *ports, MalValue *out) {
    // The receiving program may never have named a stream class.
    if (mal_web_streams_ensure(vm) == nullptr) return false;
    if (kind == MAL_STREAM_TRANSFER_READABLE) {
        *out = st_readable_new(vm, ports[0]);
    } else if (kind == MAL_STREAM_TRANSFER_WRITABLE) {
        *out = st_writable_new(vm, ports[0]);
    } else {
        MalValue roots[] = {st_readable_new(vm, ports[0]), mal_value_new_undefined()};
        MalRootSpan root;
        mal_gc_root(&root, roots, countof(roots));
        if (vm->completion.kind != MAL_COMPLETION_THROW) roots[1] = st_writable_new(vm, ports[1]);
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            *out = mal_transform_stream_from_transferred(vm, roots[0], roots[1]);
        }
        mal_gc_unroot(&root);
    }
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

static const MalStreamTransferOps st_operations = {
    .kind = st_kind,
    .refusal = st_refusal,
    .shares = st_shares,
    .commit = st_commit,
    .receive = st_receive,
    .message = st_message,
    .message_error = st_message_error,
};

__attribute__((constructor)) static void st_register(void) {
    mal_workers_register_stream_transfer(&st_operations);
}

void mal_host_install_web_stream_transfer(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    // Selection links the stream algorithms; the constructor registered them.
    (void) vm;
    (void) slots;
    (void) count;
    (void) launch;
}
