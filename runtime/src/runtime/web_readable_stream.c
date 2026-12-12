#include "builtin_members.h"
#include "web_readable_stream_object.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

#include "array_buffer_object.h"
#include "ascii.h"
#include "builtin_async_generator.h"
#include "builtin_async_iterator.h"
#include "builtin_data_view.h"
#include "builtin_promise.h"
#include "function_object.h"
#include "gc.h"
#include "intrinsics.h"
#include "microtask.h"
#include "promise_object.h"
#include "typed_array_object.h"
#include "value.h"
#include "vm.h"
#include "vm_ops.h"
#include "web_events_object.h"

static void rs_call_pull_if_needed(MalVm *vm, MalReadableStreamObject *controller);
static void rs_invalidate_byob_request(MalReadableStreamObject *controller);
static MalValue rs_controller_enqueue_kind(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalReadableStreamKind kind,
    const byte *message, bool owned_byte_chunk);
static MalReadableStreamObject *rs_acquire_reader(
    MalVm *vm, MalReadableStreamObject *stream, MalObject *prototype);
static MalReadableStreamObject *rs_acquire_reader_kind(MalVm *vm,
    MalReadableStreamObject *stream, MalObject *prototype,
    MalReadableStreamKind kind);
static MalValue rs_transfer_typed_array_view(MalVm *vm, MalValue view);
static void rs_byte_controller_respond(MalVm *vm, MalValue self, u32 requested);
static bool rs_byte_controller_fill_pull_intos(MalVm *vm,
    MalReadableStreamObject *controller, MalReadableStreamObject *reader, MalValue chunk);

/* Drops the pull-into descriptor a released reader left, as clearing the pending
 * pull-intos on error or cancel does. */
static void rs_clear_orphaned_pull_into(MalReadableStreamObject *controller) {
    mal_gc_write_barrier(controller->as.controller.orphaned_pull_into_view);
    controller->as.controller.orphaned_pull_into_view = mal_value_new_undefined();
    controller->as.controller.orphaned_bytes_filled = 0;
    controller->as.controller.orphaned_buffer_byte_length = 0;
}

static MalCompletion rs_normal(void) {
    return (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
}

static MalValue rs_take_type_error(MalVm *vm, const byte *message) {
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message);
    MalValue error = vm->completion.value;
    vm->completion = rs_normal();
    return error;
}

static MalValue rs_take_range_error(MalVm *vm, const byte *message) {
    mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, message);
    MalValue error = vm->completion.value;
    vm->completion = rs_normal();
    return error;
}

static MalReadableStreamObject *rs_new(
    MalVm *vm, MalReadableStreamKind kind, MalObject *prototype) {
    MalReadableStreamObject *object = mal_heap_alloc(
        &vm->heap, sizeof(MalReadableStreamObject), MAL_HEAP_READABLE_STREAM_OBJECT);
    mal_object_init(&vm->heap, &object->object, MAL_HEAP_READABLE_STREAM_OBJECT, prototype);
    object->kind = kind;
    return object;
}

static bool rs_is_kind(MalValue value, MalReadableStreamKind kind) {
    return mal_value_is_readable_stream_object(value) &&
        mal_value_to_readable_stream_object(value)->kind == kind;
}

static bool rs_is_controller_kind(MalValue value) {
    return rs_is_kind(value, MAL_READABLE_STREAM_DEFAULT_CONTROLLER) ||
        rs_is_kind(value, MAL_READABLE_BYTE_STREAM_CONTROLLER);
}

static MalReadableStreamObject *rs_require(
    MalVm *vm, MalValue value, MalReadableStreamKind kind, const byte *message) {
    if (!rs_is_kind(value, kind)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message);
        return nullptr;
    }
    return mal_value_to_readable_stream_object(value);
}

static MalPromiseObject *rs_new_promise(MalVm *vm) {
    return mal_promise_object_new(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE]));
}

static void rs_resolve_promise(MalVm *vm, MalValue promise, MalValue resolution) {
    mal_promise_settle_direct(vm, promise,
        vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR], false, resolution);
}

static MalValue rs_resolved_promise(MalVm *vm, MalValue value) {
    MalValue roots[2] = {value, mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    roots[1] = mal_value_from_promise_object(rs_new_promise(vm));
    rs_resolve_promise(vm, roots[1], roots[0]);
    mal_gc_unroot(&span);
    return roots[1];
}

static MalValue rs_rejected_promise(MalVm *vm, MalValue reason) {
    MalValue roots[2] = {reason, mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    roots[1] = mal_value_from_promise_object(rs_new_promise(vm));
    mal_promise_reject(vm, mal_value_to_promise_object(roots[1]), roots[0]);
    mal_gc_unroot(&span);
    return roots[1];
}

static MalValue rs_rejected_type_error(MalVm *vm, const byte *message) {
    MalValue error = rs_take_type_error(vm, message);
    return rs_rejected_promise(vm, error);
}

static bool rs_byob_view_is_valid(MalVm *vm, MalValue view,
    MalTypedArrayObject **array_out, MalBufferSourceSpan *span_out) {
    if (!mal_value_is_typed_array_object(view) &&
        !mal_value_is_data_view_object(view)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStreamBYOBReader.read requires an ArrayBufferView");
        return false;
    }
    if (mal_buffer_source_span(view, span_out) != MAL_BUFFER_SOURCE_SPAN_OK) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStreamBYOBReader.read requires an attached ArrayBufferView");
        return false;
    }
    // WebIDL ArrayBufferView without [AllowShared]: stream buffers are always
    // transferable private memory, so no stream path copies into shared bytes.
    if (span_out->shared) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStreamBYOBReader.read does not accept a SharedArrayBuffer view");
        return false;
    }
    if (span_out->length == 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStreamBYOBReader.read requires a non-empty TypedArray");
        return false;
    }
    *array_out = mal_value_is_typed_array_object(view)
        ? mal_value_to_typed_array_object(view) : nullptr;
    return true;
}

static MalValue rs_byob_result_view(
    MalVm *vm, MalTypedArrayObject *destination, u32 byte_length,
    bool data_view) {
    if (data_view) {
        return mal_value_from_data_view_object(mal_data_view_object_new(
            &vm->heap,
            mal_value_to_object(
                vm->intrinsics[MAL_INTRINSIC_DATA_VIEW_PROTOTYPE]),
            destination->buffer, destination->byte_offset, byte_length,
            false));
    }
    u32 element_size = mal_typed_array_element_size(destination->kind);
    return mal_value_from_typed_array_object(mal_typed_array_object_new(
        &vm->heap,
        mal_object_prototype(&destination->object), destination->buffer, destination->kind,
        destination->byte_offset, byte_length / element_size, false));
}

/*
 * TransferArrayBuffer: a new fixed-length buffer takes the source's bytes and the source
 * detaches. The store moves rather than copies, so a BYOB read's view and the byte
 * chunks a source enqueues pass through the stream without a copy of their buffer.
 */
static MalArrayBufferObject *rs_transfer_array_buffer(MalVm *vm, MalArrayBufferObject *source) {
    if (source->detached || source->shared ||
        source->immutable || mal_array_buffer_object_is_pinned(source)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "A byte stream cannot transfer this ArrayBuffer");
        return nullptr;
    }
    return mal_array_buffer_object_move_store(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]),
        source, source->byte_length, source->byte_length, false, false);
}

static MalValue rs_transfer_byob_view(
    MalVm *vm, MalValue view, bool *data_view_out) {
    *data_view_out = mal_value_is_data_view_object(view);
    if (!*data_view_out) {
        return rs_transfer_typed_array_view(vm, view);
    }
    MalDataViewObject *source = mal_value_to_data_view_object(view);
    u32 byte_offset = mal_data_view_object_byte_offset(source);
    u32 byte_length = mal_data_view_object_byte_length(source);
    MalValue roots[2] = {view, mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    MalArrayBufferObject *transferred =
        rs_transfer_array_buffer(vm, mal_data_view_object_buffer(source));
    MalValue result = mal_value_new_undefined();
    if (transferred != nullptr) {
        roots[1] = mal_value_from_array_buffer_object(transferred);
        result = mal_value_from_typed_array_object(
            mal_typed_array_object_new(&vm->heap,
                mal_value_to_object(vm->intrinsics[
                    MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]),
                transferred, MAL_TA_UINT8, byte_offset, byte_length, false));
    }
    mal_gc_unroot(&span);
    return result;
}

static MalValue rs_transfer_typed_array_view(MalVm *vm, MalValue view) {
    MalTypedArrayObject *source = mal_value_to_typed_array_object(view);
    MalValue roots[2] = {view, mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    MalArrayBufferObject *transferred = rs_transfer_array_buffer(vm, source->buffer);
    MalValue result = mal_value_new_undefined();
    if (transferred != nullptr) {
        roots[1] = mal_value_from_array_buffer_object(transferred);
        result = mal_value_from_typed_array_object(mal_typed_array_object_new(
            &vm->heap, mal_object_prototype(&source->object), transferred, source->kind,
            source->byte_offset, source->length, source->length_tracking));
    }
    mal_gc_unroot(&span);
    return result;
}

static MalReadableStreamObject *rs_controller_for(MalReadableStreamObject *stream) {
    return mal_value_to_readable_stream_object(stream->as.stream.controller);
}

static MalReadableStreamObject *rs_reader_for(MalReadableStreamObject *stream) {
    if (mal_value_is_undefined(stream->as.stream.reader)) {
        return nullptr;
    }
    return mal_value_to_readable_stream_object(stream->as.stream.reader);
}

bool mal_readable_stream_controller_has_pending_reads(MalValue value) {
    if (!rs_is_controller_kind(value)) return false;
    MalReadableStreamObject *controller = mal_value_to_readable_stream_object(value);
    MalReadableStreamObject *stream =
        mal_value_to_readable_stream_object(controller->as.controller.stream);
    MalReadableStreamObject *reader = rs_reader_for(stream);
    return reader != nullptr && reader->as.reader.requests_head != nullptr;
}

static void rs_clear_algorithms_kind(
    MalReadableStreamObject *controller, bool invalidate_byob_request) {
    mal_gc_write_barrier(controller->as.controller.underlying_source);
    mal_gc_write_barrier(controller->as.controller.pull_method);
    mal_gc_write_barrier(controller->as.controller.cancel_method);
    mal_gc_write_barrier(controller->as.controller.size_algorithm);
    controller->as.controller.underlying_source = mal_value_new_undefined();
    controller->as.controller.pull_method = mal_value_new_undefined();
    controller->as.controller.cancel_method = mal_value_new_undefined();
    controller->as.controller.size_algorithm = mal_value_new_undefined();
    if (invalidate_byob_request) {
        rs_invalidate_byob_request(controller);
    }
}

static void rs_clear_algorithms(MalReadableStreamObject *controller) {
    rs_clear_algorithms_kind(controller, true);
}

/*
 * Drained entries go on a per-controller free list for later enqueues instead of a
 * malloc/free pair per chunk. A source commonly enqueues a burst per pull, so the list
 * holds up to a burst's worth; the bound keeps a stream that once queued deeply from
 * pinning that memory. Readers and writable controllers keep one spare request node.
 */
enum { RS_SPARE_ENTRY_LIMIT = 64 };

static MalReadableStreamQueueEntry *rs_entry_new(MalReadableStreamObject *controller) {
    MalReadableStreamQueueEntry *entry = controller->as.controller.spare_entries;
    if (entry == nullptr) return malloc(sizeof *entry);
    controller->as.controller.spare_entries = entry->next;
    controller->as.controller.spare_entry_count--;
    return entry;
}

static void rs_entry_release(MalReadableStreamObject *controller, MalReadableStreamQueueEntry *entry) {
    mal_gc_write_barrier(entry->chunk);
    if (controller->as.controller.spare_entry_count < RS_SPARE_ENTRY_LIMIT) {
        entry->next = controller->as.controller.spare_entries;
        controller->as.controller.spare_entries = entry;
        controller->as.controller.spare_entry_count++;
    } else {
        free(entry);
    }
}

static void rs_entry_pool_free(MalReadableStreamObject *controller) {
    MalReadableStreamQueueEntry *entry = controller->as.controller.spare_entries;
    while (entry != nullptr) {
        MalReadableStreamQueueEntry *next = entry->next;
        free(entry);
        entry = next;
    }
    controller->as.controller.spare_entries = nullptr;
    controller->as.controller.spare_entry_count = 0;
}

static void rs_queue_clear(MalReadableStreamObject *controller) {
    MalReadableStreamQueueEntry *entry = controller->as.controller.queue_head;
    while (entry != nullptr) {
        MalReadableStreamQueueEntry *next = entry->next;
        rs_entry_release(controller, entry);
        entry = next;
    }
    controller->as.controller.queue_head = nullptr;
    controller->as.controller.queue_tail = nullptr;
    controller->as.controller.queue_total_size = 0;
}

static void rs_queue_append(MalReadableStreamObject *controller,
    MalValue chunk, usize byte_offset, f64 queue_size) {
    MalReadableStreamQueueEntry *entry = rs_entry_new(controller);
    entry->next = nullptr;
    entry->chunk = chunk;
    entry->size = queue_size;
    entry->byte_offset = byte_offset;
    if (controller->as.controller.queue_tail == nullptr) {
        controller->as.controller.queue_head = entry;
    } else {
        controller->as.controller.queue_tail->next = entry;
    }
    controller->as.controller.queue_tail = entry;
    controller->as.controller.queue_total_size += queue_size;
    mal_gc_card(&controller->object.header, chunk);
}

static void rs_request_remove(
    MalReadableStreamObject *reader, MalReadableStreamReadRequest *request) {
    reader->as.reader.requests_head = request->next;
    if (reader->as.reader.requests_head == nullptr) {
        reader->as.reader.requests_tail = nullptr;
    }
    mal_gc_write_barrier(request->promise);
    mal_gc_write_barrier(request->steps);
    mal_gc_write_barrier(request->context);
    mal_gc_write_barrier(request->view);
    if (reader->as.reader.spare_request == nullptr) {
        reader->as.reader.spare_request = request;
    } else {
        free(request);
    }
}

/*
 * A ReadableStreamReadResult for read(). WebIDL converts the dictionary member by member in
 * lexicographic order, so `done` comes before `value`, as in Node. Every result shares one
 * shape, so a page's property accesses on them stay monomorphic.
 */
static MalValue rs_read_result(MalVm *vm, MalValue value, bool done) {
    if (vm->read_result_shape == nullptr) {
        MalString *keys[2] = {
            mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_DONE),
            mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_VALUE),
        };
        vm->read_result_shape = mal_shape_from_string_keys(&vm->heap, keys, 2);
    }
    MalValue values[2] = {mal_value_new_boolean(done), value};
    MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    // Allocation cannot collect before the local value pair is copied into the cell.
    return mal_value_from_object(mal_object_new_shaped(&vm->heap, prototype, vm->read_result_shape, values, 2));
}

/* A native read request's steps, which hold one handler per outcome. */
enum {
    RS_READ_CHUNK,
    RS_READ_CLOSE,
    RS_READ_ERROR,
    RS_READ_STEP_COUNT,
};

static MalValue rs_read_steps_holder(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) vm;
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    return mal_value_new_undefined();
}

MalValue mal_readable_stream_read_steps_new(MalVm *vm, MalValue owner,
    MalNativeFunctionCallback chunk, MalNativeFunctionCallback close,
    MalNativeFunctionCallback error) {
    MalNativeFunctionCallback callbacks[RS_READ_STEP_COUNT] = {chunk, close, error};
    MalValue roots[RS_READ_STEP_COUNT + 1] = {owner};
    for (i32 index = 1; index <= RS_READ_STEP_COUNT; index++) roots[index] = mal_value_new_undefined();
    MalRootSpan span;
    mal_gc_root(&span, roots, RS_READ_STEP_COUNT + 1);
    MalObject *fn_proto = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    for (i32 step = 0; step < RS_READ_STEP_COUNT; step++) {
        roots[step + 1] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
            &vm->heap, fn_proto, mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_EMPTY), callbacks[step], &roots[0], 1));
    }
    MalValue steps = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
        &vm->heap, fn_proto, mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_EMPTY), rs_read_steps_holder,
        &roots[1], RS_READ_STEP_COUNT));
    mal_gc_unroot(&span);
    return steps;
}

/*
 * Queues one of a native read request's steps where read()'s promise reaction would
 * run, with `promise` as the capability its result resolves, if defined. A read-into
 * request's close steps take the empty view of a closed stream, or undefined after a
 * cancel; a read request's close steps take undefined.
 */
static void rs_read_steps_run(MalVm *vm, MalValue steps, MalValue promise, i32 step, MalValue argument) {
    MalValue handler = mal_native_function_object_get_slot(mal_value_to_native_function_object(steps), step);
    mal_vm_enqueue_reaction_job(vm, handler, step == RS_READ_ERROR, promise,
        mal_value_is_undefined(promise) ? promise : vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR],
        argument);
}

/*
 * Removes the reader's first request and runs its chunk, close or error steps. read()'s
 * steps settle its promise, with a {value, done} result for a chunk or a close.
 */
static void rs_request_settle(MalVm *vm, MalReadableStreamObject *reader, i32 step, MalValue value) {
    MalReadableStreamReadRequest *request = reader->as.reader.requests_head;
    MalValue roots[4] = {request->promise, request->steps, request->context, value};
    MalRootSpan span;
    mal_gc_root(&span, roots, 4);
    rs_request_remove(reader, request);
    if (!mal_value_is_undefined(roots[1])) {
        MalAsyncContextScope scope;
        mal_async_context_scope_enter(vm, &scope,
            mal_value_is_undefined(roots[2]) ? nullptr : (MalAsyncContext *) mal_value_to_heap(roots[2]));
        // An auto-allocated default read closes with its empty view, which only read()'s
        // {value, done} result reports.
        if (step == RS_READ_CLOSE && reader->kind != MAL_READABLE_STREAM_BYOB_READER) {
            roots[3] = mal_value_new_undefined();
        }
        rs_read_steps_run(vm, roots[1], roots[0], step, roots[3]);
        mal_async_context_scope_exit(vm, &scope);
    } else if (step == RS_READ_ERROR) {
        mal_promise_reject(vm, mal_value_to_promise_object(roots[0]), roots[3]);
    } else {
        roots[3] = rs_read_result(vm, roots[3], step == RS_READ_CLOSE);
        rs_resolve_promise(vm, roots[0], roots[3]);
    }
    mal_gc_unroot(&span);
}

static void rs_close_stream(MalVm *vm, MalReadableStreamObject *stream) {
    if (stream->as.stream.state != MAL_READABLE_STREAM_READABLE) {
        return;
    }
    MalReadableStreamObject *controller = rs_controller_for(stream);
    MalReadableStreamObject *reader = rs_reader_for(stream);
    bool preserve_byob_request = controller->kind ==
            MAL_READABLE_BYTE_STREAM_CONTROLLER &&
        reader != nullptr && reader->as.reader.requests_head != nullptr &&
        mal_value_is_typed_array_object(reader->as.reader.requests_head->view);
    stream->as.stream.state = MAL_READABLE_STREAM_CLOSED;
    rs_clear_algorithms_kind(controller, !preserve_byob_request);
    rs_entry_pool_free(controller);

    if (reader == nullptr) {
        return;
    }
    mal_promise_fulfill(
        vm, mal_value_to_promise_object(reader->as.reader.closed_promise), mal_value_new_undefined());
    if (preserve_byob_request) {
        return;
    }
    while (reader->as.reader.requests_head != nullptr) {
        MalReadableStreamReadRequest *request = reader->as.reader.requests_head;
        MalValue value = mal_value_new_undefined();
        if (!mal_value_is_undefined(request->view)) {
            value = rs_byob_result_view(
                vm, mal_value_to_typed_array_object(request->view), 0,
                request->data_view);
        }
        rs_request_settle(vm, reader, RS_READ_CLOSE, value);
    }
}

MalValue mal_readable_stream_from_bytes(
    MalVm *vm, const byte *bytes, usize length) {
    if (length > UINT32_MAX) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "ReadableStream byte source is too large");
        return mal_value_new_undefined();
    }
    MalValue roots[4] = {
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 4);

    MalReadableStreamObject *stream = rs_new(vm, MAL_READABLE_STREAM,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_READABLE_STREAM_PROTOTYPE]));
    roots[0] = mal_value_from_readable_stream_object(stream);
    stream->as.stream.state = MAL_READABLE_STREAM_READABLE;
    stream->as.stream.controller = mal_value_new_undefined();
    stream->as.stream.reader = mal_value_new_undefined();
    stream->as.stream.stored_error = mal_value_new_undefined();
    stream->as.stream.disturbed = false;
    stream->as.stream.byte_stream = true;

    MalReadableStreamObject *controller = rs_new(vm,
        MAL_READABLE_STREAM_DEFAULT_CONTROLLER,
        mal_value_to_object(vm->intrinsics[
            MAL_INTRINSIC_READABLE_STREAM_DEFAULT_CONTROLLER_PROTOTYPE]));
    roots[1] = mal_value_from_readable_stream_object(controller);
    controller->as.controller.stream = roots[0];
    controller->as.controller.underlying_source = mal_value_new_undefined();
    controller->as.controller.pull_method = mal_value_new_undefined();
    controller->as.controller.cancel_method = mal_value_new_undefined();
    controller->as.controller.size_algorithm = mal_value_new_undefined();
    controller->as.controller.byob_request = mal_value_new_undefined();
    controller->as.controller.orphaned_pull_into_view = mal_value_new_undefined();
    controller->as.controller.pull_fulfilled = mal_value_new_undefined();
    controller->as.controller.pull_rejected = mal_value_new_undefined();
    controller->as.controller.pull_context = mal_value_new_undefined();
    controller->as.controller.orphaned_bytes_filled = 0;
    controller->as.controller.orphaned_buffer_byte_length = 0;
    controller->as.controller.queue_head = nullptr;
    controller->as.controller.queue_tail = nullptr;
    controller->as.controller.spare_entries = nullptr;
    controller->as.controller.spare_entry_count = 0;
    controller->as.controller.queue_total_size = length == 0 ? 0 : 1;
    controller->as.controller.high_water_mark = 1;
    controller->as.controller.auto_allocate_chunk_size = 0;
    controller->as.controller.started = true;
    controller->as.controller.close_requested = true;
    controller->as.controller.pulling = false;
    controller->as.controller.pull_again = false;
    controller->as.controller.source_completes_pulls = false;
    stream->as.stream.controller = roots[1];
    mal_gc_card(&stream->object.header, roots[1]);

    if (length == 0) {
        rs_close_stream(vm, stream);
        MalValue result = roots[0];
        mal_gc_unroot(&span);
        return result;
    }

    MalArrayBufferObject *buffer = mal_array_buffer_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]),
        (u32) length, (u32) length, false, false);
    roots[3] = mal_value_from_array_buffer_object(buffer);
    if (buffer->data == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "ReadableStream byte source allocation failed");
        mal_gc_unroot(&span);
        return mal_value_new_undefined();
    }
    memcpy(buffer->data, bytes, length);
    roots[2] = mal_value_from_typed_array_object(mal_typed_array_object_new(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]),
        buffer, MAL_TA_UINT8, 0, (u32) length, false));

    MalReadableStreamQueueEntry *entry = malloc(sizeof(MalReadableStreamQueueEntry));
    if (entry == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "ReadableStream queue allocation failed");
        mal_gc_unroot(&span);
        return mal_value_new_undefined();
    }
    entry->next = nullptr;
    entry->chunk = roots[2];
    entry->size = 1;
    entry->byte_offset = 0;
    controller->as.controller.queue_head = entry;
    controller->as.controller.queue_tail = entry;
    mal_gc_card(&controller->object.header, roots[2]);

    MalValue result = roots[0];
    mal_gc_unroot(&span);
    return result;
}

bool mal_readable_stream_consume(MalVm *vm, MalValue value) {
    if (!rs_is_kind(value, MAL_READABLE_STREAM)) {
        return false;
    }
    MalReadableStreamObject *stream = mal_value_to_readable_stream_object(value);
    if (!mal_value_is_undefined(stream->as.stream.reader) ||
        stream->as.stream.disturbed) {
        return false;
    }
    if (rs_acquire_reader(vm, stream,
            mal_value_to_object(vm->intrinsics[
                MAL_INTRINSIC_READABLE_STREAM_DEFAULT_READER_PROTOTYPE])) == nullptr) {
        return false;
    }
    stream->as.stream.disturbed = true;
    if (stream->as.stream.state == MAL_READABLE_STREAM_READABLE) {
        rs_queue_clear(rs_controller_for(stream));
        rs_close_stream(vm, stream);
    }
    return true;
}

static void rs_error_stream(
    MalVm *vm, MalReadableStreamObject *stream, MalValue error) {
    if (stream->as.stream.state != MAL_READABLE_STREAM_READABLE) {
        return;
    }
    stream->as.stream.state = MAL_READABLE_STREAM_ERRORED;
    mal_gc_write_barrier(stream->as.stream.stored_error);
    stream->as.stream.stored_error = error;
    mal_gc_card(&stream->object.header, error);
    MalReadableStreamObject *controller = rs_controller_for(stream);
    rs_queue_clear(controller);
    rs_entry_pool_free(controller);
    rs_clear_algorithms(controller);
    rs_clear_orphaned_pull_into(controller);
    rs_invalidate_byob_request(controller);

    MalReadableStreamObject *reader = rs_reader_for(stream);
    if (reader == nullptr) {
        return;
    }
    mal_promise_mark_handled(vm, mal_value_to_promise_object(reader->as.reader.closed_promise));
    mal_promise_reject(vm, mal_value_to_promise_object(reader->as.reader.closed_promise), error);
    while (reader->as.reader.requests_head != nullptr) {
        rs_request_settle(vm, reader, RS_READ_ERROR, error);
    }
}

static f64 rs_desired_size(MalReadableStreamObject *controller) {
    MalReadableStreamObject *stream =
        mal_value_to_readable_stream_object(controller->as.controller.stream);
    if (stream->as.stream.state == MAL_READABLE_STREAM_ERRORED) {
        return NAN;
    }
    if (stream->as.stream.state == MAL_READABLE_STREAM_CLOSED) {
        return 0;
    }
    return controller->as.controller.high_water_mark -
        controller->as.controller.queue_total_size;
}

static bool rs_chunk_size(MalVm *vm, MalReadableStreamObject *controller,
    MalValue chunk, f64 *size_out) {
    if (controller->kind == MAL_READABLE_BYTE_STREAM_CONTROLLER) {
        MalBufferSourceSpan span;
        if (mal_buffer_source_span(chunk, &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "ReadableByteStreamController.enqueue requires an attached ArrayBufferView");
            return false;
        }
        if (span.shared) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "ReadableByteStreamController.enqueue does not accept a SharedArrayBuffer view");
            return false;
        }
        *size_out = (f64) span.length;
        return true;
    }
    if (mal_value_is_undefined(controller->as.controller.size_algorithm)) {
        *size_out = 1;
        return true;
    }

    MalValue roots[4] = {
        mal_value_from_readable_stream_object(controller), chunk,
        controller->as.controller.size_algorithm, mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 4);
    MalCompletion call = mal_vm_call_value(
        vm, roots[2], mal_value_new_undefined(), &roots[1], 1);
    if (call.kind == MAL_COMPLETION_THROW) {
        roots[3] = call.value;
        vm->completion = rs_normal();
        rs_error_stream(vm,
            mal_value_to_readable_stream_object(controller->as.controller.stream), roots[3]);
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = roots[3]};
        mal_gc_unroot(&span);
        return false;
    }
    roots[3] = call.value;

    f64 chunk_size;
    if (!mal_vm_to_number(vm, roots[3], &chunk_size)) {
        roots[1] = vm->completion.value;
        vm->completion = rs_normal();
        rs_error_stream(vm,
            mal_value_to_readable_stream_object(controller->as.controller.stream), roots[1]);
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = roots[1]};
        mal_gc_unroot(&span);
        return false;
    }
    if (!isfinite(chunk_size) || chunk_size < 0) {
        roots[3] = rs_take_range_error(
            vm, (const byte *) "ReadableStream chunk size must be finite and non-negative");
        rs_error_stream(vm,
            mal_value_to_readable_stream_object(controller->as.controller.stream), roots[3]);
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = roots[3]};
        mal_gc_unroot(&span);
        return false;
    }
    *size_out = chunk_size;
    mal_gc_unroot(&span);
    return true;
}

