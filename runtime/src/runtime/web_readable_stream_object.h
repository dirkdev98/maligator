#pragma once

#include "function_object.h"
#include "object.h"

typedef struct MalVm MalVm;

typedef enum MalReadableStreamKind : u8 {
    MAL_READABLE_STREAM,
    MAL_READABLE_STREAM_DEFAULT_CONTROLLER,
    MAL_READABLE_BYTE_STREAM_CONTROLLER,
    MAL_READABLE_STREAM_DEFAULT_READER,
    MAL_READABLE_STREAM_BYOB_READER,
    MAL_READABLE_STREAM_BYOB_REQUEST,
    MAL_READABLE_STREAM_ASYNC_ITERATOR,
    MAL_COUNT_QUEUING_STRATEGY,
    MAL_BYTE_LENGTH_QUEUING_STRATEGY,
    MAL_WRITABLE_STREAM,
    MAL_WRITABLE_STREAM_DEFAULT_CONTROLLER,
    MAL_WRITABLE_STREAM_DEFAULT_WRITER,
    MAL_TRANSFORM_STREAM,
    MAL_TRANSFORM_STREAM_DEFAULT_CONTROLLER,
    MAL_TEXT_ENCODER_STREAM,
    MAL_TEXT_DECODER_STREAM,
    MAL_COMPRESSION_STREAM,
    MAL_DECOMPRESSION_STREAM,
} MalReadableStreamKind;

/** A writable stream's "writable" state is MAL_READABLE_STREAM_READABLE. */
typedef enum MalReadableStreamState : u8 {
    MAL_READABLE_STREAM_READABLE,
    MAL_READABLE_STREAM_CLOSED,
    MAL_READABLE_STREAM_ERRORED,
    /** A writable stream's "erroring": it errors once its in-flight write or close settles. */
    MAL_WRITABLE_STREAM_ERRORING,
} MalReadableStreamState;

typedef struct MalReadableStreamQueueEntry {
    struct MalReadableStreamQueueEntry *next;
    MalValue chunk;
    f64 size;
    usize byte_offset;
} MalReadableStreamQueueEntry;

typedef struct MalReadableStreamReadRequest {
    struct MalReadableStreamReadRequest *next;
    /**
     * The promise read() returned. A request with `steps` has none of its own: this
     * is undefined or the promise its steps' results resolve.
     */
    MalValue promise;
    /**
     * A native read request's chunk, close and error handlers, as the spec's pipe
     * reads. Settling queues the handler as the job read()'s promise reaction would
     * have been, in `context`, the async context the read was requested in, without
     * a promise or a {value, done} result. Undefined for read().
     */
    MalValue steps;
    MalValue context;
    MalValue view;
    usize bytes_filled;
    usize buffer_byte_length;
    usize minimum_fill;
    bool data_view;
} MalReadableStreamReadRequest;

/**
 * A write request with its chunk, or the close request with the close sentinel: the
 * spec's [[writeRequests]] and [[closeRequest]] share the controller's [[queue]], in
 * the order they were made.
 */
typedef struct MalWritableStreamWriteRequest {
    struct MalWritableStreamWriteRequest *next;
    MalValue chunk;
    /** Undefined for a pipe's write until the pipe waits on it. */
    MalValue promise;
    f64 size;
    bool close;
} MalWritableStreamWriteRequest;

