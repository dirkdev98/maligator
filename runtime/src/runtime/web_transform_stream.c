#include "builtin_members.h"
#include "web_transform_stream.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "builtin_data_view.h"
#include "builtin_promise.h"
#include "function_object.h"
#include "gc.h"
#include "heap.h"
#include "array_object.h"
#include "array_buffer_object.h"
#include "ascii.h"
#include "intrinsics.h"
#include "microtask.h"
#include "object.h"
#include "object_ops.h"
#include "promise_object.h"
#include "text_buffer.h"
#include "typed_array_object.h"
#include "value.h"
#include "vm.h"
#include "vm_ops.h"
#include "web_readable_stream_object.h"
#include "utf8.h"
#include "web_globals.h"
#include "web_surface.h"
#include "mal_zlib.h"

enum {
    TS_ALGORITHM_JS,
    TS_ALGORITHM_ENCODE,
    TS_ALGORITHM_DECODE,
    TS_ALGORITHM_CODEC,
};

#define TS_VISIBLE (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE)

static bool ts_throwing(MalVm *vm) {
    return vm->completion.kind == MAL_COMPLETION_THROW;
}

static MalValue ts_take_throw(MalVm *vm) {
    MalValue error = vm->completion.value;
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = MAL_VALUE_UNDEFINED};
    return error;
}

static MalKey ts_key(MalVm *vm, const char *name) {
    return mal_intrinsic_string_key(vm, (const byte *) name);
}

static MalReadableStreamObject *ts_cell(MalValue value, MalReadableStreamKind kind) {
    if (!mal_value_is_readable_stream_object(value)) return nullptr;
    MalReadableStreamObject *cell = mal_value_to_readable_stream_object(value);
    return cell->kind == kind ? cell : nullptr;
}

static MalReadableStreamObject *ts_require(MalVm *vm, MalValue value, MalReadableStreamKind kind, const char *message) {
    MalReadableStreamObject *cell = ts_cell(value, kind);
    if (cell == nullptr) mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, (const byte *) message);
    return cell;
}

static MalReadableStreamObject *ts_new_cell(MalVm *vm, MalReadableStreamKind kind, MalObject *prototype) {
    MalReadableStreamObject *object = mal_heap_alloc(
        &vm->heap, sizeof(MalReadableStreamObject), MAL_HEAP_READABLE_STREAM_OBJECT);
    mal_object_init(&vm->heap, &object->object, MAL_HEAP_READABLE_STREAM_OBJECT, prototype);
    object->kind = kind;
    memset(&object->as, 0, sizeof object->as);
    MalValue undefined = mal_value_new_undefined();
    if (kind == MAL_TRANSFORM_STREAM) {
        object->as.transform = (typeof(object->as.transform)) {
            undefined, undefined, undefined, undefined, undefined, undefined, undefined, false, false,
        };
    } else if (kind == MAL_TRANSFORM_STREAM_DEFAULT_CONTROLLER) {
        object->as.transform_controller.stream = undefined;
        object->as.transform_controller.transformer = undefined;
        object->as.transform_controller.transform_method = undefined;
        object->as.transform_controller.flush_method = undefined;
        object->as.transform_controller.cancel_method = undefined;
        object->as.transform_controller.finish_promise = undefined;
        object->as.transform_controller.perform_rejected = undefined;
        object->as.transform_controller.write_fulfilled = undefined;
        object->as.transform_controller.write_rejected = undefined;
    } else {
        object->as.transform_wrapper.transform = undefined;
    }
    return object;
}

/*
 * Stores into a cell's MalValue fields after it was created. The cell may already be
 * old or marked, so each store records the overwritten value for marking and the
 * new one in the remembered set, as the other web stream cells do.
 */
static void ts_store(MalReadableStreamObject *owner, MalValue *field, MalValue value) {
    mal_gc_write_barrier(*field);
    *field = value;
    mal_gc_card(&owner->object.header, value);
}

static MalValue ts_promise(MalVm *vm) {
    return mal_value_from_promise_object(mal_promise_object_new(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE])));
}

static void ts_resolve(MalVm *vm, MalValue promise, MalValue value) {
    if (mal_value_to_promise_object(promise)->state != MAL_PROMISE_PENDING) return;
    mal_promise_settle_direct(vm, promise, vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR], false, value);
}

static void ts_reject(MalVm *vm, MalValue promise, MalValue reason) {
    if (mal_value_to_promise_object(promise)->state != MAL_PROMISE_PENDING) return;
    mal_promise_reject(vm, mal_value_to_promise_object(promise), reason);
}

static MalValue ts_settled(MalVm *vm, MalValue value, bool rejected) {
    MalValue roots[2] = {value, ts_promise(vm)};
    MalRootSpan root;
    mal_gc_root(&root, roots, 2);
    if (rejected) ts_reject(vm, roots[1], roots[0]);
    else ts_resolve(vm, roots[1], roots[0]);
    mal_gc_unroot(&root);
    return roots[1];
}

static MalValue ts_function(MalVm *vm, const char *name, i32 length, MalNativeFunctionCallback callback,
    const MalValue *slots, i32 slot_count) {
    MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    if (slot_count == 0) {
        return mal_value_from_native_function_object(mal_native_function_object_new_arity(
            &vm->heap, prototype, mal_intrinsic_ascii(vm, (const byte *) name), length, callback));
    }
    return mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, prototype, mal_intrinsic_ascii(vm, (const byte *) name), length, callback, slots, slot_count));
}

/* PerformPromiseThen into a new promise: the spec's "reacting to", which never looks up `then`. */
static MalValue ts_react(MalVm *vm, MalValue promise, MalValue on_fulfilled, MalValue on_rejected) {
    MalValue roots[4] = {promise, on_fulfilled, on_rejected, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, 4);
    roots[3] = ts_promise(vm);
    mal_promise_perform_then(vm, roots[0], roots[1], roots[2], roots[3],
        vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR]);
    mal_gc_unroot(&root);
    return roots[3];
}

static MalValue ts_slot(MalValue callee, i32 index) {
    return mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), index);
}

/*
 * Converts a transformer callback's result to a promise the way the Streams reference
 * implementation's WebIDL bindings do: a new promise resolved with it. A promise result
 * is adopted through the thenable job, two ticks later than PromiseResolve would return
 * it. Those ticks are observable: a cancel() that errors the stream must let the
 * writable side finish erroring before readable.cancel() settles.
 */
static MalValue ts_promise_resolve(MalVm *vm, MalValue value) {
    return ts_settled(vm, value, false);
}

static MalReadableStreamObject *ts_stream_of(MalReadableStreamObject *controller) {
    return mal_value_to_readable_stream_object(controller->as.transform_controller.stream);
}

/*
 * TransformStreamSetBackpressure. Only work waiting under backpressure, a write or a
 * codec's remaining output, can observe [[backpressureChangePromise]], so
 * ts_backpressure_change creates it for that work instead of every toggle creating one.
 * The pull that the spec also completes with it completes natively here, as that
 * promise's reaction would have.
 */
static void ts_set_backpressure(MalVm *vm, MalReadableStreamObject *stream, bool backpressure) {
    if (mal_value_is_promise_object(stream->as.transform.backpressure_promise)) {
        ts_resolve(vm, stream->as.transform.backpressure_promise, mal_value_new_undefined());
        ts_store(stream, &stream->as.transform.backpressure_promise, mal_value_new_undefined());
    }
    if (stream->as.transform.pull_pending) {
        stream->as.transform.pull_pending = false;
        mal_readable_stream_default_controller_pull_completed(vm, stream->as.transform.readable_controller);
    }
    stream->as.transform.backpressure = backpressure;
}

// [[backpressureChangePromise]]: it settles at the next TransformStreamSetBackpressure.
static MalValue ts_backpressure_change(MalVm *vm, MalReadableStreamObject *stream) {
    if (!mal_value_is_promise_object(stream->as.transform.backpressure_promise)) {
        ts_store(stream, &stream->as.transform.backpressure_promise, ts_promise(vm));
    }
    return stream->as.transform.backpressure_promise;
}

static void ts_clear_algorithms(MalReadableStreamObject *controller) {
    ts_store(controller, &controller->as.transform_controller.transform_method, mal_value_new_undefined());
    ts_store(controller, &controller->as.transform_controller.flush_method, mal_value_new_undefined());
    ts_store(controller, &controller->as.transform_controller.cancel_method, mal_value_new_undefined());
    controller->as.transform_controller.cleared = true;
}

/*
 * TransformStreamErrorWritableAndUnblockWrite. The sides' controllers are reached through
 * the abstract operations, never through their prototypes' methods, which a page can patch.
 */