static bool rs_copy_byte_chunk(MalVm *vm, MalValue chunk, MalValue *chunk_out) {
    if (!mal_value_is_typed_array_object(chunk) &&
        !mal_value_is_data_view_object(chunk)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableByteStreamController.enqueue requires an ArrayBufferView");
        return false;
    }
    MalBufferSourceSpan source;
    if (mal_buffer_source_span(chunk, &source) != MAL_BUFFER_SOURCE_SPAN_OK ||
        source.length > UINT32_MAX) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableByteStreamController.enqueue requires an attached ArrayBufferView");
        return false;
    }
    if (source.shared) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableByteStreamController.enqueue does not accept a SharedArrayBuffer view");
        return false;
    }
    if (source.length == 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableByteStreamController.enqueue requires a non-empty ArrayBufferView");
        return false;
    }
    if (mal_value_is_typed_array_object(chunk)) {
        MalValue roots[2] = {chunk, mal_value_new_undefined()};
        MalRootSpan span;
        mal_gc_root(&span, roots, 2);
        roots[1] = rs_transfer_typed_array_view(vm, roots[0]);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            mal_gc_unroot(&span);
            return false;
        }
        MalTypedArrayObject *transferred =
            mal_value_to_typed_array_object(roots[1]);
        *chunk_out = mal_value_from_typed_array_object(
            mal_typed_array_object_new(&vm->heap,
                mal_value_to_object(vm->intrinsics[
                    MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]),
                transferred->buffer, MAL_TA_UINT8, transferred->byte_offset,
                (u32) source.length, false));
        mal_gc_unroot(&span);
        return true;
    }
    MalValue roots[2] = {chunk, mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    MalArrayBufferObject *buffer = mal_array_buffer_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]),
        (u32) source.length, (u32) source.length, false, false);
    roots[1] = mal_value_from_array_buffer_object(buffer);
    if (source.length > 0 && buffer->data == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Readable byte stream chunk allocation failed");
        mal_gc_unroot(&span);
        return false;
    }
    if (source.length > 0) {
        memcpy(buffer->data, source.data, source.length);
    }
    *chunk_out = mal_value_from_typed_array_object(mal_typed_array_object_new(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]),
        buffer, MAL_TA_UINT8, 0, (u32) source.length, false));
    mal_gc_unroot(&span);
    return true;
}

static bool rs_clone_byte_chunk(MalVm *vm, MalValue chunk, MalValue *chunk_out) {
    MalBufferSourceSpan source;
    if (mal_buffer_source_span(chunk, &source) !=
            MAL_BUFFER_SOURCE_SPAN_OK ||
        source.length > UINT32_MAX) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Cannot clone a detached byte stream chunk");
        return false;
    }
    MalValue roots[2] = {chunk, mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    MalArrayBufferObject *buffer = mal_array_buffer_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[
            MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]),
        (u32) source.length, (u32) source.length, false, false);
    roots[1] = mal_value_from_array_buffer_object(buffer);
    if (source.length > 0 && buffer->data == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Byte stream clone allocation failed");
        mal_gc_unroot(&span);
        return false;
    }
    if (source.length > 0) {
        memcpy(buffer->data, source.data, source.length);
    }
    *chunk_out = mal_value_from_typed_array_object(
        mal_typed_array_object_new(&vm->heap,
            mal_value_to_object(vm->intrinsics[
                MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]),
            buffer, MAL_TA_UINT8, 0, (u32) source.length, false));
    mal_gc_unroot(&span);
    return true;
}

static bool rs_should_call_pull(MalReadableStreamObject *controller) {
    MalReadableStreamObject *stream =
        mal_value_to_readable_stream_object(controller->as.controller.stream);
    if (!controller->as.controller.started || controller->as.controller.close_requested ||
        stream->as.stream.state != MAL_READABLE_STREAM_READABLE) {
        return false;
    }
    MalReadableStreamObject *reader = rs_reader_for(stream);
    if (reader != nullptr && reader->as.reader.requests_head != nullptr) {
        return true;
    }
    return rs_desired_size(controller) > 0;
}

static MalValue rs_pull_fulfilled(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    MalValue controller_value =
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    if (!rs_is_controller_kind(controller_value)) {
        return mal_value_new_undefined();
    }
    MalReadableStreamObject *controller =
        mal_value_to_readable_stream_object(controller_value);
    controller->as.controller.pulling = false;
    if (controller->as.controller.pull_again) {
        controller->as.controller.pull_again = false;
        rs_call_pull_if_needed(vm, controller);
    }
    return mal_value_new_undefined();
}

static MalValue rs_pull_rejected(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    MalValue controller_value =
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    if (!rs_is_controller_kind(controller_value)) {
        return mal_value_new_undefined();
    }
    MalReadableStreamObject *controller =
        mal_value_to_readable_stream_object(controller_value);
    controller->as.controller.pulling = false;
    MalReadableStreamObject *stream =
        mal_value_to_readable_stream_object(controller->as.controller.stream);
    rs_error_stream(vm, stream, argc >= 1 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue rs_callback(
    MalVm *vm, MalNativeFunctionCallback callback, MalValue slot) {
    MalObject *fn_proto =
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    return mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
        &vm->heap, fn_proto, mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_EMPTY), callback, &slot, 1));
}

/*
 * Returns the reaction handler cached in `cache`, creating it on first use. Promise
 * reactions never expose their handlers to user code, so one closure bound to `owner`
 * serves every reaction attached on its behalf. The caller keeps `owner` rooted.
 */
static MalValue rs_owned_callback(MalVm *vm, MalReadableStreamObject *owner, MalValue *cache,
    MalNativeFunctionCallback callback) {
    if (mal_value_is_undefined(*cache)) {
        MalValue created = rs_callback(vm, callback, mal_value_from_readable_stream_object(owner));
        *cache = created;
        mal_gc_card(&owner->object.header, created);
    }
    return *cache;
}

static void rs_call_pull_if_needed(MalVm *vm, MalReadableStreamObject *controller) {
    if (!rs_should_call_pull(controller)) {
        return;
    }
    if (controller->as.controller.pulling) {
        controller->as.controller.pull_again = true;
        return;
    }
    controller->as.controller.pulling = true;
    if (mal_value_is_undefined(controller->as.controller.pull_method)) {
        controller->as.controller.pulling = false;
        return;
    }

    MalValue roots[6] = {
        mal_value_from_readable_stream_object(controller),
        controller->as.controller.underlying_source,
        controller->as.controller.pull_method,
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 6);
    MalCompletion call = mal_vm_call_value(vm, roots[2], roots[1], roots, 1);
    bool threw = call.kind == MAL_COMPLETION_THROW;
    if (threw) vm->completion = rs_normal();
    roots[3] = call.value;
    if (!threw && controller->as.controller.source_completes_pulls && mal_value_is_undefined(roots[3])) {
        // The context a reaction to the pull's promise would have been registered in.
        MalValue context = mal_async_internal_value((MalHeapHeader *) mal_async_context_capture(vm));
        mal_gc_write_barrier(controller->as.controller.pull_context);
        controller->as.controller.pull_context = context;
        mal_gc_card(&controller->object.header, context);
        mal_gc_unroot(&span);
        return;
    }
    roots[4] = rs_owned_callback(vm, controller, &controller->as.controller.pull_fulfilled, rs_pull_fulfilled);
    roots[5] = rs_owned_callback(vm, controller, &controller->as.controller.pull_rejected, rs_pull_rejected);
    if (!threw && !mal_value_is_object(roots[3])) {
        // PromiseResolve fulfills a primitive at once, and reacting to a fulfilled
        // promise only queues this job.
        mal_vm_enqueue_reaction_job(vm, roots[4], false, mal_value_new_undefined(),
            mal_value_new_undefined(), roots[3]);
        mal_gc_unroot(&span);
        return;
    }
    if (threw) {
        roots[3] = rs_rejected_promise(vm, roots[3]);
    } else if (!mal_promise_resolve_value(vm, roots[3], &roots[3])) {
        MalValue error = vm->completion.value;
        vm->completion = rs_normal();
        roots[3] = rs_rejected_promise(vm, error);
    }
    mal_promise_perform_then(vm, roots[3], roots[4], roots[5],
        mal_value_new_undefined(), mal_value_new_undefined());
    mal_gc_unroot(&span);
}

static MalValue rs_start_fulfilled(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    MalValue value =
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    if (rs_is_controller_kind(value)) {
        MalReadableStreamObject *controller = mal_value_to_readable_stream_object(value);
        controller->as.controller.started = true;
        rs_call_pull_if_needed(vm, controller);
    }
    return mal_value_new_undefined();
}

static MalValue rs_start_rejected(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    MalValue value =
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    if (rs_is_controller_kind(value)) {
        MalReadableStreamObject *controller = mal_value_to_readable_stream_object(value);
        controller->as.controller.started = true;
        rs_error_stream(vm,
            mal_value_to_readable_stream_object(controller->as.controller.stream),
            argc >= 1 ? args[0] : mal_value_new_undefined());
    }
    return mal_value_new_undefined();
}

static bool rs_get_method(
    MalVm *vm, MalValue object, const byte *name, MalValue *out) {
    if (!mal_vm_get_property(vm, object, mal_intrinsic_string_key(vm, name), out)) {
        return false;
    }
    if (!mal_value_is_undefined(*out) && !mal_value_is_callable(*out)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStream underlying source method is not callable");
        return false;
    }
    return true;
}

static MalObject *rs_instance_prototype(
    MalVm *vm, MalValue new_target, MalIntrinsic fallback) {
    MalObject *prototype;
    if (!mal_vm_get_prototype_from_constructor(vm, new_target, fallback, &prototype)) {
        return nullptr;
    }
    return prototype;
}

static MalReadableStreamObject *rs_create_with_controller(
    MalVm *vm, MalObject *stream_proto, bool byte_source, f64 high_water_mark,
    u32 auto_allocate_chunk_size, MalValue source, MalValue pull, MalValue cancel, MalValue size,
    MalValue *stream_value) {
    MalReadableStreamObject *stream = rs_new(vm, MAL_READABLE_STREAM, stream_proto);
    *stream_value = mal_value_from_readable_stream_object(stream);
    stream->as.stream.state = MAL_READABLE_STREAM_READABLE;
    stream->as.stream.controller = mal_value_new_undefined();
    stream->as.stream.reader = mal_value_new_undefined();
    stream->as.stream.stored_error = mal_value_new_undefined();
    stream->as.stream.disturbed = false;
    stream->as.stream.byte_stream = byte_source;

    MalReadableStreamObject *controller = rs_new(vm,
        byte_source ? MAL_READABLE_BYTE_STREAM_CONTROLLER
                    : MAL_READABLE_STREAM_DEFAULT_CONTROLLER,
        mal_value_to_object(vm->intrinsics[byte_source
                ? MAL_INTRINSIC_READABLE_BYTE_STREAM_CONTROLLER_PROTOTYPE
                : MAL_INTRINSIC_READABLE_STREAM_DEFAULT_CONTROLLER_PROTOTYPE]));
    controller->as.controller.stream = *stream_value;
    controller->as.controller.underlying_source = source;
    controller->as.controller.pull_method = pull;
    controller->as.controller.cancel_method = cancel;
    controller->as.controller.size_algorithm = size;
    controller->as.controller.byob_request = mal_value_new_undefined();
    controller->as.controller.orphaned_pull_into_view = mal_value_new_undefined();
    controller->as.controller.pull_fulfilled = mal_value_new_undefined();
    controller->as.controller.pull_rejected = mal_value_new_undefined();
    controller->as.controller.pull_context = mal_value_new_undefined();
    controller->as.controller.orphaned_bytes_filled = 0;
    controller->as.controller.orphaned_buffer_byte_length = 0;
    controller->as.controller.queue_head = nullptr;
    controller->as.controller.queue_tail = nullptr;
    controller->as.controller.spare_entries = nullptr;
    controller->as.controller.spare_entry_count = 0;
    controller->as.controller.queue_total_size = 0;
    controller->as.controller.high_water_mark = high_water_mark;
    controller->as.controller.auto_allocate_chunk_size = auto_allocate_chunk_size;
    controller->as.controller.started = false;
    controller->as.controller.close_requested = false;
    controller->as.controller.pulling = false;
    controller->as.controller.pull_again = false;
    controller->as.controller.source_completes_pulls = false;
    stream->as.stream.controller = mal_value_from_readable_stream_object(controller);
    mal_gc_card(&stream->object.header, stream->as.stream.controller);
    return controller;
}

MalValue mal_readable_byte_stream_create(MalVm *vm, MalValue pull, MalValue cancel,
    MalValue *controller_value) {
    MalValue roots[3] = {pull, cancel, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue undefined = mal_value_new_undefined();
    MalReadableStreamObject *controller = rs_create_with_controller(vm,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_READABLE_STREAM_PROTOTYPE]),
        true, 0, 0, undefined, roots[0], roots[1], undefined, &roots[2]);
    // With no start algorithm and a zero high-water mark, only a reader can request a pull.
    controller->as.controller.started = true;
    *controller_value = mal_value_from_readable_stream_object(controller);
    mal_gc_unroot(&root);
    return roots[2];
}

static MalValue rs_constructor(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue new_target, MalValue callee) {
    (void) self;
    (void) callee;
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Constructor ReadableStream requires 'new'");
        return mal_value_new_undefined();
    }

    MalValue roots[10] = {
        argc >= 1 ? args[0] : mal_value_new_undefined(),
        argc >= 2 ? args[1] : mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 10);
    if (!mal_value_is_undefined(roots[0]) && !mal_value_is_object(roots[0])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStream underlyingSource must be an object");
        goto fail;
    }
    if (!mal_value_is_nil(roots[1]) && !mal_value_is_object(roots[1])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStream strategy must be an object");
        goto fail;
    }

    f64 high_water_mark = 1;
    bool high_water_mark_set = false;
    bool byte_source = false;
    u32 auto_allocate_chunk_size = 0;
    if (mal_value_is_object(roots[1])) {
        MalValue hwm;
        if (!mal_vm_get_property(vm, roots[1],
                mal_intrinsic_string_key(vm, (const byte *) "highWaterMark"), &hwm)) {
            goto fail;
        }
        if (!mal_value_is_undefined(hwm)) {
            high_water_mark_set = true;
            if (!mal_vm_to_number(vm, hwm, &high_water_mark)) {
                goto fail;
            }
            if (isnan(high_water_mark) || high_water_mark < 0) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                    "ReadableStream highWaterMark must be non-negative");
                goto fail;
            }
        }
        if (!mal_vm_get_property(vm, roots[1],
                mal_intrinsic_string_key(vm, (const byte *) "size"), &roots[9])) {
            goto fail;
        }
        if (!mal_value_is_undefined(roots[9]) && !mal_value_is_callable(roots[9])) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "ReadableStream strategy size must be callable");
            goto fail;
        }
    }

    MalValue source = mal_value_is_undefined(roots[0]) ? mal_value_new_undefined() : roots[0];
    roots[2] = source;
    if (mal_value_is_object(source)) {
        MalValue type;
        if (!mal_vm_get_property(vm, source,
                mal_intrinsic_string_key(vm, (const byte *) "type"), &type)) {
            goto fail;
        }
        if (!mal_value_is_undefined(type)) {
            roots[6] = type;
            MalString *type_string;
            if (!mal_vm_to_string(vm, roots[6], &type_string)) {
                goto fail;
            }
            if (!mal_string_equals_ascii(type_string, "bytes")) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                    "ReadableStream source type must be 'bytes'");
                goto fail;
            }
            byte_source = true;
            MalValue auto_allocate;
            if (!mal_vm_get_property(vm, source,
                    mal_intrinsic_string_key(vm,
                        (const byte *) "autoAllocateChunkSize"),
                    &auto_allocate)) {
                goto fail;
            }
            if (!mal_value_is_undefined(auto_allocate)) {
                f64 raw_auto_allocate;
                if (!mal_vm_to_number(vm, auto_allocate, &raw_auto_allocate)) {
                    goto fail;
                }
                if (!isfinite(raw_auto_allocate) || raw_auto_allocate <= 0 ||
                    floor(raw_auto_allocate) != raw_auto_allocate ||
                    raw_auto_allocate > UINT32_MAX) {
                    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                        "ReadableStream autoAllocateChunkSize must be a positive integer");
                    goto fail;
                }
                auto_allocate_chunk_size = (u32) raw_auto_allocate;
            }
        }
        if (!rs_get_method(vm, source, (const byte *) "start", &roots[3]) ||
            !rs_get_method(vm, source, (const byte *) "pull", &roots[4]) ||
            !rs_get_method(vm, source, (const byte *) "cancel", &roots[5])) {
            goto fail;
        }
    }

    if (byte_source) {
        if (!mal_value_is_undefined(roots[9])) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                "ReadableStream byte sources cannot use a strategy size function");
            goto fail;
        }
        if (!high_water_mark_set) {
            high_water_mark = 0;
        }
    }

    MalObject *stream_proto =
        rs_instance_prototype(vm, new_target, MAL_INTRINSIC_READABLE_STREAM_PROTOTYPE);
    if (stream_proto == nullptr) {
        goto fail;
    }
    MalReadableStreamObject *controller = rs_create_with_controller(vm, stream_proto,
        byte_source, high_water_mark, auto_allocate_chunk_size, roots[2], roots[4], roots[5],
        roots[9], &roots[6]);
    roots[7] = mal_value_from_readable_stream_object(controller);

    MalValue start_result = mal_value_new_undefined();
    if (!mal_value_is_undefined(roots[3])) {
        MalCompletion call = mal_vm_call_value(vm, roots[3], roots[2], &roots[7], 1);
        if (call.kind == MAL_COMPLETION_THROW) {
            goto fail;
        }
        start_result = call.value;
    }
    if (!mal_promise_resolve_value(vm, start_result, &roots[8])) {
        goto fail;
    }
    roots[3] = rs_callback(vm, rs_start_fulfilled, roots[7]);
    roots[4] = rs_callback(vm, rs_start_rejected, roots[7]);
    mal_promise_perform_then(vm, roots[8], roots[3], roots[4],
        mal_value_new_undefined(), mal_value_new_undefined());
    mal_gc_unroot(&span);
    return roots[6];

fail:
    mal_gc_unroot(&span);
    return mal_value_new_undefined();
}

static MalValue rs_strategy_constructor(MalVm *vm, const MalValue *args, i32 argc,
    MalValue new_target, MalReadableStreamKind kind, MalIntrinsic prototype_slot) {
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Queuing strategy constructor requires 'new'");
        return mal_value_new_undefined();
    }
    MalValue roots[2] = {
        argc >= 1 ? args[0] : mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    if (!mal_value_is_object(roots[0])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Queuing strategy init must be an object");
        goto fail;
    }
    if (!mal_vm_get_property(vm, roots[0],
            mal_intrinsic_string_key(vm, (const byte *) "highWaterMark"),
            &roots[1])) {
        goto fail;
    }
    if (mal_value_is_undefined(roots[1])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Queuing strategy highWaterMark is required");
        goto fail;
    }
    f64 high_water_mark;
    if (!mal_vm_to_number(vm, roots[1], &high_water_mark)) {
        goto fail;
    }
    MalObject *prototype = rs_instance_prototype(vm, new_target, prototype_slot);
    if (prototype == nullptr) {
        goto fail;
    }
    MalReadableStreamObject *strategy = rs_new(vm, kind, prototype);
    strategy->as.strategy.high_water_mark = high_water_mark;
    mal_gc_unroot(&span);
    return mal_value_from_readable_stream_object(strategy);

fail:
    mal_gc_unroot(&span);
    return mal_value_new_undefined();
}

static MalValue rs_count_strategy_constructor(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) self;
    (void) callee;
    return rs_strategy_constructor(vm, args, argc, new_target,
        MAL_COUNT_QUEUING_STRATEGY, MAL_INTRINSIC_COUNT_QUEUING_STRATEGY_PROTOTYPE);
}

static MalValue rs_byte_length_strategy_constructor(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) self;
    (void) callee;
    return rs_strategy_constructor(vm, args, argc, new_target,
        MAL_BYTE_LENGTH_QUEUING_STRATEGY,
        MAL_INTRINSIC_BYTE_LENGTH_QUEUING_STRATEGY_PROTOTYPE);
}

static MalValue rs_strategy_high_water_mark(
    MalVm *vm, MalValue self, MalReadableStreamKind kind, const byte *message) {
    MalReadableStreamObject *strategy = rs_require(vm, self, kind, message);
    return strategy == nullptr
        ? mal_value_new_undefined()
        : mal_value_from_f64_convert_nan(strategy->as.strategy.high_water_mark);
}

static MalValue rs_count_strategy_get_high_water_mark(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    return rs_strategy_high_water_mark(vm, self, MAL_COUNT_QUEUING_STRATEGY,
        (const byte *) "CountQueuingStrategy.highWaterMark getter called on incompatible receiver");
}

static MalValue rs_byte_length_strategy_get_high_water_mark(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    return rs_strategy_high_water_mark(vm, self, MAL_BYTE_LENGTH_QUEUING_STRATEGY,
        (const byte *) "ByteLengthQueuingStrategy.highWaterMark getter called on incompatible receiver");
}

static MalValue rs_count_strategy_get_size(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    if (rs_require(vm, self, MAL_COUNT_QUEUING_STRATEGY,
            (const byte *) "CountQueuingStrategy.size getter called on incompatible receiver") == nullptr) {
        return mal_value_new_undefined();
    }
    return vm->intrinsics[MAL_INTRINSIC_COUNT_QUEUING_STRATEGY_SIZE];
}

static MalValue rs_byte_length_strategy_get_size(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    if (rs_require(vm, self, MAL_BYTE_LENGTH_QUEUING_STRATEGY,
            (const byte *) "ByteLengthQueuingStrategy.size getter called on incompatible receiver") == nullptr) {
        return mal_value_new_undefined();
    }
    return vm->intrinsics[MAL_INTRINSIC_BYTE_LENGTH_QUEUING_STRATEGY_SIZE];
}

static MalValue rs_count_strategy_size(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm;
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    return mal_value_from_i32(1);
}

static MalValue rs_byte_length_strategy_size(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    MalValue chunk = argc >= 1 ? args[0] : mal_value_new_undefined();
    MalValue byte_length;
    if (!mal_vm_get_property(vm, chunk,
            mal_intrinsic_string_key(vm, (const byte *) "byteLength"), &byte_length)) {
        return mal_value_new_undefined();
    }
    return byte_length;
}

static MalReadableStreamObject *rs_acquire_reader_kind(MalVm *vm,
    MalReadableStreamObject *stream, MalObject *prototype,
    MalReadableStreamKind kind) {
    if (!mal_value_is_undefined(stream->as.stream.reader)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStream is already locked");
        return nullptr;
    }
    MalValue roots[3] = {
        mal_value_from_readable_stream_object(stream),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 3);
    MalReadableStreamObject *reader =
        rs_new(vm, kind, prototype);
    roots[1] = mal_value_from_readable_stream_object(reader);
    roots[2] = mal_value_from_promise_object(rs_new_promise(vm));
    reader->as.reader.stream = roots[0];
    reader->as.reader.closed_promise = roots[2];
    reader->as.reader.requests_head = nullptr;
    reader->as.reader.requests_tail = nullptr;
    reader->as.reader.spare_request = nullptr;
    if (stream->as.stream.state == MAL_READABLE_STREAM_CLOSED) {
        mal_promise_fulfill(
            vm, mal_value_to_promise_object(roots[2]), mal_value_new_undefined());
    } else if (stream->as.stream.state == MAL_READABLE_STREAM_ERRORED) {
        mal_promise_mark_handled(vm, mal_value_to_promise_object(roots[2]));
        mal_promise_reject(vm, mal_value_to_promise_object(roots[2]),
            stream->as.stream.stored_error);
    }
    stream->as.stream.reader = roots[1];
    mal_gc_card(&stream->object.header, roots[1]);
    mal_gc_unroot(&span);
    return reader;
}

static MalReadableStreamObject *rs_acquire_reader(
    MalVm *vm, MalReadableStreamObject *stream, MalObject *prototype) {
    return rs_acquire_reader_kind(
        vm, stream, prototype, MAL_READABLE_STREAM_DEFAULT_READER);
}

static MalValue rs_reader_constructor(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue new_target, MalValue callee) {
    (void) self;
    (void) callee;
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Constructor ReadableStreamDefaultReader requires 'new'");
        return mal_value_new_undefined();
    }
    MalValue stream_value = argc >= 1 ? args[0] : mal_value_new_undefined();
    MalReadableStreamObject *stream = rs_require(vm, stream_value, MAL_READABLE_STREAM,
        "ReadableStreamDefaultReader requires a ReadableStream");
    if (stream == nullptr) {
        return mal_value_new_undefined();
    }
    MalObject *prototype = rs_instance_prototype(vm, new_target,
        MAL_INTRINSIC_READABLE_STREAM_DEFAULT_READER_PROTOTYPE);
    if (prototype == nullptr) {
        return mal_value_new_undefined();
    }
    MalReadableStreamObject *reader = rs_acquire_reader(vm, stream, prototype);
    return reader == nullptr ? mal_value_new_undefined()
                             : mal_value_from_readable_stream_object(reader);
}

static MalValue rs_byob_reader_constructor(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) self;
    (void) callee;
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Constructor ReadableStreamBYOBReader requires 'new'");
        return mal_value_new_undefined();
    }
    MalValue stream_value = argc >= 1 ? args[0] : mal_value_new_undefined();
    MalReadableStreamObject *stream = rs_require(vm, stream_value,
        MAL_READABLE_STREAM,
        "ReadableStreamBYOBReader requires a ReadableStream");
    if (stream == nullptr) {
        return mal_value_new_undefined();
    }
    if (!stream->as.stream.byte_stream) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStreamBYOBReader requires a byte stream");
        return mal_value_new_undefined();
    }
    MalObject *prototype = rs_instance_prototype(vm, new_target,
        MAL_INTRINSIC_READABLE_STREAM_BYOB_READER_PROTOTYPE);
    if (prototype == nullptr) {
        return mal_value_new_undefined();
    }
    MalReadableStreamObject *reader = rs_acquire_reader_kind(
        vm, stream, prototype, MAL_READABLE_STREAM_BYOB_READER);
    return reader == nullptr ? mal_value_new_undefined()
                             : mal_value_from_readable_stream_object(reader);
}

static MalReadableStreamObject *rs_require_reader(
    MalVm *vm, MalValue value, const byte *message) {
    if (!rs_is_kind(value, MAL_READABLE_STREAM_DEFAULT_READER) &&
        !rs_is_kind(value, MAL_READABLE_STREAM_BYOB_READER)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message);
        return nullptr;
    }
    return mal_value_to_readable_stream_object(value);
}

static MalValue rs_controller_constructor(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "ReadableStreamDefaultController cannot be constructed directly");
    return mal_value_new_undefined();
}

static MalValue rs_byte_controller_constructor(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "ReadableByteStreamController cannot be constructed directly");
    return mal_value_new_undefined();
}

static MalValue rs_byob_request_constructor(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "ReadableStreamBYOBRequest cannot be constructed directly");
    return mal_value_new_undefined();
}

static MalValue rs_get_locked(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalReadableStreamObject *stream = rs_require(vm, self, MAL_READABLE_STREAM,
        "ReadableStream.locked getter called on incompatible receiver");
    return stream == nullptr ? mal_value_new_undefined()
                             : mal_value_new_boolean(
                                   !mal_value_is_undefined(stream->as.stream.reader));
}

static MalValue rs_get_reader(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    MalReadableStreamObject *stream = rs_require(vm, self, MAL_READABLE_STREAM,
        "ReadableStream.getReader called on incompatible receiver");
    if (stream == nullptr) {
        return mal_value_new_undefined();
    }
    bool byob = false;
    if (argc >= 1 && !mal_value_is_nil(args[0])) {
        if (!mal_value_is_object(args[0])) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "ReadableStream getReader options must be an object");
            return mal_value_new_undefined();
        }
        MalValue mode;
        if (!mal_vm_get_property(vm, args[0],
                mal_intrinsic_string_key(vm, (const byte *) "mode"), &mode)) {
            return mal_value_new_undefined();
        }
        if (!mal_value_is_undefined(mode)) {
            MalString *mode_string;
            if (!mal_vm_to_string(vm, mode, &mode_string)) {
                return mal_value_new_undefined();
            }
            if (!mal_string_equals_ascii(mode_string, "byob")) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                    "ReadableStream reader mode must be 'byob'");
                return mal_value_new_undefined();
            }
            byob = true;
        }
    }
    if (byob && !stream->as.stream.byte_stream) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Cannot acquire a BYOB reader for a non-byte stream");
        return mal_value_new_undefined();
    }
    MalReadableStreamObject *reader = byob
        ? rs_acquire_reader_kind(vm, stream,
            mal_value_to_object(vm->intrinsics[
                MAL_INTRINSIC_READABLE_STREAM_BYOB_READER_PROTOTYPE]),
            MAL_READABLE_STREAM_BYOB_READER)
        : rs_acquire_reader(vm, stream,
            mal_value_to_object(vm->intrinsics[
                MAL_INTRINSIC_READABLE_STREAM_DEFAULT_READER_PROTOTYPE]));
    return reader == nullptr ? mal_value_new_undefined()
                             : mal_value_from_readable_stream_object(reader);
}

static MalValue rs_cancel_fulfilled(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    MalValue promise =
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    if (mal_value_is_promise_object(promise)) {
        mal_promise_fulfill(
            vm, mal_value_to_promise_object(promise), mal_value_new_undefined());
    }
    return mal_value_new_undefined();
}

static MalValue rs_cancel_rejected(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    MalValue promise =
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    if (mal_value_is_promise_object(promise)) {
        mal_promise_reject(vm, mal_value_to_promise_object(promise),
            argc >= 1 ? args[0] : mal_value_new_undefined());
    }
    return mal_value_new_undefined();
}