typedef struct MalReadableStreamObject {
    MalObject object;
    MalObjectStorage object_storage;
    MalReadableStreamKind kind;
    union {
        struct {
            MalReadableStreamState state;
            MalValue controller;
            MalValue reader;
            MalValue stored_error;
            bool disturbed;
            bool byte_stream;
        } stream;
        struct {
            MalValue stream;
            MalValue underlying_source;
            MalValue pull_method;
            MalValue cancel_method;
            MalValue size_algorithm;
            MalValue byob_request;
            MalValue orphaned_pull_into_view;
            /** Pull promise reactions, created on the first pull and reused for every later one. */
            MalValue pull_fulfilled;
            MalValue pull_rejected;
            /** The async context a pull that `source_completes_pulls` left pending was called in. */
            MalValue pull_context;
            usize orphaned_bytes_filled;
            usize orphaned_buffer_byte_length;
            MalReadableStreamQueueEntry *queue_head;
            MalReadableStreamQueueEntry *queue_tail;
            /** Drained entries kept for later enqueues; see rs_entry_new. */
            MalReadableStreamQueueEntry *spare_entries;
            f64 queue_total_size;
            f64 high_water_mark;
            u32 auto_allocate_chunk_size;
            u32 spare_entry_count;
            bool started;
            bool close_requested;
            bool pulling;
            bool pull_again;
            /**
             * The source is the host's, and a pull() that returns undefined completes
             * later, through mal_readable_stream_default_controller_pull_completed,
             * rather than at once.
             */
            bool source_completes_pulls;
        } controller;
        struct {
            MalValue stream;
            MalValue closed_promise;
            /** Script has read `closed`, so it can wait for a stream it no longer holds. */
            bool closed_observed;
            MalReadableStreamReadRequest *requests_head;
            MalReadableStreamReadRequest *requests_tail;
            /** One settled request kept for the next read; see rs_entry_new. */
            MalReadableStreamReadRequest *spare_request;
        } reader;
        struct {
            MalValue controller;
            MalValue view;
        } byob_request;
        struct {
            MalValue reader;
            /**
             * The ongoing promise, or while a for-await's read is bound to its loop and
             * nothing has needed that read's promise yet, the loop's coroutine.
             */
            MalValue ongoing_promise;
            /** Native read request steps, created on the first next() and reused for every later one. */
            MalValue read_steps;
            /** The steps of reads bound to a for-await, which settle `bound`. */
            MalValue bound_read_steps;
            /**
             * What the bound read in flight settles: the awaiting coroutine, or the
             * promise made for it once something needed the ongoing promise.
             * Undefined while no bound read is in flight.
             */
            MalValue bound;
            bool prevent_cancel;
            bool finished;
        } iterator;
        struct {
            f64 high_water_mark;
        } strategy;
        struct {
            MalReadableStreamState state;
            MalValue controller;
            MalValue writer;
            MalValue stored_error;
            /** [[pendingAbortRequest]]'s promise, undefined while no abort is pending. */
            MalValue pending_abort_promise;
            MalValue pending_abort_reason;
            bool pending_abort_was_erroring;
            bool backpressure;
        } writable_stream;
        struct {
            MalValue stream;
            MalValue underlying_sink;
            MalValue write_method;
            MalValue close_method;
            MalValue abort_method;
            MalValue size_algorithm;
            /** Sink operation reactions, created on the first write or close and reused afterwards. */
            MalValue operation_fulfilled;
            MalValue operation_rejected;
            /**
             * [[abortController]]'s signal, created when first read. Until then an abort
             * that nothing can observe only records its reason in `abort_reason`.
             */
            MalValue signal;
            MalValue abort_reason;
            /** The queue's head is in flight: [[inFlightWriteRequest]] or [[inFlightCloseRequest]]. */
            MalWritableStreamWriteRequest *queue_head;
            MalWritableStreamWriteRequest *queue_tail;
            /** One completed request kept for the next write; see rs_entry_new. */
            MalWritableStreamWriteRequest *spare_request;
            /**
             * A pipe's latest write while it is queued. Once it settles, the outcome
             * stays in `pipe_write_rejected` and `pipe_write_error` until the next
             * pipe write, for a shutdown that waits on it later.
             */
            MalWritableStreamWriteRequest *pipe_write;
            MalValue pipe_write_error;
            f64 queue_total_size;
            f64 high_water_mark;
            bool started;
            bool in_flight;
            /** WritableStreamCloseQueuedOrInFlight. */
            bool close_requested;
            bool aborted;
            bool pipe_write_rejected;
            /**
             * The sink is the host's, and a write() that returns undefined settles
             * later, through mal_writable_stream_default_controller_write_settled,
             * rather than at once.
             */
            bool sink_settles_writes;
        } writable_controller;
        struct {
            MalValue stream;
            MalValue closed_promise;
            /**
             * Undefined after each change until something reads it, and every write
             * under backpressure changes it. Meanwhile `ready_pending` says whether
             * it would be pending, and a pipe's reaction to it waits in
             * `ready_on_fulfilled`, `ready_on_rejected` and `ready_context`.
             */
            MalValue ready_promise;
            MalValue ready_on_fulfilled;
            MalValue ready_on_rejected;
            MalValue ready_context;
            bool ready_pending;
        } writer;
        struct {
            MalValue readable;
            MalValue writable;
            MalValue controller;
            MalValue readable_controller;
            MalValue writable_controller;
            MalValue backpressure_promise;
            MalValue start_promise;
            bool backpressure;
            /** The readable side's pull waits for the next backpressure change. */
            bool pull_pending;
        } transform;
        struct {
            MalValue stream;
            MalValue transformer;
            MalValue transform_method;
            MalValue flush_method;
            MalValue cancel_method;
            MalValue finish_promise;
            /** Rejection reaction of a transform that waited for backpressure, created on the first one. */
            MalValue perform_rejected;
            /**
             * Reactions that settle the writable side's write once its transform
             * settles, created on the first transform.
             */
            MalValue write_fulfilled;
            MalValue write_rejected;
            /** Native codec state (a MalZlibStream) released by codec_free when finalized. */
            void *codec;
            void (*codec_free)(void *codec);
            /** TextEncoderStream's high surrogate that ended the last chunk. */
            u32 pending_surrogate;
            /** TextDecoderStream's own decoder, which also answers its option getters. */
            u32 decoder_state;
            u8 algorithm;
            bool cleared;
        } transform_controller;
        struct {
            MalValue transform;
        } transform_wrapper;
    } as;
} MalReadableStreamObject;

