#include "typed_array_object.h"

#include <math.h>
#include <string.h>

#include "builtin_bigint.h"
#include "heap_bigint.h"
#include "object_ops.h"
#include "scalar_bits.h"
#include "typed_array_conversion.h"
#include "value_ops.h"
#include "vm.h"
#include "vm_ops.h"

static const byte *const mal_typed_array_names[MAL_TA_KIND_COUNT] = {
    [MAL_TA_INT8] = "Int8Array",
    [MAL_TA_UINT8] = "Uint8Array",
    [MAL_TA_UINT8_CLAMPED] = "Uint8ClampedArray",
    [MAL_TA_INT16] = "Int16Array",
    [MAL_TA_UINT16] = "Uint16Array",
    [MAL_TA_INT32] = "Int32Array",
    [MAL_TA_UINT32] = "Uint32Array",
    [MAL_TA_FLOAT16] = "Float16Array",
    [MAL_TA_FLOAT32] = "Float32Array",
    [MAL_TA_FLOAT64] = "Float64Array",
    [MAL_TA_BIGINT64] = "BigInt64Array",
    [MAL_TA_BIGUINT64] = "BigUint64Array",
};

const byte *mal_typed_array_name(MalTypedArrayKind kind) {
    return mal_typed_array_names[kind];
}

MalTypedArrayObject *mal_typed_array_object_new(
    MalHeap *heap,
    MalObject *prototype,
    MalArrayBufferObject *buffer,
    MalTypedArrayKind kind,
    u32 byte_offset,
    u32 length,
    bool length_tracking
) {
    MalTypedArrayObject *array = mal_heap_alloc_uninitialized(heap, sizeof(MalTypedArrayObject), MAL_HEAP_TYPED_ARRAY_OBJECT);
    mal_object_init(heap, &array->object, MAL_HEAP_TYPED_ARRAY_OBJECT, prototype);
    array->buffer = buffer;
    array->kind = kind;
    array->byte_offset = byte_offset;
    array->length = length;
    array->length_tracking = length_tracking;
    array->is_buffer = false;
    array->fixed_element_bounds = buffer != nullptr && !buffer->resizable &&
        !buffer->immutable && !length_tracking &&
        (u64) byte_offset + (u64) length * mal_typed_array_element_size(kind) <= buffer->byte_length;
    array->inline_kind = array->fixed_element_bounds && buffer->shared_memory == nullptr
        ? (u8) kind : MAL_TA_KIND_NONE;
    array->runtime_image_entry = -1;

    return array;
}

bool mal_typed_array_object_extent(
    const MalTypedArrayObject *array, u32 *length) {
    MalArrayBufferObject *buffer = array->buffer;
    if (buffer == nullptr || buffer->detached) {
        *length = 0;
        return false;
    }

    // Another agent may have grown the shared backing; catch this wrapper up so
    // length-tracking views and OOB checks observe the published length.
    if (buffer->shared_memory != nullptr && buffer->resizable) {
        mal_array_buffer_object_refresh_shared_length(buffer);
    }

    u32 size = mal_typed_array_element_size(array->kind);
    if (array->length_tracking) {
        if (array->byte_offset > buffer->byte_length) {
            *length = 0;
            return false;
        }
        *length = (buffer->byte_length - array->byte_offset) / size;
        return true;
    }

    // A fixed-length view goes out of bounds if a resizable buffer shrank below
    // the view's extent.
    u64 end = (u64) array->byte_offset + (u64) array->length * size;
    if (end > buffer->byte_length) {
        *length = 0;
        return false;
    }
    *length = array->length;
    return true;
}

u32 mal_typed_array_object_length(const MalTypedArrayObject *array) {
    u32 length;
    mal_typed_array_object_extent(array, &length);
    return length;
}

bool mal_typed_array_object_is_out_of_bounds(const MalTypedArrayObject *array) {
    u32 length;
    return !mal_typed_array_object_extent(array, &length);
}

u32 mal_typed_array_object_byte_length(const MalTypedArrayObject *array) {
    return mal_typed_array_object_length(array) * mal_typed_array_element_size(array->kind);
}