static MalValue rs_cancel_internal(
    MalVm *vm, MalReadableStreamObject *stream, MalValue reason) {
    stream->as.stream.disturbed = true;
    if (stream->as.stream.state == MAL_READABLE_STREAM_CLOSED) {
        return rs_resolved_promise(vm, mal_value_new_undefined());
    }
    if (stream->as.stream.state == MAL_READABLE_STREAM_ERRORED) {
        return rs_rejected_promise(vm, stream->as.stream.stored_error);
    }
    MalReadableStreamObject *controller = rs_controller_for(stream);
    MalValue roots[7] = {
        mal_value_from_readable_stream_object(stream), reason,
        controller->as.controller.underlying_source,
        controller->as.controller.cancel_method,
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 7);
    rs_queue_clear(controller);
    MalReadableStreamObject *reader = rs_reader_for(stream);
    rs_clear_orphaned_pull_into(controller);
    rs_invalidate_byob_request(controller);
    while (reader != nullptr && reader->as.reader.requests_head != nullptr) {
        rs_request_settle(vm, reader, RS_READ_CLOSE, mal_value_new_undefined());
    }
    rs_close_stream(vm, stream);
    if (mal_value_is_undefined(roots[3])) {
        roots[4] = rs_resolved_promise(vm, mal_value_new_undefined());
        mal_gc_unroot(&span);
        return roots[4];
    }

    roots[4] = mal_value_from_promise_object(rs_new_promise(vm));
    MalCompletion call = mal_vm_call_value(vm, roots[3], roots[2], &roots[1], 1);
    if (call.kind == MAL_COMPLETION_THROW) {
        MalValue error = call.value;
        vm->completion = rs_normal();
        mal_promise_reject(vm, mal_value_to_promise_object(roots[4]), error);
        mal_gc_unroot(&span);
        return roots[4];
    }
    if (!mal_promise_resolve_value(vm, call.value, &roots[5])) {
        MalValue error = vm->completion.value;
        vm->completion = rs_normal();
        mal_promise_reject(vm, mal_value_to_promise_object(roots[4]), error);
        mal_gc_unroot(&span);
        return roots[4];
    }
    roots[1] = rs_callback(vm, rs_cancel_fulfilled, roots[4]);
    roots[2] = rs_callback(vm, rs_cancel_rejected, roots[4]);
    mal_promise_perform_then(vm, roots[5], roots[1], roots[2],
        mal_value_new_undefined(), mal_value_new_undefined());
    mal_gc_unroot(&span);
    return roots[4];
}

static MalValue rs_cancel(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    MalReadableStreamObject *stream = rs_require(vm, self, MAL_READABLE_STREAM,
        "ReadableStream.cancel called on incompatible receiver");
    if (stream == nullptr) {
        return mal_value_new_undefined();
    }
    if (!mal_value_is_undefined(stream->as.stream.reader)) {
        return rs_rejected_type_error(vm, (const byte *) "Cannot cancel a locked ReadableStream");
    }
    return rs_cancel_internal(
        vm, stream, argc >= 1 ? args[0] : mal_value_new_undefined());
}

static MalValue rs_controller_get_desired_size_kind(MalVm *vm, MalValue self,
    MalReadableStreamKind kind, const byte *message) {
    MalReadableStreamObject *controller = rs_require(vm, self, kind, message);
    if (controller == nullptr) {
        return mal_value_new_undefined();
    }
    f64 desired = rs_desired_size(controller);
    return isnan(desired) ? mal_value_new_null() : mal_value_from_f64_convert_nan(desired);
}

static MalValue rs_controller_get_desired_size(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    return rs_controller_get_desired_size_kind(vm, self,
        MAL_READABLE_STREAM_DEFAULT_CONTROLLER,
        (const byte *) "ReadableStreamDefaultController.desiredSize getter called on incompatible receiver");
}

static MalValue rs_byte_controller_get_desired_size(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    return rs_controller_get_desired_size_kind(vm, self,
        MAL_READABLE_BYTE_STREAM_CONTROLLER,
        (const byte *) "ReadableByteStreamController.desiredSize getter called on incompatible receiver");
}

static MalValue rs_byte_controller_get_byob_request(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalReadableStreamObject *controller = rs_require(vm, self,
        MAL_READABLE_BYTE_STREAM_CONTROLLER,
        (const byte *) "ReadableByteStreamController.byobRequest getter called on incompatible receiver");
    if (controller == nullptr) {
        return mal_value_new_undefined();
    }
    if (!mal_value_is_undefined(controller->as.controller.byob_request)) {
        return controller->as.controller.byob_request;
    }
    MalReadableStreamObject *stream =
        mal_value_to_readable_stream_object(controller->as.controller.stream);
    MalReadableStreamObject *reader = rs_reader_for(stream);
    // A released reader's pending read leaves the first pull-into descriptor.
    MalValue pending = controller->as.controller.orphaned_pull_into_view;
    usize pending_filled = controller->as.controller.orphaned_bytes_filled;
    if (mal_value_is_undefined(pending) && reader != nullptr &&
        reader->as.reader.requests_head != nullptr) {
        pending = reader->as.reader.requests_head->view;
        pending_filled = reader->as.reader.requests_head->bytes_filled;
    }
    if (!mal_value_is_typed_array_object(pending)) {
        return mal_value_new_null();
    }

    MalValue roots[3] = {self, pending, mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, 3);
    MalTypedArrayObject *source = mal_value_to_typed_array_object(roots[1]);
    u32 byte_length = mal_typed_array_object_byte_length(source);
    u32 bytes_filled = (u32) pending_filled;
    roots[2] = mal_value_from_typed_array_object(mal_typed_array_object_new(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]),
        source->buffer, MAL_TA_UINT8, source->byte_offset + bytes_filled,
        byte_length - bytes_filled, false));
    MalReadableStreamObject *request = rs_new(vm, MAL_READABLE_STREAM_BYOB_REQUEST,
        mal_value_to_object(vm->intrinsics[
            MAL_INTRINSIC_READABLE_STREAM_BYOB_REQUEST_PROTOTYPE]));
    request->as.byob_request.controller = roots[0];
    request->as.byob_request.view = roots[2];
    controller->as.controller.byob_request =
        mal_value_from_readable_stream_object(request);
    mal_gc_card(&request->object.header, roots[0]);
    mal_gc_card(&request->object.header, roots[2]);
    mal_gc_card(&controller->object.header, controller->as.controller.byob_request);
    MalValue result = controller->as.controller.byob_request;
    mal_gc_unroot(&span);
    return result;
}

static MalReadableStreamObject *rs_require_byob_request(
    MalVm *vm, MalValue self, const byte *message) {
    return rs_require(vm, self, MAL_READABLE_STREAM_BYOB_REQUEST, message);
}

static void rs_invalidate_byob_request(MalReadableStreamObject *controller) {
    MalValue request_value = controller->as.controller.byob_request;
    if (rs_is_kind(request_value, MAL_READABLE_STREAM_BYOB_REQUEST)) {
        MalReadableStreamObject *request =
            mal_value_to_readable_stream_object(request_value);
        mal_gc_write_barrier(request->as.byob_request.controller);
        mal_gc_write_barrier(request->as.byob_request.view);
        request->as.byob_request.controller = mal_value_new_undefined();
        request->as.byob_request.view = mal_value_new_null();
    }
    mal_gc_write_barrier(request_value);
    controller->as.controller.byob_request = mal_value_new_undefined();
}

static MalValue rs_byob_request_get_view(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalReadableStreamObject *request = rs_require_byob_request(vm, self,
        (const byte *) "ReadableStreamBYOBRequest.view getter called on incompatible receiver");
    return request == nullptr ? mal_value_new_undefined()
                              : request->as.byob_request.view;
}

/*
 * ReadableByteStreamControllerRespond for the descriptor a released reader left, whose
 * reader type is "none": a closed stream drops it, and a readable one queues a copy of
 * its filled bytes, which the next reader's pull-into requests then take.
 */
static void rs_respond_orphaned_pull_into(
    MalVm *vm, MalReadableStreamObject *controller, u32 requested) {
    MalValue roots[3] = {
        mal_value_from_readable_stream_object(controller),
        controller->as.controller.orphaned_pull_into_view, mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 3);
    roots[1] = rs_transfer_typed_array_view(vm, roots[1]);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_gc_unroot(&span);
        return;
    }
    usize filled = controller->as.controller.orphaned_bytes_filled + requested;
    rs_clear_orphaned_pull_into(controller);
    rs_invalidate_byob_request(controller);
    MalReadableStreamObject *stream =
        mal_value_to_readable_stream_object(controller->as.controller.stream);
    MalReadableStreamObject *reader = rs_reader_for(stream);
    if (stream->as.stream.state == MAL_READABLE_STREAM_CLOSED) {
        while (reader != nullptr && reader->kind == MAL_READABLE_STREAM_BYOB_READER &&
            reader->as.reader.requests_head != nullptr) {
            MalReadableStreamReadRequest *next = reader->as.reader.requests_head;
            rs_request_settle(vm, reader, RS_READ_CLOSE,
                rs_byob_result_view(vm, mal_value_to_typed_array_object(next->view), 0,
                    next->data_view));
        }
        mal_gc_unroot(&span);
        return;
    }
    // Filling pull-into requests from the copy also pulls if needed.
    bool pulled = false;
    if (filled > 0) {
        MalTypedArrayObject *source = mal_value_to_typed_array_object(roots[1]);
        roots[2] = mal_value_from_typed_array_object(mal_typed_array_object_new(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]),
            source->buffer, MAL_TA_UINT8, source->byte_offset, (u32) filled, false));
        if (rs_clone_byte_chunk(vm, roots[2], &roots[2])) {
            pulled = rs_byte_controller_fill_pull_intos(vm, controller, reader, roots[2]);
            if (!pulled) rs_queue_append(controller, roots[2], 0, (f64) filled);
        }
    }
    if (!pulled && vm->completion.kind != MAL_COMPLETION_THROW) rs_call_pull_if_needed(vm, controller);
    mal_gc_unroot(&span);
}

static MalValue rs_byob_request_respond(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    MalReadableStreamObject *request = rs_require_byob_request(vm, self,
        (const byte *) "ReadableStreamBYOBRequest.respond called on incompatible receiver");
    if (request == nullptr) {
        return mal_value_new_undefined();
    }
    if (mal_value_is_undefined(request->as.byob_request.controller) ||
        !mal_value_is_typed_array_object(request->as.byob_request.view)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStreamBYOBRequest is no longer active");
        return mal_value_new_undefined();
    }
    f64 raw;
    if (!mal_vm_to_number(vm,
            argc >= 1 ? args[0] : mal_value_new_undefined(), &raw)) {
        return mal_value_new_undefined();
    }
    if (!isfinite(raw) || raw < 0 || floor(raw) != raw || raw > UINT32_MAX) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "ReadableStreamBYOBRequest.respond requires a valid byte count");
        return mal_value_new_undefined();
    }
    MalArrayBufferObject *request_buffer =
        mal_value_to_typed_array_object(request->as.byob_request.view)->buffer;
    if (request_buffer == nullptr || mal_array_buffer_object_is_detached(request_buffer)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStreamBYOBRequest.respond requires an attached view");
        return mal_value_new_undefined();
    }
    rs_byte_controller_respond(vm, self, (u32) raw);
    return mal_value_new_undefined();
}

/*
 * ReadableByteStreamControllerRespond for an active BYOB request. respondWithNewView
 * reaches it too, after the request's own view may have been detached by handing its
 * buffer to another reader, so the attached-view check stays in respond().
 */
static void rs_byte_controller_respond(MalVm *vm, MalValue self, u32 requested) {
    MalReadableStreamObject *request = mal_value_to_readable_stream_object(self);
    MalReadableStreamObject *controller = mal_value_to_readable_stream_object(
        request->as.byob_request.controller);
    MalReadableStreamObject *stream = mal_value_to_readable_stream_object(
        controller->as.controller.stream);
    MalReadableStreamObject *reader = rs_reader_for(stream);
    bool orphaned = !mal_value_is_undefined(controller->as.controller.orphaned_pull_into_view);
    MalReadableStreamReadRequest *read_request = reader == nullptr ? nullptr
        : reader->as.reader.requests_head;
    if (read_request != nullptr && !mal_value_is_typed_array_object(read_request->view)) {
        read_request = nullptr;
    }
    if (!orphaned && read_request == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStreamBYOBRequest has no pending read");
        return;
    }
    // ReadableByteStreamControllerRespond checks the count against the stream's state
    // before it transfers the descriptor's buffer, so a refused count leaves it attached.
    MalTypedArrayObject *pending = mal_value_to_typed_array_object(orphaned
        ? controller->as.controller.orphaned_pull_into_view : read_request->view);
    usize pending_filled = orphaned
        ? controller->as.controller.orphaned_bytes_filled : read_request->bytes_filled;
    if (stream->as.stream.state == MAL_READABLE_STREAM_CLOSED) {
        if (requested != 0) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "ReadableStreamBYOBRequest.respond byte count must be 0 after close");
            return;
        }
    } else if (requested == 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStreamBYOBRequest.respond byte count must be positive while readable");
        return;
    } else if (requested > mal_typed_array_object_byte_length(pending) - pending_filled) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "ReadableStreamBYOBRequest.respond byte count exceeds the view");
        return;
    }
    if (orphaned) {
        rs_respond_orphaned_pull_into(vm, controller, requested);
        return;
    }
    MalValue roots[3] = {self, read_request->view, mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, 3);
    roots[1] = rs_transfer_typed_array_view(vm, roots[1]);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_gc_unroot(&span);
        return;
    }
    mal_gc_write_barrier(read_request->view);
    read_request->view = roots[1];
    mal_gc_card(&reader->object.header, roots[1]);
    MalTypedArrayObject *destination = mal_value_to_typed_array_object(roots[1]);
    read_request->bytes_filled += requested;
    u32 element_size = mal_typed_array_element_size(destination->kind);
    u32 total_filled = (u32) read_request->bytes_filled;
    u32 committed = total_filled - (total_filled % element_size);
    rs_invalidate_byob_request(controller);
    if (stream->as.stream.state == MAL_READABLE_STREAM_CLOSED) {
        rs_request_settle(vm, reader, RS_READ_CLOSE,
            rs_byob_result_view(vm, destination, committed, read_request->data_view));
        while (reader->as.reader.requests_head != nullptr) {
            MalReadableStreamReadRequest *next = reader->as.reader.requests_head;
            rs_request_settle(vm, reader, RS_READ_CLOSE,
                rs_byob_result_view(vm, mal_value_to_typed_array_object(next->view), 0,
                    next->data_view));
        }
        mal_gc_unroot(&span);
        return;
    }
    if (committed < read_request->minimum_fill) {
        rs_call_pull_if_needed(vm, controller);
        mal_gc_unroot(&span);
        return;
    }
    u32 remainder = total_filled - committed;
    if (remainder > 0) {
        roots[2] = mal_value_from_typed_array_object(mal_typed_array_object_new(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[
                MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]),
            destination->buffer, MAL_TA_UINT8,
            destination->byte_offset + committed, remainder, false));
    }
    rs_request_settle(vm, reader, RS_READ_CHUNK,
        rs_byob_result_view(vm, destination, committed, read_request->data_view));
    if (remainder > 0) {
        (void) rs_controller_enqueue_kind(vm,
            mal_value_from_readable_stream_object(controller), &roots[2], 1,
            MAL_READABLE_BYTE_STREAM_CONTROLLER,
            (const byte *) "ReadableByteStreamController.enqueue called on incompatible receiver",
            true);
    } else {
        rs_call_pull_if_needed(vm, controller);
    }
    mal_gc_unroot(&span);
}

static MalValue rs_byob_request_respond_with_new_view(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    MalReadableStreamObject *request = rs_require_byob_request(vm, self,
        (const byte *) "ReadableStreamBYOBRequest.respondWithNewView called on incompatible receiver");
    if (request == nullptr) {
        return mal_value_new_undefined();
    }
    MalValue view = argc >= 1 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_typed_array_object(view)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStreamBYOBRequest.respondWithNewView requires a TypedArray");
        return mal_value_new_undefined();
    }
    MalBufferSourceSpan view_span;
    if (mal_buffer_source_span(view, &view_span) != MAL_BUFFER_SOURCE_SPAN_OK) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStreamBYOBRequest.respondWithNewView requires an attached TypedArray");
        return mal_value_new_undefined();
    }
    if (view_span.shared) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStreamBYOBRequest.respondWithNewView does not accept a SharedArrayBuffer view");
        return mal_value_new_undefined();
    }
    MalReadableStreamObject *controller = mal_value_is_undefined(
            request->as.byob_request.controller)
        ? nullptr
        : mal_value_to_readable_stream_object(request->as.byob_request.controller);
    if (controller == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStreamBYOBRequest is no longer active");
        return mal_value_new_undefined();
    }
    MalReadableStreamObject *reader = rs_reader_for(
        mal_value_to_readable_stream_object(controller->as.controller.stream));
    if (reader == nullptr || reader->as.reader.requests_head == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStreamBYOBRequest has no pending read");
        return mal_value_new_undefined();
    }
    MalReadableStreamObject *stream = mal_value_to_readable_stream_object(
        controller->as.controller.stream);
    if (stream->as.stream.state == MAL_READABLE_STREAM_READABLE &&
        view_span.length == 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStreamBYOBRequest replacement view must be non-empty while readable");
        return mal_value_new_undefined();
    }
    if (stream->as.stream.state == MAL_READABLE_STREAM_CLOSED &&
        view_span.length != 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStreamBYOBRequest replacement view must be empty after close");
        return mal_value_new_undefined();
    }
    MalReadableStreamReadRequest *read_request = reader->as.reader.requests_head;
    bool orphaned = !mal_value_is_undefined(
        controller->as.controller.orphaned_pull_into_view);
    MalValue original_value = orphaned
        ? controller->as.controller.orphaned_pull_into_view
        : read_request->view;
    MalTypedArrayObject *original =
        mal_value_to_typed_array_object(original_value);
    MalTypedArrayObject *replacement = mal_value_to_typed_array_object(view);
    u32 original_byte_length = original->length *
        mal_typed_array_element_size(original->kind);
    usize bytes_filled = orphaned
        ? controller->as.controller.orphaned_bytes_filled
        : read_request->bytes_filled;
    usize buffer_byte_length = orphaned
        ? controller->as.controller.orphaned_buffer_byte_length
        : read_request->buffer_byte_length;
    u32 remaining_offset = original->byte_offset + (u32) bytes_filled;
    usize remaining_length = original_byte_length - bytes_filled;
    bool replaces_buffer = replacement->buffer != original->buffer;
    if (mal_array_buffer_object_byte_length(replacement->buffer) !=
        buffer_byte_length) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "ReadableStreamBYOBRequest replacement buffer length must match");
        return mal_value_new_undefined();
    }
    if (replacement->byte_offset != remaining_offset ||
        view_span.length > remaining_length) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "ReadableStreamBYOBRequest replacement view must cover the pending buffer region");
        return mal_value_new_undefined();
    }
    if (replaces_buffer) {
        MalValue roots[2] = {view, mal_value_new_undefined()};
        MalRootSpan span;
        mal_gc_root(&span, roots, 2);
        roots[1] = mal_value_from_typed_array_object(mal_typed_array_object_new(
            &vm->heap, mal_object_prototype(&original->object), replacement->buffer,
            original->kind, original->byte_offset, original->length,
            original->length_tracking));
        if (orphaned) {
            mal_gc_write_barrier(
                controller->as.controller.orphaned_pull_into_view);
            controller->as.controller.orphaned_pull_into_view = roots[1];
            mal_gc_card(&controller->object.header, roots[1]);
        } else {
            mal_gc_write_barrier(read_request->view);
            read_request->view = roots[1];
            mal_gc_card(&reader->object.header, roots[1]);
        }
        mal_gc_unroot(&span);
    }
    rs_byte_controller_respond(vm, self, (u32) view_span.length);
    return mal_value_new_undefined();
}

/*
 * Completes the pending BYOB reads of a closed byte stream with the bytes each holds, as
 * a source calling byobRequest.respond(0) after close() does. A BYOB read that waits when
 * the stream closes settles only through such a response.
 */
static void rs_byte_controller_respond_closed(MalVm *vm, MalValue controller) {
    MalReadableStreamObject *cell = mal_value_to_readable_stream_object(controller);
    if (mal_value_to_readable_stream_object(cell->as.controller.stream)->as.stream.state !=
        MAL_READABLE_STREAM_CLOSED) {
        return;
    }
    MalValue byob_request = rs_byte_controller_get_byob_request(vm, controller, nullptr, 0,
        mal_value_new_undefined(), mal_value_new_undefined());
    if (!rs_is_kind(byob_request, MAL_READABLE_STREAM_BYOB_REQUEST)) return;
    rs_byte_controller_respond(vm, byob_request, 0);
}

/*
 * ReadableByteStreamControllerProcessPullIntoDescriptorsUsingQueue for a chunk: copies it
 * into the reader's pending requests that own a view, BYOB reads and auto-allocated
 * default reads alike, settles each one that reaches its minimum fill, and queues the
 * rest. Returns false, consuming nothing, when the head request owns no view.
 */
static bool rs_byte_controller_fill_pull_intos(
    MalVm *vm,
    MalReadableStreamObject *controller,
    MalReadableStreamObject *reader,
    MalValue chunk
) {
    if (reader == nullptr || reader->as.reader.requests_head == nullptr ||
        mal_value_is_undefined(reader->as.reader.requests_head->view)) {
        return false;
    }

    i32 request_count = 0;
    for (MalReadableStreamReadRequest *request = reader->as.reader.requests_head;
         request != nullptr; request = request->next) {
        if (request_count == (INT32_MAX - 1) / 4) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                "Readable byte stream has too many pending reads");
            return true;
        }
        request_count++;
    }
    // Each settlement keeps its request's promise, result view, steps and async context.
    i32 root_count = 1 + request_count * 4;
    MalValue *roots = malloc((usize) root_count * sizeof(MalValue));
    if (roots == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Readable byte stream settlement allocation failed");
        return true;
    }
    for (i32 i = 0; i < root_count; i++) {
        roots[i] = mal_value_new_undefined();
    }
    roots[0] = chunk;
    MalRootSpan span;
    mal_gc_root(&span, roots, root_count);

    usize source_offset = 0;
    usize settlement_count = 0;
    while (reader->as.reader.requests_head != nullptr) {
        MalBufferSourceSpan source_span;
        if (mal_buffer_source_span(roots[0], &source_span) !=
            MAL_BUFFER_SOURCE_SPAN_OK) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "A byte ReadableStream must contain attached buffer-source chunks");
            break;
        }
        if (source_offset >= source_span.length) {
            break;
        }

        MalReadableStreamReadRequest *request = reader->as.reader.requests_head;
        if (mal_value_is_undefined(request->view)) {
            break;
        }
        usize promise_slot = 1 + settlement_count * 4;
        usize result_slot = promise_slot + 1;
        roots[promise_slot] = request->promise;
        roots[promise_slot + 2] = request->steps;
        roots[promise_slot + 3] = request->context;
        roots[result_slot] = rs_transfer_typed_array_view(vm, request->view);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            break;
        }
        mal_gc_write_barrier(request->view);
        request->view = roots[result_slot];
        mal_gc_card(&reader->object.header, roots[result_slot]);

        MalTypedArrayObject *destination;
        MalBufferSourceSpan destination_span;
        if (!rs_byob_view_is_valid(vm, roots[result_slot],
                &destination, &destination_span)) {
            break;
        }
        usize capacity = destination_span.length - request->bytes_filled;
        usize available = source_span.length - source_offset;
        usize copied = available < capacity ? available : capacity;
        if (copied > 0) {
            memcpy(destination_span.data + request->bytes_filled,
                source_span.data + source_offset, copied);
        }
        source_offset += copied;
        request->bytes_filled += copied;

        usize element_size = mal_typed_array_element_size(destination->kind);
        usize committed = request->bytes_filled -
            (request->bytes_filled % element_size);
        if (committed < request->minimum_fill) {
            rs_invalidate_byob_request(controller);
            break;
        }

        usize remainder = request->bytes_filled - committed;
        if (remainder > 0) {
            MalValue remainder_view = mal_value_from_typed_array_object(
                mal_typed_array_object_new(&vm->heap,
                    mal_value_to_object(vm->intrinsics[
                        MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]),
                    destination->buffer, MAL_TA_UINT8,
                    destination->byte_offset + (u32) committed,
                    (u32) remainder, false));
            rs_queue_append(controller, remainder_view, 0, (f64) remainder);
        }
        roots[result_slot] = rs_byob_result_view(vm, destination, (u32) committed,
            request->data_view);
        rs_invalidate_byob_request(controller);
        rs_request_remove(reader, request);
        settlement_count++;
    }

    MalBufferSourceSpan source_span;
    if (vm->completion.kind != MAL_COMPLETION_THROW &&
        mal_buffer_source_span(roots[0], &source_span) ==
            MAL_BUFFER_SOURCE_SPAN_OK &&
        source_offset < source_span.length) {
        rs_queue_append(controller, roots[0], source_offset,
            (f64) (source_span.length - source_offset));
    }
    for (usize i = 0; i < settlement_count; i++) {
        MalValue *settlement = &roots[1 + i * 4];
        if (mal_value_is_undefined(settlement[2])) {
            settlement[1] = rs_read_result(vm, settlement[1], false);
            rs_resolve_promise(vm, settlement[0], settlement[1]);
            continue;
        }
        MalAsyncContextScope scope;
        mal_async_context_scope_enter(vm, &scope, mal_value_is_undefined(settlement[3])
            ? nullptr : (MalAsyncContext *) mal_value_to_heap(settlement[3]));
        rs_read_steps_run(vm, settlement[2], settlement[0], RS_READ_CHUNK, settlement[1]);
        mal_async_context_scope_exit(vm, &scope);
    }

    mal_gc_unroot(&span);
    free(roots);
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        rs_call_pull_if_needed(vm, controller);
    }
    return true;
}

