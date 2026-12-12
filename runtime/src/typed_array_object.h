#pragma once

#include <math.h>

#include "./defaults.h"
#include "array_buffer_object.h"
#include "object.h"
#include "scalar_bits.h"
#include "typed_array_kind.h"
#include "value.h"

typedef struct MalVm MalVm;

typedef struct MalTypedArrayObject {
    MalObject object;
    MalObjectStorage object_storage;
    MalArrayBufferObject *buffer;
    MalTypedArrayKind kind;
    u32 byte_offset;
    // Element count for a fixed-length view; ignored when length_tracking.
    u32 length;
    // Auto-length view that tracks a resizable buffer's current size.
    bool length_tracking;
    // Node Buffer branding. Buffers otherwise use the ordinary Uint8Array layout
    // and the same ArrayBuffer backing store.
    bool is_buffer;
    // The view was made in bounds over writable storage that cannot resize.
    bool fixed_element_bounds;
    // Stateless internal compiler buffers memoize their already-spliced runtime entry.
    i32 runtime_image_entry;
} MalTypedArrayObject;

byte *mal_typed_array_dynamic_element_base(const MalTypedArrayObject *array, u32 index);

/** Base of the view if the element is in bounds. Backing bytes can move or detach. */
static inline byte *mal_typed_array_element_base(const MalTypedArrayObject *array, u32 index) {
    if (!array->fixed_element_bounds) {
        return mal_typed_array_dynamic_element_base(array, index);
    }
    byte *data = array->buffer->data;
    return data != nullptr && index < array->length ? data + array->byte_offset : nullptr;
}

static inline u64 mal_typed_array_load_bits(const byte *at, u32 width, bool shared) {
    if (shared) return mal_shared_unordered_load(at, width);
    switch (width) {
        case 1: return mal_scalar_load_native_u8(at);
        case 2: return mal_scalar_load_native_u16(at);
        case 4: return mal_scalar_load_native_u32(at);
        default: return mal_scalar_load_native_u64(at);
    }
}

static inline void mal_typed_array_store_bits(byte *at, u32 width, bool shared, u64 bits) {
    if (shared) {
        mal_shared_unordered_store(at, width, bits);
        return;
    }
    switch (width) {
        case 1: mal_scalar_store_native_u8(at, (u8) bits); break;
        case 2: mal_scalar_store_native_u16(at, (u16) bits); break;
        case 4: mal_scalar_store_native_u32(at, (u32) bits); break;
        default: mal_scalar_store_native_u64(at, bits); break;
    }
}

/**
 * A validated, current TypedArray extent for native kernels. The span is only
 * valid while no observable JavaScript operation can detach or resize its
 * backing buffer. Keep it inside leaf C operations; never retain it across a
 * callback, property access, coercion, or species construction.
 */
typedef struct MalTypedArraySpan {
    byte *data;
    u32 length;
    MalTypedArrayKind kind;
    u32 element_size;
    // Other agents may access the bytes concurrently: element access must use
    // the span load/store helpers and byte moves mal_typed_array_copy_bytes.
    bool shared;
} MalTypedArraySpan;

MalTypedArrayObject *mal_typed_array_object_new(
    MalHeap *heap,
    MalObject *prototype,
    MalArrayBufferObject *buffer,
    MalTypedArrayKind kind,
    u32 byte_offset,
    u32 length,
    bool length_tracking
);

/**
 * The span of a fixed-length view over an attached, unshared, fixed-size buffer.
 * Such a buffer keeps its length until it detaches, so the view stays within the
 * bounds it was built with and needs no extent check. Callers on a per-call path
 * try this inline first; false leaves every other view to the general span.
 */
static inline bool mal_typed_array_object_fixed_span(
    const MalTypedArrayObject *array, MalTypedArraySpan *out) {
    const MalArrayBufferObject *buffer = array->buffer;
    if (buffer == nullptr || buffer->detached || buffer->resizable
        || buffer->shared_memory != nullptr || array->length_tracking) return false;
    *out = (MalTypedArraySpan) {
        .data = array->length == 0 ? nullptr : buffer->data + array->byte_offset,
        .length = array->length,
        .kind = array->kind,
        .element_size = mal_typed_array_element_size(array->kind),
        .shared = false,
    };
    return true;
}