bool mal_typed_array_object_span(
    const MalTypedArrayObject *array, MalTypedArraySpan *out) {
    u32 length;
    if (!mal_typed_array_object_extent(array, &length)) {
        return false;
    }
    u32 element_size = mal_typed_array_element_size(array->kind);
    *out = (MalTypedArraySpan) {
        .data = length == 0 ? nullptr : array->buffer->data + array->byte_offset,
        .length = length,
        .kind = array->kind,
        .element_size = element_size,
        .shared = array->buffer->shared_memory != nullptr,
    };
    return true;
}

bool mal_typed_array_try_set_fixed(MalValue receiver, MalValue source, MalValue offset) {
    if (!mal_value_is_typed_array_object(receiver) || !mal_value_is_typed_array_object(source)) return false;
    u32 start = 0;
    if (!mal_value_is_undefined(offset)) {
        if (!mal_value_is_int32(offset) || mal_value_to_i32(offset) < 0) return false;
        start = (u32) mal_value_to_i32(offset);
    }
    MalTypedArrayObject *target = mal_value_to_typed_array_object(receiver);
    MalTypedArrayObject *input = mal_value_to_typed_array_object(source);
    MalTypedArraySpan dst, src;
    if (target->kind != input->kind || !mal_typed_array_object_fixed_span(target, &dst) ||
        target->buffer->immutable || !mal_typed_array_object_fixed_span(input, &src) ||
        start > dst.length || src.length > dst.length - start) return false;
    if (src.length != 0) {
        memmove(dst.data + (usize) start * dst.element_size, src.data, (usize) src.length * src.element_size);
    }
    return true;
}

void mal_typed_array_copy_bytes(
    byte *dst, bool dst_shared, const byte *src, bool src_shared, usize length) {
    if (length == 0) {
        return;
    }
    if (!dst_shared && !src_shared) {
        memmove(dst, src, length);
        return;
    }
    mal_shared_bytes_move(dst, src, length);
}

u64 mal_typed_array_span_load_bits(const MalTypedArraySpan *span, u32 index) {
    return mal_typed_array_load_bits(
        span->data + (usize) index * span->element_size, span->element_size, span->shared);
}

void mal_typed_array_span_store_bits(const MalTypedArraySpan *span, u32 index, u64 bits) {
    mal_typed_array_store_bits(
        span->data + (usize) index * span->element_size, span->element_size, span->shared, bits);
}

static u64 mal_ta_number_bits(MalTypedArrayKind kind, f64 number) {
    switch (kind) {
        case MAL_TA_INT8:
        case MAL_TA_UINT8:
            return mal_ops_number_to_uint_width(number, 8);
        case MAL_TA_UINT8_CLAMPED:
            return mal_typed_array_to_uint8_clamp(number);
        case MAL_TA_INT16:
        case MAL_TA_UINT16:
            return mal_ops_number_to_uint_width(number, 16);
        case MAL_TA_INT32:
        case MAL_TA_UINT32:
            return mal_ops_number_to_uint32(number);
        case MAL_TA_FLOAT32:
            return mal_scalar_f32_to_bits((f32) number);
        case MAL_TA_FLOAT16:
            return mal_float16_f64_to_bits(number);
        case MAL_TA_FLOAT64:
            return mal_scalar_f64_to_bits(number);
        default:
            return 0;
    }
}

typedef void (*MalTaDecodeBlock)(f64 *restrict, const byte *restrict, u32);
typedef void (*MalTaEncodeBlock)(byte *restrict, const f64 *restrict, u32);

#define MAL_TA_DECODE(name, width, decode) \
    static void mal_ta_decode_##name(f64 *restrict dst, const byte *restrict src, u32 count) { \
        for (u32 i = 0; i < count; i++) { \
            u##width bits = mal_scalar_load_native_u##width(src + (usize) i * sizeof(bits)); \
            dst[i] = (f64) (decode); \
        } \
    }
MAL_TA_DECODE(i8, 8, mal_scalar_i8_from_bits(bits))
MAL_TA_DECODE(u8, 8, bits)
MAL_TA_DECODE(i16, 16, mal_scalar_i16_from_bits(bits))
MAL_TA_DECODE(u16, 16, bits)
MAL_TA_DECODE(i32, 32, mal_scalar_i32_from_bits(bits))
MAL_TA_DECODE(u32, 32, bits)
MAL_TA_DECODE(f16, 16, mal_float16_bits_to_f64(bits))
MAL_TA_DECODE(f32, 32, mal_scalar_f32_from_bits(bits))
#undef MAL_TA_DECODE