static void ts_error_writable_and_unblock(MalVm *vm, MalReadableStreamObject *stream, MalValue error) {
    MalValue roots[2] = {mal_value_from_readable_stream_object(stream), error};
    MalRootSpan root;
    mal_gc_root(&root, roots, 2);
    MalValue controller = stream->as.transform.controller;
    if (mal_value_is_readable_stream_object(controller)) ts_clear_algorithms(mal_value_to_readable_stream_object(controller));
    mal_writable_stream_default_controller_error_if_needed(vm, stream->as.transform.writable_controller, roots[1]);
    if (stream->as.transform.backpressure) ts_set_backpressure(vm, stream, false);
    mal_gc_unroot(&root);
}

static void ts_readable_error(MalVm *vm, MalReadableStreamObject *stream, MalValue error) {
    mal_readable_stream_default_controller_error(vm, stream->as.transform.readable_controller, error);
}

static void ts_error(MalVm *vm, MalReadableStreamObject *stream, MalValue error) {
    MalValue roots[2] = {mal_value_from_readable_stream_object(stream), error};
    MalRootSpan root;
    mal_gc_root(&root, roots, 2);
    ts_readable_error(vm, stream, roots[1]);
    ts_error_writable_and_unblock(vm, stream, roots[1]);
    mal_gc_unroot(&root);
}

/*
 * TransformStreamDefaultControllerEnqueue; false leaves the exception thrown. Only a failing
 * size algorithm errors the writable side; a readable side that can no longer take a chunk
 * just throws.
 */
static bool ts_enqueue(MalVm *vm, MalReadableStreamObject *stream, MalValue chunk) {
    if (!mal_readable_stream_default_controller_can_close_or_enqueue(stream->as.transform.readable_controller)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "Cannot enqueue into a closing or non-readable stream");
        return false;
    }
    MalValue roots[2] = {mal_value_from_readable_stream_object(stream), chunk};
    MalRootSpan root;
    mal_gc_root(&root, roots, 2);
    mal_readable_stream_default_controller_enqueue_or_throw(vm, stream->as.transform.readable_controller, roots[1]);
    bool ok = !ts_throwing(vm);
    if (!ok) {
        roots[1] = ts_take_throw(vm);
        ts_error_writable_and_unblock(vm, stream, roots[1]);
        MalValue readable = stream->as.transform.readable;
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW,
            .value = mal_value_to_readable_stream_object(readable)->as.stream.stored_error};
    } else if (!stream->as.transform.backpressure
        && mal_readable_stream_default_controller_has_backpressure(stream->as.transform.readable_controller)) {
        ts_set_backpressure(vm, stream, true);
    }
    mal_gc_unroot(&root);
    return ok;
}

static bool ts_encode_chunk(MalVm *vm, MalReadableStreamObject *controller, MalValue chunk);
static bool ts_decode_chunk(MalVm *vm, MalReadableStreamObject *controller, MalValue chunk, bool flush);
typedef struct TsCodec {
    // The constructor supplies the codec so a plain TransformStream can link without zlib.
    // A codec that keeps input to process as the readable side pulls stores the promise of
    // that work in `pending`; the transform settles with it.
    bool (*chunk)(MalVm *vm, MalReadableStreamObject *controller, MalValue chunk, bool flush, MalValue *pending);
} TsCodec;

static bool ts_codec_chunk(MalVm *vm, MalReadableStreamObject *controller, MalValue chunk, bool flush,
    MalValue *pending) {
    TsCodec *codec = controller->as.transform_controller.codec;
    if (codec == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "The compression stream is closed");
        return false;
    }
    return codec->chunk(vm, controller, chunk, flush, pending);
}

// Runs the transform: true with its completion value in `result`, or false with the error there.
static bool ts_transform_algorithm(MalVm *vm, MalReadableStreamObject *controller, MalValue chunk, MalValue *result) {
    MalValue roots[2] = {mal_value_from_readable_stream_object(controller), chunk};
    MalRootSpan root;
    mal_gc_root(&root, roots, 2);
    MalReadableStreamObject *stream = ts_stream_of(controller);
    *result = mal_value_new_undefined();
    bool ok = true;
    switch (controller->as.transform_controller.algorithm) {
        case TS_ALGORITHM_ENCODE: ok = ts_encode_chunk(vm, controller, roots[1]); break;
        case TS_ALGORITHM_DECODE: ok = ts_decode_chunk(vm, controller, roots[1], false); break;
        case TS_ALGORITHM_CODEC: ok = ts_codec_chunk(vm, controller, roots[1], false, result); break;
        default:
            if (mal_value_is_callable(controller->as.transform_controller.transform_method)) {
                MalValue args[2] = {roots[1], roots[0]};
                MalCompletion called = mal_vm_call_value(vm, controller->as.transform_controller.transform_method,
                    controller->as.transform_controller.transformer, args, 2);
                if (called.kind == MAL_COMPLETION_THROW) ok = false;
                else *result = called.value;
            } else {
                ok = ts_enqueue(vm, stream, roots[1]);
            }
    }
    if (!ok) *result = ts_take_throw(vm);
    mal_gc_unroot(&root);
    return ok;
}

static MalValue ts_perform_rejected(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue reason = argc > 0 ? args[0] : mal_value_new_undefined();
    ts_error(vm, mal_value_to_readable_stream_object(ts_slot(callee, 0)), reason);
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = reason};
    return mal_value_new_undefined();
}

static MalValue ts_write_fulfilled(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalReadableStreamObject *stream = mal_value_to_readable_stream_object(ts_slot(callee, 0));
    mal_writable_stream_default_controller_write_settled(vm, stream->as.transform.writable_controller, false,
        mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue ts_write_rejected(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue roots[2] = {ts_slot(callee, 0), argc > 0 ? args[0] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, 2);
    MalReadableStreamObject *stream = mal_value_to_readable_stream_object(roots[0]);
    ts_error(vm, stream, roots[1]);
    mal_writable_stream_default_controller_write_settled(vm, stream->as.transform.writable_controller, true,
        roots[1]);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

/*
 * TransformStreamDefaultSinkWriteAlgorithm without backpressure, for a writable side that
 * waits on no promise. Where the spec reacts to the transform's promise and the writable
 * then to that reaction's promise, the transform's settling runs a native reaction that
 * queues the writable's, so both run at the same points.
 */
static void ts_write_transform(MalVm *vm, MalReadableStreamObject *controller, MalValue chunk) {
    MalValue roots[2] = {mal_value_from_readable_stream_object(controller), MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, 2);
    bool ok = ts_transform_algorithm(vm, controller, chunk, &roots[1]);
    // Bound to the stream alone and never reaching user code, so one pair serves every chunk.
    if (mal_value_is_undefined(controller->as.transform_controller.write_fulfilled)) {
        MalValue *slot = &controller->as.transform_controller.stream;
        ts_store(controller, &controller->as.transform_controller.write_fulfilled,
            ts_function(vm, "", 1, ts_write_fulfilled, slot, 1));
        ts_store(controller, &controller->as.transform_controller.write_rejected,
            ts_function(vm, "", 1, ts_write_rejected, slot, 1));
    }
    MalValue on_fulfilled = controller->as.transform_controller.write_fulfilled;
    MalValue on_rejected = controller->as.transform_controller.write_rejected;
    if (!ok) {
        mal_vm_enqueue_reaction_job(vm, on_rejected, true, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, roots[1]);
    } else if (!mal_value_is_object(roots[1])) {
        // PromiseResolve fulfills a primitive at once, so its reaction queues now.
        mal_vm_enqueue_reaction_job(vm, on_fulfilled, false, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, roots[1]);
    } else {
        roots[1] = ts_promise_resolve(vm, roots[1]);
        mal_promise_perform_then(vm, roots[1], on_fulfilled, on_rejected, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED);
    }
    mal_gc_unroot(&root);
}

static MalValue ts_perform_transform(MalVm *vm, MalReadableStreamObject *controller, MalValue chunk) {
    MalValue roots[3] = {mal_value_from_readable_stream_object(controller), MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, 3);
    bool ok = ts_transform_algorithm(vm, controller, chunk, &roots[1]);
    // The handler is bound to the stream alone and never reaches user code, so one serves every chunk.
    if (mal_value_is_undefined(controller->as.transform_controller.perform_rejected)) {
        MalValue handler = ts_function(vm, "", 1, ts_perform_rejected, &controller->as.transform_controller.stream, 1);
        ts_store(controller, &controller->as.transform_controller.perform_rejected, handler);
    }
    if (ok && !mal_value_is_object(roots[1])) {
        // PromiseResolve fulfills a primitive at once, and reacting to a fulfilled
        // promise only queues this job, so the transform promise is never needed.
        roots[2] = ts_promise(vm);
        mal_vm_enqueue_reaction_job(vm, MAL_VALUE_UNDEFINED, false, roots[2],
            vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR], roots[1]);
    } else {
        roots[1] = ok ? ts_promise_resolve(vm, roots[1]) : ts_settled(vm, roots[1], true);
        roots[2] = ts_react(vm, roots[1], MAL_VALUE_UNDEFINED, controller->as.transform_controller.perform_rejected);
    }
    mal_gc_unroot(&root);
    return roots[2];
}

static MalValue ts_sink_write_after_backpressure(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalReadableStreamObject *stream = mal_value_to_readable_stream_object(ts_slot(callee, 0));
    MalValue chunk = ts_slot(callee, 1);
    MalReadableStreamObject *writable = mal_value_to_readable_stream_object(stream->as.transform.writable);
    if (writable->as.writable_stream.state != MAL_READABLE_STREAM_READABLE) {
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = writable->as.writable_stream.stored_error};
        return mal_value_new_undefined();
    }
    return ts_perform_transform(vm, mal_value_to_readable_stream_object(stream->as.transform.controller), chunk);
}

static MalValue ts_sink_start(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) vm; (void) self; (void) nt;
    MalReadableStreamObject *stream = mal_value_to_readable_stream_object(ts_slot(callee, 0));
    ts_store(stream, &stream->as.transform.writable_controller, argc > 0 ? args[0] : mal_value_new_undefined());
    return stream->as.transform.start_promise;
}

