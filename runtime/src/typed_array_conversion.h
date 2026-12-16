#pragma once

#include "float16.h"
#include "typed_array_object.h"

static inline f64 mal_typed_array_number_from_bits(MalTypedArrayKind kind, u64 bits) {
    switch (kind) {
        case MAL_TA_INT8:
            return mal_scalar_i8_from_bits((u8) bits);
        case MAL_TA_UINT8:
        case MAL_TA_UINT8_CLAMPED:
            return (u8) bits;
        case MAL_TA_INT16:
            return mal_scalar_i16_from_bits((u16) bits);
        case MAL_TA_UINT16:
            return (u16) bits;
        case MAL_TA_INT32:
            return mal_scalar_i32_from_bits((u32) bits);
        case MAL_TA_UINT32:
            return (u32) bits;
        case MAL_TA_FLOAT32:
            return (f64) mal_scalar_f32_from_bits((u32) bits);
        case MAL_TA_FLOAT16:
            return mal_float16_bits_to_f64((u16) bits);
        case MAL_TA_FLOAT64:
            return mal_scalar_f64_from_bits(bits);
        default:
            return 0;
    }
}

/**
 * Copy a nonempty range between validated spans of the same content type.
 * Callers implement any required snapshot before copying. Aliased spans
 * otherwise read and write in forward element order.
 */
void mal_typed_array_span_copy(
    const MalTypedArraySpan *dst, u32 dst_start, const MalTypedArraySpan *src,
    u32 src_start, u32 count, bool distinct_buffers);
