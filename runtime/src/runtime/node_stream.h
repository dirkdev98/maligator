#pragma once

#include "vm.h"

typedef enum MalNodeStreamKind {
    STREAM_LEGACY,
    STREAM_READABLE,
    STREAM_WRITABLE,
    STREAM_DUPLEX,
    STREAM_TRANSFORM,
} MalNodeStreamKind;

/* Curated in-memory node:stream installer. */
void mal_host_install_node_stream(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch);

/* Promise wrappers shared with Stream.promises. */
void mal_host_install_node_stream_promises(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch);

void mal_host_install_node_stream_consumers(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch);

/* Re-exports the web stream globals. */
void mal_host_install_node_stream_web(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch);

/* Host-backed writes finish once the transport has flushed the last chunk. */
void mal_node_stream_schedule_finish(MalVm *vm, MalValue receiver);
void mal_node_stream_append_end_callback(MalVm *vm, MalValue receiver, MalValue callback);

/* Writable.prototype.end, for host streams whose transport is gone or already ending. */
MalValue mal_node_stream_end(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc);

/* Whether end() callbacks still wait for 'finish', and their call with `error` when it will
 * not come. */
bool mal_node_stream_awaits_finish(MalVm *vm, MalValue receiver);
void mal_node_stream_fail_end_callbacks(MalVm *vm, MalValue receiver, MalValue error);

/* Node's autoDestroy and emitClose options, for host streams that override them as
 * net.Socket forces autoDestroy. */
void mal_node_stream_set_auto_destroy(MalVm *vm, MalValue stream, bool auto_destroy);
void mal_node_stream_set_emit_close(MalVm *vm, MalValue stream, bool emit_close);

/* The error destroy() reports, for host streams that destroy outside stream.destroy(). */
void mal_node_stream_record_error(MalVm *vm, MalValue stream, MalValue error);

/* The readables piped into `destination`, or undefined. */
MalValue mal_node_stream_pipe_sources(MalVm *vm, MalValue destination);

/* Finish destruction and queue its events after the current callback returns. */
void mal_node_stream_destroy_complete(MalVm *vm, MalValue stream, MalValue error);

/*
 * Writes a _readableState or _writableState field by Node's name. State flags live in
 * native fields behind prototype accessors, which a plain [[Set]] or define would shadow.
 * `name` must be a string with static storage: field ids are cached by its address.
 */
void mal_node_stream_state_set(MalVm *vm, MalValue state, const char *name, MalValue value);

// A default ReadableState for host-built readables such as IncomingMessage, with the
// default high-water mark Readable's constructor would give it.
MalValue mal_node_stream_new_readable_state(MalVm *vm);

// stream.getDefaultHighWaterMark(false), the mark a byte stream such as a socket starts with.
f64 mal_node_stream_default_high_water_mark(MalVm *vm);

// Host producers stop at readable capacity and resume through their _read hook.
i32 mal_node_stream_readable_capacity(MalVm *vm, MalValue receiver, i32 chunk_size);
bool mal_node_stream_push_chunk(MalVm *vm, MalValue receiver, MalValue chunk);