static MalValue ts_sink_write(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue stream_value = ts_slot(callee, 0);
    MalReadableStreamObject *stream = mal_value_to_readable_stream_object(stream_value);
    MalValue chunk = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!stream->as.transform.backpressure) {
        ts_write_transform(vm, mal_value_to_readable_stream_object(stream->as.transform.controller), chunk);
        return mal_value_new_undefined();
    }
    MalValue slots[2] = {stream_value, chunk};
    MalValue change = ts_backpressure_change(vm, stream);
    MalValue handler = ts_function(vm, "", 0, ts_sink_write_after_backpressure, slots, 2);
    return ts_react(vm, change, handler, MAL_VALUE_UNDEFINED);
}

// Shared reaction for flush/cancel completions. Slots: controller, mode (0 close, 1 abort, 2 cancel), reason.
static MalValue ts_finish_fulfilled(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalReadableStreamObject *controller = mal_value_to_readable_stream_object(ts_slot(callee, 0));
    i32 mode = mal_value_to_i32(ts_slot(callee, 1));
    MalValue reason = ts_slot(callee, 2);
    MalReadableStreamObject *stream = ts_stream_of(controller);
    MalValue finish = controller->as.transform_controller.finish_promise;
    MalReadableStreamObject *readable = mal_value_to_readable_stream_object(stream->as.transform.readable);
    MalReadableStreamObject *writable = mal_value_to_readable_stream_object(stream->as.transform.writable);
    if (mode == 2) {
        if (writable->as.writable_stream.state == MAL_READABLE_STREAM_ERRORED) {
            ts_reject(vm, finish, writable->as.writable_stream.stored_error);
        } else {
            ts_error_writable_and_unblock(vm, stream, reason);
            ts_resolve(vm, finish, mal_value_new_undefined());
        }
    } else if (readable->as.stream.state == MAL_READABLE_STREAM_ERRORED) {
        ts_reject(vm, finish, readable->as.stream.stored_error);
    } else {
        if (mode == 0) {
            mal_readable_stream_default_controller_close(vm, stream->as.transform.readable_controller);
        } else {
            ts_readable_error(vm, stream, reason);
        }
        ts_resolve(vm, finish, mal_value_new_undefined());
    }
    return mal_value_new_undefined();
}

static MalValue ts_finish_rejected(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalReadableStreamObject *controller = mal_value_to_readable_stream_object(ts_slot(callee, 0));
    i32 mode = mal_value_to_i32(ts_slot(callee, 1));
    MalValue reason = argc > 0 ? args[0] : mal_value_new_undefined();
    MalReadableStreamObject *stream = ts_stream_of(controller);
    if (mode == 2) ts_error_writable_and_unblock(vm, stream, reason);
    else ts_readable_error(vm, stream, reason);
    ts_reject(vm, controller->as.transform_controller.finish_promise, reason);
    return mal_value_new_undefined();
}

static MalValue ts_finish(MalVm *vm, MalReadableStreamObject *controller, i32 mode, MalValue reason) {
    if (mal_value_is_promise_object(controller->as.transform_controller.finish_promise)) {
        return controller->as.transform_controller.finish_promise;
    }
    MalValue roots[4] = {mal_value_from_readable_stream_object(controller), reason, MAL_VALUE_UNDEFINED,
        MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, 4);
    MalValue finish_promise = ts_promise(vm);
    ts_store(controller, &controller->as.transform_controller.finish_promise, finish_promise);
    bool ok = true;
    MalValue result = mal_value_new_undefined();
    u8 algorithm = controller->as.transform_controller.algorithm;
    if (mode == 0 && algorithm != TS_ALGORITHM_JS) {
        ok = algorithm == TS_ALGORITHM_ENCODE ? ts_encode_chunk(vm, controller, mal_value_new_undefined())
            : algorithm == TS_ALGORITHM_DECODE ? ts_decode_chunk(vm, controller, mal_value_new_undefined(), true)
            : ts_codec_chunk(vm, controller, mal_value_new_undefined(), true, &result);
    } else {
        MalValue method = mode == 0 ? controller->as.transform_controller.flush_method
            : controller->as.transform_controller.cancel_method;
        if (mal_value_is_callable(method)) {
            MalValue arg = mode == 0 ? roots[0] : roots[1];
            MalCompletion called = mal_vm_call_value(vm, method, controller->as.transform_controller.transformer, &arg, 1);
            if (called.kind == MAL_COMPLETION_THROW) ok = false;
            else result = called.value;
        }
    }
    ts_clear_algorithms(controller);
    roots[2] = ok ? ts_promise_resolve(vm, result) : ts_settled(vm, ts_take_throw(vm), true);
    MalValue slots[3] = {roots[0], mal_value_from_i32(mode), roots[1]};
    MalValue handlers[2];
    handlers[0] = ts_function(vm, "", 0, ts_finish_fulfilled, slots, 3);
    MalRootSpan handler_root;
    handlers[1] = mal_value_new_undefined();
    mal_gc_root(&handler_root, handlers, 2);
    handlers[1] = ts_function(vm, "", 1, ts_finish_rejected, slots, 3);
    mal_promise_perform_then(vm, roots[2], handlers[0], handlers[1], MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED);
    mal_gc_unroot(&handler_root);
    MalValue finish = controller->as.transform_controller.finish_promise;
    mal_gc_unroot(&root);
    return finish;
}

static MalValue ts_sink_close(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalReadableStreamObject *stream = mal_value_to_readable_stream_object(ts_slot(callee, 0));
    return ts_finish(vm, mal_value_to_readable_stream_object(stream->as.transform.controller), 0,
        mal_value_new_undefined());
}

static MalValue ts_sink_abort(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalReadableStreamObject *stream = mal_value_to_readable_stream_object(ts_slot(callee, 0));
    return ts_finish(vm, mal_value_to_readable_stream_object(stream->as.transform.controller), 1,
        argc > 0 ? args[0] : mal_value_new_undefined());
}

static MalValue ts_source_start(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) vm; (void) self; (void) nt;
    MalReadableStreamObject *stream = mal_value_to_readable_stream_object(ts_slot(callee, 0));
    ts_store(stream, &stream->as.transform.readable_controller, argc > 0 ? args[0] : mal_value_new_undefined());
    return stream->as.transform.start_promise;
}

// The pull completes at the next backpressure change, through ts_set_backpressure.
static MalValue ts_source_pull(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalReadableStreamObject *stream = mal_value_to_readable_stream_object(ts_slot(callee, 0));
    ts_set_backpressure(vm, stream, false);
    stream->as.transform.pull_pending = true;
    return mal_value_new_undefined();
}

static MalValue ts_source_cancel(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalReadableStreamObject *stream = mal_value_to_readable_stream_object(ts_slot(callee, 0));
    return ts_finish(vm, mal_value_to_readable_stream_object(stream->as.transform.controller), 2,
        argc > 0 ? args[0] : mal_value_new_undefined());
}

/*
 * A QueuingStrategy argument converted as WebIDL converts the dictionary: highWaterMark is
 * read and converted to a number, then size is read and must be callable. A missing
 * highWaterMark stays NaN until ExtractHighWaterMark supplies the side's default.
 */
typedef struct TsStrategy {
    f64 high_water_mark;
    bool has_high_water_mark;
} TsStrategy;