/** Install default readable streams and queuing-strategy globals. */
void mal_readable_stream_install(MalVm *vm, MalObject *global_this);

/** Install default writable streams. Shares the native web-stream cell. */
void mal_writable_stream_install(MalVm *vm, MalObject *global_this);

/** Create a default stream containing one owned Uint8Array copy of `bytes`. */
MalValue mal_readable_stream_from_bytes(MalVm *vm, const byte *bytes, usize length);

/** Stream Node BodyInit chunks with Buffer conversion, backpressure and iterator cancellation. */
MalValue mal_readable_stream_from_node_body(MalVm *vm, MalValue value);

/** Internal Body-state hooks shared with the Fetch runtime. */
static inline bool mal_readable_stream_is_stream(MalValue value) {
    return mal_value_is_readable_stream_object(value) &&
        mal_value_to_readable_stream_object(value)->kind == MAL_READABLE_STREAM;
}

static inline bool mal_readable_stream_is_locked(MalValue value) {
    return mal_readable_stream_is_stream(value) &&
        !mal_value_is_undefined(mal_value_to_readable_stream_object(value)->as.stream.reader);
}

static inline bool mal_readable_stream_is_disturbed(MalValue value) {
    return mal_readable_stream_is_stream(value) &&
        mal_value_to_readable_stream_object(value)->as.stream.disturbed;
}

bool mal_readable_stream_consume(MalVm *vm, MalValue value);
MalValue mal_readable_stream_cancel(MalVm *vm, MalValue stream, MalValue reason);
MalValue mal_readable_stream_empty(MalVm *vm);
MalValue mal_readable_stream_decode_text(MalVm *vm, MalValue source);

/* Creates an unpublished byte stream with zero high-water mark and native source algorithms. */
MalValue mal_readable_byte_stream_create(MalVm *vm, MalValue pull, MalValue cancel,
    MalValue *controller_value);

bool mal_readable_stream_controller_has_pending_reads(MalValue value);
/**
 * Whether script may wait on the reader's `closed`, which does not keep the stream alive:
 * a source that can still settle it has to.
 */
bool mal_readable_stream_controller_closed_is_observed(MalValue value);

/** Internal reader algorithms used by Fetch Body consumption. */
MalValue mal_readable_stream_acquire_default_reader(MalVm *vm, MalValue value);
MalValue mal_readable_stream_default_reader_closed(MalValue value);
bool mal_readable_stream_default_reader_is_readable(MalValue value);
MalValue mal_readable_stream_default_reader_read(MalVm *vm, MalValue value);
/**
 * Steps for native read requests on behalf of `owner`, whose handlers each receive it
 * in slot 0: the chunk handler gets the chunk, the error handler the error, and the
 * close handler nothing. They run as the jobs read()'s promise reactions would, in the
 * async context the read was requested in, without a promise or a {value, done} result.
 */
MalValue mal_readable_stream_read_steps_new(MalVm *vm, MalValue owner,
    MalNativeFunctionCallback chunk, MalNativeFunctionCallback close, MalNativeFunctionCallback error);
/** ReadableStreamDefaultReaderRead with native `steps`, which the caller keeps rooted. */
void mal_readable_stream_default_reader_read_steps(MalVm *vm, MalValue value, MalValue steps);
MalValue mal_readable_stream_default_reader_cancel(
    MalVm *vm, MalValue value, MalValue reason);
void mal_readable_stream_default_reader_release(MalVm *vm, MalValue value);

/** Internal writer algorithms used by ReadableStream piping. */
bool mal_writable_stream_is_stream(MalValue value);
bool mal_writable_stream_is_locked(MalValue value);
MalValue mal_writable_stream_acquire_default_writer(MalVm *vm, MalValue value);
/**
 * PerformPromiseThen on the writer's ready promise, with no result promise. A pending
 * ready promise nothing has read stays uncreated; the reaction waits on the writer.
 */
