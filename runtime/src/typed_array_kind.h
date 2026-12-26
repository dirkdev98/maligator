#pragma once

#include "defaults.h"

/**
 * The element type of a typed array view. Ordering is reused as the index into
 * the per-kind metadata tables and is serialized by structured clone.
 */
typedef enum MalTypedArrayKind {
    MAL_TA_INT8,
    MAL_TA_UINT8,
    MAL_TA_UINT8_CLAMPED,
    MAL_TA_INT16,
    MAL_TA_UINT16,
    MAL_TA_INT32,
    MAL_TA_UINT32,
    MAL_TA_FLOAT32,
    MAL_TA_FLOAT64,
    MAL_TA_BIGINT64,
    MAL_TA_BIGUINT64,
    MAL_TA_FLOAT16,
    MAL_TA_KIND_COUNT,
} MalTypedArrayKind;

/** Outside the enum, so that a `switch` over the kinds stays complete. */
#define MAL_TA_KIND_NONE 255

static inline u32 mal_typed_array_element_size(MalTypedArrayKind kind) {
    static const u8 sizes[MAL_TA_KIND_COUNT] = {
        [MAL_TA_INT8] = 1,
        [MAL_TA_UINT8] = 1,
        [MAL_TA_UINT8_CLAMPED] = 1,
        [MAL_TA_INT16] = 2,
        [MAL_TA_UINT16] = 2,
        [MAL_TA_INT32] = 4,
        [MAL_TA_UINT32] = 4,
        [MAL_TA_FLOAT32] = 4,
        [MAL_TA_FLOAT64] = 8,
        [MAL_TA_BIGINT64] = 8,
        [MAL_TA_BIGUINT64] = 8,
        [MAL_TA_FLOAT16] = 2,
    };
    return sizes[kind];
}

static inline bool mal_typed_array_is_bigint(MalTypedArrayKind kind) {
    return kind == MAL_TA_BIGINT64 || kind == MAL_TA_BIGUINT64;
}

static inline bool mal_typed_array_is_float(MalTypedArrayKind kind) {
    return kind == MAL_TA_FLOAT16 || kind == MAL_TA_FLOAT32 || kind == MAL_TA_FLOAT64;
}