static bool ts_strategy_convert(MalVm *vm, MalValue strategy, TsStrategy *out, MalValue *size) {
    *out = (TsStrategy) {.high_water_mark = NAN, .has_high_water_mark = false};
    *size = mal_value_new_undefined();
    if (mal_value_is_nil(strategy)) return true;
    if (!mal_value_is_object(strategy)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, (const byte *) "Strategy must be an object");
        return false;
    }
    MalValue roots[2] = {strategy, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, 2);
    bool ok = mal_vm_get_property(vm, roots[0], ts_key(vm, "highWaterMark"), &roots[1]) && !ts_throwing(vm);
    if (ok && !mal_value_is_undefined(roots[1])) {
        out->has_high_water_mark = true;
        ok = mal_vm_to_number(vm, roots[1], &out->high_water_mark);
    }
    ok = ok && mal_vm_get_property(vm, roots[0], ts_key(vm, "size"), size) && !ts_throwing(vm);
    if (ok && !mal_value_is_undefined(*size) && !mal_value_is_callable(*size)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, (const byte *) "Strategy size must be a function");
        ok = false;
    }
    mal_gc_unroot(&root);
    return ok;
}

// ExtractHighWaterMark.
static bool ts_strategy_high_water_mark(MalVm *vm, TsStrategy *strategy, f64 default_hwm) {
    if (!strategy->has_high_water_mark) {
        strategy->high_water_mark = default_hwm;
        return true;
    }
    if (isnan(strategy->high_water_mark) || strategy->high_water_mark < 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            (const byte *) "The highWaterMark must be a non-negative number");
        return false;
    }
    return true;
}

/*
 * The strategy, sink and source each side's constructor reads. They have no prototype and
 * hold only converted values, so constructing a side reads nothing a page can intercept,
 * as CreateReadableStream and CreateWritableStream read nothing.
 */
static MalObject *ts_internal_object(MalVm *vm) {
    return mal_object_new(&vm->heap, nullptr);
}

static MalValue ts_strategy_object(MalVm *vm, const TsStrategy *strategy, MalValue size) {
    MalValue roots[2] = {size, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, 2);
    MalObject *object = ts_internal_object(vm);
    roots[1] = mal_value_from_object(object);
    mal_intrinsic_define_data(vm, object, (const byte *) "highWaterMark",
        mal_value_from_f64_convert_nan(strategy->high_water_mark), TS_VISIBLE);
    if (!mal_value_is_undefined(roots[0])) {
        mal_intrinsic_define_data(vm, object, (const byte *) "size", roots[0], TS_VISIBLE);
    }
    mal_gc_unroot(&root);
    return roots[1];
}

/*
 * GetPrototypeFromConstructor with the constructor's own interface prototype as the
 * fallback; null when reading new.target's prototype threw.
 */
static MalObject *ts_prototype_of(MalVm *vm, MalValue new_target, MalValue callee) {
    MalValue prototype;
    if (!mal_value_is_undefined(new_target)) {
        if (!mal_vm_get_property(vm, new_target, ts_key(vm, "prototype"), &prototype) || ts_throwing(vm)) {
            return nullptr;
        }
        if (mal_value_is_object(prototype)) return mal_value_to_object(prototype);
    }
    if (mal_vm_get_property(vm, callee, ts_key(vm, "prototype"), &prototype) && mal_value_is_object(prototype)) {
        return mal_value_to_object(prototype);
    }
    return mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
}

/*
 * InitializeTransformStream plus SetUpTransformStreamDefaultController. `transformer` may be
 * undefined; the strategies were converted and their high water marks extracted.
 */
static MalValue ts_create(MalVm *vm, MalObject *prototype, MalValue controller_prototype,
    MalValue transformer, const TsStrategy *writable_strategy, MalValue writable_size,
    const TsStrategy *readable_strategy, MalValue readable_size,
    u8 algorithm, MalValue start, MalValue transform, MalValue flush, MalValue cancel) {
    MalValue roots[12];
    for (usize i = 0; i < countof(roots); i++) roots[i] = mal_value_new_undefined();
    roots[0] = transformer;
    roots[1] = writable_size;
    roots[2] = readable_size;
    roots[8] = start;
    roots[9] = transform;
    roots[10] = flush;
    roots[11] = cancel;
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalReadableStreamObject *stream = ts_new_cell(vm, MAL_TRANSFORM_STREAM, prototype);
    roots[3] = mal_value_from_readable_stream_object(stream);
    MalValue start_promise = ts_promise(vm);
    ts_store(stream, &stream->as.transform.start_promise, start_promise);
    MalReadableStreamObject *controller = ts_new_cell(vm, MAL_TRANSFORM_STREAM_DEFAULT_CONTROLLER,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
    roots[4] = mal_value_from_readable_stream_object(controller);
    if (mal_value_is_object(controller_prototype)) {
        mal_object_set_prototype((MalObject *) controller, mal_value_to_object(controller_prototype));
    }
    ts_store(controller, &controller->as.transform_controller.stream, roots[3]);
    ts_store(controller, &controller->as.transform_controller.transformer, roots[0]);
    ts_store(controller, &controller->as.transform_controller.transform_method, roots[9]);
    ts_store(controller, &controller->as.transform_controller.flush_method, roots[10]);
    ts_store(controller, &controller->as.transform_controller.cancel_method, roots[11]);
    controller->as.transform_controller.algorithm = algorithm;
    ts_store(stream, &stream->as.transform.controller, roots[4]);
    ts_set_backpressure(vm, stream, true);
    roots[5] = ts_strategy_object(vm, writable_strategy, roots[1]);
    roots[6] = ts_strategy_object(vm, readable_strategy, roots[2]);
    MalObject *sink = ts_internal_object(vm);
    roots[7] = mal_value_from_object(sink);
    mal_intrinsic_define_data(vm, sink, (const byte *) "start", ts_function(vm, "start", 1, ts_sink_start, &roots[3], 1), TS_VISIBLE);
    mal_intrinsic_define_data(vm, sink, (const byte *) "write", ts_function(vm, "write", 2, ts_sink_write, &roots[3], 1), TS_VISIBLE);
    mal_intrinsic_define_data(vm, sink, (const byte *) "close", ts_function(vm, "close", 0, ts_sink_close, &roots[3], 1), TS_VISIBLE);
    mal_intrinsic_define_data(vm, sink, (const byte *) "abort", ts_function(vm, "abort", 1, ts_sink_abort, &roots[3], 1), TS_VISIBLE);
    MalValue writable_args[2] = {roots[7], roots[5]};
    MalCompletion writable = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_WRITABLE_STREAM_CONSTRUCTOR], writable_args, 2);
    if (writable.kind == MAL_COMPLETION_THROW) goto done;
    ts_store(stream, &stream->as.transform.writable, writable.value);
    mal_value_to_readable_stream_object(stream->as.transform.writable_controller)
        ->as.writable_controller.sink_settles_writes = true;
    MalObject *source = ts_internal_object(vm);
    roots[7] = mal_value_from_object(source);
    mal_intrinsic_define_data(vm, source, (const byte *) "start", ts_function(vm, "start", 1, ts_source_start, &roots[3], 1), TS_VISIBLE);
    mal_intrinsic_define_data(vm, source, (const byte *) "pull", ts_function(vm, "pull", 1, ts_source_pull, &roots[3], 1), TS_VISIBLE);
    mal_intrinsic_define_data(vm, source, (const byte *) "cancel", ts_function(vm, "cancel", 1, ts_source_cancel, &roots[3], 1), TS_VISIBLE);
    MalValue readable_args[2] = {roots[7], roots[6]};
    MalCompletion readable = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_READABLE_STREAM_CONSTRUCTOR], readable_args, 2);
    if (readable.kind == MAL_COMPLETION_THROW) goto done;
    ts_store(stream, &stream->as.transform.readable, readable.value);
    mal_value_to_readable_stream_object(stream->as.transform.readable_controller)
        ->as.controller.source_completes_pulls = true;
    MalValue started = mal_value_new_undefined();
    if (mal_value_is_callable(roots[8])) {
        MalCompletion called = mal_vm_call_value(vm, roots[8], roots[0], &roots[4], 1);
        if (called.kind == MAL_COMPLETION_THROW) goto done;
        started = called.value;
    }
    ts_resolve(vm, stream->as.transform.start_promise, started);
    result = roots[3];
done:
    mal_gc_unroot(&root);
    return result;
}

static bool ts_get_member(MalVm *vm, MalValue object, const char *name, MalValue *out, bool callable) {
    *out = mal_value_new_undefined();
    if (!mal_value_is_object(object)) return true;
    if (!mal_vm_get_property(vm, object, ts_key(vm, name), out) || ts_throwing(vm)) return false;
    if (callable && !mal_value_is_undefined(*out) && !mal_value_is_callable(*out)) {
        char message[96];
        snprintf(message, sizeof message, "transformer.%s must be a function", name);
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, (const byte *) message);
        return false;
    }
    return true;
}

