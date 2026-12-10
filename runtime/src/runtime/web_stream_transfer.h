#pragma once

#include "vm.h"

/*
 * Transferable streams (WHATWG Streams transfer steps). A ReadableStream,
 * WritableStream or TransformStream crosses isolates as one internal port pair per
 * side: the sender pipes its stream into a cross-realm transform writable (or from
 * a cross-realm transform readable) on one port, and the receiver builds the
 * matching cross-realm stream on the other. Chunks and reasons are structured
 * clones, and the pull/chunk handshake keeps the source's pull pattern that of an
 * ordinary pipe.
 *
 * workers.c owns the ports, the serializer descriptors and the message transport;
 * web_stream_transfer.c owns the stream algorithms. It registers them at startup,
 * and the compiler links it only into programs that use both web streams and a
 * structured serializer, so neither side alone pays for the other.
 */

typedef enum MalStreamTransferKind : u8 {
    MAL_STREAM_TRANSFER_NONE,
    MAL_STREAM_TRANSFER_READABLE,
    MAL_STREAM_TRANSFER_WRITABLE,
    // Two ports: the readable side's, then the writable side's.
    MAL_STREAM_TRANSFER_TRANSFORM,
} MalStreamTransferKind;

/* The cross-realm protocol. CHUNK and ERROR carry a structured clone of a value. */
typedef enum MalStreamMessage : u8 {
    MAL_STREAM_MESSAGE_CHUNK = 1,
    MAL_STREAM_MESSAGE_CLOSE,
    MAL_STREAM_MESSAGE_ERROR,
    MAL_STREAM_MESSAGE_PULL,
} MalStreamMessage;

typedef struct MalStreamTransferOps {
    MalStreamTransferKind (*kind)(MalValue value);
    /* The DataCloneError message when `value` cannot be transferred now, else null. */
    const char *(*refusal)(MalValue value);
    /* Whether transferring one stream locks the other: a TransformStream and its own
     * readable or writable. */
    bool (*shares)(MalValue a, MalValue b);
    /* Transfer steps on the sender, after the snapshot commits: pipe `stream` through
     * `ports`. Runs no user code. */
    void (*commit)(MalVm *vm, MalStreamTransferKind kind, MalValue stream, const MalValue *ports);
    /* Transfer-receiving steps. False with a pending exception. */
    bool (*receive)(MalVm *vm, MalStreamTransferKind kind, const MalValue *ports, MalValue *out);
    /* A message for a port this transfer created; `value` is undefined without a payload. */
    void (*message)(MalVm *vm, MalValue port, MalStreamMessage kind, MalValue value);
    /* A payload that failed to deserialize. */
    void (*message_error)(MalVm *vm, MalValue port);
} MalStreamTransferOps;

/* Startup-only; the serializer hooks consult it from every isolate. */
void mal_workers_register_stream_transfer(const MalStreamTransferOps *ops);

/* PackAndPostMessage. False with a pending exception when the payload cannot be
 * cloned or admitted. A disentangled port drops the message after cloning it. */
bool mal_workers_stream_port_post(MalVm *vm, MalValue port, MalStreamMessage kind, MalValue value);

/* Disentangle: later messages from the peer are ignored and the peer sees close. */
void mal_workers_stream_port_disentangle(MalVm *vm, MalValue port);

/* Keep the loop alive while the receiving side of a transfer waits on its peer for
 * a pending read or write. The piping side never holds the loop (Node). */
void mal_workers_stream_port_wait(MalVm *vm, MalValue port, bool waiting);

/* Two traced slots of algorithm state per port. */
enum { MAL_STREAM_PORT_SLOT_CONTROLLER, MAL_STREAM_PORT_SLOT_BACKPRESSURE, MAL_STREAM_PORT_SLOT_COUNT };
MalValue mal_workers_stream_port_slot(MalValue port, u32 slot);
void mal_workers_stream_port_set_slot(MalValue port, u32 slot, MalValue value);

/* Selected by the compiler; linking it registers the stream algorithms. */
void mal_host_install_web_stream_transfer(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);
