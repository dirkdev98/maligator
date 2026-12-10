#include "array_buffer_object.h"

#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>

#include "gc_process.h"
#include "object_ops.h"
#include "profile.h"
#include "secure_scrub.h"

// Any isolate thread may release a store, so the seam is read atomically.
static _Atomic(MalArrayBufferReleaseObserver) g_release_observer;

struct MalArrayBufferStoreLease {
    _Atomic u32 references;
    byte *data;
    u32 capacity;
    MalArrayBufferReleaseInfo info;
};

static void release_store_data(byte *data, u32 capacity, const MalArrayBufferReleaseInfo *info) {
    if (data == nullptr) return;
    if (info->sensitive) mal_secure_scrub(data, capacity);
    MalArrayBufferReleaseObserver observer =
        atomic_load_explicit(&g_release_observer, memory_order_acquire);
    if (observer != nullptr) observer(info, data, capacity);
    free(data);
    mal_gc_process_release(capacity);
}

bool mal_array_buffer_object_move_out_of_cell(MalHeap *heap, MalArrayBufferObject *buffer) {
    u32 capacity = buffer->allocation_capacity;
    byte *data = malloc(capacity);
    if (data == nullptr) return false;
    memcpy(data, buffer->inline_bytes, capacity);
    buffer->data = data;
    mal_heap_cell_needs_finalizer(&buffer->object.header);
    mal_heap_array_buffer_acquire(heap, capacity);
    mal_heap_charge_external(heap, capacity);
    mal_profile_native_allocation(heap, capacity, MAL_PROFILE_ALLOCATION_FAMILY_BUFFER);
    return true;
}

bool mal_array_buffer_object_set_sensitive(
    MalHeap *heap, MalArrayBufferObject *buffer, bool sensitive
) {
    if (sensitive && !mal_array_buffer_object_externalize(heap, buffer)) return false;
    buffer->sensitive = sensitive;
    return true;
}

MalArrayBufferStoreLease *mal_array_buffer_object_retain_store(
    MalHeap *heap, MalArrayBufferObject *buffer
) {
    if (buffer->shared || buffer->detached
        || (buffer->data == nullptr && buffer->allocation_capacity > 0)
        || !mal_array_buffer_object_externalize(heap, buffer)) return nullptr;
    MalArrayBufferStoreLease *lease = buffer->store_lease;
    if (lease == nullptr) {
        lease = malloc(sizeof(*lease));
        if (lease == nullptr) return nullptr;
        *lease = (MalArrayBufferStoreLease) {
            .references = 1, .data = buffer->data, .capacity = buffer->allocation_capacity,
            .info = {(uptr) buffer, buffer->sensitive},
        };
        buffer->store_lease = lease;
    }
    atomic_fetch_add_explicit(&lease->references, 1, memory_order_relaxed);
    return lease;
}

void mal_array_buffer_store_release(MalArrayBufferStoreLease *lease) {
    if (lease == nullptr) return;
    if (atomic_fetch_sub_explicit(&lease->references, 1, memory_order_acq_rel) == 1) {
        release_store_data(lease->data, lease->capacity, &lease->info);
        free(lease);
    }
}

MalArrayBufferStoreLease *mal_array_buffer_object_take_store_lease(MalArrayBufferObject *buffer) {
    MalArrayBufferStoreLease *lease = buffer->store_lease;
    if (lease != nullptr) {
        lease->info = (MalArrayBufferReleaseInfo) {(uptr) buffer, buffer->sensitive};
        buffer->store_lease = nullptr;
    }
    return lease;
}

struct MalArrayBufferPin {
    MalArrayBufferObject *buffer;
    u32 references;
};

MalArrayBufferPin *mal_array_buffer_object_retain_pin(MalHeap *heap, MalArrayBufferObject *buffer) {
    if (buffer->pins == UINT32_MAX || !mal_array_buffer_object_externalize(heap, buffer)) return nullptr;
    MalArrayBufferPin *pin = buffer->retained_pin;
    if (pin == nullptr) {
        pin = malloc(sizeof(*pin));
        if (pin == nullptr) return nullptr;
        *pin = (MalArrayBufferPin) {.buffer = buffer};
        buffer->retained_pin = pin;
        mal_heap_cell_needs_finalizer(&buffer->object.header);
    }
    pin->references++;
    buffer->pins++;
    return pin;
}