static MalValue ts_constructor(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) self;
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "Class constructor TransformStream cannot be invoked without 'new'");
        return mal_value_new_undefined();
    }
    MalValue roots[8];
    for (usize i = 0; i < countof(roots); i++) roots[i] = mal_value_new_undefined();
    roots[0] = argc > 0 ? args[0] : mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    // WebIDL converts the arguments and reads new.target's prototype before the
    // constructor steps convert the transformer dictionary.
    if (!mal_value_is_nil(roots[0]) && !mal_value_is_object(roots[0])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, (const byte *) "transformer must be an object");
        goto done;
    }
    TsStrategy writable_strategy, readable_strategy;
    if (!ts_strategy_convert(vm, argc > 1 ? args[1] : mal_value_new_undefined(), &writable_strategy, &roots[5])
        || !ts_strategy_convert(vm, argc > 2 ? args[2] : mal_value_new_undefined(), &readable_strategy, &roots[6])) {
        goto done;
    }
    MalObject *prototype = ts_prototype_of(vm, new_target, callee);
    if (prototype == nullptr) goto done;
    roots[7] = mal_value_from_object(prototype);
    MalValue readable_type, writable_type;
    if (!ts_get_member(vm, roots[0], "cancel", &roots[4], true)
        || !ts_get_member(vm, roots[0], "flush", &roots[3], true)
        || !ts_get_member(vm, roots[0], "readableType", &readable_type, false)
        || !ts_get_member(vm, roots[0], "start", &roots[1], true)
        || !ts_get_member(vm, roots[0], "transform", &roots[2], true)
        || !ts_get_member(vm, roots[0], "writableType", &writable_type, false)) {
        goto done;
    }
    if (!mal_value_is_undefined(readable_type)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, (const byte *) "Invalid readableType specified");
        goto done;
    }
    if (!mal_value_is_undefined(writable_type)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, (const byte *) "Invalid writableType specified");
        goto done;
    }
    // ExtractHighWaterMark takes the readable side's first.
    if (!ts_strategy_high_water_mark(vm, &readable_strategy, 0)
        || !ts_strategy_high_water_mark(vm, &writable_strategy, 1)) {
        goto done;
    }
    result = ts_create(vm, prototype, ts_slot(callee, 0), roots[0], &writable_strategy, roots[5],
        &readable_strategy, roots[6], TS_ALGORITHM_JS, roots[1], roots[2], roots[3], roots[4]);
done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue ts_get_readable(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalReadableStreamObject *stream = ts_require(vm, self, MAL_TRANSFORM_STREAM,
        "TransformStream.prototype.readable called on an incompatible receiver");
    return stream == nullptr ? mal_value_new_undefined() : stream->as.transform.readable;
}

static MalValue ts_get_writable(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalReadableStreamObject *stream = ts_require(vm, self, MAL_TRANSFORM_STREAM,
        "TransformStream.prototype.writable called on an incompatible receiver");
    return stream == nullptr ? mal_value_new_undefined() : stream->as.transform.writable;
}

static MalReadableStreamObject *ts_require_controller(MalVm *vm, MalValue self) {
    return ts_require(vm, self, MAL_TRANSFORM_STREAM_DEFAULT_CONTROLLER,
        "TransformStreamDefaultController method called on an incompatible receiver");
}

static MalValue ts_controller_desired_size(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalReadableStreamObject *controller = ts_require_controller(vm, self);
    if (controller == nullptr) return mal_value_new_undefined();
    f64 desired = mal_readable_stream_default_controller_desired_size(
        ts_stream_of(controller)->as.transform.readable_controller);
    return isnan(desired) ? mal_value_new_null() : mal_value_from_f64_convert_nan(desired);
}

static MalValue ts_controller_enqueue(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    MalReadableStreamObject *controller = ts_require_controller(vm, self);
    if (controller == nullptr) return mal_value_new_undefined();
    ts_enqueue(vm, ts_stream_of(controller), argc > 0 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue ts_controller_error(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    MalReadableStreamObject *controller = ts_require_controller(vm, self);
    if (controller == nullptr) return mal_value_new_undefined();
    ts_error(vm, ts_stream_of(controller), argc > 0 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue ts_controller_terminate(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalReadableStreamObject *controller = ts_require_controller(vm, self);
    if (controller == nullptr) return mal_value_new_undefined();
    MalReadableStreamObject *stream = ts_stream_of(controller);
    mal_readable_stream_default_controller_close(vm, stream->as.transform.readable_controller);
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, (const byte *) "TransformStream terminated");
    MalValue error = ts_take_throw(vm);
    MalRootSpan root;
    mal_gc_root(&root, &error, 1);
    ts_error_writable_and_unblock(vm, stream, error);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue ts_illegal_constructor(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt; (void) callee;
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, (const byte *) "Illegal constructor");
    return mal_value_new_undefined();
}

/* TextEncoderStream / TextDecoderStream / CompressionStream / DecompressionStream wrap a
 * TransformStream whose transform runs natively. */

static MalReadableStreamObject *ts_any_wrapper(MalValue self) {
    if (!mal_value_is_readable_stream_object(self)) return nullptr;
    MalReadableStreamObject *cell = mal_value_to_readable_stream_object(self);
    switch (cell->kind) {
        case MAL_TEXT_ENCODER_STREAM:
        case MAL_TEXT_DECODER_STREAM:
        case MAL_COMPRESSION_STREAM:
        case MAL_DECOMPRESSION_STREAM:
            return cell;
        default:
            return nullptr;
    }
}

static MalValue ts_wrapper_side(MalVm *vm, MalValue self, bool readable) {
    MalReadableStreamObject *wrapper = ts_any_wrapper(self);
    if (wrapper == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, (const byte *) "Illegal invocation");
        return mal_value_new_undefined();
    }
    MalReadableStreamObject *inner = mal_value_to_readable_stream_object(wrapper->as.transform_wrapper.transform);
    return readable ? inner->as.transform.readable : inner->as.transform.writable;
}

static MalValue ts_wrapper_readable(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    return ts_wrapper_side(vm, self, true);
}

static MalValue ts_wrapper_writable(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    return ts_wrapper_side(vm, self, false);
}

static MalReadableStreamObject *ts_wrapper_controller(MalReadableStreamObject *wrapper) {
    MalReadableStreamObject *inner = mal_value_to_readable_stream_object(wrapper->as.transform_wrapper.transform);
    return mal_value_to_readable_stream_object(inner->as.transform.controller);
}

static MalValue ts_create_native(MalVm *vm, MalValue controller_prototype, u8 algorithm) {
    MalValue undefined = mal_value_new_undefined();
    TsStrategy writable_strategy = {.high_water_mark = 1, .has_high_water_mark = true};
    TsStrategy readable_strategy = {.high_water_mark = 0, .has_high_water_mark = true};
    return ts_create(vm, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]),
        controller_prototype, undefined, &writable_strategy, undefined, &readable_strategy, undefined,
        algorithm, undefined, undefined, undefined, undefined);
}

static MalValue ts_wrapper_new(MalVm *vm, MalReadableStreamKind kind, MalValue new_target, MalValue callee,
    u8 algorithm, MalTextDecoderState decoder_state, TsCodec *codec, void (*codec_free)(void *)) {
    MalValue roots[2] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, 2);
    MalValue result = mal_value_new_undefined();
    MalObject *prototype = ts_prototype_of(vm, new_target, callee);
    if (prototype == nullptr) {
        if (codec != nullptr) codec_free(codec);
        mal_gc_unroot(&root);
        return result;
    }
    MalReadableStreamObject *wrapper = ts_new_cell(vm, kind, prototype);
    roots[0] = mal_value_from_readable_stream_object(wrapper);
    roots[1] = ts_create_native(vm, ts_slot(callee, 0), algorithm);
    if (!ts_throwing(vm) && mal_value_is_readable_stream_object(roots[1])) {
        ts_store(wrapper, &wrapper->as.transform_wrapper.transform, roots[1]);
        MalReadableStreamObject *controller = ts_wrapper_controller(wrapper);
        controller->as.transform_controller.decoder_state = decoder_state;
        controller->as.transform_controller.codec = codec;
        controller->as.transform_controller.codec_free = codec_free;
        codec = nullptr;
        result = roots[0];
    }
    if (codec != nullptr) codec_free(codec);
    mal_gc_unroot(&root);
    return result;
}

static bool ts_enqueue_bytes(MalVm *vm, MalReadableStreamObject *stream, const byte *data, usize length);

/*
 * Encodes one chunk, carrying a trailing high surrogate into the next chunk; undefined
 * flushes. The stream's encoder is its own, so it never consults TextEncoder.prototype.
 */
