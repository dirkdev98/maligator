#pragma once

#include <math.h>
#include <stdlib.h>

#include "defaults.h"
#include "heap_bigint.h"
#include "heap_string.h"
#include "perf_stats.h"
#include "value.h"

/** Equality domain for a stored key. */
typedef enum MalKeyKind {
    MAL_KEY_INDEX,
    MAL_KEY_STRING,
    MAL_KEY_SYMBOL,
    MAL_KEY_NUMBER,
    MAL_KEY_OBJECT,
    MAL_KEY_STATIC,
} MalKeyKind;

// Property storage preserves the explicit INDEX, STRING, or SYMBOL family.
typedef struct MalKey {
    MalKeyKind kind;
    MalValue value;
} MalKey;

static inline MalKeyKind mal_key_kind_of(MalValue value) {
    if (mal_value_is_string(value)) {
        return MAL_KEY_STRING;
    }
    if (mal_value_is_symbol(value)) {
        return MAL_KEY_SYMBOL;
    }
    if (mal_value_is_object(value)) {
        return MAL_KEY_OBJECT;
    }
    if (mal_value_is_int32(value)) {
        return MAL_KEY_INDEX;
    }
    if (mal_value_is_f64(value)) {
        f64 number = mal_value_to_f64(value);
        if (number >= 0 && number < (f64) UINT32_MAX && (f64) (u32) number == number) {
            return MAL_KEY_INDEX;
        }
    }
    if (mal_value_is_nil(value) || mal_value_is_boolean(value)) {
        return MAL_KEY_STATIC;
    }
    return MAL_KEY_NUMBER;
}

// Canonical bits implement SameValueZero while keeping Number and BigInt distinct.
static inline MalValue mal_collection_canonical_value(MalValue value) {
    if (mal_value_is_int32(value)) return mal_value_from_f64((f64) mal_value_to_i32(value));
    if (value == MAL_VALUE_NEGATIVE_ZERO) return mal_value_from_f64(0.0);
    return value;
}

/*
 * The value a Set member or Map key hands back to JavaScript. Canonical integral Numbers
 * are doubles only so equal members share bits; returning them as int32 keeps the int32
 * fast paths of arithmetic, comparison and string concatenation open for iterated keys.
 */
static inline MalValue mal_collection_member_value(MalValue canonical) {
    if (!mal_value_is_f64(canonical)) return canonical;
    f64 number = mal_value_to_f64(canonical);
    return number >= INT32_MIN && number <= INT32_MAX && (f64) (i32) number == number
        ? mal_value_from_i32((i32) number) : canonical;
}

static inline MalKey mal_key_from_value(MalValue value) {
    return (MalKey) {.kind = mal_key_kind_of(value), .value = value};
}

/**
 * Construct an integer property key in ECMAScript's 0..2^32-2 array-index
 * domain. Values above INT32_MAX use the existing exact f64 Number encoding.
 */
static inline MalKey mal_key_index_signed(i64 index) {
    if (index < 0 || (u64) index >= UINT32_MAX) {
        abort();
    }
    return (MalKey) {
        .kind = MAL_KEY_INDEX,
        .value = mal_value_from_u32((u32) index),
    };
}

static inline MalKey mal_key_index_unsigned(u64 index) {
    if (index >= UINT32_MAX) {
        abort();
    }
    return (MalKey) {
        .kind = MAL_KEY_INDEX,
        .value = mal_value_from_u32((u32) index),
    };
}

// Select before conversion so unsigned callers cannot wrap through i32.
#define mal_key_index(index) _Generic((index), \
    u32: mal_key_index_unsigned, \
    u64: mal_key_index_unsigned, \
    default: mal_key_index_signed \
)(index)

static inline u32 mal_key_index_value(MalKey key) {
    if (key.kind != MAL_KEY_INDEX) {
        abort();
    }
    return mal_value_is_int32(key.value)
        ? (u32) mal_value_to_i32(key.value)
        : (u32) mal_value_to_f64(key.value);
}

/**
 * String keys compare by code units and BigInt keys by numeric value; all
 * other key values compare by their canonicalized bits.
 */
static inline bool mal_key_value_equals(MalValue left, MalValue right) {
    MAL_PERF_COUNT(key_equals_calls);
    if (left == right) {
        return true;
    }
    if (mal_value_is_string(left) && mal_value_is_string(right)) {
        MAL_PERF_COUNT(key_string_fallbacks);
        return mal_string_equals(mal_value_to_string(left), mal_value_to_string(right));
    }
    if (mal_value_is_bigint(left) && mal_value_is_bigint(right)) {
        return mal_bigint_compare(mal_value_to_bigint(left), mal_value_to_bigint(right)) == 0;
    }
    MAL_PERF_COUNT(key_non_string_misses);
    return false;
}

// Inline Map and Set entries store canonical keys, with EMPTY marking a deletion.
static inline u32 mal_collection_small_find_bits(const MalValue *keys, u32 count, MalValue key) {
    for (u32 i = 0; i < count; i++) {
        if (keys[i] == key) return i;
    }
    return count;
}

u32 mal_collection_small_find_content(const MalValue *keys, u32 count, MalValue key);

// Only strings and BigInts can match a key with different canonical bits.
static inline u32 mal_collection_small_find(const MalValue *keys, u32 count, MalValue key) {
    if (mal_value_is_string(key) || mal_value_is_bigint(key)) {
        return mal_collection_small_find_content(keys, count, key);
    }
    return mal_collection_small_find_bits(keys, count, key);
}

// Every lookup waits on this: one folded 64x64->128 multiply reaches both the group bits
// (low) and the tag bits (high) in half the latency of a two-round finalizer.
#define MAL_KEY_HASH_MIX_MULTIPLIER UINT64_C(0xa0761d6478bd642f)

static inline u64 mal_key_hash_mix(u64 value) {
    u128 product = (u128) value * MAL_KEY_HASH_MIX_MULTIPLIER;
    return (u64) product ^ (u64) (product >> 64);
}

static inline u64 mal_key_hash_value(MalValue value) {
    if (mal_value_is_string(value)) {
        return mal_key_hash_mix(mal_string_hash(mal_value_to_string(value)));
    }
    if (mal_value_is_bigint(value)) {
        return mal_key_hash_mix(mal_bigint_hash(mal_value_to_bigint(value)));
    }

    return mal_key_hash_mix(value);
}