static void mal_ta_decode_f64(f64 *restrict dst, const byte *restrict src, u32 count) {
    memcpy(dst, src, (usize) count * sizeof(*dst));
}

static const MalTaDecodeBlock mal_ta_decode_blocks[] = {
    [MAL_TA_INT8] = mal_ta_decode_i8,
    [MAL_TA_UINT8] = mal_ta_decode_u8,
    [MAL_TA_UINT8_CLAMPED] = mal_ta_decode_u8,
    [MAL_TA_INT16] = mal_ta_decode_i16,
    [MAL_TA_UINT16] = mal_ta_decode_u16,
    [MAL_TA_INT32] = mal_ta_decode_i32,
    [MAL_TA_UINT32] = mal_ta_decode_u32,
    [MAL_TA_FLOAT16] = mal_ta_decode_f16,
    [MAL_TA_FLOAT32] = mal_ta_decode_f32,
    [MAL_TA_FLOAT64] = mal_ta_decode_f64,
};

static inline u32 mal_ta_truncate_number(f64 number) {
    if (number >= -0x1p63 && number < 0x1p63) {
        return (u32) (i64) number;
    }
    return mal_ops_number_to_uint32(number);
}

#define MAL_TA_ENCODE(name, width, encode) \
    static void mal_ta_encode_##name(byte *restrict dst, const f64 *restrict src, u32 count) { \
        for (u32 i = 0; i < count; i++) { \
            f64 number = src[i]; \
            mal_scalar_store_native_u##width(dst + (usize) i * sizeof(u##width), (u##width) (encode)); \
        } \
    }
MAL_TA_ENCODE(u8, 8, mal_ta_truncate_number(number))
MAL_TA_ENCODE(u16, 16, mal_ta_truncate_number(number))
MAL_TA_ENCODE(u32, 32, mal_ta_truncate_number(number))
// Every integer source kind fits exactly in both f64 and i64.
MAL_TA_ENCODE(integer_u8, 8, (i64) number)
MAL_TA_ENCODE(integer_u16, 16, (i64) number)
MAL_TA_ENCODE(integer_u32, 32, (i64) number)
MAL_TA_ENCODE(clamped, 8, mal_typed_array_to_uint8_clamp(number))
MAL_TA_ENCODE(f16, 16, mal_float16_f64_to_bits(number))
MAL_TA_ENCODE(f32, 32, mal_scalar_f32_to_bits((f32) number))
#undef MAL_TA_ENCODE

static void mal_ta_encode_f64(byte *restrict dst, const f64 *restrict src, u32 count) {
    memcpy(dst, src, (usize) count * sizeof(*src));
}

static const MalTaEncodeBlock mal_ta_encode_blocks[][2] = {
    [MAL_TA_INT8] = {mal_ta_encode_u8, mal_ta_encode_integer_u8},
    [MAL_TA_UINT8] = {mal_ta_encode_u8, mal_ta_encode_integer_u8},
    [MAL_TA_UINT8_CLAMPED] = {mal_ta_encode_clamped, mal_ta_encode_clamped},
    [MAL_TA_INT16] = {mal_ta_encode_u16, mal_ta_encode_integer_u16},
    [MAL_TA_UINT16] = {mal_ta_encode_u16, mal_ta_encode_integer_u16},
    [MAL_TA_INT32] = {mal_ta_encode_u32, mal_ta_encode_integer_u32},
    [MAL_TA_UINT32] = {mal_ta_encode_u32, mal_ta_encode_integer_u32},
    [MAL_TA_FLOAT16] = {mal_ta_encode_f16, mal_ta_encode_f16},
    [MAL_TA_FLOAT32] = {mal_ta_encode_f32, mal_ta_encode_f32},
    [MAL_TA_FLOAT64] = {mal_ta_encode_f64, mal_ta_encode_f64},
};