static bool ts_encode_chunk(MalVm *vm, MalReadableStreamObject *controller, MalValue chunk) {
    MalReadableStreamObject *stream = ts_stream_of(controller);
    u32 pending = controller->as.transform_controller.pending_surrogate;
    controller->as.transform_controller.pending_surrogate = 0;
    MalString *string = nullptr;
    if (!mal_value_is_undefined(chunk) && !mal_vm_to_string(vm, chunk, &string)) return false;
    usize length = string == nullptr ? 0 : mal_string_length(string);
    bool carry = false;
    if (length > 0) {
        c16 last = mal_string_code_unit_at(string, length - 1);
        carry = last >= 0xd800 && last <= 0xdbff;
    }
    if (pending == 0 && !carry) {
        if (length == 0) return true;
        usize byte_length;
        byte *bytes = mal_string_to_utf8(string, &byte_length);
        if (bytes == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
        bool ok = ts_enqueue_bytes(vm, stream, bytes, byte_length);
        free(bytes);
        return ok;
    }
    MalTextBuffer text = {0};
    if (pending != 0) mal_text_buffer_push(&text, (c16) pending);
    if (string != nullptr) mal_text_buffer_append_string(&text, string);
    if (carry) {
        controller->as.transform_controller.pending_surrogate =
            mal_text_buffer_code_unit_at(&text, text.length - 1);
        mal_text_buffer_truncate(&text, text.length - 1);
    }
    if (text.length == 0) {
        mal_text_buffer_dispose(&text);
        return true;
    }
    MalString *joined = mal_text_buffer_finish(&vm->heap, &text);
    usize byte_length;
    byte *bytes = mal_string_to_utf8(joined, &byte_length);
    if (bytes == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    bool ok = ts_enqueue_bytes(vm, stream, bytes, byte_length);
    free(bytes);
    return ok;
}

static bool ts_decode_chunk(MalVm *vm, MalReadableStreamObject *controller, MalValue chunk, bool flush) {
    MalReadableStreamObject *stream = ts_stream_of(controller);
    MalValue decoded = mal_text_decoder_state_decode(
        vm, &controller->as.transform_controller.decoder_state, chunk, !flush);
    if (ts_throwing(vm)) return false;
    if (mal_value_is_string(decoded) && mal_string_length(mal_value_to_string(decoded)) > 0) {
        return ts_enqueue(vm, stream, decoded);
    }
    return true;
}

typedef struct TsZlibCodec {
    TsCodec base;
    MalZlibStream *stream;
    /** Compressed bytes of the chunk being inflated, kept until the decoder consumes them. */
    byte *input;
    usize input_length;
    usize input_offset;
    bool encode;
} TsZlibCodec;

static void ts_zlib_release_input(TsZlibCodec *codec) {
    free(codec->input);
    codec->input = nullptr;
    codec->input_length = 0;
    codec->input_offset = 0;
}

static void ts_zlib_free(void *codec) {
    TsZlibCodec *state = codec;
    mal_zlib_free(&state->stream);
    ts_zlib_release_input(state);
    free(state);
}

static bool ts_enqueue_bytes(MalVm *vm, MalReadableStreamObject *stream, const byte *data, usize length) {
    MalValue bytes = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &bytes, 1);
    MalValue length_value = mal_value_from_i32((i32) length);
    MalCompletion made = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_UINT8_CONSTRUCTOR],
        &length_value, 1);
    bool ok = made.kind != MAL_COMPLETION_THROW;
    if (ok) {
        bytes = made.value;
        MalTypedArrayObject *array = mal_value_to_typed_array_object(bytes);
        memcpy(array->buffer->data + array->byte_offset, data, length);
        ok = ts_enqueue(vm, stream, bytes);
    }
    mal_gc_unroot(&root);
    return ok;
}

static void ts_zlib_throw(MalVm *vm, i32 status) {
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, (const byte *) (status == MAL_ZLIB_STATUS_TRUNCATED
        ? "unexpected end of file" : "incorrect header check"));
}

typedef enum TsInflateResult : u8 {
    TS_INFLATE_DONE,
    TS_INFLATE_WAITING,
    TS_INFLATE_FAILED,
} TsInflateResult;

enum { TS_INFLATE_PIECE = 64 * 1024 };

static TsInflateResult ts_zlib_inflate(MalVm *vm, MalReadableStreamObject *controller, MalValue *pending);

static MalValue ts_zlib_resume(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalReadableStreamObject *controller = mal_value_to_readable_stream_object(ts_slot(callee, 0));
    MalValue pending = ts_slot(callee, 1);
    TsInflateResult result = controller->as.transform_controller.codec == nullptr
        ? TS_INFLATE_DONE : ts_zlib_inflate(vm, controller, &pending);
    if (result == TS_INFLATE_FAILED) ts_reject(vm, ts_slot(callee, 1), ts_take_throw(vm));
    else if (result == TS_INFLATE_DONE) ts_resolve(vm, ts_slot(callee, 1), mal_value_new_undefined());
    return mal_value_new_undefined();
}

/*
 * Inflates the kept input one piece per pull of the readable side. A small compressed
 * chunk can expand a thousandfold, so inflating it whole before anyone reads would grow
 * memory by its full output. While the readable side applies backpressure the work
 * waits on the next pull, and `pending` holds the promise the transform settles with.
 */
static TsInflateResult ts_zlib_inflate(MalVm *vm, MalReadableStreamObject *controller, MalValue *pending) {
    MalValue roots[3] = {mal_value_from_readable_stream_object(controller), *pending, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, 3);
    MalReadableStreamObject *stream = ts_stream_of(controller);
    TsZlibCodec *codec = controller->as.transform_controller.codec;
    byte *output = malloc(TS_INFLATE_PIECE);
    TsInflateResult result = TS_INFLATE_FAILED;
    if (output == nullptr) {
        mal_vm_throw_allocation_error(vm);
        goto done;
    }
    for (;;) {
        usize used = 0, consumed = 0, produced = 0;
        i32 status = MAL_ZLIB_STATUS_NEED_INPUT;
        bool drained = false;
        while (used < TS_INFLATE_PIECE) {
            status = mal_zlib_pump(codec->stream, (const uint8_t *) codec->input + codec->input_offset,
                codec->input_length - codec->input_offset, (uint8_t *) output + used, TS_INFLATE_PIECE - used, 0,
                &consumed, &produced);
            codec->input_offset += consumed;
            used += produced;
            drained = status < 0 || status == MAL_ZLIB_STATUS_STREAM_END
                || (status == MAL_ZLIB_STATUS_NEED_INPUT && codec->input_offset == codec->input_length)
                || (consumed == 0 && produced == 0 && status != MAL_ZLIB_STATUS_NEED_OUTPUT);
            if (drained) break;
        }
        if (status == MAL_ZLIB_STATUS_STREAM_END && codec->input_offset < codec->input_length) {
            status = MAL_ZLIB_STATUS_DATA_ERROR;
        }
        if (status < 0) {
            ts_zlib_throw(vm, status);
            goto done;
        }
        if (used > 0 && !ts_enqueue_bytes(vm, stream, output, used)) goto done;
        if (drained) {
            result = TS_INFLATE_DONE;
            goto done;
        }
        if (stream->as.transform.backpressure) {
            if (mal_value_is_undefined(roots[1])) roots[1] = ts_promise(vm);
            roots[2] = ts_function(vm, "", 0, ts_zlib_resume, roots, 2);
            mal_promise_perform_then(vm, ts_backpressure_change(vm, stream), roots[2], MAL_VALUE_UNDEFINED,
                MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED);
            *pending = roots[1];
            free(output);
            mal_gc_unroot(&root);
            return TS_INFLATE_WAITING;
        }
    }
done:
    free(output);
    ts_zlib_release_input(codec);
    mal_gc_unroot(&root);
    return result;
}