void mal_writable_stream_default_writer_react_to_ready(
    MalVm *vm, MalValue value, MalValue on_fulfilled, MalValue on_rejected);
MalValue mal_writable_stream_default_writer_closed(MalValue value);
bool mal_writable_stream_default_writer_is_writable(MalValue value);
bool mal_writable_stream_close_queued_or_in_flight(MalValue value);
MalValue mal_writable_stream_default_writer_write(
    MalVm *vm, MalValue value, MalValue chunk);
/**
 * WritableStreamDefaultWriterWrite for a pipe, which keeps no promise per write: the
 * stream tracks the latest such write instead, and nothing rejects unhandled.
 */
void mal_writable_stream_default_writer_pipe_write(MalVm *vm, MalValue value, MalValue chunk);
/**
 * A promise for the latest pipe write through the writer's stream, settled as the write
 * settles or already did. Call it only after such a write.
 */
MalValue mal_writable_stream_default_writer_pipe_write_promise(MalVm *vm, MalValue value);
MalValue mal_writable_stream_default_writer_close_with_error_propagation(MalVm *vm, MalValue value);
MalValue mal_writable_stream_default_writer_abort(
    MalVm *vm, MalValue value, MalValue reason);
void mal_writable_stream_default_writer_release(MalVm *vm, MalValue value);

/** Create a distinct stream that forwards reads and cancellation to `value`. */
MalValue mal_readable_stream_create_proxy(MalVm *vm, MalValue value);

/** A callable clone algorithm copies default-stream chunks for the second branch. */
bool mal_readable_stream_tee(
    MalVm *vm, MalValue value, MalValue clone_algorithm, MalValue *branch1_out, MalValue *branch2_out);

/** Cross-realm transform entries for transferred streams (web_stream_transfer.c).
 * Pipes with no options and marks the returned promise handled. */
MalValue mal_readable_stream_pipe_to(MalVm *vm, MalValue source, MalValue destination);
/** Abstract-operation semantics: a stream that cannot take the call is left as is. */
void mal_readable_stream_default_controller_enqueue(MalVm *vm, MalValue controller, MalValue chunk);
/** The controller's enqueue() method without its lookup: a closed stream or failing size algorithm throws. */
void mal_readable_stream_default_controller_enqueue_or_throw(MalVm *vm, MalValue controller, MalValue chunk);
/** The desiredSize getter's value; NaN for an errored stream or a value that is not a default controller. */
f64 mal_readable_stream_default_controller_desired_size(MalValue controller);
/** ReadableStreamDefaultControllerCanCloseOrEnqueue. */
bool mal_readable_stream_default_controller_can_close_or_enqueue(MalValue controller);
/** ReadableStreamDefaultControllerHasBackpressure: true unless a pull would be due now. */
bool mal_readable_stream_default_controller_has_backpressure(MalValue controller);
/**
 * Completes a pull that a `source_completes_pulls` source left pending, in the async
 * context it was called in, as the fulfillment of its promise would have.
 */
void mal_readable_stream_default_controller_pull_completed(MalVm *vm, MalValue controller);
void mal_readable_stream_default_controller_close(MalVm *vm, MalValue controller);
void mal_readable_stream_default_controller_error(MalVm *vm, MalValue controller, MalValue error);
/**
 * ReadableByteStreamControllerEnqueue for a host source; a stream that can no longer take
 * a chunk is left as is. `chunk` is a Uint8Array over a buffer nothing else references,
 * so the stream takes it without the transfer a page's chunk needs, and a pending BYOB
 * read gets its bytes copied straight into its view.
 */
void mal_readable_byte_stream_controller_enqueue_owned(MalVm *vm, MalValue controller, MalValue chunk);
/**
 * ReadableByteStreamControllerClose for a host source, followed by what a source's
 * byobRequest.respond(0) after close() does: a BYOB read still waiting completes with
 * the bytes it has.
 */
void mal_readable_byte_stream_controller_close(MalVm *vm, MalValue controller);
void mal_readable_byte_stream_controller_error(MalVm *vm, MalValue controller, MalValue error);
void mal_writable_stream_default_controller_error_if_needed(MalVm *vm, MalValue controller, MalValue error);
/**
 * Settles the in-flight write of a `sink_settles_writes` sink, as the settling of the
 * promise its write() would have returned does: the controller's reaction runs as a
 * job queued now, in the current async context.
 */
void mal_writable_stream_default_controller_write_settled(
    MalVm *vm, MalValue controller, bool rejected, MalValue reason);