void mal_array_buffer_object_release_pin(MalArrayBufferPin *pin) {
    if (pin == nullptr) return;
    if (pin->buffer != nullptr) pin->buffer->pins--;
    if (--pin->references == 0) {
        if (pin->buffer != nullptr) pin->buffer->retained_pin = nullptr;
        free(pin);
    }
}

static MalArrayBufferObject *mal_array_buffer_object_new_impl(
    MalHeap *heap,
    MalObject *prototype,
    u32 byte_length,
    u32 max_byte_length,
    bool resizable,
    bool shared,
    bool initialize,
    bool sensitive
) {
    // Resizable buffers reserve the maximum so the backing store never moves.
    u32 capacity = resizable ? max_byte_length : byte_length;
    // A small fixed store lives in the cell, which allocation already zeroed, so
    // the sweep reclaims it with the cell instead of finalizing and freeing it.
    bool store_inline = !resizable && !shared && !sensitive && capacity > 0
        && capacity <= MAL_ARRAY_BUFFER_INLINE_MAX_BYTES;
    MalArrayBufferObject *buffer = mal_heap_alloc(
        heap, sizeof(MalArrayBufferObject) + (store_inline ? capacity : 0),
        MAL_HEAP_ARRAY_BUFFER_OBJECT);
    mal_object_init_deferred(heap, &buffer->object, prototype);

    buffer->data = nullptr;
    buffer->shared_memory = nullptr;
    if (store_inline) {
        buffer->data = buffer->inline_bytes;
    } else {
        mal_heap_cell_needs_finalizer(&buffer->object.header);
    }
    if (shared) {
        // Even a zero-length SharedArrayBuffer needs a backing: its identity is
        // what clones and wait/notify keys share across isolates.
        buffer->shared_memory = mal_shared_memory_new(byte_length, max_byte_length, resizable);
        if (buffer->shared_memory != nullptr) {
            buffer->data = mal_shared_memory_data(buffer->shared_memory);
        }
    } else if (capacity > 0 && !store_inline) {
        // Only currently exposed bytes require zero semantics. Reserving a much
        // larger resizable capacity must not eagerly dirty every future page;
        // resize zeroes each newly exposed range before publishing its length.
        if (!initialize || (resizable && byte_length < capacity)) {
            buffer->data = malloc(capacity);
            if (initialize && buffer->data != nullptr && byte_length > 0) {
                memset(buffer->data, 0, byte_length);
            }
        } else {
            buffer->data = calloc(capacity, 1);
        }
    }
    if (buffer->data != nullptr && !shared && !store_inline) {
        mal_heap_array_buffer_acquire(heap, capacity);
        mal_heap_charge_external(heap, capacity);
        mal_profile_native_allocation(
            heap, capacity, MAL_PROFILE_ALLOCATION_FAMILY_BUFFER);
    }
    buffer->byte_length = byte_length;
    buffer->max_byte_length = resizable ? max_byte_length : byte_length;
    buffer->allocation_capacity = capacity;
    buffer->resizable = resizable;
    buffer->detached = false;
    buffer->shared = shared;
    buffer->immutable = false;
    buffer->sensitive = sensitive;
    buffer->pins = 0;
    buffer->retained_pin = nullptr;
    buffer->store_lease = nullptr;

    return buffer;
}

MalArrayBufferObject *mal_array_buffer_object_new(
    MalHeap *heap,
    MalObject *prototype,
    u32 byte_length,
    u32 max_byte_length,
    bool resizable,
    bool shared
) {
    return mal_array_buffer_object_new_impl(
        heap, prototype, byte_length, max_byte_length, resizable, shared, true, false);
}

MalArrayBufferObject *mal_array_buffer_object_new_uninitialized(
    MalHeap *heap, MalObject *prototype,
    u32 byte_length, u32 max_byte_length,
    bool resizable, bool shared, bool sensitive) {
    return mal_array_buffer_object_new_impl(
        heap, prototype, byte_length, max_byte_length,
        resizable, shared, false, sensitive);
}