// Chunking gives each kind a specialized loop without generating a loop for each pair.
static void mal_ta_convert_private(
    byte *dst, MalTypedArrayKind dst_kind, u32 dst_width,
    const byte *src, MalTypedArrayKind src_kind, u32 src_width, u32 count
) {
    if ((src_kind == MAL_TA_UINT8 || src_kind == MAL_TA_UINT8_CLAMPED) &&
        (dst_kind == MAL_TA_INT16 || dst_kind == MAL_TA_UINT16)) {
        for (u32 i = 0; i < count; i++) {
            mal_scalar_store_native_u16(dst + (usize) i * sizeof(u16),
                mal_scalar_load_native_u8(src + i));
        }
        return;
    }
    f64 block[128];
    // MalTypedArrayKind lists every integer kind before the float kinds.
    bool integer_source = src_kind <= MAL_TA_UINT32;
    MalTaDecodeBlock decode = mal_ta_decode_blocks[src_kind];
    MalTaEncodeBlock encode = mal_ta_encode_blocks[dst_kind][integer_source];
    while (count != 0) {
        u32 length = count < sizeof(block) / sizeof(*block) ? count : sizeof(block) / sizeof(*block);
        decode(block, src, length);
        encode(dst, block, length);
        src += (usize) length * src_width;
        dst += (usize) length * dst_width;
        count -= length;
    }
}

void mal_typed_array_span_copy(
    const MalTypedArraySpan *dst_span, u32 dst_start, const MalTypedArraySpan *src_span,
    u32 src_start, u32 count, bool distinct_buffers
) {
    byte *dst = dst_span->data + (usize) dst_start * dst_span->element_size;
    const byte *src = src_span->data + (usize) src_start * src_span->element_size;
    usize src_size = (usize) count * src_span->element_size;
    bool same_kind = dst_span->kind == src_span->kind;
    bool bigint = mal_typed_array_is_bigint(src_span->kind);
    if (same_kind && distinct_buffers) {
        mal_typed_array_copy_bytes(dst, dst_span->shared, src, src_span->shared, src_size);
        return;
    }
    if (!same_kind && !dst_span->shared && !src_span->shared &&
        (distinct_buffers || dst >= src + src_size ||
            src >= dst + (usize) count * dst_span->element_size)) {
        if (bigint) {
            memmove(dst, src, src_size);
        } else {
            mal_ta_convert_private(dst, dst_span->kind, dst_span->element_size,
                src, src_span->kind, src_span->element_size, count);
        }
        return;
    }
    // Species results can observe earlier writes through an alias. Shared
    // cross-kind copies must also keep the per-element accessors.
    for (u32 i = 0; i < count; i++) {
        u64 bits = mal_typed_array_span_load_bits(src_span, src_start + i);
        if (!bigint) {
            bits = mal_ta_number_bits(dst_span->kind,
                mal_typed_array_number_from_bits(src_span->kind, bits));
        }
        mal_typed_array_span_store_bits(dst_span, dst_start + i, bits);
    }
}

byte *mal_typed_array_dynamic_element_base(const MalTypedArrayObject *array, u32 index) {
    u32 length;
    if (!mal_typed_array_object_extent(array, &length) || index >= length) return nullptr;
    return array->buffer->data + array->byte_offset;
}

MalValue mal_typed_array_object_get(MalVm *vm, MalTypedArrayObject *array, u32 index) {
    const byte *data = mal_typed_array_element_base(array, index);
    if (data == nullptr) return MAL_VALUE_UNDEFINED;
    bool shared = array->buffer->shared_memory != nullptr;
    if (!mal_typed_array_is_bigint(array->kind)) {
        return mal_vm_numeric_typed_array_load_at(data, index, array->kind, shared);
    }
    u64 bits = mal_typed_array_load_bits(data + (usize) index * 8, 8, shared);
    i128 integer = array->kind == MAL_TA_BIGINT64 ? (i128) mal_scalar_i64_from_bits(bits) : (i128) bits;
    return mal_value_from_bigint(mal_bigint_operations()->create(&vm->heap, integer));
}