static MalValue rs_controller_enqueue_kind(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalReadableStreamKind kind,
    const byte *message, bool owned_byte_chunk) {
    MalReadableStreamObject *controller = rs_require(vm, self, kind, message);
    if (controller == nullptr) {
        return mal_value_new_undefined();
    }
    MalReadableStreamObject *stream =
        mal_value_to_readable_stream_object(controller->as.controller.stream);
    if (controller->as.controller.close_requested ||
        stream->as.stream.state != MAL_READABLE_STREAM_READABLE) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Cannot enqueue into a closing or non-readable stream");
        return mal_value_new_undefined();
    }
    MalValue chunk = argc >= 1 ? args[0] : mal_value_new_undefined();
    if (kind == MAL_READABLE_BYTE_STREAM_CONTROLLER && !owned_byte_chunk) {
        MalValue byte_chunk;
        if (!rs_copy_byte_chunk(vm, chunk, &byte_chunk)) {
            return mal_value_new_undefined();
        }
        chunk = byte_chunk;
    }
    MalReadableStreamObject *reader = rs_reader_for(stream);
    if (kind == MAL_READABLE_BYTE_STREAM_CONTROLLER && reader != nullptr &&
        reader->as.reader.requests_head != nullptr &&
        !mal_value_is_undefined(
            controller->as.controller.orphaned_pull_into_view)) {
        MalReadableStreamReadRequest *pending = reader->as.reader.requests_head;
        if (mal_value_is_undefined(pending->view) &&
            controller->as.controller.orphaned_bytes_filled > 0) {
            // `chunk` may be the fresh copy, reachable only from here while the
            // prefix allocations below run.
            MalValue roots[4] = {
                controller->as.controller.orphaned_pull_into_view,
                chunk, mal_value_new_undefined(),
                mal_value_new_undefined(),
            };
            MalRootSpan span;
            mal_gc_root(&span, roots, 4);
            MalTypedArrayObject *source =
                mal_value_to_typed_array_object(roots[0]);
            roots[2] = mal_value_from_typed_array_object(
                mal_typed_array_object_new(&vm->heap,
                    mal_value_to_object(vm->intrinsics[
                        MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]),
                    source->buffer, MAL_TA_UINT8, source->byte_offset,
                    (u32) controller->as.controller.orphaned_bytes_filled,
                    false));
            u32 prefix_length =
                (u32) controller->as.controller.orphaned_bytes_filled;
            MalArrayBufferObject *prefix_buffer = mal_array_buffer_object_new(
                &vm->heap,
                mal_value_to_object(vm->intrinsics[
                    MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]),
                prefix_length, prefix_length, false, false);
            roots[3] = mal_value_from_array_buffer_object(prefix_buffer);
            if (prefix_length > 0 && prefix_buffer->data == nullptr) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                    "Readable byte stream chunk allocation failed");
                mal_gc_unroot(&span);
                return mal_value_new_undefined();
            }
            MalBufferSourceSpan prefix_source;
            if (mal_buffer_source_span(roots[2], &prefix_source) !=
                MAL_BUFFER_SOURCE_SPAN_OK) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                    "Released BYOB descriptor contains a detached view");
                mal_gc_unroot(&span);
                return mal_value_new_undefined();
            }
            if (prefix_length > 0) {
                memcpy(prefix_buffer->data, prefix_source.data, prefix_length);
            }
            roots[2] = mal_value_from_typed_array_object(
                mal_typed_array_object_new(&vm->heap,
                    mal_value_to_object(vm->intrinsics[
                        MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]),
                    prefix_buffer, MAL_TA_UINT8, 0, prefix_length, false));
            rs_request_settle(vm, reader, RS_READ_CHUNK, roots[2]);
            mal_gc_unroot(&span);
        }
        rs_clear_orphaned_pull_into(controller);
        rs_invalidate_byob_request(controller);
        reader = rs_reader_for(stream);
    }
    if (kind == MAL_READABLE_BYTE_STREAM_CONTROLLER && reader != nullptr &&
        reader->kind == MAL_READABLE_STREAM_DEFAULT_READER &&
        reader->as.reader.requests_head != nullptr &&
        mal_value_is_typed_array_object(
            reader->as.reader.requests_head->view)) {
        MalRootSpan span;
        mal_gc_root(&span, &chunk, 1);
        rs_invalidate_byob_request(controller);
        rs_request_settle(vm, reader, RS_READ_CHUNK, chunk);
        mal_gc_unroot(&span);
        rs_call_pull_if_needed(vm, controller);
        return mal_value_new_undefined();
    }
    if (kind == MAL_READABLE_BYTE_STREAM_CONTROLLER &&
        rs_byte_controller_fill_pull_intos(
            vm, controller, reader, chunk)) {
        return mal_value_new_undefined();
    }
    if (reader != nullptr && reader->as.reader.requests_head != nullptr) {
        MalReadableStreamReadRequest *request = reader->as.reader.requests_head;
        MalValue roots[5] = {
            chunk, mal_value_new_undefined(), request->view,
            mal_value_new_undefined(), mal_value_new_undefined(),
        };
        MalRootSpan span;
        mal_gc_root(&span, roots, 5);
        if (!mal_value_is_undefined(roots[2])) {
            roots[2] = rs_transfer_typed_array_view(vm, roots[2]);
            if (vm->completion.kind == MAL_COMPLETION_THROW) {
                mal_gc_unroot(&span);
                return mal_value_new_undefined();
            }
            mal_gc_write_barrier(request->view);
            request->view = roots[2];
            mal_gc_card(&reader->object.header, roots[2]);
            MalTypedArrayObject *destination;
            MalBufferSourceSpan destination_span;
            if (!rs_byob_view_is_valid(vm, roots[2],
                    &destination, &destination_span)) {
                mal_gc_unroot(&span);
                return mal_value_new_undefined();
            }
            MalBufferSourceSpan source_span;
            if (mal_buffer_source_span(roots[0], &source_span) !=
                MAL_BUFFER_SOURCE_SPAN_OK) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                    "A byte ReadableStream must contain attached buffer-source chunks");
                mal_gc_unroot(&span);
                return mal_value_new_undefined();
            }
            usize capacity = destination_span.length - request->bytes_filled;
            usize copied = source_span.length < capacity
                ? source_span.length : capacity;
            if (copied > 0) {
                memcpy(destination_span.data + request->bytes_filled,
                    source_span.data, copied);
            }
            request->bytes_filled += copied;
            usize element_size = mal_typed_array_element_size(destination->kind);
            usize committed = request->bytes_filled -
                (request->bytes_filled % element_size);
            if (committed < request->minimum_fill) {
                if (copied < source_span.length) {
                    rs_queue_append(controller, roots[0], copied,
                        (f64) (source_span.length - copied));
                }
                rs_invalidate_byob_request(controller);
                mal_gc_unroot(&span);
                rs_call_pull_if_needed(vm, controller);
                return mal_value_new_undefined();
            }
            usize remainder = request->bytes_filled - committed;
            if (remainder > 0) {
                roots[4] = mal_value_from_typed_array_object(
                    mal_typed_array_object_new(&vm->heap,
                        mal_value_to_object(vm->intrinsics[
                            MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]),
                        destination->buffer, MAL_TA_UINT8,
                        destination->byte_offset + (u32) committed,
                        (u32) remainder, false));
                rs_queue_append(controller, roots[4], 0, (f64) remainder);
            }
            if (copied < source_span.length) {
                rs_queue_append(controller, roots[0], copied,
                    (f64) (source_span.length - copied));
            }
            roots[3] = rs_byob_result_view(vm, destination, (u32) committed,
                request->data_view);
        } else {
            roots[3] = roots[0];
        }
        rs_invalidate_byob_request(controller);
        rs_request_settle(vm, reader, RS_READ_CHUNK, roots[3]);
        mal_gc_unroot(&span);
    } else {
        f64 chunk_size;
        if (!rs_chunk_size(vm, controller, chunk, &chunk_size)) {
            return mal_value_new_undefined();
        }
        MalReadableStreamQueueEntry *entry = rs_entry_new(controller);
        entry->next = nullptr;
        entry->chunk = chunk;
        entry->size = chunk_size;
        entry->byte_offset = 0;
        if (controller->as.controller.queue_tail == nullptr) {
            controller->as.controller.queue_head = entry;
        } else {
            controller->as.controller.queue_tail->next = entry;
        }
        controller->as.controller.queue_tail = entry;
        controller->as.controller.queue_total_size += chunk_size;
        mal_gc_card(&controller->object.header, chunk);
    }
    reader = rs_reader_for(stream);
    if (kind == MAL_READABLE_BYTE_STREAM_CONTROLLER && reader != nullptr &&
        reader->as.reader.requests_head != nullptr &&
        controller->as.controller.queue_head != nullptr) {
        MalReadableStreamQueueEntry *entry = controller->as.controller.queue_head;
        MalValue queued = entry->chunk;
        MalRootSpan queued_span;
        mal_gc_root(&queued_span, &queued, 1);
        if (entry->byte_offset > 0) {
            MalTypedArrayObject *source =
                mal_value_to_typed_array_object(queued);
            u32 byte_length = mal_typed_array_object_byte_length(source);
            queued = mal_value_from_typed_array_object(
                mal_typed_array_object_new(&vm->heap,
                    mal_value_to_object(vm->intrinsics[
                        MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]),
                    source->buffer, MAL_TA_UINT8,
                    source->byte_offset + (u32) entry->byte_offset,
                    byte_length - (u32) entry->byte_offset, false));
        }
        controller->as.controller.queue_head = entry->next;
        if (controller->as.controller.queue_head == nullptr) {
            controller->as.controller.queue_tail = nullptr;
        }
        controller->as.controller.queue_total_size -= entry->size;
        rs_entry_release(controller, entry);
        (void) rs_controller_enqueue_kind(vm, self, &queued, 1, kind,
            message, true);
        mal_gc_unroot(&queued_span);
        return mal_value_new_undefined();
    }
    rs_call_pull_if_needed(vm, controller);
    return mal_value_new_undefined();
}

static MalValue rs_controller_enqueue(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    return rs_controller_enqueue_kind(vm, self, args, argc,
        MAL_READABLE_STREAM_DEFAULT_CONTROLLER,
        (const byte *) "ReadableStreamDefaultController.enqueue called on incompatible receiver",
        false);
}

static MalValue rs_byte_controller_enqueue(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    return rs_controller_enqueue_kind(vm, self, args, argc,
        MAL_READABLE_BYTE_STREAM_CONTROLLER,
        (const byte *) "ReadableByteStreamController.enqueue called on incompatible receiver",
        false);
}

static MalValue rs_controller_close_kind(MalVm *vm, MalValue self,
    MalReadableStreamKind kind, const byte *message) {
    MalReadableStreamObject *controller = rs_require(vm, self, kind, message);
    if (controller == nullptr) {
        return mal_value_new_undefined();
    }
    MalReadableStreamObject *stream =
        mal_value_to_readable_stream_object(controller->as.controller.stream);
    if (controller->as.controller.close_requested ||
        stream->as.stream.state != MAL_READABLE_STREAM_READABLE) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Cannot close a closing or non-readable stream");
        return mal_value_new_undefined();
    }
    MalReadableStreamObject *reader = rs_reader_for(stream);
    if (kind == MAL_READABLE_BYTE_STREAM_CONTROLLER && reader != nullptr &&
        reader->as.reader.requests_head != nullptr &&
        !mal_value_is_undefined(reader->as.reader.requests_head->view) &&
        reader->as.reader.requests_head->bytes_filled > 0 &&
        mal_value_is_typed_array_object(
            reader->as.reader.requests_head->view) &&
        reader->as.reader.requests_head->bytes_filled %
                mal_typed_array_element_size(
                    mal_value_to_typed_array_object(
                        reader->as.reader.requests_head->view)->kind) !=
            0) {
        MalValue error = rs_take_type_error(vm,
            (const byte *) "Cannot close a byte stream with an incomplete element");
        rs_error_stream(vm, stream, error);
        vm->completion = (MalCompletion) {
            .kind = MAL_COMPLETION_THROW,
            .value = error,
        };
        return mal_value_new_undefined();
    }
    if (controller->as.controller.queue_head == nullptr) {
        rs_close_stream(vm, stream);
    } else {
        controller->as.controller.close_requested = true;
    }
    return mal_value_new_undefined();
}

static MalValue rs_controller_close(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    return rs_controller_close_kind(vm, self,
        MAL_READABLE_STREAM_DEFAULT_CONTROLLER,
        (const byte *) "ReadableStreamDefaultController.close called on incompatible receiver");
}

static MalValue rs_byte_controller_close(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    return rs_controller_close_kind(vm, self,
        MAL_READABLE_BYTE_STREAM_CONTROLLER,
        (const byte *) "ReadableByteStreamController.close called on incompatible receiver");
}

static MalValue rs_controller_error_kind(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalReadableStreamKind kind,
    const byte *message) {
    MalReadableStreamObject *controller = rs_require(vm, self, kind, message);
    if (controller != nullptr) {
        rs_error_stream(vm,
            mal_value_to_readable_stream_object(controller->as.controller.stream),
            argc >= 1 ? args[0] : mal_value_new_undefined());
    }
    return mal_value_new_undefined();
}

static MalValue rs_controller_error(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    return rs_controller_error_kind(vm, self, args, argc,
        MAL_READABLE_STREAM_DEFAULT_CONTROLLER,
        (const byte *) "ReadableStreamDefaultController.error called on incompatible receiver");
}

static MalValue rs_byte_controller_error(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    return rs_controller_error_kind(vm, self, args, argc,
        MAL_READABLE_BYTE_STREAM_CONTROLLER,
        (const byte *) "ReadableByteStreamController.error called on incompatible receiver");
}

static MalValue rs_auto_allocate_view(MalVm *vm, u32 byte_length) {
    MalValue buffer_value = mal_value_new_undefined();
    MalRootSpan span;
    mal_gc_root(&span, &buffer_value, 1);
    MalArrayBufferObject *buffer = mal_array_buffer_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]),
        byte_length, byte_length, false, false);
    buffer_value = mal_value_from_array_buffer_object(buffer);
    if (byte_length > 0 && buffer->data == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "ReadableStream auto-allocated view allocation failed");
        mal_gc_unroot(&span);
        return mal_value_new_undefined();
    }
    MalValue view = mal_value_from_typed_array_object(mal_typed_array_object_new(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]),
        buffer, MAL_TA_UINT8, 0, byte_length, false));
    mal_gc_unroot(&span);
    return view;
}

static MalValue rs_reader_get_closed(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalReadableStreamObject *reader = rs_require_reader(vm, self,
        (const byte *) "ReadableStream reader closed getter called on incompatible receiver");
    return reader == nullptr ? mal_value_new_undefined() : reader->as.reader.closed_promise;
}

/* A read that fails before it makes a request: read() rejects, a native request errors. */
static MalValue rs_read_failed(MalVm *vm, MalValue steps, MalValue promise, MalValue error) {
    if (mal_value_is_undefined(steps)) return rs_rejected_promise(vm, error);
    rs_read_steps_run(vm, steps, promise, RS_READ_ERROR, error);
    return mal_value_new_undefined();
}

/*
 * ReadableStreamDefaultReaderRead or ReadableStreamBYOBReaderRead, returning read()'s
 * promise. Given `steps` (see mal_readable_stream_read_steps_new), the reader instead
 * makes a native read or read-into request, which returns undefined and resolves
 * `promise` with the steps' result if it is defined. The caller keeps `steps` and
 * `promise` rooted.
 */
static MalValue rs_reader_read_request(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue steps, MalValue promise) {
    MalReadableStreamObject *reader = rs_require_reader(vm, self,
        (const byte *) "ReadableStream reader read called on incompatible receiver");
    if (reader == nullptr) {
        return mal_value_new_undefined();
    }
    bool native = !mal_value_is_undefined(steps);
    if (mal_value_is_undefined(reader->as.reader.stream)) {
        if (!native) {
            return rs_rejected_type_error(vm,
                (const byte *) "Cannot read from a released ReadableStream reader");
        }
        rs_read_steps_run(vm, steps, promise, RS_READ_ERROR, rs_take_type_error(vm,
            (const byte *) "Cannot read from a released ReadableStream reader"));
        return mal_value_new_undefined();
    }
    bool byob = reader->kind == MAL_READABLE_STREAM_BYOB_READER;
    MalValue view = mal_value_new_undefined();
    MalTypedArrayObject *destination = nullptr;
    MalBufferSourceSpan destination_span;
    usize buffer_byte_length = 0;
    usize minimum_fill = 1;
    bool data_view = false;
    if (byob) {
        view = argc >= 1 ? args[0] : mal_value_new_undefined();
        if (!rs_byob_view_is_valid(vm, view, &destination, &destination_span)) {
            MalValue error = vm->completion.value;
            vm->completion = rs_normal();
            return rs_read_failed(vm, steps, promise, error);
        }
        data_view = mal_value_is_data_view_object(view);
        usize minimum_elements = 1;
        MalValue options = argc >= 2 ? args[1] : mal_value_new_undefined();
        if (!mal_value_is_nil(options)) {
            MalValue minimum_value;
            if (!mal_vm_get_property(vm, options,
                    mal_intrinsic_string_key(vm, (const byte *) "min"),
                    &minimum_value)) {
                MalValue error = vm->completion.value;
                vm->completion = rs_normal();
                return rs_read_failed(vm, steps, promise, error);
            }
            if (!mal_value_is_undefined(minimum_value)) {
                f64 raw_minimum;
                if (!mal_vm_to_number(vm, minimum_value, &raw_minimum)) {
                    MalValue error = vm->completion.value;
                    vm->completion = rs_normal();
                    return rs_read_failed(vm, steps, promise, error);
                }
                f64 integer_minimum = trunc(raw_minimum);
                if (!isfinite(raw_minimum) || integer_minimum <= 0) {
                    MalValue error = rs_take_type_error(vm,
                        (const byte *) "ReadableStreamBYOBReader.read min must be positive");
                    return rs_read_failed(vm, steps, promise, error);
                }
                usize view_elements = data_view
                    ? destination_span.length : destination->length;
                if (integer_minimum > (f64) view_elements) {
                    MalValue error = rs_take_range_error(vm,
                        (const byte *) "ReadableStreamBYOBReader.read min exceeds the view length");
                    return rs_read_failed(vm, steps, promise, error);
                }
                minimum_elements = (usize) integer_minimum;
            }
        }
        minimum_fill = minimum_elements * (data_view ? 1
            : mal_typed_array_element_size(destination->kind));
        MalArrayBufferObject *view_buffer = data_view
            ? mal_data_view_object_buffer(
                mal_value_to_data_view_object(view))
            : destination->buffer;
        buffer_byte_length =
            mal_array_buffer_object_byte_length(view_buffer);
        view = rs_transfer_byob_view(vm, view, &data_view);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            MalValue error = vm->completion.value;
            vm->completion = rs_normal();
            return rs_read_failed(vm, steps, promise, error);
        }
        destination = mal_value_to_typed_array_object(view);
        (void) mal_buffer_source_span(view, &destination_span);
    }
    MalReadableStreamObject *stream =
        mal_value_to_readable_stream_object(reader->as.reader.stream);
    stream->as.stream.disturbed = true;
    if (stream->as.stream.state == MAL_READABLE_STREAM_CLOSED) {
        MalValue value = byob
            ? rs_byob_result_view(vm, destination, 0, data_view)
            : mal_value_new_undefined();
        if (native) {
            rs_read_steps_run(vm, steps, promise, RS_READ_CLOSE, value);
            return mal_value_new_undefined();
        }
        MalValue result = rs_read_result(vm, value, true);
        return rs_resolved_promise(vm, result);
    }
    if (stream->as.stream.state == MAL_READABLE_STREAM_ERRORED) {
        if (native) {
            rs_read_steps_run(vm, steps, promise, RS_READ_ERROR, stream->as.stream.stored_error);
            return mal_value_new_undefined();
        }
        return rs_rejected_promise(vm, stream->as.stream.stored_error);
    }
    MalReadableStreamObject *controller = rs_controller_for(stream);
    usize initial_bytes_filled = 0;
    if (byob && controller->as.controller.queue_head != nullptr) {
        MalValue roots[4] = {
            view, mal_value_new_undefined(),
            mal_value_new_undefined(), mal_value_new_undefined(),
        };
        MalRootSpan span;
        mal_gc_root(&span, roots, 4);
        usize copied = 0;
        while (controller->as.controller.queue_head != nullptr &&
            copied < destination_span.length) {
            MalReadableStreamQueueEntry *entry =
                controller->as.controller.queue_head;
            MalBufferSourceSpan source_span;
            if (mal_buffer_source_span(entry->chunk, &source_span) !=
                    MAL_BUFFER_SOURCE_SPAN_OK ||
                entry->byte_offset > source_span.length) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                    "A byte ReadableStream must contain attached buffer-source chunks");
                mal_gc_unroot(&span);
                return mal_value_new_undefined();
            }
            usize available = source_span.length - entry->byte_offset;
            usize capacity = destination_span.length - copied;
            usize take = available < capacity ? available : capacity;
            if (take > 0) {
                memcpy(destination_span.data + copied,
                    source_span.data + entry->byte_offset, take);
            }
            copied += take;
            entry->byte_offset += take;
            entry->size -= (f64) take;
            controller->as.controller.queue_total_size -= (f64) take;
            if (entry->byte_offset == source_span.length) {
                controller->as.controller.queue_head = entry->next;
                if (controller->as.controller.queue_head == nullptr) {
                    controller->as.controller.queue_tail = nullptr;
                }
                rs_entry_release(controller, entry);
            }
        }
        if (controller->as.controller.queue_total_size < 0) {
            controller->as.controller.queue_total_size = 0;
        }
        u32 element_size = mal_typed_array_element_size(destination->kind);
        usize committed = copied - (copied % element_size);
        usize remainder = copied - committed;
        if (committed >= minimum_fill) {
            if (remainder > 0) {
                roots[3] = mal_value_from_typed_array_object(
                    mal_typed_array_object_new(&vm->heap,
                        mal_value_to_object(vm->intrinsics[
                            MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]),
                        destination->buffer, MAL_TA_UINT8,
                        destination->byte_offset + (u32) committed,
                        (u32) remainder, false));
            }
            roots[1] = rs_byob_result_view(vm, destination, (u32) committed, data_view);
            if (!native) {
                roots[1] = rs_read_result(vm, roots[1], false);
                roots[2] = rs_resolved_promise(vm, roots[1]);
            }
            if (remainder > 0) {
                rs_queue_append(controller, roots[3], 0, (f64) remainder);
            } else if (controller->as.controller.close_requested &&
                controller->as.controller.queue_head == nullptr) {
                rs_close_stream(vm, stream);
            } else {
                rs_call_pull_if_needed(vm, controller);
            }
            if (native) rs_read_steps_run(vm, steps, promise, RS_READ_CHUNK, roots[1]);
            MalValue result = roots[2];
            mal_gc_unroot(&span);
            return result;
        }
        initial_bytes_filled = copied;
        if (controller->as.controller.close_requested) {
            MalValue error = rs_take_type_error(vm,
                (const byte *) "A byte stream closed with an incomplete element");
            rs_error_stream(vm, stream, error);
            MalValue rejected = rs_read_failed(vm, steps, promise, error);
            mal_gc_unroot(&span);
            return rejected;
        }
        mal_gc_unroot(&span);
    } else if (controller->as.controller.queue_head != nullptr) {
        MalReadableStreamQueueEntry *entry = controller->as.controller.queue_head;
        MalValue roots[4] = {
            entry->chunk, view, mal_value_new_undefined(), mal_value_new_undefined(),
        };
        MalRootSpan span;
        mal_gc_root(&span, roots, 4);
        bool consumed_entry = true;
        roots[2] = roots[0];
        if (entry->byte_offset > 0 &&
            mal_value_is_typed_array_object(roots[0])) {
            MalTypedArrayObject *source =
                mal_value_to_typed_array_object(roots[0]);
            u32 byte_length = mal_typed_array_object_byte_length(source);
            roots[2] = mal_value_from_typed_array_object(
                mal_typed_array_object_new(&vm->heap,
                    mal_value_to_object(vm->intrinsics[
                        MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]),
                    source->buffer, MAL_TA_UINT8,
                    source->byte_offset + (u32) entry->byte_offset,
                    byte_length - (u32) entry->byte_offset, false));
        }
        if (consumed_entry) {
            controller->as.controller.queue_head = entry->next;
            if (controller->as.controller.queue_head == nullptr) {
                controller->as.controller.queue_tail = nullptr;
            }
            controller->as.controller.queue_total_size -= entry->size;
            if (controller->as.controller.queue_total_size < 0) {
                controller->as.controller.queue_total_size = 0;
            }
            rs_entry_release(controller, entry);
        }
        if (!native) {
            roots[2] = rs_read_result(vm, roots[2], false);
            roots[3] = rs_resolved_promise(vm, roots[2]);
        }
        if (controller->as.controller.close_requested &&
            controller->as.controller.queue_head == nullptr) {
            rs_close_stream(vm, stream);
        } else {
            rs_call_pull_if_needed(vm, controller);
        }
        // The chunk steps run after the pull the dequeue started, as in the spec's
        // pull steps, which is also when a reaction to read()'s promise would queue.
        if (native) rs_read_steps_run(vm, steps, promise, RS_READ_CHUNK, roots[2]);
        mal_gc_unroot(&span);
        return roots[3];
    }

    if (!byob && controller->kind == MAL_READABLE_BYTE_STREAM_CONTROLLER &&
        controller->as.controller.auto_allocate_chunk_size > 0) {
        view = rs_auto_allocate_view(
            vm, controller->as.controller.auto_allocate_chunk_size);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            if (native) {
                MalValue error = vm->completion.value;
                vm->completion = rs_normal();
                rs_read_steps_run(vm, steps, promise, RS_READ_ERROR, error);
            }
            return mal_value_new_undefined();
        }
        buffer_byte_length = controller->as.controller.auto_allocate_chunk_size;
    }
    MalValue request_roots[2] = {view, promise};
    MalRootSpan request_span;
    mal_gc_root(&request_span, request_roots, 2);
    if (!native) request_roots[1] = mal_value_from_promise_object(rs_new_promise(vm));
    MalReadableStreamReadRequest *request = reader->as.reader.spare_request;
    if (request == nullptr) {
        request = malloc(sizeof *request);
    } else {
        reader->as.reader.spare_request = nullptr;
    }
    request->next = nullptr;
    request->promise = request_roots[1];
    request->steps = steps;
    request->context = native
        ? mal_async_internal_value((MalHeapHeader *) mal_async_context_capture(vm))
        : mal_value_new_undefined();
    request->view = request_roots[0];
    request->bytes_filled = initial_bytes_filled;
    request->buffer_byte_length = buffer_byte_length;
    request->minimum_fill = minimum_fill;
    request->data_view = data_view;
    if (reader->as.reader.requests_tail == nullptr) {
        reader->as.reader.requests_head = request;
    } else {
        reader->as.reader.requests_tail->next = request;
    }
    reader->as.reader.requests_tail = request;
    mal_gc_card(&reader->object.header, request_roots[1]);
    mal_gc_card(&reader->object.header, request_roots[0]);
    if (native) {
        mal_gc_card(&reader->object.header, request->steps);
        mal_gc_card(&reader->object.header, request->context);
    }
    rs_call_pull_if_needed(vm, controller);
    MalValue result = native ? mal_value_new_undefined() : request_roots[1];
    mal_gc_unroot(&request_span);
    return result;
}

static MalValue rs_reader_read(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    return rs_reader_read_request(vm, self, args, argc,
        mal_value_new_undefined(), mal_value_new_undefined());
}

MalValue mal_readable_stream_acquire_default_reader(MalVm *vm, MalValue value) {
    if (!mal_value_is_readable_stream_object(value) ||
        mal_value_to_readable_stream_object(value)->kind != MAL_READABLE_STREAM) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Body stream is not a ReadableStream");
        return mal_value_new_undefined();
    }
    MalReadableStreamObject *reader = rs_acquire_reader(vm,
        mal_value_to_readable_stream_object(value),
        mal_value_to_object(vm->intrinsics[
            MAL_INTRINSIC_READABLE_STREAM_DEFAULT_READER_PROTOTYPE]));
    if (reader != nullptr) {
        // Fetch's internal reader never exposes `closed`; its read loop observes
        // the same stored error, so suppress a duplicate unhandled rejection.
        mal_promise_mark_handled(vm, mal_value_to_promise_object(reader->as.reader.closed_promise));
    }
    return reader == nullptr
        ? mal_value_new_undefined()
        : mal_value_from_readable_stream_object(reader);
}

MalValue mal_readable_stream_default_reader_read(MalVm *vm, MalValue value) {
    return rs_reader_read(vm, value, nullptr, 0,
        mal_value_new_undefined(), mal_value_new_undefined());
}

void mal_readable_stream_default_reader_read_steps(MalVm *vm, MalValue value, MalValue steps) {
    (void) rs_reader_read_request(vm, value, nullptr, 0, steps, mal_value_new_undefined());
}

MalValue mal_readable_stream_default_reader_closed(MalValue value) {
    return mal_value_to_readable_stream_object(value)->as.reader.closed_promise;
}

bool mal_readable_stream_default_reader_is_readable(MalValue value) {
    MalReadableStreamObject *reader = mal_value_to_readable_stream_object(value);
    return !mal_value_is_undefined(reader->as.reader.stream) &&
        mal_value_to_readable_stream_object(reader->as.reader.stream)->as.stream.state ==
            MAL_READABLE_STREAM_READABLE;
}

static MalValue rs_reader_cancel(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    MalReadableStreamObject *reader = rs_require_reader(vm, self,
        (const byte *) "ReadableStream reader cancel called on incompatible receiver");
    if (reader == nullptr) {
        return mal_value_new_undefined();
    }
    if (mal_value_is_undefined(reader->as.reader.stream)) {
        return rs_rejected_type_error(vm,
            (const byte *) "Cannot cancel with a released ReadableStream reader");
    }
    return rs_cancel_internal(vm,
        mal_value_to_readable_stream_object(reader->as.reader.stream),
        argc >= 1 ? args[0] : mal_value_new_undefined());
}

static MalValue rs_reader_release_lock(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalReadableStreamObject *reader = rs_require_reader(vm, self,
        (const byte *) "ReadableStream reader releaseLock called on incompatible receiver");
    if (reader == nullptr) {
        return mal_value_new_undefined();
    }
    if (mal_value_is_undefined(reader->as.reader.stream)) {
        return mal_value_new_undefined();
    }
    MalReadableStreamObject *stream =
        mal_value_to_readable_stream_object(reader->as.reader.stream);
    MalValue roots[3] = {
        self, mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 3);
    roots[1] = rs_take_type_error(
        vm, (const byte *) "ReadableStream reader was released");
    MalReadableStreamObject *controller = rs_controller_for(stream);
    while (reader->as.reader.requests_head != nullptr) {
        MalReadableStreamReadRequest *request = reader->as.reader.requests_head;
        if (controller->kind == MAL_READABLE_BYTE_STREAM_CONTROLLER &&
            mal_value_is_undefined(
                controller->as.controller.orphaned_pull_into_view) &&
            mal_value_is_typed_array_object(request->view)) {
            mal_gc_write_barrier(
                controller->as.controller.orphaned_pull_into_view);
            controller->as.controller.orphaned_pull_into_view = request->view;
            controller->as.controller.orphaned_bytes_filled =
                request->bytes_filled;
            controller->as.controller.orphaned_buffer_byte_length =
                request->buffer_byte_length;
            mal_gc_card(&controller->object.header, request->view);
        }
        rs_request_settle(vm, reader, RS_READ_ERROR, roots[1]);
    }
    MalPromiseObject *closed;
    if (stream->as.stream.state == MAL_READABLE_STREAM_READABLE) {
        closed = mal_value_to_promise_object(reader->as.reader.closed_promise);
        mal_promise_mark_handled(vm, closed);
        mal_promise_reject(vm, closed, roots[1]);
    } else {
        roots[2] = rs_rejected_promise(vm, roots[1]);
        closed = mal_value_to_promise_object(roots[2]);
        mal_promise_mark_handled(vm, closed);
        mal_gc_write_barrier(reader->as.reader.closed_promise);
        reader->as.reader.closed_promise = roots[2];
        mal_gc_card(&reader->object.header, roots[2]);
    }
    mal_gc_write_barrier(stream->as.stream.reader);
    stream->as.stream.reader = mal_value_new_undefined();
    mal_gc_write_barrier(reader->as.reader.stream);
    reader->as.reader.stream = mal_value_new_undefined();
    mal_gc_unroot(&span);
    return mal_value_new_undefined();
}

MalValue mal_readable_stream_default_reader_cancel(
    MalVm *vm, MalValue value, MalValue reason) {
    return rs_reader_cancel(vm, value, &reason, 1,
        mal_value_new_undefined(), mal_value_new_undefined());
}