MalArrayBufferObject *mal_array_buffer_object_move_store(
    MalHeap *heap, MalObject *prototype,
    MalArrayBufferObject *source, u32 byte_length, u32 max_byte_length,
    bool resizable, bool immutable
) {
    if (byte_length > source->allocation_capacity ||
        max_byte_length > source->allocation_capacity ||
        (resizable && byte_length > max_byte_length)) {
        abort();
    }
    if (mal_array_buffer_object_store_is_inline(source)) {
        // Inline bytes die with the source cell, so they are copied rather than moved.
        // An inline store is fixed and never sensitive, and the copy fits inline too.
        MalArrayBufferObject *result = mal_array_buffer_object_new_impl(
            heap, prototype, byte_length, max_byte_length, resizable, false, true, false);
        u32 kept = byte_length < source->byte_length ? byte_length : source->byte_length;
        // An empty store has no data pointer, which memcpy may not receive even for 0 bytes.
        if (kept > 0) memcpy(result->data, source->data, kept);
        result->immutable = immutable;
        source->data = nullptr;
        source->byte_length = 0;
        source->allocation_capacity = 0;
        source->detached = true;
        return result;
    }
    if (byte_length > source->byte_length) {
        memset(source->data + source->byte_length, 0,
            byte_length - source->byte_length);
    }
    // The process charge travels with the allocation: the empty header charged
    // nothing, and the detached source no longer frees it.
    MalArrayBufferObject *result = mal_array_buffer_object_new_impl(
        heap, prototype, 0, 0, false, false, false, false);
    result->data = source->data;
    result->store_lease = mal_array_buffer_object_take_store_lease(source);
    result->byte_length = byte_length;
    result->max_byte_length = max_byte_length;
    result->allocation_capacity = source->allocation_capacity;
    result->resizable = resizable;
    result->immutable = immutable;
    result->sensitive = source->sensitive;

    source->data = nullptr;
    source->byte_length = 0;
    source->allocation_capacity = 0;
    source->detached = true;
    source->sensitive = false;
    return result;
}

MalArrayBufferObject *mal_array_buffer_object_new_sensitive(
    MalHeap *heap, MalObject *prototype, u32 byte_length
) {
    return mal_array_buffer_object_new_impl(
        heap, prototype, byte_length, byte_length, false, false, true, true);
}

MalArrayBufferObject *mal_array_buffer_object_adopt(
    MalHeap *heap, MalObject *prototype, byte *data, u32 byte_length, bool sensitive
) {
    // Allocated empty so the constructor's calloc is skipped, then handed the
    // caller's block: byte_length and max_byte_length both describe it, which is
    // what release_store scrubs.
    MalArrayBufferObject *buffer =
        mal_array_buffer_object_new(heap, prototype, 0, 0, false, false);
    buffer->data = data;
    buffer->byte_length = byte_length;
    buffer->max_byte_length = byte_length;
    buffer->allocation_capacity = byte_length;
    buffer->sensitive = sensitive;
    if (data != nullptr) {
        mal_heap_array_buffer_acquire(heap, byte_length);
        mal_heap_charge_external(heap, byte_length);
    }
    return buffer;
}

MalArrayBufferObject *mal_array_buffer_object_wrap_shared(
    MalHeap *heap, MalObject *prototype, MalSharedMemory *memory) {
    MalArrayBufferObject *buffer = mal_array_buffer_object_new_impl(
        heap, prototype, 0, 0, false, false, false, false);
    mal_shared_memory_retain(memory);
    buffer->shared_memory = memory;
    buffer->data = mal_shared_memory_data(memory);
    buffer->byte_length = mal_shared_memory_byte_length(memory);
    buffer->max_byte_length = mal_shared_memory_max_byte_length(memory);
    buffer->allocation_capacity = buffer->max_byte_length;
    buffer->resizable = mal_shared_memory_growable(memory);
    buffer->shared = true;
    return buffer;
}

u32 mal_array_buffer_object_refresh_shared_length(MalArrayBufferObject *buffer) {
    if (buffer->shared_memory != nullptr) {
        buffer->byte_length = mal_shared_memory_byte_length(buffer->shared_memory);
    }
    return buffer->byte_length;
}

