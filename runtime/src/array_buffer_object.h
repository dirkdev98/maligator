#pragma once

#include "./defaults.h"
#include "object.h"
#include "shared_memory.h"

typedef struct MalArrayBufferPin MalArrayBufferPin;
typedef struct MalArrayBufferStoreLease MalArrayBufferStoreLease;

/**
 * ArrayBuffer / SharedArrayBuffer backing store.
 *
 * `data` is a native allocation, or the cell's own `inline_bytes` for a small
 * fixed-length store. An inline store dies with its cell, so such a buffer owns
 * nothing for the sweep to finalize; it moves to a native allocation before its
 * bytes can outlive the cell (a pin, a store lease, a transfer) or must be scrubbed
 * (sensitive). The heap never moves cells, so inline bytes stay put while the
 * buffer lives. A store lease can retain native bytes independently of the GC
 * wrapper; ordinary stores are released by detach or the GC sweep.
 * A native store charges its allocation_capacity to the process budget
 * (gc_process.h) once; the charge moves with the allocation (move_store,
 * structured-clone transfer) and is released only where it is freed. Shared
 * backings are charged by shared_memory.c instead.
 */
typedef struct MalArrayBufferObject {
    MalObject object;
    MalObjectDeferredStorage object_storage;
    // For a shared buffer: the retained process-global backing, and `data`
    // aliases its stable bytes. Null for every ordinary ArrayBuffer.
    MalSharedMemory *shared_memory;
    byte *data;
    // Shared buffers: this wrapper's last observed published length. Another
    // agent may grow the backing; the length only increases, so a stale value is
    // a permitted Unordered read and refresh_shared_length catches it up.
    u32 byte_length;
    // For resizable/growable buffers; equals byte_length for fixed buffers.
    u32 max_byte_length;
    // Physical allocation size. Usually max_byte_length, but a transfer may
    // retain a larger source allocation after making the result fixed/smaller.
    u32 allocation_capacity;
    bool resizable;
    bool detached;
    // SharedArrayBuffer (growable, never detached).
    bool shared;
    // Immutable ArrayBuffer (transferToImmutable/sliceToImmutable result): fixed
    // length, contents never change. Stands in for [[ArrayBufferIsImmutable]].
    bool immutable;
    // The store holds key material, a derived tag, or keyed digest state, so it
    // is scrubbed before release rather than plain-freed — otherwise a secret
    // outlives its object in freed memory until the allocator reuses the block.
    // Set by the sensitive constructors below; a caller-owned input buffer is
    // never marked, because its bytes remain the user's.
    bool sensitive;
    // C calls using the bytes in place. A pinned buffer cannot be detached or
    // transferred, as with a host-defined [[ArrayBufferDetachKey]], so JavaScript
    // a C library calls back into cannot free memory the library is writing.
    u32 pins;
    MalArrayBufferPin *retained_pin;
    MalArrayBufferStoreLease *store_lease;
    alignas(16) byte inline_bytes[];
} MalArrayBufferObject;

/** Use the space through the allocator size class boundary for inline bytes. */
#define MAL_ARRAY_BUFFER_INLINE_MAX_BYTES (384u - sizeof(MalArrayBufferObject))

static inline bool mal_array_buffer_object_store_is_inline(const MalArrayBufferObject *buffer) {
    return buffer->data == buffer->inline_bytes;
}

/** Whether a dead buffer holds storage outside its cell that its finalizer must release. */
static inline bool mal_array_buffer_object_owns_storage(const MalArrayBufferObject *buffer) {
    return (buffer->data != nullptr && !mal_array_buffer_object_store_is_inline(buffer))
        || buffer->shared_memory != nullptr || buffer->retained_pin != nullptr
        || buffer->store_lease != nullptr;
}

bool mal_array_buffer_object_move_out_of_cell(MalHeap *heap, MalArrayBufferObject *buffer);

/** Move an inline store to a native allocation; false when that allocation fails. */
static inline bool mal_array_buffer_object_externalize(
    MalHeap *heap, MalArrayBufferObject *buffer
) {
    return !mal_array_buffer_object_store_is_inline(buffer)
        || mal_array_buffer_object_move_out_of_cell(heap, buffer);
}

/** Apply the scrub-before-release contract, moving an inline store out of its cell
 * first so the sweep scrubs it; false when that allocation fails. */
bool mal_array_buffer_object_set_sensitive(
    MalHeap *heap, MalArrayBufferObject *buffer, bool sensitive);

/** A VM-thread pin that can be retired after its buffer wrapper has been swept.
 * Pinned bytes never live in the cell, since C may hold them past the wrapper. */
MalArrayBufferPin *mal_array_buffer_object_retain_pin(MalHeap *heap, MalArrayBufferObject *buffer);
void mal_array_buffer_object_release_pin(MalArrayBufferPin *pin);

/** Retain ordinary backing bytes independently of their wrapper. Does not pin it. */
MalArrayBufferStoreLease *mal_array_buffer_object_retain_store(
    MalHeap *heap, MalArrayBufferObject *buffer);
/** Retire a native owner on any thread; the last owner scrubs and frees the store. */
void mal_array_buffer_store_release(MalArrayBufferStoreLease *lease);
/** Move the lease's wrapper reference alongside a raw store ownership transfer. */
MalArrayBufferStoreLease *mal_array_buffer_object_take_store_lease(MalArrayBufferObject *buffer);