static bool ts_zlib_decompress_chunk(MalVm *vm, MalReadableStreamObject *controller, MalValue chunk,
    MalValue *pending) {
    TsZlibCodec *codec = controller->as.transform_controller.codec;
    MalBufferSourceSpan span = {0};
    if (mal_buffer_source_span(chunk, &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "The \"chunk\" argument must be of type ArrayBuffer, Buffer, TypedArray, or DataView");
        return false;
    }
    if (span.length == 0) return true;
    // The chunk's buffer stays with the caller, who may change or detach it while the work waits.
    codec->input = malloc(span.length);
    if (codec->input == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    mal_buffer_source_span_read(&span, 0, codec->input, span.length);
    codec->input_length = span.length;
    codec->input_offset = 0;
    return ts_zlib_inflate(vm, controller, pending) != TS_INFLATE_FAILED;
}

static bool ts_zlib_chunk(MalVm *vm, MalReadableStreamObject *controller, MalValue chunk, bool flush,
    MalValue *pending) {
    MalReadableStreamObject *stream = ts_stream_of(controller);
    TsZlibCodec *codec = controller->as.transform_controller.codec;
    bool encode = codec->encode;
    if (!encode && !flush) return ts_zlib_decompress_chunk(vm, controller, chunk, pending);
    MalBufferSourceSpan span = {0};
    if (!flush && mal_buffer_source_span(chunk, &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "The \"chunk\" argument must be of type ArrayBuffer, Buffer, TypedArray, or DataView");
        return false;
    }
    usize length = span.length;
    byte *copy = nullptr;
    if (length > 0) {
        copy = malloc(length);
        if (copy == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
        mal_buffer_source_span_read(&span, 0, copy, length);
    }
    usize capacity = 16384, used = 0, offset = 0;
    byte *output = malloc(capacity);
    i32 status = MAL_ZLIB_STATUS_NEED_INPUT;
    bool ok = output != nullptr;
    // Z_FINISH completes an encoder at flush; decoders confirm completeness through mal_zlib_finish.
    i32 mode = flush && encode ? 4 : 0;
    while (ok) {
        if (used == capacity) {
            byte *grown = realloc(output, capacity * 2);
            if (grown == nullptr) {
                ok = false;
                break;
            }
            output = grown;
            capacity *= 2;
        }
        usize consumed = 0, produced = 0;
        status = mal_zlib_pump(codec->stream, (const uint8_t *) (copy == nullptr ? nullptr : copy + offset), length - offset,
            (uint8_t *) (output + used), capacity - used, mode, &consumed, &produced);
        offset += consumed;
        used += produced;
        if (status < 0 || status == MAL_ZLIB_STATUS_STREAM_END) break;
        if (status == MAL_ZLIB_STATUS_NEED_INPUT && offset == length) break;
        if (consumed == 0 && produced == 0 && status != MAL_ZLIB_STATUS_NEED_OUTPUT) break;
    }
    free(copy);
    if (ok && flush && !encode && status >= 0 && status != MAL_ZLIB_STATUS_STREAM_END) {
        status = mal_zlib_finish(codec->stream);
    }
    if (!ok) {
        free(output);
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    if (status < 0) {
        free(output);
        ts_zlib_throw(vm, status);
        return false;
    }
    if (flush) {
        ts_zlib_free(codec);
        controller->as.transform_controller.codec = nullptr;
    }
    bool result = used == 0 || ts_enqueue_bytes(vm, stream, output, used);
    free(output);
    return result;
}

static MalValue ts_zlib_constructor(MalVm *vm, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee, bool encode, MalZlibCreate *create) {
    const char *name = encode ? "CompressionStream" : "DecompressionStream";
    if (mal_value_is_undefined(new_target)) {
        char message[96];
        snprintf(message, sizeof message, "Class constructor %s cannot be invoked without 'new'", name);
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, (const byte *) message);
        return mal_value_new_undefined();
    }
    MalString *format;
    if (!mal_vm_to_string(vm, argc > 0 ? args[0] : mal_value_new_undefined(), &format)) return mal_value_new_undefined();
    u32 kind = 0;
    if (mal_string_equals_ascii(format, (const byte *) "gzip")) kind = MAL_ZLIB_FORMAT_GZIP;
    else if (mal_string_equals_ascii(format, (const byte *) "deflate")) kind = MAL_ZLIB_FORMAT_ZLIB;
    else if (mal_string_equals_ascii(format, (const byte *) "deflate-raw")) kind = MAL_ZLIB_FORMAT_RAW;
    if (kind == 0) {
        MalTextBuffer text = {0};
        mal_text_buffer_append_ascii(&text, (const byte *) "The provided value '");
        mal_text_buffer_append_string(&text, format);
        mal_text_buffer_append_ascii(&text, (const byte *) "' is not a valid enum value of type CompressionFormat.");
        MalValue message = mal_value_from_string(mal_text_buffer_finish(&vm->heap, &text));
        MalRootSpan root;
        mal_gc_root(&root, &message, 1);
        mal_vm_throw_error_value(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message);
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    TsZlibCodec *codec = malloc(sizeof *codec);
    if (codec == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    *codec = (TsZlibCodec) {.base = {.chunk = ts_zlib_chunk}, .encode = encode};
    if (create(kind, -1, 15, &codec->stream) < 0 || codec->stream == nullptr) {
        ts_zlib_free(codec);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    return ts_wrapper_new(vm, encode ? MAL_COMPRESSION_STREAM : MAL_DECOMPRESSION_STREAM, new_target,
        callee, TS_ALGORITHM_CODEC, 0, &codec->base, ts_zlib_free);
}

static MalValue ts_compression_constructor(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) self;
    return ts_zlib_constructor(vm, args, argc, new_target, callee, true, mal_zlib_create_deflate_encoder);
}

static MalValue ts_decompression_constructor(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) self;
    return ts_zlib_constructor(vm, args, argc, new_target, callee, false, mal_zlib_create_deflate_decoder);
}

static MalValue ts_text_encoder_stream_constructor(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) self; (void) args; (void) argc;
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "Class constructor TextEncoderStream cannot be invoked without 'new'");
        return mal_value_new_undefined();
    }
    return ts_wrapper_new(vm, MAL_TEXT_ENCODER_STREAM, new_target, callee, TS_ALGORITHM_ENCODE, 0, nullptr, nullptr);
}

static MalValue ts_text_decoder_stream_constructor(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) self;
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            (const byte *) "Class constructor TextDecoderStream cannot be invoked without 'new'");
        return mal_value_new_undefined();
    }
    MalTextDecoderState decoder;
    if (!mal_text_decoder_state_init(vm, argc >= 1 ? args[0] : mal_value_new_undefined(),
            argc >= 2 ? args[1] : mal_value_new_undefined(), &decoder)) {
        return mal_value_new_undefined();
    }
    return ts_wrapper_new(vm, MAL_TEXT_DECODER_STREAM, new_target, callee, TS_ALGORITHM_DECODE, decoder, nullptr, nullptr);
}

static MalValue ts_pipe_native(
    MalVm *vm, MalValue source, u8 algorithm, MalTextDecoderState decoder) {
    MalValue undefined = mal_value_new_undefined();
    MalValue roots[] = {source, undefined};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *streams = mal_web_streams_ensure(vm);
    MalValue result = undefined;
    if (streams != nullptr) {
        roots[1] = ts_create_native(vm, undefined, algorithm);
        if (!ts_throwing(vm)) {
            MalReadableStreamObject *transform = mal_value_to_readable_stream_object(roots[1]);
            MalReadableStreamObject *controller =
                mal_value_to_readable_stream_object(transform->as.transform.controller);
            controller->as.transform_controller.decoder_state = decoder;
            mal_readable_stream_pipe_to(vm, roots[0], transform->as.transform.writable);
            result = transform->as.transform.readable;
        }
    }
    mal_gc_unroot(&root);
    return result;
}

MalValue mal_readable_stream_create_proxy(MalVm *vm, MalValue source) {
    if (!mal_readable_stream_is_stream(source) || mal_readable_stream_is_locked(source)
        || mal_readable_stream_is_disturbed(source)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Cannot proxy an unusable body stream");
        return mal_value_new_undefined();
    }
    return ts_pipe_native(vm, source, TS_ALGORITHM_JS, 0);
}

MalValue mal_readable_stream_decode_text(MalVm *vm, MalValue source) {
    MalValue undefined = mal_value_new_undefined();
    MalTextDecoderState decoder;
    if (!mal_text_decoder_state_init(vm, undefined, undefined, &decoder))
        return undefined;
    return ts_pipe_native(vm, source, TS_ALGORITHM_DECODE, decoder);
}

static MalReadableStreamObject *ts_text_stream_controller(MalVm *vm, MalValue self, MalReadableStreamKind kind) {
    MalReadableStreamObject *wrapper = ts_cell(self, kind);
    if (wrapper == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, (const byte *) "Illegal invocation");
        return nullptr;
    }
    return ts_wrapper_controller(wrapper);
}

static MalValue ts_encoder_stream_encoding(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    if (ts_text_stream_controller(vm, self, MAL_TEXT_ENCODER_STREAM) == nullptr) return mal_value_new_undefined();
    return mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "utf-8"));
}

static MalValue ts_decoder_stream_encoding(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalReadableStreamObject *controller = ts_text_stream_controller(vm, self, MAL_TEXT_DECODER_STREAM);
    if (controller == nullptr) return mal_value_new_undefined();
    return mal_text_decoder_state_encoding(vm, controller->as.transform_controller.decoder_state);
}

static MalValue ts_decoder_stream_fatal(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalReadableStreamObject *controller = ts_text_stream_controller(vm, self, MAL_TEXT_DECODER_STREAM);
    if (controller == nullptr) return mal_value_new_undefined();
    return mal_value_new_boolean(mal_text_decoder_state_fatal(controller->as.transform_controller.decoder_state));
}