u32 mal_array_buffer_object_byte_length(const MalArrayBufferObject *buffer) {
    // Published length is monotonic, so it is never below the wrapper snapshot.
    if (buffer->shared_memory != nullptr) {
        return mal_shared_memory_byte_length(buffer->shared_memory);
    }
    return buffer->byte_length;
}

bool mal_array_buffer_object_is_detached(const MalArrayBufferObject *buffer) {
    return buffer->detached;
}

void mal_array_buffer_object_release_store(MalHeap *heap, MalArrayBufferObject *buffer) {
    // Dead retained owners may finalize after this wrapper, including an empty buffer.
    if (buffer->retained_pin != nullptr) {
        buffer->retained_pin->buffer = nullptr;
        buffer->retained_pin = nullptr;
    }
    if (buffer->shared_memory != nullptr) {
        mal_shared_memory_release(buffer->shared_memory);
        buffer->shared_memory = nullptr;
        buffer->data = nullptr;
        buffer->allocation_capacity = 0;
        return;
    }
    if (mal_array_buffer_object_store_is_inline(buffer)) {
        buffer->data = nullptr;
        buffer->allocation_capacity = 0;
        return;
    }
    MalArrayBufferStoreLease *lease = mal_array_buffer_object_take_store_lease(buffer);
    if (buffer->data != nullptr) mal_heap_array_buffer_release(heap, buffer->allocation_capacity);
    if (lease != nullptr) mal_array_buffer_store_release(lease);
    else {
        MalArrayBufferReleaseInfo info = {(uptr) buffer, buffer->sensitive};
        release_store_data(buffer->data, buffer->allocation_capacity, &info);
    }
    buffer->data = nullptr;
    buffer->allocation_capacity = 0;
}

void mal_array_buffer_object_detach(MalHeap *heap, MalArrayBufferObject *buffer) {
    if (buffer->detached) {
        return;
    }
    mal_array_buffer_object_release_store(heap, buffer);
    buffer->byte_length = 0;
    buffer->detached = true;
}

void mal_array_buffer_object_set_release_observer(MalArrayBufferReleaseObserver observer) {
    atomic_store_explicit(&g_release_observer, observer, memory_order_release);
}

bool mal_array_buffer_object_resize_private_store(
    MalHeap *heap, MalArrayBufferObject *buffer, u32 capacity
) {
    if (buffer->shared || buffer->detached || buffer->resizable || buffer->immutable
        || buffer->sensitive || buffer->pins != 0 || buffer->retained_pin != nullptr
        || buffer->store_lease != nullptr || capacity == 0
        || !mal_array_buffer_object_externalize(heap, buffer)) {
        return false;
    }
    u32 previous = buffer->allocation_capacity;
    if (capacity == previous) return true;
    // realloc can extend a large block or remap its pages instead of copying them,
    // which is the point of resizing in place.
    byte *data = realloc(buffer->data, capacity);
    if (data == nullptr) return false;
    buffer->data = data;
    buffer->byte_length = capacity;
    buffer->max_byte_length = capacity;
    buffer->allocation_capacity = capacity;
    if (capacity > previous) {
        u32 grown = capacity - previous;
        mal_heap_array_buffer_acquire(heap, grown);
        mal_heap_charge_external(heap, grown);
        mal_profile_native_allocation(heap, grown, MAL_PROFILE_ALLOCATION_FAMILY_BUFFER);
    } else {
        u32 shrunk = previous - capacity;
        mal_heap_array_buffer_release(heap, shrunk);
        mal_gc_process_release(shrunk);
    }
    return true;
}

bool mal_array_buffer_object_resize(MalArrayBufferObject *buffer, u32 new_byte_length) {
    if (buffer->shared_memory != nullptr) {
        if (!mal_shared_memory_grow(buffer->shared_memory, new_byte_length)) {
            return false;
        }
        mal_array_buffer_object_refresh_shared_length(buffer);
        return true;
    }
    if (!buffer->resizable || buffer->detached || new_byte_length > buffer->max_byte_length) {
        return false;
    }

    // The store is pre-sized to max_byte_length; zero any freshly exposed bytes
    // on growth so old contents past the previous length don't leak through.
    if (new_byte_length > buffer->byte_length) {
        memset(buffer->data + buffer->byte_length, 0, new_byte_length - buffer->byte_length);
    }
    buffer->byte_length = new_byte_length;
    return true;
}