/**
 * Allocate a new ArrayBuffer whose initial byte range is zero-filled. When
 * resizable, capacity is reserved up to max_byte_length so resize never moves
 * it; reserved bytes are zeroed immediately before they become visible.
 */
MalArrayBufferObject *mal_array_buffer_object_new(
    MalHeap *heap,
    MalObject *prototype,
    u32 byte_length,
    u32 max_byte_length,
    bool resizable,
    bool shared
);

/**
 * Allocate a backing store without initializing its currently visible bytes.
 * This is only for leaf native constructors that overwrite the complete visible
 * range before the object can become observable. Hidden resizable capacity is
 * still zeroed by resize immediately before exposure. Prefer the initialized
 * constructor otherwise. `sensitive` selects the scrub-before-release contract.
 */
MalArrayBufferObject *mal_array_buffer_object_new_uninitialized(
    MalHeap *heap, MalObject *prototype,
    u32 byte_length, u32 max_byte_length,
    bool resizable, bool shared, bool sensitive);

/**
 * Move an existing store into a fresh ArrayBuffer header without copying its
 * bytes. The result may expose a different length/max within the physical
 * allocation; newly exposed bytes are zeroed and the source becomes detached.
 */
MalArrayBufferObject *mal_array_buffer_object_move_store(
    MalHeap *heap, MalObject *prototype,
    MalArrayBufferObject *source, u32 byte_length, u32 max_byte_length,
    bool resizable, bool immutable);

/**
 * Allocate a zero-filled, fixed-length backing store for secret-bearing bytes
 * (key material, a derived tag, keyed digest state). Identical to
 * mal_array_buffer_object_new otherwise; `data` is null when the allocation
 * failed, which the caller must check.
 */
MalArrayBufferObject *mal_array_buffer_object_new_sensitive(
    MalHeap *heap, MalObject *prototype, u32 byte_length
);

/**
 * Adopt a malloc-compatible allocation as a fixed-length backing store;
 * ownership transfers, including on the paths that release it. The store
 * charges `byte_length` to the process budget and the isolate allocation clock,
 * so `data` must not already carry a charge. `data` may be
 * null only when `byte_length` is zero. `sensitive` selects the
 * scrub-before-release contract; pass false for ordinary bytes.
 */
MalArrayBufferObject *mal_array_buffer_object_adopt(
    MalHeap *heap, MalObject *prototype, byte *data, u32 byte_length, bool sensitive
);

/**
 * Wrap an existing shared backing in a fresh SharedArrayBuffer for this heap,
 * taking one new retain. Each heap holds its own wrapper; wrappers never cross.
 */
MalArrayBufferObject *mal_array_buffer_object_wrap_shared(
    MalHeap *heap, MalObject *prototype, MalSharedMemory *memory);

/** Catch a shared wrapper up with the backing's published length; returns it. */
u32 mal_array_buffer_object_refresh_shared_length(MalArrayBufferObject *buffer);

u32 mal_array_buffer_object_byte_length(const MalArrayBufferObject *buffer);
bool mal_array_buffer_object_is_detached(const MalArrayBufferObject *buffer);

static inline bool mal_array_buffer_object_is_pinned(const MalArrayBufferObject *buffer) {
    return buffer->pins != 0;
}

/**
 * Release the backing store, scrubbing it first when the buffer is sensitive.
 * A shared buffer drops its retain instead; the last retain frees the bytes.
 * The single free path: detach/transfer and the GC sweep both come through
 * here, so neither can release a secret-bearing store unscrubbed. Idempotent,
 * and does not itself mark the buffer detached.
 */
void mal_array_buffer_object_release_store(MalHeap *heap, MalArrayBufferObject *buffer);

/**
 * Detach the buffer: drop and free its backing store. Idempotent.
 */
void mal_array_buffer_object_detach(MalHeap *heap, MalArrayBufferObject *buffer);

/**
 * Resize a store that JavaScript has never seen, such as a native accumulator, to
 * `capacity` bytes, keeping the contents that fit. The length follows the capacity
 * and grown bytes are uninitialized, so the buffer stays private until its bytes
 * are written. False, with the buffer unchanged, when the allocation fails or the
 * store is shared, pinned, leased, sensitive or otherwise not plainly owned.
 */
bool mal_array_buffer_object_resize_private_store(
    MalHeap *heap, MalArrayBufferObject *buffer, u32 capacity);

/**
 * Resize a resizable buffer to new_byte_length (<= max_byte_length). Growth
 * zero-fills; shrink keeps the same allocation. Returns false if not resizable
 * or the request exceeds the maximum.
 */
bool mal_array_buffer_object_resize(MalArrayBufferObject *buffer, u32 new_byte_length);

/**
 * Test seam. Invoked with the store
 * still mapped, after any scrub and immediately before free(), so a driver can
 * prove a sensitive store was cleared on the exact path that released it — an
 * assertion that is impossible to make once the block is back with the
 * allocator. Null (the default) disables it. Process-wide and published
 * atomically, so it runs on whichever thread releases a store and must be
 * thread-safe itself. Shared backings never reach it. The wrapper may already
 * be gone; identity is an opaque token, never an address to dereference.
 */
typedef struct MalArrayBufferReleaseInfo {
    uptr identity;
    bool sensitive;
} MalArrayBufferReleaseInfo;
typedef void (*MalArrayBufferReleaseObserver)(
    const MalArrayBufferReleaseInfo *info, const byte *data, u32 capacity
);
void mal_array_buffer_object_set_release_observer(MalArrayBufferReleaseObserver observer);