void mal_readable_stream_default_reader_release(MalVm *vm, MalValue value) {
    (void) rs_reader_release_lock(vm, value, nullptr, 0,
        mal_value_new_undefined(), mal_value_new_undefined());
}

enum {
    RS_PIPE_READER,
    RS_PIPE_WRITER,
    RS_PIPE_PROMISE,
    RS_PIPE_REASON,
    RS_PIPE_FLAGS,
    RS_PIPE_SHUTTING_DOWN,
    RS_PIPE_SETTLED,
    RS_PIPE_READING,
    RS_PIPE_SOURCE_CLOSED,
    /** Whether the pipe has written; the destination tracks its latest write. */
    RS_PIPE_WROTE,
    RS_PIPE_SIGNAL,
    RS_PIPE_ABORT_PENDING_ACTIONS,
    RS_PIPE_ABORT_DESTINATION_ERROR,
    RS_PIPE_ABORT_DESTINATION_ERROR_SET,
    RS_PIPE_ABORT_SOURCE_ERROR,
    RS_PIPE_ABORT_SOURCE_ERROR_SET,
    RS_PIPE_READ_STEPS,
    RS_PIPE_ON_READY,
    RS_PIPE_ON_SOURCE_REJECTED,
    RS_PIPE_ON_DESTINATION_REJECTED,
    RS_PIPE_SLOT_COUNT,
};

enum {
    RS_PIPE_PREVENT_CLOSE = 1 << 0,
    RS_PIPE_PREVENT_ABORT = 1 << 1,
    RS_PIPE_PREVENT_CANCEL = 1 << 2,
};

static void rs_pipe_abort_begin(
    MalVm *vm, MalNativeFunctionObject *state, MalValue reason);