/**
 * The elements a compiled caller lends a C call that cannot run JavaScript, so
 * nothing detaches the buffer while C holds them: a fixed-length `kind` view
 * aligned to its element size, of at most INT32_MAX elements, and not immutable
 * when C may write it. False sends every other value to the checked FFI entry,
 * which explains the mismatch.
 */
static inline bool mal_typed_array_lend(
    MalValue value, MalTypedArrayKind kind, bool writable, void **data, int32_t *length) {
    if (!mal_value_is_typed_array_object(value)) return false;
    const MalTypedArrayObject *array = mal_value_to_typed_array_object(value);
    MalTypedArraySpan span;
    if (array->kind != kind || !mal_typed_array_object_fixed_span(array, &span)
        || span.length > INT32_MAX || (writable && array->buffer->immutable)
        || (uintptr_t) span.data % span.element_size != 0) return false;
    *data = span.data;
    *length = (int32_t) span.length;
    return true;
}

/** The constructor name for a kind, e.g. "Int8Array". */
const byte *mal_typed_array_name(MalTypedArrayKind kind);

/**
 * The view's current element count, honoring detach, length-tracking over a
 * resizable buffer, and a fixed view that has gone out of bounds after shrink.
 */
u32 mal_typed_array_object_length(const MalTypedArrayObject *array);

/** Copy a fixed same-kind source without coercion. A miss leaves both views untouched. */
bool mal_typed_array_try_set_fixed(MalValue receiver, MalValue source, MalValue offset);

/** Capture the current length and distinguish an empty view from an invalid one. */
bool mal_typed_array_object_extent(const MalTypedArrayObject *array, u32 *length);

/**
 * IsTypedArrayOutOfBounds: true when the view's buffer is detached, or a
 * resizable buffer shrank below a length-tracking view's offset or a fixed-length
 * view's extent. (Distinct from a length-0 but in-bounds view.) Used by
 * ValidateTypedArray to throw from prototype methods.
 */
bool mal_typed_array_object_is_out_of_bounds(const MalTypedArrayObject *array);

/** The view's current byte length (length * element size). */
u32 mal_typed_array_object_byte_length(const MalTypedArrayObject *array);

/** Acquire the receiver's current in-bounds extent for a leaf native kernel. */
bool mal_typed_array_object_span(
    const MalTypedArrayObject *array, MalTypedArraySpan *out);

/**
 * memmove where either side may be shared memory. Shared ranges use relaxed
 * per-unit atomics (no C data race) in the direction that keeps overlap exact.
 */
void mal_typed_array_copy_bytes(
    byte *dst, bool dst_shared, const byte *src, bool src_shared, usize length);

/** Load/store an element's raw storage bits from a validated span. */
u64 mal_typed_array_span_load_bits(const MalTypedArraySpan *span, u32 index);
void mal_typed_array_span_store_bits(
    const MalTypedArraySpan *span, u32 index, u64 bits);

/**
 * Perform the observable ToNumber/ToBigInt conversion for one element and
 * lower the result to the destination kind's raw storage bits.
 */
bool mal_typed_array_coerce_element_bits(
    MalVm *vm, MalTypedArrayKind kind, MalValue value, u64 *out);

/**
 * Store leading primitive Numbers from index zero and return their count.
 * Unsuitable views return zero without writes; this neither allocates nor calls JavaScript.
 */
usize mal_typed_array_object_store_number_prefix(
    MalVm *vm, MalTypedArrayObject *array, const MalValue *values, usize count);

/**
 * Read element `index`. Out-of-bounds (or detached) reads return undefined.
 */
MalValue mal_typed_array_object_get(MalVm *vm, MalTypedArrayObject *array, u32 index);

/**
 * Write element `index` from `value`. The value is coerced first (ToNumber for
 * numeric kinds, ToBigInt for BigInt kinds) — which may throw — and only then
 * bounds-checked; out-of-bounds writes are silently dropped.
 */
void mal_typed_array_object_set(MalVm *vm, MalTypedArrayObject *array, u32 index, MalValue value);

// ToUint8Clamp: clamp to [0, 255] with round-half-to-even.
static inline u8 mal_typed_array_to_uint8_clamp(f64 number) {
    if (isnan(number) || number <= 0) {
        return 0;
    }
    if (number >= 255) {
        return 255;
    }
    f64 rounded = floor(number);
    f64 diff = number - rounded;
    if (diff > 0.5 || (diff == 0.5 && ((u64) rounded) % 2 == 1)) {
        rounded += 1;
    }
    return (u8) rounded;
}