bool mal_typed_array_coerce_element_bits(
    MalVm *vm, MalTypedArrayKind kind, MalValue value, u64 *out) {
    u64 bits = 0;
    if (mal_typed_array_is_bigint(kind)) {
        MalBigInt *big;
        if (!mal_bigint_operations()->coerce(vm, value, &big)) {
            return false;
        }
        bits = mal_bigint_low_u64(big);
    } else if (mal_value_is_int32(value) && kind <= MAL_TA_UINT32) {
        i32 integer = mal_value_to_i32(value);
        if (kind == MAL_TA_UINT8_CLAMPED) {
            bits = integer <= 0 ? 0 : integer >= 255 ? 255 : (u8) integer;
        } else {
            // Integer element stores retain only the low element-width bits.
            // The eventual scalar store performs the 8/16-bit narrowing.
            bits = (u32) integer;
        }
    } else {
        // ToNumber runs full ToPrimitive(number) for objects (valueOf/toString
        // or @@toPrimitive) and throws on BigInt/Symbol, exactly once, before
        // the bounds check — per IntegerIndexedElementSet.
        f64 number;
        if (mal_ops_is_number(value)) {
            number = mal_ops_number_as_f64(value);
        } else if (!mal_vm_to_number(vm, value, &number)) {
            return false;
        }
        switch (kind) {
            case MAL_TA_INT8:
            case MAL_TA_UINT8:
                bits = mal_ops_number_to_uint_width(number, 8);
                break;
            case MAL_TA_UINT8_CLAMPED:
                bits = mal_typed_array_to_uint8_clamp(number);
                break;
            case MAL_TA_INT16:
            case MAL_TA_UINT16:
                bits = mal_ops_number_to_uint_width(number, 16);
                break;
            case MAL_TA_INT32:
            case MAL_TA_UINT32:
                bits = mal_ops_number_to_uint32(number);
                break;
            case MAL_TA_FLOAT16:
                bits = mal_float16_f64_to_bits(number);
                break;
            case MAL_TA_FLOAT32: {
                f32 v = (f32) number;
                bits = mal_scalar_f32_to_bits(v);
                break;
            }
            case MAL_TA_FLOAT64:
                bits = mal_scalar_f64_to_bits(number);
                break;
            default:
                return false;
        }
    }

    *out = bits;
    return true;
}

usize mal_typed_array_object_store_number_prefix(
    MalVm *vm, MalTypedArrayObject *array, u32 start, const MalValue *values, usize count) {
    if (count == 0 ||
        mal_typed_array_is_bigint(array->kind) ||
        array->buffer->immutable ||
        array->buffer->shared ||
        array->buffer->resizable) {
        return 0;
    }
    MalTypedArraySpan span;
    if (!mal_typed_array_object_span(array, &span) || start > span.length ||
        count > span.length - start) {
        return 0;
    }
    span.data += (usize) start * mal_typed_array_element_size(array->kind);
    usize index = 0;
    if (array->kind == MAL_TA_INT32 || array->kind == MAL_TA_UINT32) {
        while (index < count && mal_value_is_int32(values[index])) {
            mal_scalar_store_native_u32(
                span.data + index * sizeof(u32),
                (u32) mal_value_to_i32(values[index]));
            index++;
        }
    } else if (array->kind == MAL_TA_INT8 || array->kind == MAL_TA_UINT8) {
        while (index < count && mal_value_is_int32(values[index])) {
            mal_scalar_store_native_u8(
                span.data + index,
                (u8) mal_value_to_i32(values[index]));
            index++;
        }
    }
    while (index < count && mal_ops_is_number(values[index])) {
        u64 bits;
        if (!mal_typed_array_coerce_element_bits(vm, array->kind, values[index], &bits)) {
            break;
        }
        mal_typed_array_span_store_bits(&span, (u32) index, bits);
        index++;
    }
    return index;
}

void mal_typed_array_object_set(MalVm *vm, MalTypedArrayObject *array, u32 index, MalValue value) {
    if (array->buffer->immutable) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot write to an immutable buffer");
        return;
    }

    // Coercion runs (and may throw) before the bounds check, as specced.
    u64 bits;
    if (!mal_typed_array_coerce_element_bits(vm, array->kind, value, &bits)) {
        return;
    }

    byte *data = mal_typed_array_element_base(array, index);
    if (data == nullptr) return;
    u32 width = mal_typed_array_element_size(array->kind);
    mal_typed_array_store_bits(
        data + (usize) index * width, width, array->buffer->shared_memory != nullptr, bits);
}