static MalValue rs_pipe_state_callback(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    MalNativeFunctionObject *state = mal_value_to_native_function_object(callee);
    if (!mal_readable_stream_default_reader_is_readable(
            mal_native_function_object_get_slot(state, RS_PIPE_READER)) ||
        !mal_writable_stream_default_writer_is_writable(
            mal_native_function_object_get_slot(state, RS_PIPE_WRITER))) {
        return mal_value_new_undefined();
    }
    rs_pipe_abort_begin(vm, state,
        argc >= 1 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalNativeFunctionObject *rs_pipe_state(MalValue callee) {
    MalNativeFunctionObject *callback = mal_value_to_native_function_object(callee);
    return mal_value_to_native_function_object(
        mal_native_function_object_get_slot(callback, 0));
}

static bool rs_pipe_state_bool(MalNativeFunctionObject *state, i32 slot) {
    return mal_value_is_truthy(mal_native_function_object_get_slot(state, slot));
}

static bool rs_pipe_has_flag(MalNativeFunctionObject *state, i32 flag) {
    i32 flags = mal_value_to_i32(
        mal_native_function_object_get_slot(state, RS_PIPE_FLAGS));
    return (flags & flag) != 0;
}

static void rs_pipe_settle(
    MalVm *vm, MalNativeFunctionObject *state, bool rejected, MalValue value) {
    if (rs_pipe_state_bool(state, RS_PIPE_SETTLED)) return;
    mal_native_function_object_set_slot(
        state, RS_PIPE_SETTLED, mal_value_new_boolean(true));
    MalValue roots[5] = {
        mal_value_from_native_function_object(state),
        mal_native_function_object_get_slot(state, RS_PIPE_READER),
        mal_native_function_object_get_slot(state, RS_PIPE_WRITER),
        value, mal_native_function_object_get_slot(state, RS_PIPE_SIGNAL),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 5);
    if (!mal_value_is_undefined(roots[4])) {
        mal_abort_signal_remove_algorithm(roots[4], roots[0]);
    }
    mal_readable_stream_default_reader_release(vm, roots[1]);
    mal_writable_stream_default_writer_release(vm, roots[2]);
    MalPromiseObject *promise = mal_value_to_promise_object(
        mal_native_function_object_get_slot(state, RS_PIPE_PROMISE));
    if (rejected) mal_promise_reject(vm, promise, roots[3]);
    else mal_promise_fulfill(vm, promise, mal_value_new_undefined());
    mal_gc_unroot(&span);
}

static MalValue rs_pipe_ready_fulfilled(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee);
static MalValue rs_pipe_source_rejected(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee);
static MalValue rs_pipe_destination_rejected(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee);

/*
 * The pump attaches its read, ready and error handlers once per chunk, so those are
 * created once per pipe and kept in the state; see rs_owned_callback for why sharing
 * a handler between reactions is safe.
 */
static MalValue rs_pipe_handler(MalVm *vm, MalValue state_value,
    MalNativeFunctionCallback callback) {
    i32 slot = callback == rs_pipe_ready_fulfilled ? RS_PIPE_ON_READY
        : callback == rs_pipe_source_rejected ? RS_PIPE_ON_SOURCE_REJECTED
        : callback == rs_pipe_destination_rejected ? RS_PIPE_ON_DESTINATION_REJECTED
        : -1;
    if (slot < 0) return rs_callback(vm, callback, state_value);
    MalNativeFunctionObject *state = mal_value_to_native_function_object(state_value);
    MalValue handler = mal_native_function_object_get_slot(state, slot);
    if (mal_value_is_undefined(handler)) {
        handler = rs_callback(vm, callback, state_value);
        mal_native_function_object_set_slot(state, slot, handler);
    }
    return handler;
}

static void rs_pipe_attach(MalVm *vm, MalValue promise,
    MalNativeFunctionCallback fulfilled_callback,
    MalNativeFunctionCallback rejected_callback,
    MalValue state_value) {
    MalValue roots[4] = {
        promise, state_value, mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 4);
    if (fulfilled_callback != nullptr) {
        roots[2] = rs_pipe_handler(vm, roots[1], fulfilled_callback);
    }
    if (rejected_callback != nullptr) {
        roots[3] = rs_pipe_handler(vm, roots[1], rejected_callback);
    }
    mal_promise_perform_then(vm, roots[0], roots[2], roots[3],
        mal_value_new_undefined(), mal_value_new_undefined());
    mal_gc_unroot(&span);
}

/*
 * Shutdown waits for the pipe's writes to finish while the destination is writable,
 * reacting to the latest write's promise as the spec's reference implementation does.
 * That wait is a reaction even when the pipe has not written, so the shutdown action
 * runs after the destination's start reaction queued before it. False when the
 * destination is no longer writable and the caller continues synchronously.
 */
static bool rs_pipe_after_write(MalVm *vm, MalNativeFunctionObject *state,
    MalNativeFunctionCallback fulfilled_callback, MalNativeFunctionCallback rejected_callback) {
    MalValue writer = mal_native_function_object_get_slot(state, RS_PIPE_WRITER);
    if (!mal_writable_stream_default_writer_is_writable(writer)) return false;
    MalValue roots[2] = {mal_value_from_native_function_object(state), mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    if (rs_pipe_state_bool(state, RS_PIPE_WROTE)) {
        roots[1] = mal_writable_stream_default_writer_pipe_write_promise(vm, writer);
    } else if (!mal_promise_resolve_value(vm, mal_value_new_undefined(), &roots[1])) {
        mal_gc_unroot(&span);
        return false;
    }
    rs_pipe_attach(vm, roots[1], fulfilled_callback, rejected_callback, roots[0]);
    mal_gc_unroot(&span);
    return true;
}

static MalValue rs_pipe_action_fulfilled(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    MalNativeFunctionObject *state = rs_pipe_state(callee);
    rs_pipe_settle(vm, state, true,
        mal_native_function_object_get_slot(state, RS_PIPE_REASON));
    return mal_value_new_undefined();
}

static MalValue rs_pipe_action_rejected(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    rs_pipe_settle(vm, rs_pipe_state(callee), true,
        argc >= 1 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static void rs_pipe_abort_action_finished(MalVm *vm,
    MalNativeFunctionObject *state, bool destination, bool rejected,
    MalValue error) {
    if (rejected) {
        mal_native_function_object_set_slot(state,
            destination ? RS_PIPE_ABORT_DESTINATION_ERROR
                        : RS_PIPE_ABORT_SOURCE_ERROR,
            error);
        mal_native_function_object_set_slot(state,
            destination ? RS_PIPE_ABORT_DESTINATION_ERROR_SET
                        : RS_PIPE_ABORT_SOURCE_ERROR_SET,
            mal_value_new_boolean(true));
    }
    i32 pending = mal_value_to_i32(mal_native_function_object_get_slot(
        state, RS_PIPE_ABORT_PENDING_ACTIONS)) - 1;
    mal_native_function_object_set_slot(state, RS_PIPE_ABORT_PENDING_ACTIONS,
        mal_value_from_i32(pending));
    if (pending != 0) return;
    MalValue reason = mal_native_function_object_get_slot(state, RS_PIPE_REASON);
    if (rs_pipe_state_bool(state, RS_PIPE_ABORT_DESTINATION_ERROR_SET)) {
        reason = mal_native_function_object_get_slot(
            state, RS_PIPE_ABORT_DESTINATION_ERROR);
    } else if (rs_pipe_state_bool(state, RS_PIPE_ABORT_SOURCE_ERROR_SET)) {
        reason = mal_native_function_object_get_slot(
            state, RS_PIPE_ABORT_SOURCE_ERROR);
    }
    rs_pipe_settle(vm, state, true, reason);
}

static MalValue rs_pipe_abort_destination_fulfilled(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    rs_pipe_abort_action_finished(vm, rs_pipe_state(callee), true, false,
        mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue rs_pipe_abort_destination_rejected(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    rs_pipe_abort_action_finished(vm, rs_pipe_state(callee), true, true,
        argc >= 1 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue rs_pipe_abort_source_fulfilled(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    rs_pipe_abort_action_finished(vm, rs_pipe_state(callee), false, false,
        mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue rs_pipe_abort_source_rejected(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    rs_pipe_abort_action_finished(vm, rs_pipe_state(callee), false, true,
        argc >= 1 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static void rs_pipe_abort_run_actions(
    MalVm *vm, MalNativeFunctionObject *state) {
    bool abort_destination = !rs_pipe_has_flag(state, RS_PIPE_PREVENT_ABORT) &&
        mal_writable_stream_default_writer_is_writable(
            mal_native_function_object_get_slot(state, RS_PIPE_WRITER));
    bool cancel_source = !rs_pipe_has_flag(state, RS_PIPE_PREVENT_CANCEL) &&
        mal_readable_stream_default_reader_is_readable(
            mal_native_function_object_get_slot(state, RS_PIPE_READER));
    i32 pending = (abort_destination ? 1 : 0) + (cancel_source ? 1 : 0);
    mal_native_function_object_set_slot(state, RS_PIPE_ABORT_PENDING_ACTIONS,
        mal_value_from_i32(pending));
    if (pending == 0) {
        rs_pipe_settle(vm, state, true,
            mal_native_function_object_get_slot(state, RS_PIPE_REASON));
        return;
    }
    MalValue state_value = mal_value_from_native_function_object(state);
    MalValue reason = mal_native_function_object_get_slot(state, RS_PIPE_REASON);
    if (abort_destination) {
        MalValue action = mal_writable_stream_default_writer_abort(vm,
            mal_native_function_object_get_slot(state, RS_PIPE_WRITER), reason);
        rs_pipe_attach(vm, action, rs_pipe_abort_destination_fulfilled,
            rs_pipe_abort_destination_rejected, state_value);
    }
    if (cancel_source) {
        MalValue action = mal_readable_stream_default_reader_cancel(vm,
            mal_native_function_object_get_slot(state, RS_PIPE_READER), reason);
        rs_pipe_attach(vm, action, rs_pipe_abort_source_fulfilled,
            rs_pipe_abort_source_rejected, state_value);
    }
}

static MalValue rs_pipe_abort_write_settled(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    rs_pipe_abort_run_actions(vm, rs_pipe_state(callee));
    return mal_value_new_undefined();
}

static void rs_pipe_abort_begin(
    MalVm *vm, MalNativeFunctionObject *state, MalValue reason) {
    if (rs_pipe_state_bool(state, RS_PIPE_SHUTTING_DOWN)) return;
    mal_native_function_object_set_slot(
        state, RS_PIPE_SHUTTING_DOWN, mal_value_new_boolean(true));
    mal_native_function_object_set_slot(state, RS_PIPE_REASON, reason);
    if (!rs_pipe_after_write(vm, state, rs_pipe_abort_write_settled, rs_pipe_abort_write_settled)) {
        rs_pipe_abort_run_actions(vm, state);
    }
}

static void rs_pipe_source_error_run_action(MalVm *vm, MalNativeFunctionObject *state) {
    MalValue reason = mal_native_function_object_get_slot(state, RS_PIPE_REASON);
    if (rs_pipe_has_flag(state, RS_PIPE_PREVENT_ABORT)) {
        rs_pipe_settle(vm, state, true, reason);
        return;
    }
    MalValue state_value = mal_value_from_native_function_object(state);
    MalValue action = mal_writable_stream_default_writer_abort(vm,
        mal_native_function_object_get_slot(state, RS_PIPE_WRITER), reason);
    rs_pipe_attach(vm, action, rs_pipe_action_fulfilled,
        rs_pipe_action_rejected, state_value);
}

static MalValue rs_pipe_source_error_write_settled(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    rs_pipe_source_error_run_action(vm, rs_pipe_state(callee));
    return mal_value_new_undefined();
}

static void rs_pipe_shutdown_source_error(
    MalVm *vm, MalNativeFunctionObject *state, MalValue reason) {
    if (rs_pipe_state_bool(state, RS_PIPE_SHUTTING_DOWN)) return;
    mal_native_function_object_set_slot(
        state, RS_PIPE_SHUTTING_DOWN, mal_value_new_boolean(true));
    mal_native_function_object_set_slot(state, RS_PIPE_REASON, reason);
    // Writes are FIFO, and shutting down prevents the pipe from enqueueing more.
    if (!rs_pipe_after_write(vm, state, rs_pipe_source_error_write_settled,
            rs_pipe_source_error_write_settled)) {
        rs_pipe_source_error_run_action(vm, state);
    }
}

static void rs_pipe_shutdown_destination_error(
    MalVm *vm, MalNativeFunctionObject *state, MalValue reason) {
    if (rs_pipe_state_bool(state, RS_PIPE_SHUTTING_DOWN)) return;
    mal_native_function_object_set_slot(
        state, RS_PIPE_SHUTTING_DOWN, mal_value_new_boolean(true));
    mal_native_function_object_set_slot(state, RS_PIPE_REASON, reason);
    if (rs_pipe_has_flag(state, RS_PIPE_PREVENT_CANCEL)) {
        rs_pipe_settle(vm, state, true, reason);
        return;
    }
    MalValue state_value = mal_value_from_native_function_object(state);
    MalValue action = mal_readable_stream_default_reader_cancel(vm,
        mal_native_function_object_get_slot(state, RS_PIPE_READER), reason);
    rs_pipe_attach(vm, action, rs_pipe_action_fulfilled,
        rs_pipe_action_rejected, state_value);
}

static void rs_pipe_pump(MalVm *vm, MalNativeFunctionObject *state);

static MalValue rs_pipe_destination_rejected(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    rs_pipe_shutdown_destination_error(vm, rs_pipe_state(callee),
        argc >= 1 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue rs_pipe_close_fulfilled(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    rs_pipe_settle(vm, rs_pipe_state(callee), false,
        mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue rs_pipe_close_rejected(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    rs_pipe_settle(vm, rs_pipe_state(callee), true,
        argc >= 1 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static void rs_pipe_shutdown_source_closed(
    MalVm *vm, MalNativeFunctionObject *state) {
    if (rs_pipe_state_bool(state, RS_PIPE_SHUTTING_DOWN)) return;
    mal_native_function_object_set_slot(
        state, RS_PIPE_SHUTTING_DOWN, mal_value_new_boolean(true));
    if (rs_pipe_has_flag(state, RS_PIPE_PREVENT_CLOSE)) {
        if (!rs_pipe_after_write(vm, state, rs_pipe_close_fulfilled, rs_pipe_close_rejected)) {
            rs_pipe_settle(vm, state, false, mal_value_new_undefined());
        }
        return;
    }
    MalValue action = mal_writable_stream_default_writer_close_with_error_propagation(vm,
        mal_native_function_object_get_slot(state, RS_PIPE_WRITER));
    rs_pipe_attach(vm, action, rs_pipe_close_fulfilled,
        rs_pipe_close_rejected, mal_value_from_native_function_object(state));
}

static MalValue rs_pipe_source_closed(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    MalNativeFunctionObject *state = rs_pipe_state(callee);
    if (rs_pipe_state_bool(state, RS_PIPE_READING)) {
        mal_native_function_object_set_slot(
            state, RS_PIPE_SOURCE_CLOSED, mal_value_new_boolean(true));
    } else {
        rs_pipe_shutdown_source_closed(vm, state);
    }
    return mal_value_new_undefined();
}

static void rs_pipe_read_settled(
    MalVm *vm, MalNativeFunctionObject *state, bool done, MalValue chunk) {
    mal_native_function_object_set_slot(
        state, RS_PIPE_READING, mal_value_new_boolean(false));
    if (rs_pipe_state_bool(state, RS_PIPE_SHUTTING_DOWN)) return;
    if (done) {
        rs_pipe_shutdown_source_closed(vm, state);
        return;
    }
    mal_writable_stream_default_writer_pipe_write(vm,
        mal_native_function_object_get_slot(state, RS_PIPE_WRITER), chunk);
    mal_native_function_object_set_slot(state, RS_PIPE_WROTE, mal_value_new_boolean(true));
    if (rs_pipe_state_bool(state, RS_PIPE_SOURCE_CLOSED)) {
        rs_pipe_shutdown_source_closed(vm, state);
    } else {
        rs_pipe_pump(vm, state);
    }
}

static MalValue rs_pipe_read_chunk(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    rs_pipe_read_settled(vm, rs_pipe_state(callee), false,
        argc >= 1 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue rs_pipe_read_closed(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    rs_pipe_read_settled(vm, rs_pipe_state(callee), true, mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue rs_pipe_source_rejected(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    rs_pipe_shutdown_source_error(vm, rs_pipe_state(callee),
        argc >= 1 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue rs_pipe_ready_fulfilled(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    MalNativeFunctionObject *state = rs_pipe_state(callee);
    if (rs_pipe_state_bool(state, RS_PIPE_SHUTTING_DOWN)) {
        return mal_value_new_undefined();
    }
    mal_native_function_object_set_slot(
        state, RS_PIPE_READING, mal_value_new_boolean(true));
    MalValue steps = mal_native_function_object_get_slot(state, RS_PIPE_READ_STEPS);
    if (mal_value_is_undefined(steps)) {
        steps = mal_readable_stream_read_steps_new(vm, mal_value_from_native_function_object(state),
            rs_pipe_read_chunk, rs_pipe_read_closed, rs_pipe_source_rejected);
        mal_native_function_object_set_slot(state, RS_PIPE_READ_STEPS, steps);
    }
    (void) rs_reader_read_request(vm, mal_native_function_object_get_slot(state, RS_PIPE_READER),
        nullptr, 0, steps, mal_value_new_undefined());
    return mal_value_new_undefined();
}

/*
 * Waits for the destination's ready promise. That rejects as soon as the destination
 * starts erroring, but errors propagate backward only once it has errored, which
 * the closed promise's rejection reports.
 */
static void rs_pipe_pump(MalVm *vm, MalNativeFunctionObject *state) {
    MalValue roots[2] = {mal_value_from_native_function_object(state), mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    roots[1] = rs_pipe_handler(vm, roots[0], rs_pipe_ready_fulfilled);
    mal_writable_stream_default_writer_react_to_ready(vm,
        mal_native_function_object_get_slot(state, RS_PIPE_WRITER), roots[1], mal_value_new_undefined());
    mal_gc_unroot(&span);
}

static MalValue rs_pipe_destination_closed(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    MalNativeFunctionObject *state = rs_pipe_state(callee);
    if (!rs_pipe_state_bool(state, RS_PIPE_SHUTTING_DOWN)) {
        rs_pipe_shutdown_destination_error(vm, state,
            rs_take_type_error(vm,
                (const byte *) "WritableStream closed before piping completed"));
    }
    return mal_value_new_undefined();
}

static bool rs_pipe_options(MalVm *vm, MalValue options,
    i32 *flags_out, MalValue *signal_out) {
    *flags_out = 0;
    *signal_out = mal_value_new_undefined();
    if (mal_value_is_nil(options)) return true;
    const byte *names[] = {
        (const byte *) "preventAbort",
        (const byte *) "preventCancel",
        (const byte *) "preventClose",
        (const byte *) "signal",
    };
    i32 bits[] = {
        RS_PIPE_PREVENT_ABORT, RS_PIPE_PREVENT_CANCEL,
        RS_PIPE_PREVENT_CLOSE, 0,
    };
    for (i32 index = 0; index < 4; index++) {
        MalValue value;
        if (!mal_vm_get_property(vm, options,
                mal_intrinsic_string_key(vm, names[index]), &value)) {
            return false;
        }
        if (index < 3) {
            if (mal_value_is_truthy(value)) *flags_out |= bits[index];
        } else {
            *signal_out = value;
        }
    }
    if (!mal_value_is_undefined(*signal_out)) {
        if (!mal_value_is_event_target_object(*signal_out) ||
            !mal_value_to_event_target_object(*signal_out)->is_abort_signal) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "ReadableStream pipe signal must be an AbortSignal");
            return false;
        }
    }
    return true;
}

/*
 * The pipe's propagation conditions, in the spec's order, for streams that already meet
 * one when piping starts. Waiting for the closed promises instead would let reactions
 * queued before the pipe run first, such as an erroring destination finishing its start,
 * which changes what the shutdown action sees.
 */
static void rs_pipe_propagate_initial_state(MalVm *vm, MalNativeFunctionObject *state,
    MalValue source_value, MalValue destination_value) {
    MalReadableStreamObject *source = mal_value_to_readable_stream_object(source_value);
    MalReadableStreamObject *destination =
        mal_value_to_readable_stream_object(destination_value);
    if (source->as.stream.state == MAL_READABLE_STREAM_ERRORED) {
        rs_pipe_shutdown_source_error(vm, state, source->as.stream.stored_error);
    } else if (destination->as.writable_stream.state == MAL_READABLE_STREAM_ERRORED) {
        rs_pipe_shutdown_destination_error(vm, state,
            destination->as.writable_stream.stored_error);
    } else if (source->as.stream.state == MAL_READABLE_STREAM_CLOSED) {
        rs_pipe_shutdown_source_closed(vm, state);
    } else if (destination->as.writable_stream.state == MAL_READABLE_STREAM_CLOSED ||
        mal_writable_stream_close_queued_or_in_flight(destination_value)) {
        rs_pipe_shutdown_destination_error(vm, state,
            rs_take_type_error(vm,
                (const byte *) "WritableStream closed before piping completed"));
    }
}

static MalValue rs_pipe_start(MalVm *vm, MalValue source,
    MalValue destination, i32 flags, MalValue signal) {
    MalValue roots[6] = {
        source, destination, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 6);
    roots[2] = mal_readable_stream_acquire_default_reader(vm, roots[0]);
    roots[3] = mal_writable_stream_acquire_default_writer(vm, roots[1]);
    roots[4] = mal_value_from_promise_object(rs_new_promise(vm));
    MalValue slots[RS_PIPE_SLOT_COUNT] = {
        roots[2], roots[3], roots[4], mal_value_new_undefined(),
        mal_value_from_i32(flags), mal_value_new_boolean(false),
        mal_value_new_boolean(false), mal_value_new_boolean(false),
        mal_value_new_boolean(false), mal_value_new_undefined(), signal,
        mal_value_from_i32(0), mal_value_new_undefined(),
        mal_value_new_boolean(false), mal_value_new_undefined(),
        mal_value_new_boolean(false), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    roots[5] = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            nullptr, rs_pipe_state_callback, slots, RS_PIPE_SLOT_COUNT));
    if (!mal_value_is_undefined(signal)) {
        if (mal_abort_signal_is_aborted(signal)) {
            rs_pipe_abort_begin(vm,
                mal_value_to_native_function_object(roots[5]),
                mal_abort_signal_reason(signal));
        } else {
            mal_abort_signal_add_algorithm(signal, roots[5]);
        }
    }
    MalValue reader_closed = mal_readable_stream_default_reader_closed(roots[2]);
    rs_pipe_attach(vm, reader_closed, rs_pipe_source_closed,
        rs_pipe_source_rejected, roots[5]);
    MalValue closed = mal_writable_stream_default_writer_closed(roots[3]);
    rs_pipe_attach(vm, closed, rs_pipe_destination_closed,
        rs_pipe_destination_rejected, roots[5]);
    rs_pipe_propagate_initial_state(vm, mal_value_to_native_function_object(roots[5]),
        roots[0], roots[1]);
    if (!rs_pipe_state_bool(mal_value_to_native_function_object(roots[5]),
            RS_PIPE_SHUTTING_DOWN)) {
        rs_pipe_pump(vm, mal_value_to_native_function_object(roots[5]));
    }
    MalValue result = roots[4];
    mal_gc_unroot(&span);
    return result;
}

static MalValue rs_pipe_to(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    if (!rs_is_kind(self, MAL_READABLE_STREAM)) {
        return rs_rejected_type_error(vm,
            (const byte *) "ReadableStream.pipeTo called on incompatible receiver");
    }
    MalValue destination = argc >= 1 ? args[0] : mal_value_new_undefined();
    if (!mal_writable_stream_is_stream(destination)) {
        return rs_rejected_type_error(vm,
            (const byte *) "ReadableStream.pipeTo requires a WritableStream");
    }
    MalValue options = argc >= 2 ? args[1] : mal_value_new_undefined();
    i32 flags;
    MalValue signal;
    if (!rs_pipe_options(vm, options, &flags, &signal)) {
        MalValue error = vm->completion.value;
        vm->completion = rs_normal();
        return rs_rejected_promise(vm, error);
    }
    if (mal_readable_stream_is_locked(self) ||
        mal_writable_stream_is_locked(destination)) {
        return rs_rejected_type_error(vm,
            (const byte *) "Cannot pipe a locked stream");
    }
    return rs_pipe_start(vm, self, destination, flags, signal);
}

static MalValue rs_pipe_through(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    if (!rs_is_kind(self, MAL_READABLE_STREAM)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStream.pipeThrough called on incompatible receiver");
        return mal_value_new_undefined();
    }
    MalValue roots[4] = {
        argc >= 1 ? args[0] : mal_value_new_undefined(),
        argc >= 2 ? args[1] : mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 4);
    if (!mal_vm_get_property(vm, roots[0],
            mal_intrinsic_string_key(vm, (const byte *) "readable"), &roots[2])) {
        goto fail;
    }
    if (!rs_is_kind(roots[2], MAL_READABLE_STREAM)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStream.pipeThrough readable must be a ReadableStream");
        goto fail;
    }
    if (!mal_vm_get_property(vm, roots[0],
            mal_intrinsic_string_key(vm, (const byte *) "writable"), &roots[3])) {
        goto fail;
    }
    if (!mal_writable_stream_is_stream(roots[3])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStream.pipeThrough writable must be a WritableStream");
        goto fail;
    }
    i32 flags;
    MalValue signal;
    if (!rs_pipe_options(vm, roots[1], &flags, &signal)) goto fail;
    if (mal_readable_stream_is_locked(self) ||
        mal_writable_stream_is_locked(roots[3])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Cannot pipe a locked stream");
        goto fail;
    }
    roots[0] = rs_pipe_start(vm, self, roots[3], flags, signal);
    mal_promise_mark_handled(vm, mal_value_to_promise_object(roots[0]));
    MalValue result = roots[2];
    mal_gc_unroot(&span);
    return result;
fail:
    mal_gc_unroot(&span);
    return mal_value_new_undefined();
}

static void rs_proxy_error_from_completion(
    MalVm *vm, MalValue controller_value) {
    MalValue error = vm->completion.value;
    vm->completion = rs_normal();
    rs_controller_error(vm, controller_value, &error, 1,
        mal_value_new_undefined(), mal_value_new_undefined());
}

static MalValue rs_proxy_read_chunk(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    MalValue controller = mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 0);
    MalValue chunk = argc >= 1 ? args[0] : mal_value_new_undefined();
    (void) rs_controller_enqueue(vm, controller, &chunk, 1,
        mal_value_new_undefined(), mal_value_new_undefined());
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        rs_proxy_error_from_completion(vm, controller);
    }
    return mal_value_new_undefined();
}

static MalValue rs_proxy_read_closed(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    MalValue controller = mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 0);
    (void) rs_controller_close(vm, controller, nullptr, 0,
        mal_value_new_undefined(), mal_value_new_undefined());
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        rs_proxy_error_from_completion(vm, controller);
    }
    return mal_value_new_undefined();
}

static MalValue rs_proxy_read_failed(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    MalValue controller = mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 0);
    MalValue error = argc >= 1 ? args[0] : mal_value_new_undefined();
    rs_controller_error(vm, controller, &error, 1,
        mal_value_new_undefined(), mal_value_new_undefined());
    return mal_value_new_undefined();
}

/*
 * Reads the source with a native read request, so no {value, done} result's resolution
 * looks up `then`. The pull settles with the read, keeping one read outstanding.
 */
static MalValue rs_proxy_pull(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    if (argc < 1) return mal_value_new_undefined();
    MalNativeFunctionObject *pull = mal_value_to_native_function_object(callee);
    MalValue steps = mal_native_function_object_get_slot(pull, 1);
    if (mal_value_is_undefined(steps)) {
        steps = mal_readable_stream_read_steps_new(vm, args[0],
            rs_proxy_read_chunk, rs_proxy_read_closed, rs_proxy_read_failed);
        mal_native_function_object_set_slot(pull, 1, steps);
    }
    MalValue promise = mal_value_from_promise_object(rs_new_promise(vm));
    MalRootSpan span;
    mal_gc_root(&span, &promise, 1);
    (void) rs_reader_read_request(vm, mal_native_function_object_get_slot(pull, 0),
        nullptr, 0, steps, promise);
    mal_gc_unroot(&span);
    return promise;
}

static MalValue rs_proxy_cancel(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    MalValue reader = mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 0);
    return rs_reader_cancel(vm, reader, args, argc,
        mal_value_new_undefined(), mal_value_new_undefined());
}

MalValue mal_readable_stream_create_proxy(MalVm *vm, MalValue value) {
    if (!rs_is_kind(value, MAL_READABLE_STREAM)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Body stream is not a ReadableStream");
        return mal_value_new_undefined();
    }
    bool byte_stream =
        mal_value_to_readable_stream_object(value)->as.stream.byte_stream;
    MalValue roots[5] = {
        value, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 5);
    MalReadableStreamObject *reader = rs_acquire_reader(vm,
        mal_value_to_readable_stream_object(value),
        mal_value_to_object(vm->intrinsics[
            MAL_INTRINSIC_READABLE_STREAM_DEFAULT_READER_PROTOTYPE]));
    if (reader == nullptr) {
        mal_gc_unroot(&span);
        return mal_value_new_undefined();
    }
    roots[1] = mal_value_from_readable_stream_object(reader);
    mal_promise_mark_handled(vm, mal_value_to_promise_object(reader->as.reader.closed_promise));
    roots[2] = mal_value_from_object(mal_intrinsic_new_object(vm));
    // The pull keeps the source reader and, once it first reads, its read steps.
    MalValue pull_slots[2] = {roots[1], mal_value_new_undefined()};
    roots[3] = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            nullptr, rs_proxy_pull, pull_slots, 2));
    roots[4] = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            nullptr, rs_proxy_cancel, &roots[1], 1));
    MalPropertyFlags flags =
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[2]),
        (const byte *) "pull", roots[3], flags);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[2]),
        (const byte *) "cancel", roots[4], flags);
    MalValue proxy = rs_constructor(vm, mal_value_new_undefined(), &roots[2], 1,
        vm->intrinsics[MAL_INTRINSIC_READABLE_STREAM_CONSTRUCTOR],
        mal_value_new_undefined());
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        (void) rs_reader_release_lock(vm, roots[1], nullptr, 0,
            mal_value_new_undefined(), mal_value_new_undefined());
    } else if (byte_stream) {
        mal_value_to_readable_stream_object(proxy)->as.stream.byte_stream = true;
    }
    mal_gc_unroot(&span);
    return proxy;
}

enum {
    RS_TEE_READER,
    RS_TEE_CONTROLLER_1,
    RS_TEE_CONTROLLER_2,
    RS_TEE_READING,
    RS_TEE_CANCELED_1,
    RS_TEE_CANCELED_2,
    RS_TEE_REASON_1,
    RS_TEE_REASON_2,
    RS_TEE_CANCEL_PROMISE_1,
    RS_TEE_CANCEL_RESOLVE_1,
    RS_TEE_CANCEL_REJECT_1,
    RS_TEE_CANCEL_PROMISE_2,
    RS_TEE_CANCEL_RESOLVE_2,
    RS_TEE_CANCEL_REJECT_2,
    RS_TEE_CLOSED,
    RS_TEE_CLONE_ALGORITHM,
    /** Native read request steps for the source reader, created on the first default read. */
    RS_TEE_READ_STEPS,
    /** Native read-into request steps, created on the first BYOB read of a byte tee. */
    RS_TEE_READ_INTO_STEPS,
    /** The branch whose BYOB request the pending read-into request fills. */
    RS_TEE_BYOB_BRANCH,
    /** readAgainForBranch1 and 2: a branch pulled while the source read was pending. */
    RS_TEE_READ_AGAIN_1,
    RS_TEE_READ_AGAIN_2,
    RS_TEE_SLOT_COUNT,
};

static MalValue rs_tee_state_callback(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm;
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    return mal_value_new_undefined();
}

static bool rs_tee_branch_canceled(
    MalNativeFunctionObject *state, i32 branch) {
    return mal_value_is_truthy(mal_native_function_object_get_slot(
        state, branch == 1 ? RS_TEE_CANCELED_1 : RS_TEE_CANCELED_2));
}

static bool rs_tee_both_branches_canceled(MalNativeFunctionObject *state) {
    return rs_tee_branch_canceled(state, 1) &&
        rs_tee_branch_canceled(state, 2);
}

static MalValue rs_tee_branch_controller(
    MalNativeFunctionObject *state, i32 branch) {
    return mal_native_function_object_get_slot(
        state, branch == 1 ? RS_TEE_CONTROLLER_1 : RS_TEE_CONTROLLER_2);
}

static void rs_tee_call_settler(
    MalVm *vm, MalValue settler, MalValue value) {
    if (mal_value_is_undefined(settler)) return;
    MalCompletion completion = mal_vm_call_value(
        vm, settler, mal_value_new_undefined(), &value, 1);
    if (completion.kind == MAL_COMPLETION_THROW) {
        vm->completion = rs_normal();
    }
}

static void rs_tee_settle_cancellations(
    MalVm *vm, MalNativeFunctionObject *state, bool reject, MalValue value) {
    for (i32 branch = 1; branch <= 2; branch++) {
        i32 promise_slot = branch == 1
            ? RS_TEE_CANCEL_PROMISE_1 : RS_TEE_CANCEL_PROMISE_2;
        if (mal_value_is_undefined(
                mal_native_function_object_get_slot(state, promise_slot))) {
            continue;
        }
        i32 settler_slot;
        if (branch == 1) {
            settler_slot = reject
                ? RS_TEE_CANCEL_REJECT_1 : RS_TEE_CANCEL_RESOLVE_1;
        } else {
            settler_slot = reject
                ? RS_TEE_CANCEL_REJECT_2 : RS_TEE_CANCEL_RESOLVE_2;
        }
        rs_tee_call_settler(vm,
            mal_native_function_object_get_slot(state, settler_slot), value);
    }
}

static void rs_tee_error_active_branches(
    MalVm *vm, MalNativeFunctionObject *state, MalValue error) {
    for (i32 branch = 1; branch <= 2; branch++) {
        if (rs_tee_branch_canceled(state, branch)) continue;
        MalValue controller = rs_tee_branch_controller(state, branch);
        if (!mal_value_is_undefined(controller)) {
            MalReadableStreamObject *branch_controller =
                mal_value_to_readable_stream_object(controller);
            (void) rs_controller_error_kind(vm, controller, &error, 1,
                branch_controller->kind,
                (const byte *) "ReadableStream tee branch controller is invalid");
        }
    }
}

static void rs_tee_fail(
    MalVm *vm, MalNativeFunctionObject *state, MalValue error) {
    if (mal_value_is_truthy(mal_native_function_object_get_slot(
            state, RS_TEE_CLOSED))) {
        return;
    }
    mal_native_function_object_set_slot(
        state, RS_TEE_READING, mal_value_new_boolean(false));
    mal_native_function_object_set_slot(
        state, RS_TEE_CLOSED, mal_value_new_boolean(true));
    rs_tee_error_active_branches(vm, state, error);
    rs_tee_settle_cancellations(
        vm, state, false, mal_value_new_undefined());
}

static MalValue rs_tee_reader_closed_rejected(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    MalNativeFunctionObject *callback = mal_value_to_native_function_object(callee);
    MalValue state_value = mal_native_function_object_get_slot(callback, 0);
    MalNativeFunctionObject *state =
        mal_value_to_native_function_object(state_value);
    if (mal_native_function_object_get_slot(callback, 1) !=
        mal_native_function_object_get_slot(state, RS_TEE_READER)) {
        return mal_value_new_undefined();
    }
    rs_tee_fail(vm, state,
        argc >= 1 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static void rs_tee_watch_reader(MalVm *vm, MalValue state, MalValue reader) {
    MalValue roots[3] = {state, reader, mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, 3);
    MalValue slots[2] = {roots[0], roots[1]};
    roots[2] = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots(&vm->heap,
            mal_value_to_object(vm->intrinsics[
                MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            nullptr, rs_tee_reader_closed_rejected, slots, 2));
    MalReadableStreamObject *reader_object =
        mal_value_to_readable_stream_object(roots[1]);
    mal_promise_mark_handled(vm, mal_value_to_promise_object(
        reader_object->as.reader.closed_promise));
    mal_promise_perform_then(vm, reader_object->as.reader.closed_promise,
        mal_value_new_undefined(), roots[2],
        mal_value_new_undefined(), mal_value_new_undefined());
    mal_gc_unroot(&span);
}

static void rs_tee_pull_branch(MalVm *vm, MalValue state_value, i32 branch);

/* A chunk's steps begin. Pulls that its enqueues start while the read still counts as
 * pending mark their branch to read again. */
static void rs_tee_chunk_begin(MalNativeFunctionObject *state) {
    mal_native_function_object_set_slot(state, RS_TEE_READ_AGAIN_1, mal_value_new_boolean(false));
    mal_native_function_object_set_slot(state, RS_TEE_READ_AGAIN_2, mal_value_new_boolean(false));
}

/* A chunk's steps end: the source read is over, and a branch that pulled meanwhile reads. */
static void rs_tee_chunk_end(MalVm *vm, MalNativeFunctionObject *state) {
    mal_native_function_object_set_slot(state, RS_TEE_READING, mal_value_new_boolean(false));
    MalValue state_value = mal_value_from_native_function_object(state);
    if (mal_value_is_truthy(mal_native_function_object_get_slot(state, RS_TEE_READ_AGAIN_1))) {
        rs_tee_pull_branch(vm, state_value, 1);
    } else if (mal_value_is_truthy(mal_native_function_object_get_slot(state, RS_TEE_READ_AGAIN_2))) {
        rs_tee_pull_branch(vm, state_value, 2);
    }
}

/* The tee's read request chunk and close steps: `done` closes the branches. */
static void rs_tee_read_settled(MalVm *vm, MalNativeFunctionObject *state, bool done, MalValue chunk) {
    if (done) {
        mal_native_function_object_set_slot(
            state, RS_TEE_READING, mal_value_new_boolean(false));
        mal_native_function_object_set_slot(
            state, RS_TEE_CLOSED, mal_value_new_boolean(true));
        for (i32 branch = 1; branch <= 2; branch++) {
            if (rs_tee_branch_canceled(state, branch)) continue;
            MalValue controller = rs_tee_branch_controller(state, branch);
            if (!mal_value_is_undefined(controller)) {
                MalReadableStreamObject *branch_controller =
                    mal_value_to_readable_stream_object(controller);
                (void) rs_controller_close_kind(vm, controller,
                    branch_controller->kind,
                    (const byte *) "ReadableStream tee branch controller is invalid");
                if (branch_controller->kind ==
                    MAL_READABLE_BYTE_STREAM_CONTROLLER) {
                    rs_byte_controller_respond_closed(vm, controller);
                }
            }
        }
        // Canceling the original stream resolves its pending read before the
        // source cancel algorithm settles. In that path the branch promises
        // must follow the cancel result instead of resolving from this read.
        if (!rs_tee_both_branches_canceled(state)) {
            rs_tee_settle_cancellations(
                vm, state, false, mal_value_new_undefined());
        }
        return;
    }

    rs_tee_chunk_begin(state);
    MalValue second_chunk = chunk;
    MalRootSpan chunk_span;
    mal_gc_root(&chunk_span, &second_chunk, 1);
    bool branch1_active = !rs_tee_branch_canceled(state, 1);
    bool branch2_active = !rs_tee_branch_canceled(state, 2);
    MalValue first_controller = rs_tee_branch_controller(state, 1);
    bool byte_tee = !mal_value_is_undefined(first_controller) &&
        mal_value_to_readable_stream_object(first_controller)->kind ==
            MAL_READABLE_BYTE_STREAM_CONTROLLER;
    MalValue clone_algorithm = mal_native_function_object_get_slot(state, RS_TEE_CLONE_ALGORITHM);
    if (branch2_active) {
        if (byte_tee && branch1_active) {
            (void) rs_clone_byte_chunk(vm, chunk, &second_chunk);
        } else if (!byte_tee && !mal_value_is_undefined(clone_algorithm)) {
            MalCompletion copy = mal_vm_call_value(vm, clone_algorithm, mal_value_new_undefined(), &chunk, 1);
            second_chunk = copy.value;
            if (copy.kind == MAL_COMPLETION_THROW) vm->completion = copy;
        }
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        second_chunk = vm->completion.value;
        vm->completion = rs_normal();
        mal_native_function_object_set_slot(state, RS_TEE_CLOSED, mal_value_new_boolean(true));
        rs_tee_error_active_branches(vm, state, second_chunk);
        second_chunk = rs_reader_cancel(vm, mal_native_function_object_get_slot(state, RS_TEE_READER),
            &second_chunk, 1, mal_value_new_undefined(), mal_value_new_undefined());
        if (mal_value_is_promise_object(second_chunk)) {
            mal_promise_mark_handled(vm, mal_value_to_promise_object(second_chunk));
        }
        rs_tee_settle_cancellations(vm, state, false, second_chunk);
        mal_gc_unroot(&chunk_span);
        return;
    }
    for (i32 branch = 1; branch <= 2; branch++) {
        if (rs_tee_branch_canceled(state, branch)) continue;
        MalValue controller = rs_tee_branch_controller(state, branch);
        if (mal_value_is_undefined(controller)) continue;
        MalReadableStreamObject *branch_controller =
            mal_value_to_readable_stream_object(controller);
        MalValue branch_chunk = branch == 2 ? second_chunk : chunk;
        if (branch_controller->kind == MAL_READABLE_BYTE_STREAM_CONTROLLER) {
            (void) rs_controller_enqueue_kind(vm, controller,
                &branch_chunk, 1,
                MAL_READABLE_BYTE_STREAM_CONTROLLER,
                (const byte *) "ReadableByteStreamController.enqueue called on incompatible receiver",
                true);
        } else {
            (void) rs_controller_enqueue(vm, controller, &branch_chunk, 1,
                mal_value_new_undefined(), mal_value_new_undefined());
        }
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            MalValue error = vm->completion.value;
            vm->completion = rs_normal();
            mal_native_function_object_set_slot(
                state, RS_TEE_CLOSED, mal_value_new_boolean(true));
            rs_tee_error_active_branches(vm, state, error);
            rs_tee_settle_cancellations(
                vm, state, false, mal_value_new_undefined());
            break;
        }
    }
    mal_gc_unroot(&chunk_span);
    rs_tee_chunk_end(vm, state);
}

/* ReadableByteStreamControllerRespondWithNewView, through the branch's BYOB request. */
static void rs_tee_respond_with_new_view(MalVm *vm, MalValue controller, MalValue view) {
    MalValue roots[2] = {view, mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    roots[1] = rs_byte_controller_get_byob_request(vm, controller, nullptr, 0,
        mal_value_new_undefined(), mal_value_new_undefined());
    if (rs_is_kind(roots[1], MAL_READABLE_STREAM_BYOB_REQUEST)) {
        (void) rs_byob_request_respond_with_new_view(vm, roots[1], &roots[0], 1,
            mal_value_new_undefined(), mal_value_new_undefined());
    }
    mal_gc_unroot(&span);
}

/*
 * The chunk steps of pullWithBYOBReader in ReadableByteStreamTee: the chunk fills the
 * BYOB branch's request in the buffer its read transferred, and a copy goes to the other
 * branch.
 */
static MalValue rs_tee_read_into_chunk(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    MalValue roots[2] = {
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0),
        argc >= 1 ? args[0] : mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    MalNativeFunctionObject *state = mal_value_to_native_function_object(roots[0]);
    rs_tee_chunk_begin(state);
    i32 byob_branch = mal_value_to_i32(mal_native_function_object_get_slot(state, RS_TEE_BYOB_BRANCH));
    i32 other_branch = 3 - byob_branch;
    bool byob_canceled = rs_tee_branch_canceled(state, byob_branch);
    bool other_canceled = rs_tee_branch_canceled(state, other_branch);
    MalValue clone = mal_value_new_undefined();
    MalRootSpan clone_span;
    mal_gc_root(&clone_span, &clone, 1);
    if (!other_canceled && !rs_clone_byte_chunk(vm, roots[1], &clone)) {
        MalValue error = vm->completion.value;
        vm->completion = rs_normal();
        mal_native_function_object_set_slot(state, RS_TEE_CLOSED, mal_value_new_boolean(true));
        rs_tee_error_active_branches(vm, state, error);
        clone = rs_reader_cancel(vm, mal_native_function_object_get_slot(state, RS_TEE_READER),
            &error, 1, mal_value_new_undefined(), mal_value_new_undefined());
        if (mal_value_is_promise_object(clone)) {
            mal_promise_mark_handled(vm, mal_value_to_promise_object(clone));
        }
        rs_tee_settle_cancellations(vm, state, false, clone);
        mal_gc_unroot(&clone_span);
        mal_gc_unroot(&span);
        return mal_value_new_undefined();
    }
    if (!byob_canceled) {
        rs_tee_respond_with_new_view(vm, rs_tee_branch_controller(state, byob_branch), roots[1]);
    }
    if (!other_canceled && vm->completion.kind != MAL_COMPLETION_THROW) {
        (void) rs_controller_enqueue_kind(vm, rs_tee_branch_controller(state, other_branch),
            &clone, 1, MAL_READABLE_BYTE_STREAM_CONTROLLER,
            (const byte *) "ReadableByteStreamController.enqueue called on incompatible receiver",
            true);
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        MalValue error = vm->completion.value;
        vm->completion = rs_normal();
        mal_native_function_object_set_slot(state, RS_TEE_CLOSED, mal_value_new_boolean(true));
        rs_tee_error_active_branches(vm, state, error);
        rs_tee_settle_cancellations(vm, state, false, mal_value_new_undefined());
    }
    mal_gc_unroot(&clone_span);
    mal_gc_unroot(&span);
    rs_tee_chunk_end(vm, state);
    return mal_value_new_undefined();
}

/*
 * The close steps of pullWithBYOBReader: a closed source returns the BYOB branch's buffer
 * in an empty view, and a canceled one returns nothing.
 */
static MalValue rs_tee_read_into_closed(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    MalValue roots[2] = {
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0),
        argc >= 1 ? args[0] : mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    MalNativeFunctionObject *state = mal_value_to_native_function_object(roots[0]);
    mal_native_function_object_set_slot(state, RS_TEE_READING, mal_value_new_boolean(false));
    mal_native_function_object_set_slot(state, RS_TEE_CLOSED, mal_value_new_boolean(true));
    i32 byob_branch = mal_value_to_i32(mal_native_function_object_get_slot(state, RS_TEE_BYOB_BRANCH));
    i32 other_branch = 3 - byob_branch;
    bool byob_canceled = rs_tee_branch_canceled(state, byob_branch);
    bool other_canceled = rs_tee_branch_canceled(state, other_branch);
    MalValue byob_controller = rs_tee_branch_controller(state, byob_branch);
    MalValue other_controller = rs_tee_branch_controller(state, other_branch);
    const byte *invalid = (const byte *) "ReadableStream tee branch controller is invalid";
    // Closing a branch whose BYOB read holds a partial element errors that branch, and
    // the throw that reports it has no other observer.
    if (!byob_canceled) {
        (void) rs_controller_close_kind(vm, byob_controller, MAL_READABLE_BYTE_STREAM_CONTROLLER, invalid);
        vm->completion = rs_normal();
    }
    if (!other_canceled) {
        (void) rs_controller_close_kind(vm, other_controller, MAL_READABLE_BYTE_STREAM_CONTROLLER, invalid);
        vm->completion = rs_normal();
    }
    if (!mal_value_is_undefined(roots[1])) {
        if (!byob_canceled) rs_tee_respond_with_new_view(vm, byob_controller, roots[1]);
        vm->completion = rs_normal();
        if (!other_canceled) rs_byte_controller_respond_closed(vm, other_controller);
        vm->completion = rs_normal();
    }
    if (!byob_canceled || !other_canceled) {
        rs_tee_settle_cancellations(vm, state, false, mal_value_new_undefined());
    }
    mal_gc_unroot(&span);
    return mal_value_new_undefined();
}

static MalValue rs_tee_read_chunk(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    rs_tee_read_settled(vm, mal_value_to_native_function_object(
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0)),
        false, argc >= 1 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue rs_tee_read_closed(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    rs_tee_read_settled(vm, mal_value_to_native_function_object(
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0)),
        true, mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue rs_tee_read_rejected(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    MalNativeFunctionObject *callback = mal_value_to_native_function_object(callee);
    MalNativeFunctionObject *state = mal_value_to_native_function_object(
        mal_native_function_object_get_slot(callback, 0));
    MalValue error = argc >= 1 ? args[0] : mal_value_new_undefined();
    rs_tee_fail(vm, state, error);
    return mal_value_new_undefined();
}

static MalValue rs_tee_cancel_fulfilled(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    MalNativeFunctionObject *callback = mal_value_to_native_function_object(callee);
    MalNativeFunctionObject *state = mal_value_to_native_function_object(
        mal_native_function_object_get_slot(callback, 0));
    rs_tee_settle_cancellations(
        vm, state, false, mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue rs_tee_cancel_rejected(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    MalNativeFunctionObject *callback = mal_value_to_native_function_object(callee);
    MalNativeFunctionObject *state = mal_value_to_native_function_object(
        mal_native_function_object_get_slot(callback, 0));
    rs_tee_settle_cancellations(vm, state, true,
        argc >= 1 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

/*
 * pull1Algorithm and pull2Algorithm: a branch reads the source with its BYOB request's
 * view, or with a read request when it has none. A pull while a read is pending makes
 * that read's chunk steps pull for the branch again once they finish.
 */
static void rs_tee_pull_branch(MalVm *vm, MalValue state_value, i32 branch) {
    MalNativeFunctionObject *state =
        mal_value_to_native_function_object(state_value);
    if (mal_value_is_truthy(mal_native_function_object_get_slot(
            state, RS_TEE_CLOSED))) {
        return;
    }
    if (mal_value_is_truthy(mal_native_function_object_get_slot(
            state, RS_TEE_READING))) {
        mal_native_function_object_set_slot(state,
            branch == 1 ? RS_TEE_READ_AGAIN_1 : RS_TEE_READ_AGAIN_2, mal_value_new_boolean(true));
        return;
    }
    mal_native_function_object_set_slot(
        state, RS_TEE_READING, mal_value_new_boolean(true));
    MalValue reader_value =
        mal_native_function_object_get_slot(state, RS_TEE_READER);
    MalReadableStreamObject *source_reader =
        mal_value_to_readable_stream_object(reader_value);
    MalValue controller_value = rs_tee_branch_controller(state, branch);
    MalReadableStreamObject *branch_controller = mal_value_is_undefined(controller_value)
        ? nullptr : mal_value_to_readable_stream_object(controller_value);
    MalReadableStreamObject *branch_stream = branch_controller == nullptr
        ? nullptr : mal_value_to_readable_stream_object(
              branch_controller->as.controller.stream);
    MalReadableStreamObject *branch_reader = branch_stream == nullptr
        ? nullptr : rs_reader_for(branch_stream);
    MalReadableStreamReadRequest *branch_request = branch_reader == nullptr
        ? nullptr : branch_reader->as.reader.requests_head;
    bool byob_pull = branch_request != nullptr &&
        mal_value_is_typed_array_object(branch_request->view);
    MalReadableStreamKind desired_reader_kind = byob_pull
        ? MAL_READABLE_STREAM_BYOB_READER
        : MAL_READABLE_STREAM_DEFAULT_READER;
    if (source_reader->kind != desired_reader_kind) {
        MalReadableStreamObject *source_stream =
            mal_value_to_readable_stream_object(source_reader->as.reader.stream);
        MalValue switch_roots[2] = {
            state_value, mal_value_from_readable_stream_object(source_stream),
        };
        MalRootSpan switch_span;
        mal_gc_root(&switch_span, switch_roots, 2);
        (void) rs_reader_release_lock(vm, reader_value, nullptr, 0,
            mal_value_new_undefined(), mal_value_new_undefined());
        source_reader = desired_reader_kind == MAL_READABLE_STREAM_BYOB_READER
            ? rs_acquire_reader_kind(vm, source_stream,
                mal_value_to_object(vm->intrinsics[
                    MAL_INTRINSIC_READABLE_STREAM_BYOB_READER_PROTOTYPE]),
                desired_reader_kind)
            : rs_acquire_reader(vm, source_stream,
                mal_value_to_object(vm->intrinsics[
                    MAL_INTRINSIC_READABLE_STREAM_DEFAULT_READER_PROTOTYPE]));
        if (source_reader == nullptr) {
            mal_native_function_object_set_slot(
                state, RS_TEE_READING, mal_value_new_boolean(false));
            mal_gc_unroot(&switch_span);
            return;
        }
        reader_value = mal_value_from_readable_stream_object(source_reader);
        mal_native_function_object_set_slot(
            state, RS_TEE_READER, reader_value);
        rs_tee_watch_reader(vm, state_value, reader_value);
        mal_gc_unroot(&switch_span);
    }
    // A read or read-into request with chunk, close and error steps, as the spec's tee
    // makes, never builds a {value, done} result whose resolution would look up `then`.
    i32 steps_slot = byob_pull ? RS_TEE_READ_INTO_STEPS : RS_TEE_READ_STEPS;
    MalValue steps = mal_native_function_object_get_slot(state, steps_slot);
    if (mal_value_is_undefined(steps)) {
        steps = byob_pull
            ? mal_readable_stream_read_steps_new(vm, state_value,
                rs_tee_read_into_chunk, rs_tee_read_into_closed, rs_tee_read_rejected)
            : mal_readable_stream_read_steps_new(vm, state_value,
                rs_tee_read_chunk, rs_tee_read_closed, rs_tee_read_rejected);
        mal_native_function_object_set_slot(state, steps_slot, steps);
    }
    MalValue view = mal_value_new_undefined();
    MalRootSpan view_span;
    mal_gc_root(&view_span, &view, 1);
    if (byob_pull) {
        // pullWithBYOBReader reads into the branch's BYOB request view. The read transfers
        // that view's buffer, and the chunk steps hand it back through respondWithNewView.
        mal_native_function_object_set_slot(state, RS_TEE_BYOB_BRANCH, mal_value_from_i32(branch));
        MalValue byob_request = rs_byte_controller_get_byob_request(vm, controller_value, nullptr, 0,
            mal_value_new_undefined(), mal_value_new_undefined());
        if (rs_is_kind(byob_request, MAL_READABLE_STREAM_BYOB_REQUEST)) {
            view = mal_value_to_readable_stream_object(byob_request)->as.byob_request.view;
        }
        (void) rs_reader_read_request(vm, reader_value, &view, 1, steps, mal_value_new_undefined());
    } else {
        (void) rs_reader_read_request(vm, reader_value, nullptr, 0, steps, mal_value_new_undefined());
    }
    mal_gc_unroot(&view_span);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_native_function_object_set_slot(
            state, RS_TEE_READING, mal_value_new_boolean(false));
    }
}

static MalValue rs_tee_pull(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    MalNativeFunctionObject *pull = mal_value_to_native_function_object(callee);
    MalValue state_value = mal_native_function_object_get_slot(pull, 0);
    i32 branch = mal_value_to_i32(mal_native_function_object_get_slot(pull, 1));
    if (argc >= 1) {
        mal_native_function_object_set_slot(mal_value_to_native_function_object(state_value),
            branch == 1 ? RS_TEE_CONTROLLER_1 : RS_TEE_CONTROLLER_2, args[0]);
    }
    rs_tee_pull_branch(vm, state_value, branch);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    return rs_resolved_promise(vm, mal_value_new_undefined());
}

static MalValue rs_tee_cancel(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    MalNativeFunctionObject *cancel = mal_value_to_native_function_object(callee);
    MalValue state_value = mal_native_function_object_get_slot(cancel, 0);
    MalNativeFunctionObject *state =
        mal_value_to_native_function_object(state_value);
    i32 branch = mal_value_to_i32(
        mal_native_function_object_get_slot(cancel, 1));
    i32 canceled_slot = branch == 1 ? RS_TEE_CANCELED_1 : RS_TEE_CANCELED_2;
    i32 reason_slot = branch == 1 ? RS_TEE_REASON_1 : RS_TEE_REASON_2;
    i32 promise_slot = branch == 1
        ? RS_TEE_CANCEL_PROMISE_1 : RS_TEE_CANCEL_PROMISE_2;
    i32 resolve_slot = branch == 1
        ? RS_TEE_CANCEL_RESOLVE_1 : RS_TEE_CANCEL_RESOLVE_2;
    i32 reject_slot = branch == 1
        ? RS_TEE_CANCEL_REJECT_1 : RS_TEE_CANCEL_REJECT_2;
    if (!mal_value_is_undefined(
            mal_native_function_object_get_slot(state, promise_slot))) {
        return mal_native_function_object_get_slot(state, promise_slot);
    }

    MalValue promise;
    MalValue resolve;
    MalValue reject;
    if (!mal_promise_new_capability(vm,
            vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR],
            &promise, &resolve, &reject)) {
        return mal_value_new_undefined();
    }
    mal_native_function_object_set_slot(state, promise_slot, promise);
    mal_native_function_object_set_slot(state, resolve_slot, resolve);
    mal_native_function_object_set_slot(state, reject_slot, reject);
    mal_native_function_object_set_slot(
        state, canceled_slot, mal_value_new_boolean(true));
    mal_native_function_object_set_slot(state, reason_slot,
        argc >= 1 ? args[0] : mal_value_new_undefined());

    if (mal_value_is_truthy(mal_native_function_object_get_slot(
            state, RS_TEE_CLOSED))) {
        rs_tee_call_settler(vm, resolve, mal_value_new_undefined());
        return promise;
    }
    if (!rs_tee_branch_canceled(state, 1) ||
        !rs_tee_branch_canceled(state, 2)) {
        return promise;
    }

    MalValue reasons = mal_value_from_array_object(mal_intrinsic_new_array(vm, 2));
    MalRootSpan span;
    mal_gc_root(&span, &reasons, 1);
    MalArrayObject *array = mal_value_to_array_object(reasons);
    mal_array_object_store(array, mal_key_index(0),
        mal_native_function_object_get_slot(state, RS_TEE_REASON_1));
    mal_array_object_store(array, mal_key_index(1),
        mal_native_function_object_get_slot(state, RS_TEE_REASON_2));
    mal_native_function_object_set_slot(
        state, RS_TEE_CLOSED, mal_value_new_boolean(true));
    MalValue cancel_promise = rs_reader_cancel(vm,
        mal_native_function_object_get_slot(state, RS_TEE_READER),
        &reasons, 1, mal_value_new_undefined(), mal_value_new_undefined());
    MalValue fulfilled = rs_callback(vm, rs_tee_cancel_fulfilled, state_value);
    MalValue rejected = rs_callback(vm, rs_tee_cancel_rejected, state_value);
    mal_promise_perform_then(vm, cancel_promise, fulfilled, rejected,
        mal_value_new_undefined(), mal_value_new_undefined());
    mal_gc_unroot(&span);
    return promise;
}

static MalValue rs_tee_make_branch(
    MalVm *vm, MalValue state, i32 branch, bool byte_stream) {
    MalValue roots[6] = {
        state, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 6);
    roots[1] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    MalValue slots[2] = {state, mal_value_from_i32(branch)};
    roots[2] = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            nullptr, rs_tee_pull, slots, 2));
    roots[3] = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            nullptr, rs_tee_cancel, slots, 2));
    MalPropertyFlags flags =
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[1]),
        (const byte *) "pull", roots[2], flags);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[1]),
        (const byte *) "cancel", roots[3], flags);
    i32 constructor_argc = 1;
    if (byte_stream) {
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[1]),
            (const byte *) "type",
            mal_value_from_string(mal_intrinsic_ascii(
                vm, (const byte *) "bytes")), flags);
        roots[5] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[5]),
            (const byte *) "highWaterMark", mal_value_from_i32(0), flags);
        constructor_argc = 2;
    }
    MalValue constructor_args[2] = {roots[1], roots[5]};
    roots[4] = rs_constructor(vm, mal_value_new_undefined(), constructor_args,
        constructor_argc,
        vm->intrinsics[MAL_INTRINSIC_READABLE_STREAM_CONSTRUCTOR],
        mal_value_new_undefined());
    if (rs_is_kind(roots[4], MAL_READABLE_STREAM)) {
        MalReadableStreamObject *stream =
            mal_value_to_readable_stream_object(roots[4]);
        mal_native_function_object_set_slot(
            mal_value_to_native_function_object(roots[0]),
            branch == 1 ? RS_TEE_CONTROLLER_1 : RS_TEE_CONTROLLER_2,
            stream->as.stream.controller);
    }
    MalValue result = roots[4];
    mal_gc_unroot(&span);
    return result;
}

bool mal_readable_stream_tee(
    MalVm *vm, MalValue value, MalValue clone_algorithm, MalValue *branch1_out, MalValue *branch2_out) {
    if (!rs_is_kind(value, MAL_READABLE_STREAM)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Body stream is not a ReadableStream");
        return false;
    }
    bool byte_stream =
        mal_value_to_readable_stream_object(value)->as.stream.byte_stream;
    MalValue roots[6] = {
        value, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        clone_algorithm,
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 6);
    // A byte tee starts with a default reader too and switches per pull.
    MalReadableStreamObject *reader = rs_acquire_reader(vm,
        mal_value_to_readable_stream_object(value),
        mal_value_to_object(vm->intrinsics[
            MAL_INTRINSIC_READABLE_STREAM_DEFAULT_READER_PROTOTYPE]));
    if (reader == nullptr) {
        mal_gc_unroot(&span);
        return false;
    }
    roots[1] = mal_value_from_readable_stream_object(reader);
    mal_promise_mark_handled(vm, mal_value_to_promise_object(reader->as.reader.closed_promise));
    MalValue slots[RS_TEE_SLOT_COUNT];
    for (i32 i = 0; i < RS_TEE_SLOT_COUNT; i++) {
        slots[i] = mal_value_new_undefined();
    }
    slots[RS_TEE_READER] = roots[1];
    slots[RS_TEE_CLONE_ALGORITHM] = roots[5];
    slots[RS_TEE_READING] = mal_value_new_boolean(false);
    slots[RS_TEE_READ_AGAIN_1] = mal_value_new_boolean(false);
    slots[RS_TEE_READ_AGAIN_2] = mal_value_new_boolean(false);
    slots[RS_TEE_CANCELED_1] = mal_value_new_boolean(false);
    slots[RS_TEE_CANCELED_2] = mal_value_new_boolean(false);
    slots[RS_TEE_CLOSED] = mal_value_new_boolean(false);
    roots[2] = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            nullptr, rs_tee_state_callback, slots, RS_TEE_SLOT_COUNT));
    roots[3] = rs_tee_make_branch(vm, roots[2], 1, byte_stream);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto fail;
    roots[4] = rs_tee_make_branch(vm, roots[2], 2, byte_stream);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto fail;
    rs_tee_watch_reader(vm, roots[2], roots[1]);
    if (byte_stream) {
        mal_value_to_readable_stream_object(roots[3])->as.stream.byte_stream = true;
        mal_value_to_readable_stream_object(roots[4])->as.stream.byte_stream = true;
    }
    *branch1_out = roots[3];
    *branch2_out = roots[4];
    mal_gc_unroot(&span);
    return true;

fail:
    if (reader->as.reader.requests_head == nullptr) {
        (void) rs_reader_release_lock(vm, roots[1], nullptr, 0,
            mal_value_new_undefined(), mal_value_new_undefined());
    }
    mal_gc_unroot(&span);
    return false;
}

static MalValue rs_tee(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalValue roots[4] = {
        self, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 4);
    if (!mal_readable_stream_tee(vm, roots[0], mal_value_new_undefined(), &roots[1], &roots[2])) {
        mal_gc_unroot(&span);
        return mal_value_new_undefined();
    }
    roots[3] = mal_value_from_array_object(mal_intrinsic_new_array(vm, 2));
    MalArrayObject *branches = mal_value_to_array_object(roots[3]);
    mal_array_object_store(branches, mal_key_index(0), roots[1]);
    mal_array_object_store(branches, mal_key_index(1), roots[2]);
    MalValue result = roots[3];
    mal_gc_unroot(&span);
    return result;
}

static MalValue rs_iterator_then(MalVm *vm, MalValue promise,
    MalValue on_fulfilled, MalValue on_rejected) {
    MalValue roots[4] = {
        promise, on_fulfilled, on_rejected, mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 4);
    roots[3] = mal_value_from_promise_object(rs_new_promise(vm));
    mal_promise_perform_then(vm, roots[0], roots[1], roots[2], roots[3],
        vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR]);
    MalValue result = roots[3];
    mal_gc_unroot(&span);
    return result;
}