static MalValue ts_decoder_stream_ignore_bom(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalReadableStreamObject *controller = ts_text_stream_controller(vm, self, MAL_TEXT_DECODER_STREAM);
    if (controller == nullptr) return mal_value_new_undefined();
    return mal_value_new_boolean(mal_text_decoder_state_ignore_bom(controller->as.transform_controller.decoder_state));
}

static void ts_define_getter(MalVm *vm, MalObject *prototype, const char *name, MalNativeFunctionCallback callback) {
    char display[64];
    snprintf(display, sizeof display, "get %s", name);
    MalPropertyDesc desc = {
        .flags = MAL_PROPERTY_ACCESSOR | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE,
        .value = mal_value_new_undefined(),
        .getter = ts_function(vm, display, 0, callback, nullptr, 0),
        .setter = mal_value_new_undefined(),
    };
    mal_object_define_own(prototype, ts_key(vm, name), &desc);
}

// Every constructor carries the TransformStreamDefaultController prototype in slot 0.
static MAL_RARELY_RUN MalObject *ts_install_class(MalVm *vm, MalObject *global_this, const char *name, i32 length,
    MalNativeFunctionCallback callback, MalValue *roots, MalValue controller_prototype) {
    MalObject *prototype = mal_object_new(&vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
    roots[0] = mal_value_from_object(prototype);
    MalNativeFunctionObject *constructor = mal_native_function_object_new_with_slots_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) name), length, callback, &controller_prototype, 1);
    mal_native_function_object_set_constructor(constructor);
    mal_native_function_object_set_handles_new_target_prototype(constructor);
    roots[1] = mal_value_from_native_function_object(constructor);
    mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) "prototype", roots[0], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, (const byte *) "constructor", roots[1],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    MalPropertyDesc tag = mal_intrinsic_data_desc(mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) name)),
        MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(prototype, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG), &tag);
    mal_intrinsic_define_data(vm, global_this, (const byte *) name, roots[1],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    return prototype;
}

static void ts_define_method(MalVm *vm, MalObject *prototype, const char *name, i32 length,
    MalNativeFunctionCallback callback) {
    mal_intrinsic_define_data(vm, prototype, (const byte *) name, ts_function(vm, name, length, callback, nullptr, 0),
        TS_VISIBLE);
}

#define MAL_TRANSFORM_STREAM_1(X) \
    X(transform_stream_1_desiredSize, "desiredSize", ts_define_getter, ts_controller_desired_size) \
    X(transform_stream_1_enqueue, "enqueue", ts_define_method, 0, ts_controller_enqueue) \
    X(transform_stream_1_error, "error", ts_define_method, 0, ts_controller_error) \
    X(transform_stream_1_terminate, "terminate", ts_define_method, 0, ts_controller_terminate)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(transform_stream_1, MAL_TRANSFORM_STREAM_1)
#undef MAL_TRANSFORM_STREAM_1

#define MAL_TRANSFORM_STREAM_2(X) \
    X(transform_stream_2_readable, "readable", ts_define_getter, ts_get_readable) \
    X(transform_stream_2_writable, "writable", ts_define_getter, ts_get_writable)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(transform_stream_2, MAL_TRANSFORM_STREAM_2)
#undef MAL_TRANSFORM_STREAM_2

#define MAL_TRANSFORM_STREAM_3(X) \
    X(transform_stream_3_encoding, "encoding", ts_define_getter, ts_encoder_stream_encoding) \
    X(transform_stream_3_readable, "readable", ts_define_getter, ts_wrapper_readable) \
    X(transform_stream_3_writable, "writable", ts_define_getter, ts_wrapper_writable)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(transform_stream_3, MAL_TRANSFORM_STREAM_3)
#undef MAL_TRANSFORM_STREAM_3

#define MAL_TRANSFORM_STREAM_4(X) \
    X(transform_stream_4_encoding, "encoding", ts_define_getter, ts_decoder_stream_encoding) \
    X(transform_stream_4_fatal, "fatal", ts_define_getter, ts_decoder_stream_fatal) \
    X(transform_stream_4_ignoreBOM, "ignoreBOM", ts_define_getter, ts_decoder_stream_ignore_bom) \
    X(transform_stream_4_readable, "readable", ts_define_getter, ts_wrapper_readable) \
    X(transform_stream_4_writable, "writable", ts_define_getter, ts_wrapper_writable)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(transform_stream_4, MAL_TRANSFORM_STREAM_4)
#undef MAL_TRANSFORM_STREAM_4

MAL_RARELY_RUN void mal_transform_stream_install(MalVm *vm, MalObject *global_this) {
    MalValue roots[3] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, 3);
    MalValue undefined = mal_value_new_undefined();
    MalObject *controller = ts_install_class(vm, global_this, "TransformStreamDefaultController", 0,
        ts_illegal_constructor, roots, undefined);
    roots[2] = mal_value_from_object(controller);
    mal_builtin_members_define(vm, controller, MAL_BUILTIN_MEMBER_transform_stream_1);
    MalObject *stream = ts_install_class(vm, global_this, "TransformStream", 0, ts_constructor, roots, roots[2]);
    mal_builtin_members_define(vm, stream, MAL_BUILTIN_MEMBER_transform_stream_2);
    MalObject *encoder = ts_install_class(vm, global_this, "TextEncoderStream", 0,
        ts_text_encoder_stream_constructor, roots, roots[2]);
    mal_builtin_members_define(vm, encoder, MAL_BUILTIN_MEMBER_transform_stream_3);
    MalObject *decoder = ts_install_class(vm, global_this, "TextDecoderStream", 0,
        ts_text_decoder_stream_constructor, roots, roots[2]);
    mal_builtin_members_define(vm, decoder, MAL_BUILTIN_MEMBER_transform_stream_4);
    mal_gc_unroot(&root);
}

static bool web_streams_build(MalVm *vm, MalObject *exports) {
    if (mal_web_events_ensure(vm) == nullptr || mal_web_encoding_ensure(vm) == nullptr) return false;
    mal_readable_stream_install(vm, exports);
    mal_writable_stream_install(vm, exports);
    mal_transform_stream_install(vm, exports);
    return true;
}

MAL_WEB_GROUP_DEFINE(streams, MAL_WEB_GROUP_STREAMS, web_streams_build)

static const struct {
    const char *name;
    MalNativeFunctionCallback constructor;
} compression_classes[] = {
    {"CompressionStream", ts_compression_constructor},
    {"DecompressionStream", ts_decompression_constructor},
};

MalObject *mal_web_compression_ensure(MalVm *vm) {
    MalObject *streams = mal_web_streams_ensure(vm);
    if (streams == nullptr ||
        !mal_value_is_undefined(mal_web_group_export(vm, streams, compression_classes[0].name))) {
        return streams;
    }
    MalValue controller = mal_web_group_export(vm, streams, "TransformStreamDefaultController");
    MalValue roots[] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, mal_vm_function_prototype(vm, controller)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    for (usize i = 0; i < countof(compression_classes); i++) {
        MalObject *prototype = ts_install_class(vm, streams, compression_classes[i].name, 1,
            compression_classes[i].constructor, roots, roots[2]);
        ts_define_getter(vm, prototype, "readable", ts_wrapper_readable);
        ts_define_getter(vm, prototype, "writable", ts_wrapper_writable);
    }
    mal_gc_unroot(&root);
    return streams;
}

void mal_host_install_web_compression(MalVm *vm, const MalHostInstallSlot *slots,
    i32 count, const MalHostLaunchContext *launch) {
    (void) slots;
    (void) count;
    (void) launch;
    MalObject *streams = mal_web_compression_ensure(vm);
    if (streams == nullptr) return;
    MalObject *global_this = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]);
    for (usize i = 0; i < countof(compression_classes); i++) {
        const char *name = compression_classes[i].name;
        mal_intrinsic_define_data(vm, global_this, (const byte *) name,
            mal_web_group_export(vm, streams, name), MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    }
}

/* A deserialized TransformStream: the transferred ends, with no controller. */
MalValue mal_transform_stream_from_transferred(MalVm *vm, MalValue readable, MalValue writable) {
    MalValue roots[3] = {readable, writable, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *streams = mal_web_streams_ensure(vm);
    MalValue result = mal_value_new_undefined();
    if (streams != nullptr) {
        roots[2] = mal_vm_function_prototype(vm, mal_web_group_export(vm, streams, "TransformStream"));
        MalReadableStreamObject *stream = ts_new_cell(vm, MAL_TRANSFORM_STREAM, mal_value_to_object(roots[2]));
        stream->as.transform.readable = roots[0];
        stream->as.transform.writable = roots[1];
        result = mal_value_from_readable_stream_object(stream);
    }
    mal_gc_unroot(&root);
    return result;
}