static void rs_iterator_release_reader(
    MalVm *vm, MalReadableStreamObject *iterator) {
    MalValue reader = iterator->as.iterator.reader;
    if (!rs_is_kind(reader, MAL_READABLE_STREAM_DEFAULT_READER)) return;
    MalReadableStreamObject *reader_object =
        mal_value_to_readable_stream_object(reader);
    if (mal_value_is_undefined(reader_object->as.reader.stream)) return;
    (void) rs_reader_release_lock(vm, reader, nullptr, 0,
        mal_value_new_undefined(), mal_value_new_undefined());
}

static MalValue rs_iterator_set_ongoing(
    MalReadableStreamObject *iterator, MalValue promise) {
    mal_gc_write_barrier(iterator->as.iterator.ongoing_promise);
    iterator->as.iterator.ongoing_promise = promise;
    mal_gc_card(&iterator->object.header, promise);
    return promise;
}

static MalReadableStreamObject *rs_iterator_settle_read(MalValue callee) {
    MalReadableStreamObject *iterator = mal_value_to_readable_stream_object(
        mal_native_function_object_get_slot(
            mal_value_to_native_function_object(callee), 0));
    rs_iterator_set_ongoing(iterator, mal_value_new_undefined());
    return iterator;
}

static MalValue rs_iterator_read_chunk(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    rs_iterator_settle_read(callee);
    return mal_vm_create_iter_result(
        vm, argc >= 1 ? args[0] : mal_value_new_undefined(), false);
}

static MalValue rs_iterator_read_closed(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    MalReadableStreamObject *iterator = rs_iterator_settle_read(callee);
    iterator->as.iterator.finished = true;
    rs_iterator_release_reader(vm, iterator);
    return mal_vm_create_iter_result(vm, mal_value_new_undefined(), true);
}

static MalValue rs_iterator_read_rejected(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    MalReadableStreamObject *iterator = rs_iterator_settle_read(callee);
    iterator->as.iterator.finished = true;
    rs_iterator_release_reader(vm, iterator);
    vm->completion = (MalCompletion) {
        .kind = MAL_COMPLETION_THROW,
        .value = argc >= 1 ? args[0] : mal_value_new_undefined(),
    };
    return mal_value_new_undefined();
}

/*
 * A for-await's read bound to its loop settles the loop directly: through the
 * awaiter's typed await job, as the promise it would have awaited would have, or
 * through that promise once something needed it.
 */
static void rs_iterator_settle_bound(MalVm *vm, MalReadableStreamObject *iterator,
    bool is_reject, MalValue value) {
    MalValue target = iterator->as.iterator.bound;
    mal_gc_write_barrier(target);
    iterator->as.iterator.bound = mal_value_new_undefined();
    // Only a read abandoned by a termination has no target left.
    if (mal_value_is_undefined(target)) return;
    MalValue constructor = vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR];
    if (mal_value_is_promise_object(target)) {
        mal_promise_settle_direct(vm, target, constructor, is_reject, value);
    } else {
        mal_promise_settle_awaiter(vm, mal_value_to_heap(target), constructor, is_reject, value);
    }
}

static MalValue rs_iterator_bound_chunk(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    MalValue roots[2] = {
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0),
        argc >= 1 ? args[0] : mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    MalReadableStreamObject *iterator = rs_iterator_settle_read(callee);
    MalValue target = iterator->as.iterator.bound;
    if (!mal_value_is_undefined(target)) {
        if (!mal_value_is_promise_object(target) &&
            mal_promise_try_settle_iterator_value(vm, mal_value_to_heap(target), roots[1])) {
            mal_gc_write_barrier(target);
            iterator->as.iterator.bound = mal_value_new_undefined();
        } else {
            roots[1] = mal_vm_create_iter_result(vm, roots[1], false);
            rs_iterator_settle_bound(vm, iterator, false, roots[1]);
        }
    }
    mal_gc_unroot(&span);
    return mal_value_new_undefined();
}

static MalValue rs_iterator_bound_closed(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    MalValue iterator_value =
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalRootSpan span;
    mal_gc_root(&span, &iterator_value, 1);
    MalReadableStreamObject *iterator = rs_iterator_settle_read(callee);
    iterator->as.iterator.finished = true;
    rs_iterator_release_reader(vm, iterator);
    MalValue result = mal_vm_create_iter_result(vm, mal_value_new_undefined(), true);
    rs_iterator_settle_bound(vm, iterator, false, result);
    mal_gc_unroot(&span);
    return mal_value_new_undefined();
}

static MalValue rs_iterator_bound_rejected(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    MalValue roots[2] = {
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0),
        argc >= 1 ? args[0] : mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    MalReadableStreamObject *iterator = rs_iterator_settle_read(callee);
    iterator->as.iterator.finished = true;
    rs_iterator_release_reader(vm, iterator);
    rs_iterator_settle_bound(vm, iterator, true, roots[1]);
    mal_gc_unroot(&span);
    return mal_value_new_undefined();
}

/*
 * The ongoing promise, made now if it belongs to a bound read: the loop awaited it
 * when the read began, so its await reaction comes first.
 */
static MalValue rs_iterator_ongoing(MalVm *vm, MalReadableStreamObject *iterator) {
    MalValue ongoing = iterator->as.iterator.ongoing_promise;
    if (mal_value_is_undefined(ongoing) || mal_value_is_promise_object(ongoing)) return ongoing;
    MalValue iterator_value = mal_value_from_readable_stream_object(iterator);
    MalRootSpan span;
    mal_gc_root(&span, &iterator_value, 1);
    MalValue promise = mal_promise_new_awaited(vm, mal_value_to_heap(ongoing),
        vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR]);
    mal_gc_write_barrier(iterator->as.iterator.bound);
    iterator->as.iterator.bound = promise;
    mal_gc_card(&iterator->object.header, promise);
    rs_iterator_set_ongoing(iterator, promise);
    mal_gc_unroot(&span);
    return promise;
}

static MalValue rs_iterator_next_steps(MalVm *vm, MalValue iterator_value) {
    MalReadableStreamObject *iterator =
        mal_value_to_readable_stream_object(iterator_value);
    if (iterator->as.iterator.finished) {
        return rs_resolved_promise(vm,
            mal_vm_create_iter_result(
                vm, mal_value_new_undefined(), true));
    }

    MalValue roots[2] = {iterator_value, mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    if (mal_value_is_undefined(iterator->as.iterator.read_steps)) {
        MalValue steps = mal_readable_stream_read_steps_new(vm, iterator_value,
            rs_iterator_read_chunk, rs_iterator_read_closed, rs_iterator_read_rejected);
        iterator->as.iterator.read_steps = steps;
        mal_gc_card(&iterator->object.header, steps);
    }
    roots[1] = mal_value_from_promise_object(rs_new_promise(vm));
    (void) rs_reader_read_request(vm, iterator->as.iterator.reader,
        nullptr, 0, iterator->as.iterator.read_steps, roots[1]);
    MalValue result = roots[1];
    mal_gc_unroot(&span);
    return result;
}

static MalValue rs_iterator_next_operation(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    return rs_iterator_next_steps(vm, mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 0));
}

static MalValue rs_iterator_return_fulfilled(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    MalValue reason = mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 0);
    return mal_vm_create_iter_result(vm, reason, true);
}

static MalValue rs_iterator_return_operation(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    MalNativeFunctionObject *operation =
        mal_value_to_native_function_object(callee);
    MalValue iterator_value =
        mal_native_function_object_get_slot(operation, 0);
    MalValue reason = mal_native_function_object_get_slot(operation, 1);
    MalReadableStreamObject *iterator =
        mal_value_to_readable_stream_object(iterator_value);
    if (iterator->as.iterator.finished) {
        return rs_resolved_promise(
            vm, mal_vm_create_iter_result(vm, reason, true));
    }
    iterator->as.iterator.finished = true;
    if (iterator->as.iterator.prevent_cancel) {
        rs_iterator_release_reader(vm, iterator);
        return rs_resolved_promise(
            vm, mal_vm_create_iter_result(vm, reason, true));
    }

    MalValue roots[3] = {
        iterator_value, reason, mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 3);
    roots[2] = rs_reader_cancel(vm, iterator->as.iterator.reader,
        &roots[1], 1, mal_value_new_undefined(), mal_value_new_undefined());
    rs_iterator_release_reader(vm, iterator);
    MalValue fulfilled = rs_callback(
        vm, rs_iterator_return_fulfilled, roots[1]);
    MalValue result = rs_iterator_then(
        vm, roots[2], fulfilled, mal_value_new_undefined());
    mal_gc_unroot(&span);
    return result;
}

static MalValue rs_iterator_schedule(MalVm *vm,
    MalReadableStreamObject *iterator, MalValue operation) {
    MalValue roots[2] = {mal_value_from_readable_stream_object(iterator), operation};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    MalValue ongoing = rs_iterator_ongoing(vm, iterator);
    MalValue result;
    if (mal_value_is_undefined(ongoing)) {
        MalCompletion completion = mal_vm_call_value(vm, roots[1],
            roots[0], nullptr, 0);
        result = completion.kind == MAL_COMPLETION_THROW
            ? rs_rejected_promise(vm, completion.value) : completion.value;
        vm->completion = rs_normal();
    } else {
        result = rs_iterator_then(vm, ongoing, roots[1], roots[1]);
    }
    result = rs_iterator_set_ongoing(iterator, result);
    mal_gc_unroot(&span);
    return result;
}

static MalValue rs_iterator_next(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    MalReadableStreamObject *iterator = rs_require(vm, self,
        MAL_READABLE_STREAM_ASYNC_ITERATOR,
        (const byte *) "ReadableStream async iterator next called on incompatible receiver");
    if (iterator == nullptr) return mal_value_new_undefined();
    if (!mal_value_is_undefined(iterator->as.iterator.ongoing_promise)) {
        MalValue operation = rs_callback(vm, rs_iterator_next_operation, self);
        return rs_iterator_schedule(vm, iterator, operation);
    }
    MalValue result = rs_iterator_next_steps(vm, self);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        MalValue error = vm->completion.value;
        vm->completion = rs_normal();
        result = rs_rejected_promise(vm, error);
    }
    return rs_iterator_set_ongoing(iterator, result);
}

/*
 * next() for a for-await that awaits its result at once, with the read bound to the
 * loop's coroutine (see mal_async_iterator_next_awaited). The loop awaits next()'s
 * promise outright, so only the ongoing promise could still observe it, and
 * rs_iterator_ongoing makes it if a later next() or return() needs it.
 */
static MalAwaitedNext rs_iterator_next_awaited(MalVm *vm, MalValue next_method,
    MalValue iterator_value, MalHeapHeader *awaiter) {
    MalAwaitedNext declined = {.kind = MAL_AWAITED_NEXT_DECLINED};
    if (!rs_is_kind(iterator_value, MAL_READABLE_STREAM_ASYNC_ITERATOR) ||
        vm->async_hook_flags != 0 || vm->async_context != nullptr) {
        return declined;
    }
#if MAL_REALMS
    if (mal_vm_callee_realm(vm, next_method) != vm->current_realm) return declined;
#else
    (void) next_method;
#endif
    MalReadableStreamObject *iterator = mal_value_to_readable_stream_object(iterator_value);
    // Requests queue behind an ongoing one, and a finished iterator reads nothing.
    if (!mal_value_is_undefined(iterator->as.iterator.ongoing_promise) ||
        !mal_value_is_undefined(iterator->as.iterator.bound) ||
        iterator->as.iterator.finished) {
        return declined;
    }

    MalValue roots[2] = {iterator_value, mal_value_from_heap(awaiter)};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    MalValue awaitable;
    if (mal_value_is_undefined(iterator->as.iterator.bound_read_steps)) {
        MalValue steps = mal_readable_stream_read_steps_new(vm, iterator_value,
            rs_iterator_bound_chunk, rs_iterator_bound_closed, rs_iterator_bound_rejected);
        iterator->as.iterator.bound_read_steps = steps;
        mal_gc_card(&iterator->object.header, steps);
    }
    // Set before the read: a pull it calls may start a for-await of its own over
    // this iterator, which must not bind while this read is in flight.
    iterator->as.iterator.bound = roots[1];
    mal_gc_card(&iterator->object.header, roots[1]);
    (void) rs_reader_read_request(vm, iterator->as.iterator.reader,
        nullptr, 0, iterator->as.iterator.bound_read_steps, mal_value_new_undefined());

    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        // Only a termination throws here; the abandoned read settles nothing.
        MalValue error = vm->completion.value;
        vm->completion = rs_normal();
        mal_gc_write_barrier(iterator->as.iterator.bound);
        iterator->as.iterator.bound = mal_value_new_undefined();
        awaitable = rs_iterator_set_ongoing(iterator, rs_rejected_promise(vm, error));
    } else if (!mal_vm_watched_methods_intact(vm) || vm->async_hook_flags != 0 ||
               vm->async_context != nullptr) {
        // The pull made Await's PromiseResolve observable: the loop awaits the
        // promise after all, which the read settles.
        awaitable = mal_value_from_promise_object(rs_new_promise(vm));
        mal_gc_write_barrier(iterator->as.iterator.bound);
        iterator->as.iterator.bound = awaitable;
        mal_gc_card(&iterator->object.header, awaitable);
        rs_iterator_set_ongoing(iterator, awaitable);
    } else {
        // As next() would, after its read: a nested next() from the pull is not ongoing.
        rs_iterator_set_ongoing(iterator, roots[1]);
        awaitable = MAL_VALUE_EMPTY;
    }
    mal_gc_unroot(&span);
    return (MalAwaitedNext) {.kind = MAL_AWAITED_NEXT_PERFORMED, .awaitable = awaitable};
}

static MalValue rs_iterator_return(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    MalReadableStreamObject *iterator = rs_require(vm, self,
        MAL_READABLE_STREAM_ASYNC_ITERATOR,
        (const byte *) "ReadableStream async iterator return called on incompatible receiver");
    if (iterator == nullptr) return mal_value_new_undefined();
    MalValue slots[2] = {
        self, argc >= 1 ? args[0] : mal_value_new_undefined(),
    };
    MalValue operation = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) ""),
            rs_iterator_return_operation, slots, 2));
    return rs_iterator_schedule(vm, iterator, operation);
}

static MalValue rs_values(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    MalReadableStreamObject *stream = rs_require(vm, self,
        MAL_READABLE_STREAM,
        (const byte *) "ReadableStream.values called on incompatible receiver");
    if (stream == nullptr) return mal_value_new_undefined();
    bool prevent_cancel = false;
    if (argc >= 1 && !mal_value_is_nil(args[0])) {
        MalValue option;
        if (!mal_vm_get_property(vm, args[0],
                mal_intrinsic_string_key(vm,
                    (const byte *) "preventCancel"), &option)) {
            return mal_value_new_undefined();
        }
        prevent_cancel = mal_value_is_truthy(option);
    }

    MalValue roots[3] = {
        self,
        mal_native_function_object_get_slot(
            mal_value_to_native_function_object(callee), 0),
        mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 3);
    MalReadableStreamObject *reader = rs_acquire_reader(vm, stream,
        mal_value_to_object(vm->intrinsics[
            MAL_INTRINSIC_READABLE_STREAM_DEFAULT_READER_PROTOTYPE]));
    if (reader == nullptr) {
        mal_gc_unroot(&span);
        return mal_value_new_undefined();
    }
    MalValue reader_value =
        mal_value_from_readable_stream_object(reader);
    mal_promise_mark_handled(vm, mal_value_to_promise_object(reader->as.reader.closed_promise));
    MalReadableStreamObject *iterator = rs_new(vm,
        MAL_READABLE_STREAM_ASYNC_ITERATOR,
        mal_value_to_object(roots[1]));
    roots[2] = mal_value_from_readable_stream_object(iterator);
    iterator->as.iterator.reader = reader_value;
    iterator->as.iterator.ongoing_promise = mal_value_new_undefined();
    iterator->as.iterator.read_steps = mal_value_new_undefined();
    iterator->as.iterator.bound_read_steps = mal_value_new_undefined();
    iterator->as.iterator.bound = mal_value_new_undefined();
    iterator->as.iterator.prevent_cancel = prevent_cancel;
    iterator->as.iterator.finished = false;
    MalValue result = roots[2];
    mal_gc_unroot(&span);
    return result;
}

static MalValue rs_from_pull(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee);
static MalValue rs_from_cancel(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee);

enum {
    RS_FROM_ITERATOR,
    RS_FROM_NEXT_METHOD,
    RS_FROM_BYTE_CHUNKS,
    RS_FROM_ON_FULFILLED,
};

static MalValue rs_from_pull_fulfilled(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalNativeFunctionObject *callback = mal_value_to_native_function_object(callee);
    MalValue roots[] = {mal_native_function_object_get_slot(callback, 0),
        argc >= 1 ? args[0] : mal_value_new_undefined(), mal_value_new_undefined(),
        mal_native_function_object_get_slot(callback, 2),
        mal_native_function_object_get_slot(callback, 3), mal_value_new_undefined()};
    bool bytes = mal_value_is_truthy(mal_native_function_object_get_slot(callback, 1));
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    if (!mal_value_is_object(roots[1])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStream.from iterator result is not an object");
        goto done;
    }
    if (!mal_vm_get_property(vm, roots[1], mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_DONE), &roots[2])) goto done;
    if (mal_value_is_truthy(roots[2])) {
        result = rs_controller_close(vm, roots[0], nullptr, 0, mal_value_new_undefined(), mal_value_new_undefined());
        goto done;
    }
    if (!mal_vm_get_property(vm, roots[1], mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_VALUE), &roots[2])) goto done;
    if (bytes) {
        if (!mal_value_is_typed_array_object(roots[2])
            || mal_value_to_typed_array_object(roots[2])->kind != MAL_TA_UINT8) {
            if (vm->node_body_chunk_converter != nullptr) {
                roots[2] = vm->node_body_chunk_converter(vm, roots[2], mal_value_new_undefined());
            } else {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                    "Cannot convert a non-Uint8Array body chunk without Buffer");
            }
        }
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            roots[5] = vm->completion.value;
            vm->completion = rs_normal();
            roots[1] = rs_callback(vm, rs_from_cancel, roots[3]);
            MalValue cancelled = rs_from_cancel(vm, mal_value_new_undefined(), &roots[5], 1,
                mal_value_new_undefined(), roots[1]);
            if (mal_value_is_promise_object(cancelled)) mal_promise_mark_handled(vm, mal_value_to_promise_object(cancelled));
            vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = roots[5]};
            goto done;
        }
        if (mal_typed_array_object_length(mal_value_to_typed_array_object(roots[2])) == 0) {
            MalReadableStreamObject *controller = mal_value_to_readable_stream_object(roots[0]);
            MalReadableStreamObject *stream = mal_value_to_readable_stream_object(controller->as.controller.stream);
            if (controller->as.controller.close_requested || stream->as.stream.state != MAL_READABLE_STREAM_READABLE)
                goto done;
            result = rs_from_pull(vm, mal_value_new_undefined(), roots, 1, mal_value_new_undefined(), roots[4]);
            goto done;
        }
    }
    result = rs_controller_enqueue(vm, roots[0], &roots[2], 1, mal_value_new_undefined(), mal_value_new_undefined());
done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue rs_from_pull(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    MalNativeFunctionObject *pull =
        mal_value_to_native_function_object(callee);
    MalValue roots[5] = {
        mal_native_function_object_get_slot(pull, RS_FROM_ITERATOR),
        mal_native_function_object_get_slot(pull, RS_FROM_NEXT_METHOD),
        argc >= 1 ? args[0] : mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 5);
    MalCompletion completion = mal_vm_call_value(
        vm, roots[1], roots[0], nullptr, 0);
    if (completion.kind == MAL_COMPLETION_THROW) {
        vm->completion = rs_normal();
        roots[3] = rs_rejected_promise(vm, completion.value);
    } else if (!mal_promise_resolve_value(vm, completion.value, &roots[3])) {
        MalValue error = vm->completion.value;
        vm->completion = rs_normal();
        roots[3] = rs_rejected_promise(vm, error);
    }
    roots[4] = mal_native_function_object_get_slot(pull, RS_FROM_ON_FULFILLED);
    if (mal_value_is_undefined(roots[4])) {
        // The iterable source has one controller, and its reactions never expose their handlers.
        MalValue slots[] = {
            roots[2], mal_native_function_object_get_slot(pull, RS_FROM_BYTE_CHUNKS), roots[0], callee,
        };
        roots[4] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_EMPTY), rs_from_pull_fulfilled, slots, countof(slots)));
        mal_native_function_object_set_slot(pull, RS_FROM_ON_FULFILLED, roots[4]);
    }
    MalValue result = rs_iterator_then(
        vm, roots[3], roots[4], mal_value_new_undefined());
    mal_gc_unroot(&span);
    return result;
}

static MalValue rs_from_cancel_fulfilled(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    MalValue result = argc >= 1 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_object(result)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStream.from iterator return result is not an object");
    }
    return mal_value_new_undefined();
}

static MalValue rs_from_cancel(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    MalValue roots[4] = {
        mal_native_function_object_get_slot(
            mal_value_to_native_function_object(callee), 0),
        argc >= 1 ? args[0] : mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 4);
    if (!mal_vm_get_property(vm, roots[0],
            mal_intrinsic_string_key(vm, (const byte *) "return"),
            &roots[2])) {
        MalValue error = vm->completion.value;
        vm->completion = rs_normal();
        MalValue rejected = rs_rejected_promise(vm, error);
        mal_gc_unroot(&span);
        return rejected;
    }
    if (mal_value_is_nil(roots[2])) {
        MalValue resolved = rs_resolved_promise(
            vm, mal_value_new_undefined());
        mal_gc_unroot(&span);
        return resolved;
    }
    if (!mal_value_is_callable(roots[2])) {
        MalValue error = rs_take_type_error(
            vm, (const byte *) "ReadableStream.from iterator return is not callable");
        MalValue rejected = rs_rejected_promise(vm, error);
        mal_gc_unroot(&span);
        return rejected;
    }
    MalCompletion completion = mal_vm_call_value(
        vm, roots[2], roots[0], &roots[1], 1);
    if (completion.kind == MAL_COMPLETION_THROW) {
        vm->completion = rs_normal();
        roots[3] = rs_rejected_promise(vm, completion.value);
    } else if (!mal_promise_resolve_value(vm, completion.value, &roots[3])) {
        MalValue error = vm->completion.value;
        vm->completion = rs_normal();
        roots[3] = rs_rejected_promise(vm, error);
    }
    MalValue fulfilled = rs_callback(vm, rs_from_cancel_fulfilled,
        mal_value_new_undefined());
    MalValue result = rs_iterator_then(
        vm, roots[3], fulfilled, mal_value_new_undefined());
    mal_gc_unroot(&span);
    return result;
}

static MalValue rs_from_iterable(MalVm *vm, MalValue value, bool bytes) {
    MalValue roots[8] = {
        value,
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 8);
    if (!mal_value_is_object(roots[0])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "ReadableStream.from requires an object");
        mal_gc_unroot(&span);
        return mal_value_new_undefined();
    }
    MalIteratorRecord iterator;
    if (!mal_vm_get_async_iterator(vm, roots[0], &iterator)) {
        mal_gc_unroot(&span);
        return mal_value_new_undefined();
    }
    roots[1] = iterator.iterator;
    roots[2] = iterator.next_method;
    roots[3] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    MalValue pull_slots[] = {
        [RS_FROM_ITERATOR] = roots[1],
        [RS_FROM_NEXT_METHOD] = roots[2],
        [RS_FROM_BYTE_CHUNKS] = mal_value_new_boolean(bytes),
        [RS_FROM_ON_FULFILLED] = mal_value_new_undefined(),
    };
    roots[4] = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) ""),
            rs_from_pull, pull_slots, countof(pull_slots)));
    roots[5] = rs_callback(vm, rs_from_cancel, roots[1]);
    MalPropertyFlags flags = MAL_PROPERTY_WRITABLE |
        MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[3]),
        (const byte *) "pull", roots[4], flags);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[3]),
        (const byte *) "cancel", roots[5], flags);
    roots[6] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[6]),
        (const byte *) "highWaterMark", mal_value_from_i32(0), flags);
    MalValue constructor_args[2] = {roots[3], roots[6]};
    roots[7] = rs_constructor(vm, mal_value_new_undefined(),
        constructor_args, 2,
        vm->intrinsics[MAL_INTRINSIC_READABLE_STREAM_CONSTRUCTOR],
        mal_value_new_undefined());
    MalValue result = roots[7];
    mal_gc_unroot(&span);
    return result;
}

static MalValue rs_from(MalVm *vm, MalValue self,
    const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    return rs_from_iterable(vm, argc >= 1 ? args[0] : mal_value_new_undefined(), false);
}

MalValue mal_readable_stream_from_node_body(MalVm *vm, MalValue value) {
    return rs_from_iterable(vm, value, true);
}

static void rs_trace(MalHeapHeader *cell) {
    MalReadableStreamObject *object = (MalReadableStreamObject *) cell;
    switch (object->kind) {
        case MAL_READABLE_STREAM:
            mal_gc_mark_value(object->as.stream.controller);
            mal_gc_mark_value(object->as.stream.reader);
            mal_gc_mark_value(object->as.stream.stored_error);
            break;
        case MAL_READABLE_STREAM_DEFAULT_CONTROLLER:
        case MAL_READABLE_BYTE_STREAM_CONTROLLER:
            mal_gc_mark_value(object->as.controller.stream);
            mal_gc_mark_value(object->as.controller.underlying_source);
            mal_gc_mark_value(object->as.controller.pull_method);
            mal_gc_mark_value(object->as.controller.cancel_method);
            mal_gc_mark_value(object->as.controller.size_algorithm);
            mal_gc_mark_value(object->as.controller.byob_request);
            mal_gc_mark_value(object->as.controller.orphaned_pull_into_view);
            mal_gc_mark_value(object->as.controller.pull_fulfilled);
            mal_gc_mark_value(object->as.controller.pull_rejected);
            mal_gc_mark_value(object->as.controller.pull_context);
            for (MalReadableStreamQueueEntry *entry = object->as.controller.queue_head;
                 entry != nullptr; entry = entry->next) {
                mal_gc_mark_value(entry->chunk);
            }
            break;
        case MAL_READABLE_STREAM_BYOB_REQUEST:
            mal_gc_mark_value(object->as.byob_request.controller);
            mal_gc_mark_value(object->as.byob_request.view);
            break;
        case MAL_READABLE_STREAM_ASYNC_ITERATOR:
            mal_gc_mark_value(object->as.iterator.reader);
            mal_gc_mark_value(object->as.iterator.ongoing_promise);
            mal_gc_mark_value(object->as.iterator.read_steps);
            mal_gc_mark_value(object->as.iterator.bound_read_steps);
            mal_gc_mark_value(object->as.iterator.bound);
            break;
        case MAL_READABLE_STREAM_DEFAULT_READER:
        case MAL_READABLE_STREAM_BYOB_READER:
            mal_gc_mark_value(object->as.reader.stream);
            mal_gc_mark_value(object->as.reader.closed_promise);
            for (MalReadableStreamReadRequest *request = object->as.reader.requests_head;
                 request != nullptr; request = request->next) {
                mal_gc_mark_value(request->promise);
                mal_gc_mark_value(request->steps);
                mal_gc_mark_value(request->context);
                mal_gc_mark_value(request->view);
            }
            break;
        case MAL_COUNT_QUEUING_STRATEGY:
        case MAL_BYTE_LENGTH_QUEUING_STRATEGY:
            break;
        case MAL_WRITABLE_STREAM:
            mal_gc_mark_value(object->as.writable_stream.controller);
            mal_gc_mark_value(object->as.writable_stream.writer);
            mal_gc_mark_value(object->as.writable_stream.stored_error);
            mal_gc_mark_value(object->as.writable_stream.pending_abort_promise);
            mal_gc_mark_value(object->as.writable_stream.pending_abort_reason);
            break;
        case MAL_WRITABLE_STREAM_DEFAULT_CONTROLLER:
            mal_gc_mark_value(object->as.writable_controller.stream);
            mal_gc_mark_value(object->as.writable_controller.underlying_sink);
            mal_gc_mark_value(object->as.writable_controller.write_method);
            mal_gc_mark_value(object->as.writable_controller.close_method);
            mal_gc_mark_value(object->as.writable_controller.abort_method);
            mal_gc_mark_value(object->as.writable_controller.size_algorithm);
            mal_gc_mark_value(object->as.writable_controller.operation_fulfilled);
            mal_gc_mark_value(object->as.writable_controller.operation_rejected);
            mal_gc_mark_value(object->as.writable_controller.signal);
            mal_gc_mark_value(object->as.writable_controller.abort_reason);
            mal_gc_mark_value(object->as.writable_controller.pipe_write_error);
            for (MalWritableStreamWriteRequest *request =
                     object->as.writable_controller.queue_head;
                 request != nullptr; request = request->next) {
                mal_gc_mark_value(request->chunk);
                mal_gc_mark_value(request->promise);
            }
            break;
        case MAL_WRITABLE_STREAM_DEFAULT_WRITER:
            mal_gc_mark_value(object->as.writer.stream);
            mal_gc_mark_value(object->as.writer.closed_promise);
            mal_gc_mark_value(object->as.writer.ready_promise);
            mal_gc_mark_value(object->as.writer.ready_on_fulfilled);
            mal_gc_mark_value(object->as.writer.ready_on_rejected);
            mal_gc_mark_value(object->as.writer.ready_context);
            break;
        case MAL_TRANSFORM_STREAM:
            mal_gc_mark_value(object->as.transform.readable);
            mal_gc_mark_value(object->as.transform.writable);
            mal_gc_mark_value(object->as.transform.controller);
            mal_gc_mark_value(object->as.transform.readable_controller);
            mal_gc_mark_value(object->as.transform.writable_controller);
            mal_gc_mark_value(object->as.transform.backpressure_promise);
            mal_gc_mark_value(object->as.transform.start_promise);
            break;
        case MAL_TRANSFORM_STREAM_DEFAULT_CONTROLLER:
            mal_gc_mark_value(object->as.transform_controller.stream);
            mal_gc_mark_value(object->as.transform_controller.transformer);
            mal_gc_mark_value(object->as.transform_controller.transform_method);
            mal_gc_mark_value(object->as.transform_controller.flush_method);
            mal_gc_mark_value(object->as.transform_controller.cancel_method);
            mal_gc_mark_value(object->as.transform_controller.finish_promise);
            mal_gc_mark_value(object->as.transform_controller.perform_rejected);
            mal_gc_mark_value(object->as.transform_controller.write_fulfilled);
            mal_gc_mark_value(object->as.transform_controller.write_rejected);
            break;
        case MAL_TEXT_ENCODER_STREAM:
        case MAL_TEXT_DECODER_STREAM:
        case MAL_COMPRESSION_STREAM:
        case MAL_DECOMPRESSION_STREAM:
            mal_gc_mark_value(object->as.transform_wrapper.transform);
            break;
    }
}

static void rs_finalize(MalHeapHeader *cell) {
    MalReadableStreamObject *object = (MalReadableStreamObject *) cell;
    if (object->kind == MAL_READABLE_STREAM_DEFAULT_CONTROLLER ||
        object->kind == MAL_READABLE_BYTE_STREAM_CONTROLLER) {
        rs_queue_clear(object);
        rs_entry_pool_free(object);
    } else if (object->kind == MAL_READABLE_STREAM_DEFAULT_READER ||
        object->kind == MAL_READABLE_STREAM_BYOB_READER) {
        MalReadableStreamReadRequest *request = object->as.reader.requests_head;
        while (request != nullptr) {
            MalReadableStreamReadRequest *next = request->next;
            mal_gc_write_barrier(request->promise);
            mal_gc_write_barrier(request->steps);
            mal_gc_write_barrier(request->context);
            mal_gc_write_barrier(request->view);
            free(request);
            request = next;
        }
        object->as.reader.requests_head = nullptr;
        object->as.reader.requests_tail = nullptr;
        free(object->as.reader.spare_request);
        object->as.reader.spare_request = nullptr;
    } else if (object->kind == MAL_TRANSFORM_STREAM_DEFAULT_CONTROLLER) {
        if (object->as.transform_controller.codec_free != nullptr && object->as.transform_controller.codec != nullptr) {
            object->as.transform_controller.codec_free(object->as.transform_controller.codec);
        }
        object->as.transform_controller.codec = nullptr;
    } else if (object->kind == MAL_WRITABLE_STREAM_DEFAULT_CONTROLLER) {
        MalWritableStreamWriteRequest *request =
            object->as.writable_controller.queue_head;
        while (request != nullptr) {
            MalWritableStreamWriteRequest *next = request->next;
            mal_gc_write_barrier(request->chunk);
            mal_gc_write_barrier(request->promise);
            free(request);
            request = next;
        }
        object->as.writable_controller.queue_head = nullptr;
        object->as.writable_controller.queue_tail = nullptr;
        free(object->as.writable_controller.spare_request);
        object->as.writable_controller.spare_request = nullptr;
    }
}

static void rs_define_getter(MalVm *vm, MalObject *prototype, const byte *name,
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

static MalObject *rs_install_class(MalVm *vm, MalObject *global_this,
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
        vm->intrinsics[constructor_slot], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    MalPropertyDesc tag = mal_intrinsic_data_desc(
        mal_value_from_string(mal_intrinsic_ascii(vm, name)), MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(prototype,
        mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG), &tag);
    mal_intrinsic_define_data(vm, global_this, name, vm->intrinsics[constructor_slot],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    return prototype;
}

#define MAL_READABLE_STREAM_1(X) \
    X(readable_stream_1_locked, "locked", rs_define_getter, (const byte *) "get locked", rs_get_locked) \
    X(readable_stream_1_cancel, "cancel", mal_intrinsic_define_method_n, 1, rs_cancel) \
    X(readable_stream_1_getReader, "getReader", mal_intrinsic_define_method_n, 0, rs_get_reader) \
    X(readable_stream_1_pipeThrough, "pipeThrough", mal_intrinsic_define_method_n, 1, rs_pipe_through) \
    X(readable_stream_1_pipeTo, "pipeTo", mal_intrinsic_define_method_n, 1, rs_pipe_to) \
    X(readable_stream_1_tee, "tee", mal_intrinsic_define_method_n, 0, rs_tee)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(readable_stream_1, MAL_READABLE_STREAM_1)
#undef MAL_READABLE_STREAM_1

#define MAL_READABLE_STREAM_2(X) \
    X(readable_stream_2_desiredSize, "desiredSize", rs_define_getter, (const byte *) "get desiredSize", rs_controller_get_desired_size) \
    X(readable_stream_2_close, "close", mal_intrinsic_define_method_n, 0, rs_controller_close) \
    X(readable_stream_2_enqueue, "enqueue", mal_intrinsic_define_method_n, 1, rs_controller_enqueue) \
    X(readable_stream_2_error, "error", mal_intrinsic_define_method_n, 1, rs_controller_error)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(readable_stream_2, MAL_READABLE_STREAM_2)
#undef MAL_READABLE_STREAM_2

#define MAL_READABLE_STREAM_3(X) \
    X(readable_stream_3_byobRequest, "byobRequest", rs_define_getter, (const byte *) "get byobRequest", rs_byte_controller_get_byob_request) \
    X(readable_stream_3_desiredSize, "desiredSize", rs_define_getter, (const byte *) "get desiredSize", rs_byte_controller_get_desired_size) \
    X(readable_stream_3_close, "close", mal_intrinsic_define_method_n, 0, rs_byte_controller_close) \
    X(readable_stream_3_enqueue, "enqueue", mal_intrinsic_define_method_n, 1, rs_byte_controller_enqueue) \
    X(readable_stream_3_error, "error", mal_intrinsic_define_method_n, 1, rs_byte_controller_error)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(readable_stream_3, MAL_READABLE_STREAM_3)
#undef MAL_READABLE_STREAM_3

#define MAL_READABLE_STREAM_4(X) \
    X(readable_stream_4_closed, "closed", rs_define_getter, (const byte *) "get closed", rs_reader_get_closed) \
    X(readable_stream_4_cancel, "cancel", mal_intrinsic_define_method_n, 1, rs_reader_cancel) \
    X(readable_stream_4_read, "read", mal_intrinsic_define_method_n, 0, rs_reader_read) \
    X(readable_stream_4_releaseLock, "releaseLock", mal_intrinsic_define_method_n, 0, rs_reader_release_lock)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(readable_stream_4, MAL_READABLE_STREAM_4)
#undef MAL_READABLE_STREAM_4

#define MAL_READABLE_STREAM_5(X) \
    X(readable_stream_5_closed, "closed", rs_define_getter, (const byte *) "get closed", rs_reader_get_closed) \
    X(readable_stream_5_cancel, "cancel", mal_intrinsic_define_method_n, 1, rs_reader_cancel) \
    X(readable_stream_5_read, "read", mal_intrinsic_define_method_n, 1, rs_reader_read) \
    X(readable_stream_5_releaseLock, "releaseLock", mal_intrinsic_define_method_n, 0, rs_reader_release_lock)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(readable_stream_5, MAL_READABLE_STREAM_5)
#undef MAL_READABLE_STREAM_5

#define MAL_READABLE_STREAM_6(X) \
    X(readable_stream_6_view, "view", rs_define_getter, (const byte *) "get view", rs_byob_request_get_view) \
    X(readable_stream_6_respond, "respond", mal_intrinsic_define_method_n, 1, rs_byob_request_respond) \
    X(readable_stream_6_respondWithNewView, "respondWithNewView", mal_intrinsic_define_method_n, 1, rs_byob_request_respond_with_new_view)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(readable_stream_6, MAL_READABLE_STREAM_6)
#undef MAL_READABLE_STREAM_6

#define MAL_READABLE_STREAM_7(X) \
    X(readable_stream_7_highWaterMark, "highWaterMark", rs_define_getter, (const byte *) "get highWaterMark", rs_count_strategy_get_high_water_mark) \
    X(readable_stream_7_size, "size", rs_define_getter, (const byte *) "get size", rs_count_strategy_get_size)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(readable_stream_7, MAL_READABLE_STREAM_7)
#undef MAL_READABLE_STREAM_7

#define MAL_READABLE_STREAM_8(X) \
    X(readable_stream_8_highWaterMark, "highWaterMark", rs_define_getter, (const byte *) "get highWaterMark", rs_byte_length_strategy_get_high_water_mark) \
    X(readable_stream_8_size, "size", rs_define_getter, (const byte *) "get size", rs_byte_length_strategy_get_size)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(readable_stream_8, MAL_READABLE_STREAM_8)
#undef MAL_READABLE_STREAM_8

void mal_readable_stream_install(MalVm *vm, MalObject *global_this) {
    MalObject *stream_proto = rs_install_class(vm, global_this,
        (const byte *) "ReadableStream", 0, rs_constructor,
        MAL_INTRINSIC_READABLE_STREAM_CONSTRUCTOR,
        MAL_INTRINSIC_READABLE_STREAM_PROTOTYPE);
    mal_intrinsic_define_method_n(vm,
        mal_value_to_object(vm->intrinsics[
            MAL_INTRINSIC_READABLE_STREAM_CONSTRUCTOR]),
        (const byte *) "from", 1, rs_from);
    mal_builtin_members_define(vm, stream_proto, MAL_BUILTIN_MEMBER_readable_stream_1);

    MalObject *iterator_proto = mal_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[
            MAL_INTRINSIC_ASYNC_ITERATOR_PROTOTYPE]));
    MalPropertyFlags iterator_method_flags =
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE |
        MAL_PROPERTY_CONFIGURABLE;
    MalValue iterator_next = mal_value_from_native_function_object(
        mal_native_function_object_new_arity(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) "next"), 0,
            rs_iterator_next));
    MalValue iterator_return = mal_value_from_native_function_object(
        mal_native_function_object_new_arity(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) "return"), 1,
            rs_iterator_return));
    mal_intrinsic_define_data(vm, iterator_proto, (const byte *) "next",
        iterator_next, iterator_method_flags);
    vm->readable_stream_iterator_next = rs_iterator_next;
    vm->readable_stream_iterator_next_awaited = rs_iterator_next_awaited;
    mal_intrinsic_define_data(vm, iterator_proto, (const byte *) "return",
        iterator_return, iterator_method_flags);
    MalValue iterator_proto_value = mal_value_from_object(iterator_proto);
    MalValue values = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots_arity(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) "values"), 0,
            rs_values, &iterator_proto_value, 1));
    mal_intrinsic_define_data(vm, stream_proto, (const byte *) "values",
        values, iterator_method_flags);
    MalPropertyDesc async_iterator =
        mal_intrinsic_data_desc(values, iterator_method_flags);
    mal_object_define_own(stream_proto,
        mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ASYNC_ITERATOR),
        &async_iterator);

    MalObject *controller_proto = rs_install_class(vm, global_this,
        (const byte *) "ReadableStreamDefaultController", 0, rs_controller_constructor,
        MAL_INTRINSIC_READABLE_STREAM_DEFAULT_CONTROLLER_CONSTRUCTOR,
        MAL_INTRINSIC_READABLE_STREAM_DEFAULT_CONTROLLER_PROTOTYPE);
    mal_builtin_members_define(vm, controller_proto, MAL_BUILTIN_MEMBER_readable_stream_2);

    MalObject *byte_controller_proto = rs_install_class(vm, global_this,
        (const byte *) "ReadableByteStreamController", 0,
        rs_byte_controller_constructor,
        MAL_INTRINSIC_READABLE_BYTE_STREAM_CONTROLLER_CONSTRUCTOR,
        MAL_INTRINSIC_READABLE_BYTE_STREAM_CONTROLLER_PROTOTYPE);
    mal_builtin_members_define(vm, byte_controller_proto, MAL_BUILTIN_MEMBER_readable_stream_3);

    MalObject *reader_proto = rs_install_class(vm, global_this,
        (const byte *) "ReadableStreamDefaultReader", 1, rs_reader_constructor,
        MAL_INTRINSIC_READABLE_STREAM_DEFAULT_READER_CONSTRUCTOR,
        MAL_INTRINSIC_READABLE_STREAM_DEFAULT_READER_PROTOTYPE);
    mal_builtin_members_define(vm, reader_proto, MAL_BUILTIN_MEMBER_readable_stream_4);

    MalObject *byob_reader_proto = rs_install_class(vm, global_this,
        (const byte *) "ReadableStreamBYOBReader", 1, rs_byob_reader_constructor,
        MAL_INTRINSIC_READABLE_STREAM_BYOB_READER_CONSTRUCTOR,
        MAL_INTRINSIC_READABLE_STREAM_BYOB_READER_PROTOTYPE);
    mal_builtin_members_define(vm, byob_reader_proto, MAL_BUILTIN_MEMBER_readable_stream_5);

    MalObject *byob_request_proto = rs_install_class(vm, global_this,
        (const byte *) "ReadableStreamBYOBRequest", 2,
        rs_byob_request_constructor,
        MAL_INTRINSIC_READABLE_STREAM_BYOB_REQUEST_CONSTRUCTOR,
        MAL_INTRINSIC_READABLE_STREAM_BYOB_REQUEST_PROTOTYPE);
    mal_builtin_members_define(vm, byob_request_proto, MAL_BUILTIN_MEMBER_readable_stream_6);

    MalObject *function_proto =
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    vm->intrinsics[MAL_INTRINSIC_COUNT_QUEUING_STRATEGY_SIZE] =
        mal_value_from_native_function_object(mal_native_function_object_new_arity(
            &vm->heap, function_proto, mal_intrinsic_ascii(vm, (const byte *) "size"),
            0, rs_count_strategy_size));
    vm->intrinsics[MAL_INTRINSIC_BYTE_LENGTH_QUEUING_STRATEGY_SIZE] =
        mal_value_from_native_function_object(mal_native_function_object_new_arity(
            &vm->heap, function_proto, mal_intrinsic_ascii(vm, (const byte *) "size"),
            1, rs_byte_length_strategy_size));

    MalObject *count_strategy_proto = rs_install_class(vm, global_this,
        (const byte *) "CountQueuingStrategy", 1, rs_count_strategy_constructor,
        MAL_INTRINSIC_COUNT_QUEUING_STRATEGY_CONSTRUCTOR,
        MAL_INTRINSIC_COUNT_QUEUING_STRATEGY_PROTOTYPE);
    mal_builtin_members_define(vm, count_strategy_proto, MAL_BUILTIN_MEMBER_readable_stream_7);

    MalObject *byte_strategy_proto = rs_install_class(vm, global_this,
        (const byte *) "ByteLengthQueuingStrategy", 1,
        rs_byte_length_strategy_constructor,
        MAL_INTRINSIC_BYTE_LENGTH_QUEUING_STRATEGY_CONSTRUCTOR,
        MAL_INTRINSIC_BYTE_LENGTH_QUEUING_STRATEGY_PROTOTYPE);
    mal_builtin_members_define(vm, byte_strategy_proto, MAL_BUILTIN_MEMBER_readable_stream_8);

    mal_gc_register_tracer(MAL_HEAP_READABLE_STREAM_OBJECT, rs_trace);
    mal_gc_register_finalizer(MAL_HEAP_READABLE_STREAM_OBJECT, rs_finalize);
}

/* Cross-realm transform entries for transferred streams. The controller entries are
 * the spec's abstract operations: unlike the controller methods, they skip a stream
 * that can no longer close or enqueue instead of throwing. */
MalValue mal_readable_stream_pipe_to(MalVm *vm, MalValue source, MalValue destination) {
    MalValue promise = rs_pipe_start(vm, source, destination, 0, mal_value_new_undefined());
    mal_promise_mark_handled(vm, mal_value_to_promise_object(promise));
    return promise;
}

static bool rs_controller_can_close_or_enqueue(MalValue controller) {
    MalReadableStreamObject *cell = mal_value_to_readable_stream_object(controller);
    return !cell->as.controller.close_requested &&
        mal_value_to_readable_stream_object(cell->as.controller.stream)->as.stream.state ==
            MAL_READABLE_STREAM_READABLE;
}

bool mal_readable_stream_default_controller_can_close_or_enqueue(MalValue controller) {
    return rs_controller_can_close_or_enqueue(controller);
}

bool mal_readable_stream_default_controller_has_backpressure(MalValue controller) {
    return !rs_should_call_pull(mal_value_to_readable_stream_object(controller));
}

void mal_readable_stream_default_controller_enqueue(MalVm *vm, MalValue controller, MalValue chunk) {
    if (!rs_controller_can_close_or_enqueue(controller)) return;
    rs_controller_enqueue_kind(vm, controller, &chunk, 1, MAL_READABLE_STREAM_DEFAULT_CONTROLLER,
        (const byte *) "ReadableStreamDefaultController expected", false);
}

void mal_readable_stream_default_controller_enqueue_or_throw(MalVm *vm, MalValue controller, MalValue chunk) {
    rs_controller_enqueue_kind(vm, controller, &chunk, 1, MAL_READABLE_STREAM_DEFAULT_CONTROLLER,
        (const byte *) "ReadableStreamDefaultController expected", false);
}

void mal_readable_stream_default_controller_pull_completed(MalVm *vm, MalValue value) {
    MalReadableStreamObject *controller = mal_value_to_readable_stream_object(value);
    MalValue roots[2] = {value, controller->as.controller.pull_context};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    mal_gc_write_barrier(controller->as.controller.pull_context);
    controller->as.controller.pull_context = mal_value_new_undefined();
    MalValue handler = rs_owned_callback(vm, controller, &controller->as.controller.pull_fulfilled, rs_pull_fulfilled);
    MalAsyncContextScope scope;
    mal_async_context_scope_enter(vm, &scope,
        mal_value_is_undefined(roots[1]) ? nullptr : (MalAsyncContext *) mal_value_to_heap(roots[1]));
    mal_vm_enqueue_reaction_job(vm, handler, false, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined());
    mal_async_context_scope_exit(vm, &scope);
    mal_gc_unroot(&span);
}

f64 mal_readable_stream_default_controller_desired_size(MalValue controller) {
    if (!rs_is_kind(controller, MAL_READABLE_STREAM_DEFAULT_CONTROLLER)) return NAN;
    return rs_desired_size(mal_value_to_readable_stream_object(controller));
}

void mal_readable_stream_default_controller_close(MalVm *vm, MalValue controller) {
    if (!rs_controller_can_close_or_enqueue(controller)) return;
    rs_controller_close_kind(vm, controller, MAL_READABLE_STREAM_DEFAULT_CONTROLLER,
        (const byte *) "ReadableStreamDefaultController expected");
}

void mal_readable_stream_default_controller_error(MalVm *vm, MalValue controller, MalValue error) {
    rs_error_stream(vm, mal_value_to_readable_stream_object(
        mal_value_to_readable_stream_object(controller)->as.controller.stream), error);
}

void mal_readable_byte_stream_controller_enqueue_owned(MalVm *vm, MalValue controller, MalValue chunk) {
    if (!rs_controller_can_close_or_enqueue(controller)) return;
    rs_controller_enqueue_kind(vm, controller, &chunk, 1, MAL_READABLE_BYTE_STREAM_CONTROLLER,
        (const byte *) "ReadableByteStreamController expected", true);
}

void mal_readable_byte_stream_controller_close(MalVm *vm, MalValue controller) {
    if (!rs_controller_can_close_or_enqueue(controller)) return;
    rs_controller_close_kind(vm, controller, MAL_READABLE_BYTE_STREAM_CONTROLLER,
        (const byte *) "ReadableByteStreamController expected");
    // A pending BYOB read with an incomplete element errors the stream instead; that
    // error is the close's whole outcome for a host source.
    if (vm->completion.kind == MAL_COMPLETION_THROW) vm->completion = rs_normal();
    rs_byte_controller_respond_closed(vm, controller);
}

void mal_readable_byte_stream_controller_error(MalVm *vm, MalValue controller, MalValue error) {
    MalReadableStreamObject *cell = mal_value_to_readable_stream_object(controller);
    // ReadableByteStreamControllerClearPendingPullIntos, for a read its reader released.
    mal_gc_write_barrier(cell->as.controller.orphaned_pull_into_view);
    cell->as.controller.orphaned_pull_into_view = mal_value_new_undefined();
    cell->as.controller.orphaned_bytes_filled = 0;
    cell->as.controller.orphaned_buffer_byte_length = 0;
    rs_error_stream(vm, mal_value_to_readable_stream_object(cell->as.controller.stream), error);
}
