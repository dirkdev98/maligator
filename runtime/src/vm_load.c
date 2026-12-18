#include "vm_loaded_image.h"

#include <stdlib.h>
#include <string.h>
#include "builtin_math.h"
#include "builtin_members.h"
#include "endian.h"
#include "heap_bigint.h"
#include "heap_string.h"

/*
 * Inverse of src/compiler/target/emit-program-image.ts plus
 * src/compiler/target/program-image-codec.ts: decode the flat wire buffer into the
 * runtime structs. The per-opcode operand layout, the opcode tag
 * ordering (WireOp below), and the operator/intrinsic tables mirror the compiler
 * contracts. WIRE_VERSION guards incompatible layout and execution changes.
 */

#define WIRE_MAGIC 0x574c414du // "MALW" little-endian
#define WIRE_VERSION 127u
#define WIRE_FLAG_HAS_DEBUG 1u
#define WIRE_FLAG_MODULE_ENTRY 2u

static const MalBuiltinMemberList *const wire_builtin_members[MAL_BUILTIN_MEMBER_GROUP_COUNT] = {
#define MAL_BUILTIN_MEMBER_GROUP(group, family) \
    [MAL_BUILTIN_MEMBER_##group] = &mal_builtin_member_list_##group,
#include "builtin_member_groups.h"
#undef MAL_BUILTIN_MEMBER_GROUP
};

typedef enum WireOp {
#define BYTECODE_OPERATION(name) WIRE_##name,
#include "generated/bytecode_operations.inc"
#undef BYTECODE_OPERATION
    WIRE_OP_COUNT,
} WireOp;

/* Wire tag -> MalBinaryOp. MUST match WIRE_BINOPS in program-image-codec.ts. */
static const MalBinaryOp wire_binops[] = {
    MAL_BIN_ADD, MAL_BIN_SUB, MAL_BIN_MUL, MAL_BIN_DIV, MAL_BIN_REM, MAL_BIN_POW,
    MAL_BIN_BIT_AND, MAL_BIN_BIT_OR, MAL_BIN_BIT_XOR, MAL_BIN_SHL, MAL_BIN_SHR,
    MAL_BIN_USHR, MAL_BIN_LT, MAL_BIN_LTE, MAL_BIN_GT, MAL_BIN_GTE, MAL_BIN_EQ,
    MAL_BIN_NEQ, MAL_BIN_STRICT_EQ, MAL_BIN_STRICT_NEQ, MAL_BIN_IN, MAL_BIN_INSTANCEOF,
};

/* Wire tag -> MalUnaryOp. MUST match WIRE_UNOPS in program-image-codec.ts. */
static const MalUnaryOp wire_unops[] = {
    MAL_UNARY_NOT, MAL_UNARY_NEGATE, MAL_UNARY_PLUS, MAL_UNARY_BIT_NOT, MAL_UNARY_TYPEOF,
    MAL_UNARY_TO_NUMERIC, MAL_UNARY_INCREMENT, MAL_UNARY_DECREMENT, MAL_UNARY_TO_STRING,
    MAL_UNARY_STRING_LENGTH,
};

/* Wire tags mirror VM_MATH_*_NUMBER_OPERATIONS in program-image.ts. */
static const MalMathUnaryOp wire_math_unary_number_ops[] = {
    MAL_MATH_UNARY_ABS,
    MAL_MATH_UNARY_FLOOR,
    MAL_MATH_UNARY_CEIL,
    MAL_MATH_UNARY_TRUNC,
    MAL_MATH_UNARY_SQRT,
    MAL_MATH_UNARY_CBRT,
    MAL_MATH_UNARY_SIGN,
    MAL_MATH_UNARY_LOG,
    MAL_MATH_UNARY_LOG2,
    MAL_MATH_UNARY_LOG10,
    MAL_MATH_UNARY_EXP,
    MAL_MATH_UNARY_SIN,
    MAL_MATH_UNARY_COS,
    MAL_MATH_UNARY_TAN,
    MAL_MATH_UNARY_ASIN,
    MAL_MATH_UNARY_ACOS,
    MAL_MATH_UNARY_ATAN,
    MAL_MATH_UNARY_SINH,
    MAL_MATH_UNARY_COSH,
    MAL_MATH_UNARY_TANH,
    MAL_MATH_UNARY_ASINH,
    MAL_MATH_UNARY_ACOSH,
    MAL_MATH_UNARY_ATANH,
    MAL_MATH_UNARY_LOG1P,
    MAL_MATH_UNARY_EXPM1,
    MAL_MATH_UNARY_FROUND,
    MAL_MATH_UNARY_ROUND,
};

static const MalMathBinaryOp wire_math_binary_number_ops[] = {
    MAL_MATH_BINARY_MIN,
    MAL_MATH_BINARY_MAX,
};

static const MalGuardedBuiltinCallOp wire_guarded_builtin_call_ops[] = {
    MAL_GUARDED_BUILTIN_MAP_GET,
    MAL_GUARDED_BUILTIN_MAP_SET,
    MAL_GUARDED_BUILTIN_MAP_HAS,
    MAL_GUARDED_BUILTIN_MAP_DELETE,
    MAL_GUARDED_BUILTIN_SET_ADD,
    MAL_GUARDED_BUILTIN_SET_HAS,
    MAL_GUARDED_BUILTIN_SET_DELETE,
    MAL_GUARDED_BUILTIN_ARRAY_PUSH,
    MAL_GUARDED_BUILTIN_ARRAY_AT,
    MAL_GUARDED_BUILTIN_NUMBER_TO_STRING,
    MAL_GUARDED_BUILTIN_NUMBER_TO_FIXED,
    MAL_GUARDED_BUILTIN_NUMBER_TO_EXPONENTIAL,
    MAL_GUARDED_BUILTIN_NUMBER_TO_PRECISION,
    MAL_GUARDED_BUILTIN_NUMBER_IS_NAN,
    MAL_GUARDED_BUILTIN_NUMBER_IS_FINITE,
    MAL_GUARDED_BUILTIN_NUMBER_IS_INTEGER,
    MAL_GUARDED_BUILTIN_NUMBER_IS_SAFE_INTEGER,
    MAL_GUARDED_BUILTIN_BOOLEAN_CALL,
    MAL_GUARDED_BUILTIN_BOOLEAN_VALUE_OF,
    MAL_GUARDED_BUILTIN_BOOLEAN_TO_STRING,
    MAL_GUARDED_BUILTIN_ARRAY_POP,
    MAL_GUARDED_BUILTIN_ARRAY_SHIFT,
    MAL_GUARDED_BUILTIN_ARRAY_UNSHIFT,
    MAL_GUARDED_BUILTIN_WEAK_MAP_GET,
    MAL_GUARDED_BUILTIN_WEAK_MAP_HAS,
    MAL_GUARDED_BUILTIN_WEAK_MAP_DELETE,
    MAL_GUARDED_BUILTIN_WEAK_SET_HAS,
    MAL_GUARDED_BUILTIN_WEAK_SET_DELETE,
    MAL_GUARDED_BUILTIN_WEAK_MAP_SET,
    MAL_GUARDED_BUILTIN_WEAK_SET_ADD,
};

static_assert(
    MAL_MATH_UNARY_ROUND == countof(wire_math_unary_number_ops),
    "guarded unary side tags must stay contiguous"
);
static_assert(
    MAL_MATH_BINARY_MAX == countof(wire_math_binary_number_ops),
    "guarded binary side tags must stay contiguous"
);
static_assert(
    MAL_GUARDED_BUILTIN_MAP_GET == 0 &&
        MAL_GUARDED_BUILTIN_WEAK_SET_ADD + 1 ==
            countof(wire_guarded_builtin_call_ops),
    "guarded builtin call side tags must stay contiguous"
);

static const MalDirectBuiltinOp wire_direct_builtin_ops[] = {
#define MAL_DIRECT_BUILTIN_OP(operation) operation,
#include "generated/primordial_registry.inc"
};

/* Wire tag -> MalTypeofResult. MUST match WIRE_TYPEOF_RESULTS in program-image-codec.ts. */
static const MalTypeofResult wire_typeof_results[] = {
    MAL_TYPEOF_UNDEFINED,
    MAL_TYPEOF_OBJECT,
    MAL_TYPEOF_BOOLEAN,
    MAL_TYPEOF_NUMBER,
    MAL_TYPEOF_STRING,
    MAL_TYPEOF_SYMBOL,
    MAL_TYPEOF_BIGINT,
    MAL_TYPEOF_FUNCTION,
};

/* Wire tag -> MAL_INTRINSIC_*. MUST match WIRE_INTRINSICS in program-image-codec.ts. */
static const i32 wire_intrinsics[] = {
    MAL_INTRINSIC_OBJECT_CONSTRUCTOR,
    MAL_INTRINSIC_ARRAY_CONSTRUCTOR,
    MAL_INTRINSIC_FUNCTION_CONSTRUCTOR,
    MAL_INTRINSIC_ERROR_CONSTRUCTOR,
    MAL_INTRINSIC_TYPE_ERROR_CONSTRUCTOR,
    MAL_INTRINSIC_RANGE_ERROR_CONSTRUCTOR,
    MAL_INTRINSIC_REFERENCE_ERROR_CONSTRUCTOR,
    MAL_INTRINSIC_SYNTAX_ERROR_CONSTRUCTOR,
    MAL_INTRINSIC_URI_ERROR_CONSTRUCTOR,
    MAL_INTRINSIC_EVAL_ERROR_CONSTRUCTOR,
    MAL_INTRINSIC_AGGREGATE_ERROR_CONSTRUCTOR,
    MAL_INTRINSIC_DISPOSABLE_STACK_CONSTRUCTOR,
    MAL_INTRINSIC_ASYNC_DISPOSABLE_STACK_CONSTRUCTOR,
    MAL_INTRINSIC_SUPPRESSED_ERROR_CONSTRUCTOR,
    MAL_INTRINSIC_STRING_CONSTRUCTOR,
    MAL_INTRINSIC_NUMBER_CONSTRUCTOR,
    MAL_INTRINSIC_BOOLEAN_CONSTRUCTOR,
    MAL_INTRINSIC_SYMBOL_CONSTRUCTOR,
    MAL_INTRINSIC_BIGINT_CONSTRUCTOR,
    MAL_INTRINSIC_ARRAY_BUFFER_CONSTRUCTOR,
    MAL_INTRINSIC_SHARED_ARRAY_BUFFER_CONSTRUCTOR,
    MAL_INTRINSIC_TYPED_ARRAY_INT8_CONSTRUCTOR,
    MAL_INTRINSIC_TYPED_ARRAY_UINT8_CONSTRUCTOR,
    MAL_INTRINSIC_TYPED_ARRAY_UINT8_CLAMPED_CONSTRUCTOR,
    MAL_INTRINSIC_TYPED_ARRAY_INT16_CONSTRUCTOR,
    MAL_INTRINSIC_TYPED_ARRAY_UINT16_CONSTRUCTOR,
    MAL_INTRINSIC_TYPED_ARRAY_INT32_CONSTRUCTOR,
    MAL_INTRINSIC_TYPED_ARRAY_UINT32_CONSTRUCTOR,
    MAL_INTRINSIC_TYPED_ARRAY_FLOAT32_CONSTRUCTOR,
    MAL_INTRINSIC_TYPED_ARRAY_FLOAT64_CONSTRUCTOR,
    MAL_INTRINSIC_TYPED_ARRAY_BIGINT64_CONSTRUCTOR,
    MAL_INTRINSIC_TYPED_ARRAY_BIGUINT64_CONSTRUCTOR,
    MAL_INTRINSIC_DATA_VIEW_CONSTRUCTOR,
    MAL_INTRINSIC_MAP_CONSTRUCTOR,
    MAL_INTRINSIC_SET_CONSTRUCTOR,
    MAL_INTRINSIC_WEAK_MAP_CONSTRUCTOR,
    MAL_INTRINSIC_WEAK_SET_CONSTRUCTOR,
    MAL_INTRINSIC_WEAK_REF_CONSTRUCTOR,
    MAL_INTRINSIC_FINALIZATION_REGISTRY_CONSTRUCTOR,
    MAL_INTRINSIC_PROMISE_CONSTRUCTOR,
    MAL_INTRINSIC_DATE_CONSTRUCTOR,
    MAL_INTRINSIC_REGEXP_CONSTRUCTOR,
    MAL_INTRINSIC_INTL,
    MAL_INTRINSIC_ITERATOR_CONSTRUCTOR,
    MAL_INTRINSIC_ASYNC_ITERATOR_CONSTRUCTOR,
    MAL_INTRINSIC_PARSE_INT,
    MAL_INTRINSIC_PARSE_FLOAT,
    MAL_INTRINSIC_IS_NAN,
    MAL_INTRINSIC_IS_FINITE,
    MAL_INTRINSIC_DECODE_URI,
    MAL_INTRINSIC_DECODE_URI_COMPONENT,
    MAL_INTRINSIC_ENCODE_URI,
    MAL_INTRINSIC_ENCODE_URI_COMPONENT,
    MAL_INTRINSIC_MATH,
    MAL_INTRINSIC_JSON,
    MAL_INTRINSIC_REFLECT,
    MAL_INTRINSIC_PROXY_CONSTRUCTOR,
    MAL_INTRINSIC_CONSOLE,
    MAL_INTRINSIC_GLOBAL_THIS,
    MAL_INTRINSIC_NAN_VALUE,
    MAL_INTRINSIC_INFINITY_VALUE,
    MAL_INTRINSIC_CJS_REQUIRE,
    MAL_INTRINSIC_ARRAY_ITERATION_ELIGIBLE,
    MAL_INTRINSIC_ARRAY_FLAT_MAP_APPEND,
    /* Appended last; mirrors the trailing "eval" / "__directEval" in WIRE_INTRINSICS. */
    MAL_INTRINSIC_EVAL,
    MAL_INTRINSIC_DIRECT_EVAL,
    MAL_INTRINSIC_ATOMICS,
    MAL_INTRINSIC_DYNAMIC_IMPORT,
    MAL_INTRINSIC_NEW_DISPOSE_CAPABILITY,
    MAL_INTRINSIC_ADD_DISPOSABLE_RESOURCE,
    MAL_INTRINSIC_DISPOSE_RESOURCES,
    MAL_INTRINSIC_CONFIGURE_DEFERRED_NAMESPACE,
    MAL_INTRINSIC_EVALUATE_MODULE_SYNC,
    MAL_INTRINSIC_ATTACH_REQUIRE_TABLE,
    MAL_INTRINSIC_CREATE_IMPORT_META_RESOLVE,
    MAL_INTRINSIC_FUNCTION_PROTOTYPE_CALL,
    MAL_INTRINSIC_FUNCTION_PROTOTYPE_APPLY,
    MAL_INTRINSIC_FUNCTION_PROTOTYPE_BIND,
    MAL_INTRINSIC_GENERATOR_PROTOTYPE_NEXT,
    MAL_INTRINSIC_ARRAY_PROTOTYPE_VALUES,
    MAL_INTRINSIC_ARRAY_ITERATOR_PROTOTYPE_NEXT,
    MAL_INTRINSIC_TYPED_ARRAY_FLOAT16_CONSTRUCTOR,
    MAL_INTRINSIC_ARRAY_SPREAD_COUNT,
    MAL_INTRINSIC_ARRAY_KEYS_SPREAD_COUNT,
    MAL_INTRINSIC_ITERATOR_REST_COUNT,
    MAL_INTRINSIC_ARRAY_SLICE_LAST_ELEMENT,
    MAL_INTRINSIC_COLLECTION_CONSTRUCTOR_SIZE,
    MAL_INTRINSIC_PROMISE_ALL_FIXED,
    MAL_INTRINSIC_UINT8_ARRAY_CONSTRUCTOR_BYTE_LENGTH,
    MAL_INTRINSIC_DATA_VIEW_CONSTRUCTOR_READ,
    MAL_INTRINSIC_TYPED_ARRAY_SUBARRAY_LENGTH,
    MAL_INTRINSIC_TYPED_ARRAY_SUBARRAY_BYTE_LENGTH,
    MAL_INTRINSIC_TRY_TYPED_ARRAY_SUBARRAY_EXTENTS,
};

// ---- owned arena (chained calloc'd blocks; pointers stay stable, one free) ----

#define MAL_LOAD_ARENA_BLOCK ((usize) 64 * 1024)

static usize align_up(usize value, usize align) {
    return (value + (align - 1)) & ~(align - 1);
}

static void *arena_raw(MalLoadedRuntimeImage *L, usize bytes, usize align) {
    if (bytes > SIZE_MAX - align - sizeof(MalLoadArenaBlock)) {
        return nullptr;
    }
    MalLoadArenaBlock *block = L->arena;
    usize offset = 0;
    if (block != nullptr) {
        if (block->used > SIZE_MAX - (align - 1)) {
            return nullptr;
        }
        offset = align_up(block->used, align);
    }
    if (block == nullptr || offset > block->size || bytes > block->size - offset) {
        usize capacity = MAL_LOAD_ARENA_BLOCK;
        if (bytes + align > capacity) {
            capacity = bytes + align;
        }
        MalLoadArenaBlock *fresh = calloc(1, sizeof(MalLoadArenaBlock) + capacity);
        if (fresh == nullptr) {
            return nullptr;
        }
        fresh->size = capacity;
        fresh->next = L->arena;
        L->arena = fresh;
        block = fresh;
        offset = 0;
    }
    void *p = block->data + offset;
    block->used = offset + bytes;
    return p;
}

// ---- sequential little-endian reader (bounds-checked; sticky failure) ----

typedef struct Rd {
    const u8 *buf;
    usize len;
    usize pos;
    bool ok;
} Rd;

static u8 rd_u8(Rd *r) {
    if (!r->ok || r->pos + 1 > r->len) {
        r->ok = false;
        return 0;
    }
    return r->buf[r->pos++];
}

static u16 rd_u16(Rd *r) {
    if (!r->ok || r->pos + 2 > r->len) {
        r->ok = false;
        return 0;
    }
    u16 v = mal_load_u16_le(r->buf + r->pos);
    r->pos += 2;
    return v;
}

static u32 rd_fixed_u32(Rd *r) {
    if (!r->ok || r->pos + 4 > r->len) {
        r->ok = false;
        return 0;
    }
    u32 v = mal_load_u32_le(r->buf + r->pos);
    r->pos += 4;
    return v;
}

static u32 rd_u32(Rd *r) {
    u32 value = 0;
    for (u32 shift = 0; shift <= 28; shift += 7) {
        u8 byte = rd_u8(r);
        if (!r->ok || (shift == 28 && (byte & 0xf0u) != 0)) {
            r->ok = false;
            return 0;
        }
        value |= (u32) (byte & 0x7fu) << shift;
        if ((byte & 0x80u) == 0) {
            if (shift > 0 && (byte & 0x7fu) == 0) {
                r->ok = false;
                return 0;
            }
            return value;
        }
    }
    r->ok = false;
    return 0;
}

static i32 rd_i32(Rd *r) {
    u32 value = rd_u32(r);
    return (i32) ((value >> 1) ^ (u32) -(i32) (value & 1u));
}

static u64 rd_u64(Rd *r) {
    if (!r->ok || r->pos + 8 > r->len) {
        r->ok = false;
        return 0;
    }
    u64 v = mal_load_u64_le(r->buf + r->pos);
    r->pos += 8;
    return v;
}

/* A count whose elements consume at least `min_each` bytes; rejects an absurd
 * value before it drives a loop or an allocation. */
static u32 rd_count(Rd *r, usize min_each) {
    u32 n = rd_u32(r);
    if (!r->ok) {
        return 0;
    }
    usize remaining = r->len - r->pos;
    if (min_each == 0) {
        min_each = 1;
    }
    if (n > (u32) INT32_MAX || (usize) n > remaining / min_each) {
        r->ok = false;
        return 0;
    }
    return n;
}

static void *arena(MalLoadedRuntimeImage *L, Rd *r, usize bytes, usize align) {
    if (!r->ok || bytes == 0) {
        return nullptr;
    }
    void *p = arena_raw(L, bytes, align);
    if (p == nullptr) {
        r->ok = false;
    }
    return p;
}

static void *arena_array(
    MalLoadedRuntimeImage *L, Rd *r, usize count, usize item_size, usize align
) {
    if (item_size != 0 && count > SIZE_MAX / item_size) {
        r->ok = false;
        return nullptr;
    }
    return arena(L, r, count * item_size, align);
}

static const i32 *rd_i32_array(MalLoadedRuntimeImage *L, Rd *r, i32 *count_out) {
    u32 n = rd_count(r, 1);
    *count_out = (i32) n;
    if (!r->ok || n == 0) {
        return nullptr;
    }
    i32 *arr = arena_array(L, r, n, sizeof(i32), alignof(i32));
    if (!r->ok) {
        return nullptr;
    }
    for (u32 i = 0; i < n; i++) {
        arr[i] = rd_i32(r);
    }
    return arr;
}

typedef struct I32Builder {
    i32 *data;
    usize count;
    usize capacity;
} I32Builder;

static bool i32_builder_reserve(I32Builder *builder, Rd *r, usize additional) {
    usize limit = (usize) INT32_MAX;
    if (SIZE_MAX / sizeof(i32) < limit) {
        limit = SIZE_MAX / sizeof(i32);
    }
    if (!r->ok || additional > limit - builder->count) {
        r->ok = false;
        return false;
    }
    usize needed = builder->count + additional;
    if (needed <= builder->capacity) {
        return true;
    }
    usize capacity = builder->capacity > 0 ? builder->capacity : 16;
    while (capacity < needed) {
        usize doubled = capacity * 2;
        capacity = doubled > limit ? limit : doubled;
    }
    i32 *data = realloc(builder->data, capacity * sizeof(i32));
    if (data == nullptr) {
        r->ok = false;
        return false;
    }
    builder->data = data;
    builder->capacity = capacity;
    return true;
}

static i32 rd_side_single(Rd *r, I32Builder *builder, i32 expected_count) {
    i32 offset = (i32) builder->count;
    u32 count = rd_count(r, 1);
    if (!r->ok || expected_count < 0 || count != (u32) expected_count ||
        !i32_builder_reserve(builder, r, (usize) count + 1)) {
        r->ok = false;
        return 0;
    }
    builder->data[builder->count++] = (i32) count;
    for (u32 i = 0; i < count; i++) {
        builder->data[builder->count++] = rd_i32(r);
    }
    return offset;
}

static i32 rd_side_constructor_layout(Rd *r, I32Builder *builder) {
    i32 offset = (i32) builder->count;
    i32 method_string_index = rd_i32(r);
    i32 method_function_index = rd_i32(r);
    u32 count = rd_count(r, 1);
    if (!r->ok || count > MAL_SHAPE_MAX_INLINE_SLOTS ||
        !i32_builder_reserve(builder, r, (usize) count + 4)) {
        r->ok = false;
        return 0;
    }
    builder->data[builder->count++] = (i32) count;
    builder->data[builder->count++] = -1;
    builder->data[builder->count++] = method_string_index;
    builder->data[builder->count++] = method_function_index;
    for (u32 index = 0; index < count; index++) {
        builder->data[builder->count++] = rd_i32(r);
    }
    return offset;
}

static i32 rd_side_guarded_call(
    Rd *r, I32Builder *builder, i32 exact_function_index, bool allow_guarded
) {
    i32 offset = (i32) builder->count;
    u32 target_count = rd_count(r, 1);
    i32 targets[4];
    for (u32 i = 0; r->ok && i < target_count && i < countof(targets); i++) {
        targets[i] = rd_i32(r);
    }
    i32 expected_count = rd_i32(r);
    u32 count = rd_count(r, 1);
    if (!r->ok || target_count > 4 || (!allow_guarded && target_count != 0) ||
        (exact_function_index >= 0 && target_count != 0) ||
        expected_count < 0 || count != (u32) expected_count ||
        !i32_builder_reserve(builder, r, (usize) count + target_count + 3)) {
        r->ok = false;
        return 0;
    }
    builder->data[builder->count++] = (i32) count;
    builder->data[builder->count++] = exact_function_index;
    builder->data[builder->count++] = (i32) target_count;
    for (u32 i = 0; i < target_count; i++) {
        builder->data[builder->count++] = targets[i];
    }
    for (u32 i = 0; i < count; i++) {
        builder->data[builder->count++] = rd_i32(r);
    }
    return offset;
}

static i32 rd_side_pair(Rd *r, I32Builder *builder) {
    i32 offset = (i32) builder->count;
    u32 first_count = rd_count(r, 1);
    if (!r->ok || first_count > (u32) ((INT32_MAX - 1) / 2) ||
        !i32_builder_reserve(builder, r, (usize) first_count * 2 + 1)) {
        r->ok = false;
        return 0;
    }
    builder->data[builder->count++] = (i32) first_count;
    for (u32 i = 0; i < first_count; i++) {
        builder->data[builder->count++] = rd_i32(r);
    }
    u32 second_count = rd_count(r, 1);
    if (!r->ok || second_count != first_count) {
        r->ok = false;
        return 0;
    }
    for (u32 i = 0; i < second_count; i++) {
        builder->data[builder->count++] = rd_i32(r);
    }
    return offset;
}

static i32 rd_side_fixed(Rd *r, I32Builder *builder, usize count) {
    i32 offset = (i32) builder->count;
    if (!i32_builder_reserve(builder, r, count)) {
        return 0;
    }
    for (usize i = 0; i < count; i++) {
        builder->data[builder->count++] = rd_i32(r);
    }
    return offset;
}

static i32 rd_side_known_own_slots(Rd *r, I32Builder *builder) {
    i32 offset = (i32) builder->count;
    i32 string_index = rd_i32(r);
    u32 candidate_count = rd_count(r, 3);
    if (!r->ok || candidate_count < 1 || candidate_count > 4 ||
        !i32_builder_reserve(builder, r, 2 + (usize) candidate_count * 3)) {
        r->ok = false;
        return 0;
    }
    builder->data[builder->count++] = string_index;
    builder->data[builder->count++] = (i32) candidate_count;
    for (u32 index = 0; index < candidate_count; index++) {
        builder->data[builder->count++] = rd_i32(r);
        builder->data[builder->count++] = rd_i32(r);
        builder->data[builder->count++] = rd_i32(r);
    }
    return offset;
}

static i32 rd_side_shape_case_candidates(
    Rd *r, I32Builder *builder, i32 *candidate_count_out
) {
    i32 offset = (i32) builder->count;
    u32 count = rd_count(r, 2);
    if (!r->ok || count < 1 || count > 4 ||
        !i32_builder_reserve(builder, r, (usize) count * 2)) {
        r->ok = false;
        return 0;
    }
    *candidate_count_out = (i32) count;
    for (u32 index = 0; index < count; index++) {
        builder->data[builder->count++] = rd_i32(r);
        builder->data[builder->count++] = rd_i32(r);
    }
    return offset;
}

static i32 rd_side_shape_case_load(Rd *r, I32Builder *builder) {
    i32 offset = (i32) builder->count;
    i32 string_index = rd_i32(r);
    u32 slot_count = rd_count(r, 1);
    if (!r->ok || slot_count < 1 || slot_count > 4 ||
        !i32_builder_reserve(builder, r, 3 + (usize) slot_count)) {
        r->ok = false;
        return 0;
    }
    builder->data[builder->count++] = string_index;
    builder->data[builder->count++] = -1;
    builder->data[builder->count++] = (i32) slot_count;
    for (u32 index = 0; index < slot_count; index++) {
        builder->data[builder->count++] = rd_i32(r);
    }
    return offset;
}

// ---- instruction decode (mirrors writeInstruction in program-image-codec.ts) ----

static void rd_instruction_operands(Rd *r, MalInstruction *o, I32Builder *side_data) {
    u8 tag = rd_u8(r);
    if (!r->ok) {
        return;
    }
    switch ((WireOp) tag) {
        case WIRE_MOVE:
            o->opcode = MAL_OP_MOVE;
            o->as.move.dst = rd_i32(r);
            o->as.move.src = rd_i32(r);
            return;
        case WIRE_BASE_CONSTRUCT_RESULT:
            o->opcode = MAL_OP_BASE_CONSTRUCT_RESULT;
            o->as.base_construct_result.dst = rd_i32(r);
            o->as.base_construct_result.receiver = rd_i32(r);
            o->as.base_construct_result.value = rd_i32(r);
            return;
        case WIRE_RETURN:
            o->opcode = MAL_OP_RETURN;
            o->as.ret.value = rd_i32(r);
            return;
        case WIRE_THROW:
            o->opcode = MAL_OP_THROW;
            o->as.thrown.value = rd_i32(r);
            return;
        case WIRE_JUMP_IF:
            o->opcode = MAL_OP_JUMP_IF;
            o->as.jump_if.cond = rd_i32(r);
            o->as.jump_if.target_ip = rd_i32(r);
            return;
        case WIRE_JUMP:
            o->opcode = MAL_OP_JUMP;
            o->as.jump.target_ip = rd_i32(r);
            return;
        case WIRE_CREATE_NUMBER:
            o->opcode = MAL_OP_CREATE_NUMBER;
            o->as.create_number.dst = rd_i32(r);
            o->as.create_number.value = rd_i32(r);
            return;
        case WIRE_CREATE_F64:
            o->opcode = MAL_OP_CREATE_F64;
            o->as.create_f64.dst = rd_i32(r);
            {
                u64 bits = rd_u64(r);
                o->as.create_f64.bits_low = (u32) bits;
                o->as.create_f64.bits_high = (u32) (bits >> 32);
            }
            return;
        case WIRE_CREATE_BOOLEAN:
            o->opcode = MAL_OP_CREATE_BOOLEAN;
            o->as.create_boolean.dst = rd_i32(r);
            o->as.create_boolean.value = rd_u8(r);
            return;
        case WIRE_CREATE_STRING:
            o->opcode = MAL_OP_CREATE_STRING;
            o->as.create_string.dst = rd_i32(r);
            o->as.create_string.string_index = rd_i32(r);
            return;
        case WIRE_CREATE_BIGINT:
            o->opcode = MAL_OP_CREATE_BIGINT;
            o->as.create_bigint.dst = rd_i32(r);
            o->as.create_bigint.bigint_index = rd_i32(r);
            return;
        case WIRE_CREATE_OBJECT:
            o->opcode = MAL_OP_CREATE_OBJECT;
            o->as.create_object.dst = rd_i32(r);
            o->as.create_object.reserve_source = rd_i32(r);
            o->as.create_object.slot_reserve = rd_i32(r);
            if (o->as.create_object.reserve_source < -1 ||
                o->as.create_object.slot_reserve < 0 ||
                o->as.create_object.slot_reserve > MAL_SHAPE_MAX_INLINE_SLOTS)
                r->ok = false;
            return;
        case WIRE_CREATE_BASE_CONSTRUCT_RECEIVER:
            o->opcode = MAL_OP_CREATE_BASE_CONSTRUCT_RECEIVER;
            o->as.create_base_construct_receiver.dst = rd_i32(r);
            o->as.create_base_construct_receiver.new_target = rd_i32(r);
            o->as.create_base_construct_receiver.constructor_slot_reserve = rd_i32(r);
            if (o->as.create_base_construct_receiver.constructor_slot_reserve < 0 ||
                o->as.create_base_construct_receiver.constructor_slot_reserve >
                    MAL_SHAPE_MAX_INLINE_SLOTS) {
                r->ok = false;
            }
            return;
        case WIRE_CREATE_OBJECT_SHAPED: {
            o->opcode = MAL_OP_CREATE_OBJECT_SHAPED;
            o->as.create_object_shaped.dst = rd_i32(r);
            i32 count = rd_i32(r);
            if (count < 1 || count > MAL_SHAPE_MAX_INLINE_SLOTS) {
                r->ok = false;
                return;
            }
            o->as.create_object_shaped.data_offset = rd_side_pair(r, side_data);
            o->as.create_object_shaped.shape_cache_index = rd_i32(r);
            if (r->ok && side_data->data[o->as.create_object_shaped.data_offset] != count) {
                r->ok = false;
            }
            return;
        }
        case WIRE_CREATE_ARRAY:
            o->opcode = MAL_OP_CREATE_ARRAY;
            o->as.create_array.dst = rd_i32(r);
            o->as.create_array.length = rd_i32(r);
            return;
        case WIRE_CREATE_ARRAY_FROM_ITERABLE: {
            o->opcode = MAL_OP_CREATE_ARRAY_FROM_ITERABLE;
            o->as.create_array_from_iterable.dst = rd_i32(r);
            o->as.create_array_from_iterable.src = rd_i32(r);
            o->as.create_array_from_iterable.reserve = rd_i32(r);
            u32 count = rd_count(r, 1);
            if (!r->ok || o->as.create_array_from_iterable.reserve < 0 ||
                !i32_builder_reserve(side_data, r, (usize) count + 1)) {
                r->ok = false;
                return;
            }
            o->as.create_array_from_iterable.data_offset = (i32) side_data->count;
            side_data->data[side_data->count++] = (i32) count;
            for (u32 i = 0; i < count; i++) side_data->data[side_data->count++] = rd_i32(r);
            return;
        }
        case WIRE_INSTANTIATE_LITERAL_TEMPLATE:
            o->opcode = MAL_OP_INSTANTIATE_LITERAL_TEMPLATE;
            o->as.instantiate_literal_template.dst = rd_i32(r);
            o->as.instantiate_literal_template.template_offset = rd_i32(r);
            o->as.instantiate_literal_template.cache_slot = rd_i32(r);
            return;
        case WIRE_GET_OWN_DESCRIPTOR_VALUE:
            o->opcode = MAL_OP_GET_OWN_DESCRIPTOR_VALUE;
            o->as.get_own_descriptor_value.dst = rd_i32(r);
            o->as.get_own_descriptor_value.object = rd_i32(r);
            o->as.get_own_descriptor_value.key = rd_i32(r);
            o->as.get_own_descriptor_value.optional = rd_u8(r) != 0;
            return;
        case WIRE_QUERY_STATIC_DATA: {
            o->opcode = MAL_OP_QUERY_STATIC_DATA;
            o->as.query_static_data.dst = rd_i32(r);
            o->as.query_static_data.needle = rd_i32(r);
            o->as.query_static_data.from_index = rd_i32(r);
            i32 offset = rd_i32(r), kind = rd_i32(r);
            if (!i32_builder_reserve(side_data, r, 2)) return;
            o->as.query_static_data.data_offset = (i32) side_data->count;
            side_data->data[side_data->count++] = offset;
            side_data->data[side_data->count++] = kind;
            return;
        }
        case WIRE_CREATE_MODULE_NAMESPACE: {
            o->opcode = MAL_OP_CREATE_MODULE_NAMESPACE;
            o->as.create_module_namespace.dst = rd_i32(r);
            o->as.create_module_namespace.cache_slot = rd_i32(r);
            o->as.create_module_namespace.data_offset = rd_side_pair(r, side_data);
            return;
        }
        case WIRE_CREATE_TEMPLATE_OBJECT: {
            o->opcode = MAL_OP_CREATE_TEMPLATE_OBJECT;
            o->as.create_template_object.dst = rd_i32(r);
            o->as.create_template_object.cache_slot = rd_i32(r);
            o->as.create_template_object.data_offset = rd_side_pair(r, side_data);
            return;
        }
        case WIRE_CREATE_UNDEFINED:
            o->opcode = MAL_OP_CREATE_UNDEFINED;
            o->as.create_undefined.dst = rd_i32(r);
            return;
        case WIRE_CREATE_EMPTY:
            o->opcode = MAL_OP_CREATE_EMPTY;
            o->as.create_empty.dst = rd_i32(r);
            return;
        case WIRE_CREATE_NULL:
            o->opcode = MAL_OP_CREATE_NULL;
            o->as.create_null.dst = rd_i32(r);
            return;
        case WIRE_CREATE_FUNCTION:
            o->opcode = MAL_OP_CREATE_FUNCTION;
            o->as.create_function.dst = rd_i32(r);
            o->as.create_function.function_index = rd_i32(r);
            return;
        case WIRE_CREATE_ARGUMENTS_OBJECT:
            o->opcode = MAL_OP_CREATE_ARGUMENTS_OBJECT;
            o->as.create_arguments_object.dst = rd_i32(r);
            return;
        case WIRE_LOAD_ARGUMENT_COUNT:
            o->opcode = MAL_OP_LOAD_ARGUMENT_COUNT;
            o->as.load_argument_count.dst = rd_i32(r);
            return;
        case WIRE_LOAD_ARGUMENT:
            o->opcode = MAL_OP_LOAD_ARGUMENT;
            o->as.load_argument.dst = rd_i32(r);
            o->as.load_argument.index = rd_i32(r);
            if (o->as.load_argument.index < 0) {
                r->ok = false;
            }
            return;
        case WIRE_LOAD_DYNAMIC_ARGUMENT:
            o->opcode = MAL_OP_LOAD_DYNAMIC_ARGUMENT;
            o->as.load_dynamic_argument.dst = rd_i32(r);
            o->as.load_dynamic_argument.key = rd_i32(r);
            return;
        case WIRE_LOAD_STATIC_ARGUMENT:
            o->opcode = MAL_OP_LOAD_STATIC_ARGUMENT;
            o->as.load_static_argument.dst = rd_i32(r);
            o->as.load_static_argument.direct = rd_i32(r);
            o->as.load_static_argument.fallback = rd_i32(r);
            o->as.load_static_argument.index = rd_i32(r);
            if (o->as.load_static_argument.index < 0) {
                r->ok = false;
            }
            return;
        case WIRE_LOAD_THIS:
            o->opcode = MAL_OP_LOAD_THIS;
            o->as.load_this.dst = rd_i32(r);
            return;
        case WIRE_LOAD_NEW_TARGET:
            o->opcode = MAL_OP_LOAD_NEW_TARGET;
            o->as.load_new_target.dst = rd_i32(r);
            return;
        case WIRE_LOAD_CALLEE:
            o->opcode = MAL_OP_LOAD_CALLEE;
            o->as.load_callee.dst = rd_i32(r);
            return;
        case WIRE_CALL: {
            o->opcode = MAL_OP_CALL;
            o->as.call.dst = rd_i32(r);
            o->as.call.callee = rd_i32(r);
            o->as.call.this_value = rd_i32(r);
            i32 exact_function_index = rd_i32(r);
            if (exact_function_index < -1) {
                r->ok = false;
            }
            o->as.call.data_offset = rd_side_guarded_call(
                r, side_data, exact_function_index, true);
            u8 guarded_tag = rd_u8(r);
            i32 guarded_side_tag = 0;
            if (guarded_tag > 0 &&
                guarded_tag <= countof(wire_math_unary_number_ops)) {
                guarded_side_tag = wire_math_unary_number_ops[guarded_tag - 1];
            } else if (guarded_tag > countof(wire_math_unary_number_ops)) {
                usize extended_tag =
                    guarded_tag - 1 - countof(wire_math_unary_number_ops);
                if (extended_tag < countof(wire_math_binary_number_ops)) {
                    guarded_side_tag = -wire_math_binary_number_ops[extended_tag];
                } else {
                    usize builtin_call_tag =
                        extended_tag - countof(wire_math_binary_number_ops);
                    if (builtin_call_tag >= countof(wire_guarded_builtin_call_ops)) {
                        r->ok = false;
                    } else {
                        guarded_side_tag = MAL_MATH_UNARY_ROUND + 1 +
                            wire_guarded_builtin_call_ops[builtin_call_tag];
                    }
                }
            }
            if (!i32_builder_reserve(side_data, r, 1)) {
                r->ok = false;
            } else {
                side_data->data[side_data->count++] = guarded_side_tag;
            }
            return;
        }
        case WIRE_PRECISE_NUMBER_SUM: {
            o->opcode = MAL_OP_PRECISE_NUMBER_SUM;
            o->as.precise_number_sum.dst = rd_i32(r);
            i32 count = rd_i32(r);
            if (count < 0 || count > MAL_PRECISE_NUMBER_SUM_MAX_INPUTS) {
                r->ok = false;
                return;
            }
            o->as.precise_number_sum.data_offset = rd_side_single(r, side_data, count);
            return;
        }
        case WIRE_STRING_CONCAT_LENGTH: {
            o->opcode = MAL_OP_STRING_CONCAT_LENGTH;
            o->as.string_concat_length.dst = rd_i32(r);
            o->as.string_concat_length.prefix_length = rd_i32(r);
            o->as.string_concat_length.part = rd_i32(r);
            o->as.string_concat_length.following_quasi_length = rd_u32(r);
            if (o->as.string_concat_length.following_quasi_length > MAL_STRING_MAX_CODE_UNITS) r->ok = false;
            return;
        }
        case WIRE_CONCAT_STRINGS: {
            o->opcode = MAL_OP_CONCAT_STRINGS;
            o->as.concat_strings.dst = rd_i32(r);
            i32 count = rd_i32(r);
            if (count < 2 || count > MAL_STRING_CONCAT_MAX_INPUTS) {
                r->ok = false;
                return;
            }
            o->as.concat_strings.data_offset = rd_side_single(r, side_data, count);
            return;
        }
        case WIRE_CALL_KNOWN: {
            o->opcode = MAL_OP_CALL_KNOWN;
            o->as.call_known.dst = rd_i32(r);
            o->as.call_known.this_value = rd_i32(r);
            i32 count = rd_i32(r);
            o->as.call_known.data_offset = rd_side_single(r, side_data, count);
            u32 operation = rd_u32(r);
            u8 flags = rd_u8(r), specialization = rd_u8(r);
            if (operation >= MAL_KNOWN_OPERATION_COUNT || flags > 9 || ((flags >> 1) != 0 && count == 0) || (specialization != 0 && flags != 0) || specialization > countof(wire_direct_builtin_ops)) r->ok = false;
            static const i32 specialization_operations[] = {
#define MAL_KNOWN_SPECIALIZATION(index, operation) operation,
#include "generated/known_primordials.inc"
#undef MAL_KNOWN_SPECIALIZATION
            };
            static_assert(countof(specialization_operations) == countof(wire_direct_builtin_ops),
                "known specialization routes must match the direct builtin registry");
            static_assert(MAL_KNOWN_OPERATION_COUNT <= (1u << 20),
                "known operations must fit the decoded call word");
            static_assert(countof(wire_direct_builtin_ops) <= UINT8_MAX,
                "known specializations must fit the decoded call word");
            if (specialization != 0 && (specialization > countof(specialization_operations) || specialization_operations[specialization - 1] != (i32) operation)) r->ok = false;
            u32 direct = r->ok && specialization != 0
                ? (u8) (wire_direct_builtin_ops[specialization - 1] + 1) : 0;
            o->as.call_known.operation = (operation << 4) | flags | (direct << 24);
            return;
        }
        case WIRE_BUILTIN_ERROR:
            o->opcode = MAL_OP_BUILTIN_ERROR;
            o->as.builtin_error.dst = rd_i32(r);
            o->as.builtin_error.error = rd_u8(r);
            if (o->as.builtin_error.error >= MAL_BUILTIN_ERROR_COUNT) r->ok = false;
            return;
        case WIRE_PREPARED_STRING_COMPARE: {
            o->opcode = MAL_OP_PREPARED_STRING_COMPARE;
            o->as.prepared_string_compare.dst = rd_i32(r);
            o->as.prepared_string_compare.left = rd_i32(r);
            o->as.prepared_string_compare.right = rd_i32(r);
            u32 string_index = rd_u32(r);
            u8 options = rd_u8(r);
            o->as.prepared_string_compare.locale_options = (string_index << 6) | options;
            if (string_index > 0x03ffffffu || options >= 48 || (options & 3) > 2 || ((options & 4) != 0 && (options & 3) != 0)) r->ok = false;
            return;
        }
        case WIRE_CONSTRUCT: {
            o->opcode = MAL_OP_CONSTRUCT;
            o->as.construct.dst = rd_i32(r);
            o->as.construct.callee = rd_i32(r);
            i32 exact_function_index = rd_i32(r);
            if (exact_function_index < -1) {
                r->ok = false;
            }
            o->as.construct.data_offset = rd_side_guarded_call(
                r, side_data, exact_function_index, false);
            return;
        }
        case WIRE_CATCH:
            o->opcode = MAL_OP_CATCH;
            o->as.caught.dst = rd_i32(r);
            return;
        case WIRE_TRY_BEGIN:
            o->opcode = MAL_OP_TRY_BEGIN;
            return;
        case WIRE_TRY_END:
            o->opcode = MAL_OP_TRY_END;
            return;
        case WIRE_GENERATOR_START:
            o->opcode = MAL_OP_GENERATOR_START;
            return;
        case WIRE_ASYNC_START:
            o->opcode = MAL_OP_ASYNC_START;
            return;
        case WIRE_YIELD:
            o->opcode = MAL_OP_YIELD;
            o->as.yield.yielded_src = rd_i32(r);
            o->as.yield.value_dst = rd_i32(r);
            o->as.yield.mode_dst = rd_i32(r);
            u8 flags = rd_u8(r);
            o->as.yield.delegated_result = (flags & 1) != 0;
            o->as.yield.await_operand = (flags & 2) != 0;
            return;
        case WIRE_TERMINAL_YIELD:
            o->opcode = MAL_OP_TERMINAL_YIELD;
            o->as.terminal_yield.yielded_src = rd_i32(r);
            return;
        case WIRE_AWAIT:
            o->opcode = MAL_OP_AWAIT;
            o->as.await.awaited_src = rd_i32(r);
            o->as.await.value_dst = rd_i32(r);
            o->as.await.mode_dst = rd_i32(r);
            return;
        case WIRE_LOAD_PRIMORDIAL: {
            o->opcode = MAL_OP_LOAD_PRIMORDIAL;
            o->as.load_intrinsic.dst = rd_i32(r);
            u32 node = rd_u32(r);
            if (node >= MAL_KNOWN_PRIMORDIAL_COUNT) r->ok = false;
            o->as.load_intrinsic.intrinsic = (i32) node;
            return;
        }
        case WIRE_LOAD_INTRINSIC: {
            o->opcode = MAL_OP_LOAD_INTRINSIC;
            o->as.load_intrinsic.dst = rd_i32(r);
            u16 idx = rd_u16(r);
            if (r->ok && idx < countof(wire_intrinsics)) {
                o->as.load_intrinsic.intrinsic = wire_intrinsics[idx];
            } else {
                r->ok = false;
            }
            return;
        }
        case WIRE_LOAD_CAPTURED:
            o->opcode = MAL_OP_LOAD_CAPTURED;
            o->as.load_captured.dst = rd_i32(r);
            o->as.load_captured.owner_function_index = rd_i32(r);
            o->as.load_captured.index = rd_i32(r);
            return;
        case WIRE_GUARD_FUNCTION_INDEX:
            o->opcode = MAL_OP_GUARD_FUNCTION_INDEX;
            o->as.guard_function_index.dst = rd_i32(r);
            o->as.guard_function_index.callee = rd_i32(r);
            o->as.guard_function_index.function_index = rd_i32(r);
            return;
        case WIRE_GUARD_CLOSURE_ENVIRONMENT:
            o->opcode = MAL_OP_GUARD_CLOSURE_ENVIRONMENT;
            o->as.guard_closure_environment.dst = rd_i32(r);
            o->as.guard_closure_environment.callee = rd_i32(r);
            o->as.guard_closure_environment.function_index = rd_i32(r);
            o->as.guard_closure_environment.owner_function_index = rd_i32(r);
            return;
        case WIRE_GUARD_BOUND_FUNCTION:
            o->opcode = MAL_OP_GUARD_BOUND_FUNCTION;
            o->as.guard_bound_function.dst = rd_i32(r);
            o->as.guard_bound_function.callee = rd_i32(r);
            o->as.guard_bound_function.bound_argument_count = rd_i32(r);
            return;
        case WIRE_LOAD_BOUND_FUNCTION_SLOT:
            o->opcode = MAL_OP_LOAD_BOUND_FUNCTION_SLOT;
            o->as.load_bound_function_slot.dst = rd_i32(r);
            o->as.load_bound_function_slot.callee = rd_i32(r);
            o->as.load_bound_function_slot.slot = rd_i32(r);
            return;
        case WIRE_GUARD_BASE_CONSTRUCTOR_LAYOUT:
            o->opcode = MAL_OP_GUARD_BASE_CONSTRUCTOR_LAYOUT;
            o->as.guard_base_constructor_layout.dst = rd_i32(r);
            o->as.guard_base_constructor_layout.callee = rd_i32(r);
            o->as.guard_base_constructor_layout.function_index = rd_i32(r);
            o->as.guard_base_constructor_layout.data_offset =
                rd_side_constructor_layout(r, side_data);
            return;
        case WIRE_STORE_CAPTURED:
            o->opcode = MAL_OP_STORE_CAPTURED;
            o->as.store_captured.src = rd_i32(r);
            o->as.store_captured.owner_function_index = rd_i32(r);
            o->as.store_captured.index = rd_i32(r);
            return;
        case WIRE_ENV_PUSH:
            o->opcode = MAL_OP_ENV_PUSH;
            o->as.env_scope.scope_id = rd_i32(r);
            o->as.env_scope.slot_count = rd_i32(r);
            return;
        case WIRE_ENV_COPY:
            o->opcode = MAL_OP_ENV_COPY;
            o->as.env_scope.scope_id = rd_i32(r);
            o->as.env_scope.slot_count = rd_i32(r);
            return;
        case WIRE_ENV_POP:
            o->opcode = MAL_OP_ENV_POP;
            return;
        case WIRE_ENV_SAVE:
            o->opcode = MAL_OP_ENV_SAVE;
            o->as.env_save.dst = rd_i32(r);
            return;
        case WIRE_ENV_RESTORE:
            o->opcode = MAL_OP_ENV_RESTORE;
            o->as.env_restore.src = rd_i32(r);
            return;
        case WIRE_LOAD_GLOBAL_INDEX:
            o->opcode = MAL_OP_LOAD_GLOBAL_INDEX;
            o->as.load_global_index.dst = rd_i32(r);
            o->as.load_global_index.index = rd_i32(r);
            return;
        case WIRE_LOAD_GLOBAL:
            o->opcode = MAL_OP_LOAD_GLOBAL;
            o->as.load_global.dst = rd_i32(r);
            o->as.load_global.index = rd_i32(r);
            return;
        case WIRE_STORE_GLOBAL:
            o->opcode = MAL_OP_STORE_GLOBAL;
            o->as.store_global.src = rd_i32(r);
            o->as.store_global.index = rd_i32(r);
            return;
        case WIRE_LOAD_PROPERTY:
            o->opcode = MAL_OP_LOAD_PROPERTY;
            o->as.load_property.dst = rd_i32(r);
            o->as.load_property.object = rd_i32(r);
            o->as.load_property.key = rd_i32(r);
            return;
        case WIRE_LOAD_PROPERTY_STATIC:
            o->opcode = MAL_OP_LOAD_PROPERTY_STATIC;
            o->as.load_property_static.dst = rd_i32(r);
            o->as.load_property_static.object = rd_i32(r);
            o->as.load_property_static.string_index = rd_i32(r);
            return;
        case WIRE_LOAD_PROPERTY_STATIC_ARRAY_LENGTH:
            o->opcode = MAL_OP_LOAD_PROPERTY_STATIC_ARRAY_LENGTH;
            o->as.load_property_static.dst = rd_i32(r);
            o->as.load_property_static.object = rd_i32(r);
            o->as.load_property_static.string_index = rd_i32(r);
            return;
        case WIRE_LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT:
            o->opcode = MAL_OP_LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT;
            o->as.load_property_static_known_own_slot.dst = rd_i32(r);
            o->as.load_property_static_known_own_slot.object = rd_i32(r);
            o->as.load_property_static_known_own_slot.data_offset =
                rd_side_known_own_slots(r, side_data);
            return;
        case WIRE_STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT:
            o->opcode = MAL_OP_STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT;
            o->as.store_property_static_known_own_slot.object = rd_i32(r);
            o->as.store_property_static_known_own_slot.value = rd_i32(r);
            o->as.store_property_static_known_own_slot.data_offset =
                rd_side_known_own_slots(r, side_data);
            return;
        case WIRE_SELECT_SHAPE_CASE:
            o->opcode = MAL_OP_SELECT_SHAPE_CASE;
            o->as.select_shape_case.dst = rd_i32(r);
            o->as.select_shape_case.object = rd_i32(r);
            o->as.select_shape_case.data_offset = rd_side_shape_case_candidates(
                r, side_data, &o->as.select_shape_case.candidate_count);
            return;
        case WIRE_LOAD_PROPERTY_STATIC_SHAPE_CASE:
            o->opcode = MAL_OP_LOAD_PROPERTY_STATIC_SHAPE_CASE;
            o->as.load_property_static_shape_case.dst = rd_i32(r);
            o->as.load_property_static_shape_case.object = rd_i32(r);
            o->as.load_property_static_shape_case.shape_case = rd_i32(r);
            o->as.load_property_static_shape_case.data_offset =
                rd_side_shape_case_load(r, side_data);
            return;
        case WIRE_DELETE_PROPERTY:
            o->opcode = MAL_OP_DELETE_PROPERTY;
            o->as.delete_property.dst = rd_i32(r);
            o->as.delete_property.object = rd_i32(r);
            o->as.delete_property.key = rd_i32(r);
            return;
        case WIRE_TO_PROPERTY_KEY:
            o->opcode = MAL_OP_TO_PROPERTY_KEY;
            o->as.to_property_key.dst = rd_i32(r);
            o->as.to_property_key.object = rd_i32(r);
            o->as.to_property_key.key = rd_i32(r);
            return;
        case WIRE_LOAD_PRIVATE:
            o->opcode = MAL_OP_LOAD_PRIVATE;
            o->as.load_private.dst = rd_i32(r);
            o->as.load_private.object = rd_i32(r);
            o->as.load_private.key = rd_i32(r);
            // A cached earlier read of the field serves only compiled code.
            (void) rd_i32(r);
            return;
        case WIRE_GUARD_SERVICE_EPOCH:
            o->opcode = MAL_OP_GUARD_SERVICE_EPOCH;
            o->as.guard_service_epoch.dst = rd_i32(r);
            o->as.guard_service_epoch.epoch = rd_i32(r);
            return;
        case WIRE_READ_SERVICE_EPOCH:
            o->opcode = MAL_OP_READ_SERVICE_EPOCH;
            o->as.read_service_epoch.dst = rd_i32(r);
            return;
        case WIRE_GUARD_SEMANTIC_EPOCH:
            o->opcode = MAL_OP_GUARD_SEMANTIC_EPOCH;
            o->as.guard_semantic_epoch.dst = rd_i32(r);
            o->as.guard_semantic_epoch.dependencies = rd_u8(r);
            return;
        case WIRE_CHECKED_INT32_ADD:
            o->opcode = MAL_OP_CHECKED_INT32_ADD;
            o->as.checked_int32_add.dst = rd_i32(r);
            o->as.checked_int32_add.success = rd_i32(r);
            o->as.checked_int32_add.left = rd_i32(r);
            o->as.checked_int32_add.right = rd_i32(r);
            return;
        case WIRE_PROBE_READ: {
            o->opcode = MAL_OP_PROBE_READ;
            o->as.probe_read.dst = rd_i32(r);
            o->as.probe_read.success = rd_i32(r);
            o->as.probe_read.object = rd_i32(r);
            i32 key = rd_i32(r);
            u8 kind = rd_u8(r);
            i32 string_index = rd_i32(r);
            if (kind > 5 || !i32_builder_reserve(side_data, r, 4)) { r->ok = false; return; }
            o->as.probe_read.data_offset = (i32) side_data->count;
            side_data->data[side_data->count++] = key;
            side_data->data[side_data->count++] = kind;
            side_data->data[side_data->count++] = string_index;
            side_data->data[side_data->count++] = -1;
            return;
        }
        case WIRE_HAS_PRIVATE:
            o->opcode = MAL_OP_HAS_PRIVATE;
            o->as.has_private.dst = rd_i32(r);
            o->as.has_private.object = rd_i32(r);
            o->as.has_private.key = rd_i32(r);
            return;
        case WIRE_STORE_PROPERTY:
            o->opcode = MAL_OP_STORE_PROPERTY;
            o->as.store_property.object = rd_i32(r);
            o->as.store_property.key = rd_i32(r);
            o->as.store_property.value = rd_i32(r);
            return;
        case WIRE_STORE_PROPERTY_STATIC:
            o->opcode = MAL_OP_STORE_PROPERTY_STATIC;
            o->as.store_property_static.object = rd_i32(r);
            o->as.store_property_static.value = rd_i32(r);
            o->as.store_property_static.string_index = rd_i32(r);
            return;
        case WIRE_DEFINE_PRIVATE:
            o->opcode = MAL_OP_DEFINE_PRIVATE;
            o->as.define_private.object = rd_i32(r);
            o->as.define_private.key = rd_i32(r);
            o->as.define_private.value = rd_i32(r);
            return;
        case WIRE_STORE_PRIVATE:
            o->opcode = MAL_OP_STORE_PRIVATE;
            o->as.store_private.object = rd_i32(r);
            o->as.store_private.key = rd_i32(r);
            o->as.store_private.value = rd_i32(r);
            return;
        case WIRE_STORE_SUPER_PROPERTY:
            o->opcode = MAL_OP_STORE_SUPER_PROPERTY;
            o->as.store_super_property.object = rd_i32(r);
            o->as.store_super_property.key = rd_i32(r);
            o->as.store_super_property.value = rd_i32(r);
            o->as.store_super_property.receiver = rd_i32(r);
            return;
        case WIRE_LOAD_SUPER_PROPERTY:
            o->opcode = MAL_OP_LOAD_SUPER_PROPERTY;
            o->as.load_super_property.dst = rd_i32(r);
            o->as.load_super_property.object = rd_i32(r);
            o->as.load_super_property.data_offset = rd_side_fixed(r, side_data, 2);
            return;
        case WIRE_LOAD_PROTOTYPE:
            o->opcode = MAL_OP_LOAD_PROTOTYPE;
            o->as.load_prototype.dst = rd_i32(r);
            o->as.load_prototype.object = rd_i32(r);
            return;
        case WIRE_GET_ITERATOR:
            o->opcode = MAL_OP_GET_ITERATOR;
            o->as.get_iterator.iterator_dst = rd_i32(r);
            o->as.get_iterator.next_dst = rd_i32(r);
            o->as.get_iterator.source = rd_i32(r);
            return;
        case WIRE_GET_ASYNC_ITERATOR:
            o->opcode = MAL_OP_GET_ASYNC_ITERATOR;
            o->as.get_async_iterator.iterator_dst = rd_i32(r);
            o->as.get_async_iterator.next_dst = rd_i32(r);
            o->as.get_async_iterator.source = rd_i32(r);
            return;
        case WIRE_ITERATOR_NEXT:
            o->opcode = MAL_OP_ITERATOR_NEXT;
            o->as.iterator_next.result_dst = rd_i32(r);
            o->as.iterator_next.iterator = rd_i32(r);
            o->as.iterator_next.next = rd_i32(r);
            return;
        case WIRE_ITERATOR_STEP:
            o->opcode = MAL_OP_ITERATOR_STEP;
            o->as.iterator_step.value_dst = rd_i32(r);
            o->as.iterator_step.done_dst = rd_i32(r);
            o->as.iterator_step.iterator = rd_i32(r);
            o->as.iterator_step.next = rd_i32(r);
            return;
        case WIRE_ITERATOR_CLOSE:
            o->opcode = MAL_OP_ITERATOR_CLOSE;
            o->as.iterator_close.iterator = rd_i32(r);
            o->as.iterator_close.normal = rd_u8(r) != 0;
            return;
        case WIRE_FOR_IN_KEYS:
            o->opcode = MAL_OP_FOR_IN_KEYS;
            o->as.for_in_keys.dst = rd_i32(r);
            o->as.for_in_keys.source = rd_i32(r);
            return;
        case WIRE_FOR_IN_HAS:
            o->opcode = MAL_OP_FOR_IN_HAS;
            o->as.for_in_has.dst = rd_i32(r);
            o->as.for_in_has.object = rd_i32(r);
            o->as.for_in_has.key = rd_i32(r);
            o->as.for_in_has.keys = rd_i32(r);
            return;
        case WIRE_CALL_SPREAD:
            o->opcode = MAL_OP_CALL_SPREAD;
            o->as.call_spread.dst = rd_i32(r);
            o->as.call_spread.callee = rd_i32(r);
            o->as.call_spread.this_value = rd_i32(r);
            o->as.call_spread.arguments_array = rd_i32(r);
            return;
        case WIRE_CALL_REST_ARGUMENTS:
        case WIRE_CONSTRUCT_REST_ARGUMENTS: {
            bool construct = tag == WIRE_CONSTRUCT_REST_ARGUMENTS;
            o->opcode = construct ? MAL_OP_CONSTRUCT_REST_ARGUMENTS : MAL_OP_CALL_REST_ARGUMENTS;
            o->as.call_rest_arguments.dst = rd_i32(r);
            o->as.call_rest_arguments.callee = rd_i32(r);
            o->as.call_rest_arguments.this_value = rd_i32(r);
            i32 receiver = rd_i32(r);
            i32 start = rd_i32(r);
            i32 flags = rd_u8(r);
            bool apply = (flags & MAL_REST_FORWARD_APPLY) != 0;
            bool arguments_object = (flags & MAL_REST_FORWARD_ARGUMENTS_OBJECT) != 0;
            i32 state = rd_i32(r);
            i32 mapped_callee = rd_i32(r);
            u32 prefix_count = rd_count(r, 1);
            if (!r->ok || start < 0 || state < 0 || (apply && prefix_count != 0) ||
                (flags & ~(MAL_REST_FORWARD_APPLY | MAL_REST_FORWARD_ARGUMENTS_OBJECT | MAL_REST_FORWARD_POSITIONAL | MAL_REST_FORWARD_CONSTRUCT | MAL_REST_FORWARD_MAPPED)) != 0 ||
                construct != ((flags & MAL_REST_FORWARD_CONSTRUCT) != 0) || (construct && apply) ||
                (((flags & MAL_REST_FORWARD_MAPPED) != 0) != (mapped_callee >= 0)) ||
                ((flags & MAL_REST_FORWARD_MAPPED) != 0 && (!arguments_object || (flags & MAL_REST_FORWARD_POSITIONAL) != 0)) ||
                (arguments_object && start != 0) ||
                !i32_builder_reserve(side_data, r, 6 + (usize) prefix_count)) {
                r->ok = false;
                return;
            }
            o->as.call_rest_arguments.data_offset = (i32) side_data->count;
            side_data->data[side_data->count++] = receiver;
            side_data->data[side_data->count++] = start;
            side_data->data[side_data->count++] = flags;
            side_data->data[side_data->count++] = state;
            side_data->data[side_data->count++] = mapped_callee;
            side_data->data[side_data->count++] = prefix_count;
            for (i32 i = 0; i < prefix_count; i++)
                side_data->data[side_data->count++] = rd_i32(r);
            if ((flags & MAL_REST_FORWARD_POSITIONAL) != 0) {
                u32 source_count = rd_count(r, 1);
                if (!r->ok || source_count > 16 || !i32_builder_reserve(side_data, r, 1 + source_count)) {
                    r->ok = false;
                    return;
                }
                side_data->data[side_data->count++] = source_count;
                for (u32 i = 0; i < source_count; i++)
                    side_data->data[side_data->count++] = rd_i32(r);
            }
            return;
        }
        case WIRE_CALL_SPREAD_ITERABLE: {
            o->opcode = MAL_OP_CALL_SPREAD_ITERABLE;
            o->as.call_spread_iterable.dst = rd_i32(r);
            o->as.call_spread_iterable.callee = rd_i32(r);
            o->as.call_spread_iterable.this_value = rd_i32(r);
            i32 iterable = rd_i32(r);
            u32 count = rd_count(r, 1);
            if (!r->ok || !i32_builder_reserve(side_data, r, (usize) count + 2)) return;
            o->as.call_spread_iterable.data_offset = (i32) side_data->count;
            side_data->data[side_data->count++] = iterable;
            side_data->data[side_data->count++] = (i32) count;
            for (u32 i = 0; i < count; i++) side_data->data[side_data->count++] = rd_i32(r);
            return;
        }
        case WIRE_CONSTRUCT_SPREAD_ITERABLE: {
            o->opcode = MAL_OP_CONSTRUCT_SPREAD_ITERABLE;
            o->as.construct_spread_iterable.dst = rd_i32(r);
            o->as.construct_spread_iterable.callee = rd_i32(r);
            i32 iterable = rd_i32(r);
            u32 count = rd_count(r, 1);
            if (!r->ok || !i32_builder_reserve(side_data, r, (usize) count + 2)) return;
            o->as.construct_spread_iterable.data_offset = (i32) side_data->count;
            side_data->data[side_data->count++] = iterable;
            side_data->data[side_data->count++] = (i32) count;
            for (u32 i = 0; i < count; i++) side_data->data[side_data->count++] = rd_i32(r);
            return;
        }
        case WIRE_CONSTRUCT_SPREAD:
            o->opcode = MAL_OP_CONSTRUCT_SPREAD;
            o->as.construct_spread.dst = rd_i32(r);
            o->as.construct_spread.callee = rd_i32(r);
            o->as.construct_spread.arguments_array = rd_i32(r);
            return;
        case WIRE_CONSTRUCT_SUPER: {
            o->opcode = MAL_OP_CONSTRUCT_SUPER;
            o->as.construct_super.dst = rd_i32(r);
            o->as.construct_super.parent = rd_i32(r);
            u32 count = rd_count(r, 1);
            if (!r->ok || !i32_builder_reserve(side_data, r, (usize) count + 1)) return;
            o->as.construct_super.data_offset = (i32) side_data->count;
            side_data->data[side_data->count++] = (i32) count;
            for (u32 i = 0; i < count; i++) side_data->data[side_data->count++] = rd_i32(r);
            return;
        }
        case WIRE_CONSTRUCT_SUPER_FORWARD:
            o->opcode = MAL_OP_CONSTRUCT_SUPER_FORWARD;
            o->as.construct_super_forward.dst = rd_i32(r);
            o->as.construct_super_forward.parent = rd_i32(r);
            return;
        case WIRE_CONSTRUCT_SUPER_SPREAD:
            o->opcode = MAL_OP_CONSTRUCT_SUPER_SPREAD;
            o->as.construct_super_spread.dst = rd_i32(r);
            o->as.construct_super_spread.parent = rd_i32(r);
            o->as.construct_super_spread.arguments_array = rd_i32(r);
            return;
        case WIRE_CONSTRUCT_SUPER_EXPLICIT:
            o->opcode = MAL_OP_CONSTRUCT_SUPER_EXPLICIT;
            o->as.construct_super_explicit.dst = rd_i32(r);
            o->as.construct_super_explicit.parent = rd_i32(r);
            o->as.construct_super_explicit.arguments_array = rd_i32(r);
            if (!i32_builder_reserve(side_data, r, 3)) return;
            o->as.construct_super_explicit.data_offset = (i32) side_data->count;
            for (i32 i = 0; i < 3; i++) side_data->data[side_data->count++] = rd_i32(r);
            return;
        case WIRE_SET_THIS:
            o->opcode = MAL_OP_SET_THIS;
            o->as.set_this.value = rd_i32(r);
            return;
        case WIRE_MERGE_DATA_PROPERTIES:
            o->opcode = MAL_OP_MERGE_DATA_PROPERTIES;
            o->as.merge_data_properties.target = rd_i32(r);
            o->as.merge_data_properties.src = rd_i32(r);
            return;
        case WIRE_DEFINE_ACCESSOR:
            o->opcode = MAL_OP_DEFINE_ACCESSOR;
            o->as.define_accessor.object = rd_i32(r);
            o->as.define_accessor.key = rd_i32(r);
            o->as.define_accessor.accessor = rd_i32(r);
            o->as.define_accessor.is_setter = rd_u8(r) != 0;
            o->as.define_accessor.enumerable = rd_u8(r) != 0;
            return;
        case WIRE_DEFINE_PROPERTY:
            o->opcode = MAL_OP_DEFINE_PROPERTY;
            o->as.define_property.object = rd_i32(r);
            o->as.define_property.key = rd_i32(r);
            o->as.define_property.value = rd_i32(r);
            o->as.define_property.enumerable = rd_u8(r) != 0;
            o->as.define_property.writable = rd_u8(r) != 0;
            o->as.define_property.configurable = rd_u8(r) != 0;
            return;
        case WIRE_SET_FUNCTION_NAME:
            o->opcode = MAL_OP_SET_FUNCTION_NAME;
            o->as.set_function_name.func = rd_i32(r);
            o->as.set_function_name.key = rd_i32(r);
            o->as.set_function_name.prefix = rd_u8(r);
            return;
        case WIRE_CREATE_PRIVATE_NAME:
            o->opcode = MAL_OP_CREATE_PRIVATE_NAME;
            o->as.create_private_name.dst = rd_i32(r);
            return;
        case WIRE_CREATE_PRIVATE_NAMES: {
            o->opcode = MAL_OP_CREATE_PRIVATE_NAMES;
            o->as.create_private_names.owner_function_index = rd_i32(r);
            i32 count = rd_i32(r);
            if (count < 1) {
                r->ok = false;
                return;
            }
            o->as.create_private_names.data_offset = rd_side_single(r, side_data, count);
            return;
        }
        case WIRE_INIT_PRIVATE_FIELDS: {
            o->opcode = MAL_OP_INIT_PRIVATE_FIELDS;
            o->as.init_private_fields.object = rd_i32(r);
            i32 count = rd_i32(r);
            if (count < 1) {
                r->ok = false;
                return;
            }
            o->as.init_private_fields.data_offset = rd_side_single(r, side_data, count);
            return;
        }
        case WIRE_SET_PROTOTYPE:
            o->opcode = MAL_OP_SET_PROTOTYPE;
            o->as.set_prototype.object = rd_i32(r);
            o->as.set_prototype.prototype = rd_i32(r);
            o->as.set_prototype.literal = rd_u8(r) != 0;
            return;
        case WIRE_LOAD_UNDECLARED:
            o->opcode = MAL_OP_LOAD_UNDECLARED;
            o->as.load_undeclared.dst = rd_i32(r);
            o->as.load_undeclared.name_string_index = rd_i32(r);
            return;
        case WIRE_LOAD_GLOBAL_PROPERTY:
            o->opcode = MAL_OP_LOAD_GLOBAL_PROPERTY;
            o->as.load_global_property.dst = rd_i32(r);
            o->as.load_global_property.name_string_index = rd_i32(r);
            return;
        case WIRE_WITH_GET:
            o->opcode = MAL_OP_WITH_GET;
            o->as.with_get.dst = rd_i32(r);
            o->as.with_get.name_string_index = rd_i32(r);
            o->as.with_get.strict = rd_u8(r) != 0;
            return;
        case WIRE_WITH_RESOLVE_BASE:
            o->opcode = MAL_OP_WITH_RESOLVE_BASE;
            o->as.with_resolve_base.dst = rd_i32(r);
            o->as.with_resolve_base.kind_dst = rd_i32(r);
            o->as.with_resolve_base.name_string_index = rd_i32(r);
            return;
        case WIRE_STORE_GLOBAL_PROPERTY:
            o->opcode = MAL_OP_STORE_GLOBAL_PROPERTY;
            o->as.store_global_property.src = rd_i32(r);
            o->as.store_global_property.name_string_index = rd_i32(r);
            o->as.store_global_property.declaration = rd_u8(r) != 0;
            o->as.store_global_property.declaration_configurable = rd_u8(r) != 0;
            return;
        case WIRE_DECLARE_GLOBAL_LEXICAL:
            o->opcode = MAL_OP_DECLARE_GLOBAL_LEXICAL;
            o->as.declare_global_lexical.name_string_index = rd_i32(r);
            o->as.declare_global_lexical.index = rd_i32(r);
            o->as.declare_global_lexical.immutable = rd_u8(r) != 0;
            o->as.declare_global_lexical.check_only = rd_u8(r) != 0;
            return;
        case WIRE_GLOBAL_BINDING_QUERY:
            o->opcode = MAL_OP_GLOBAL_BINDING_QUERY;
            o->as.global_binding_query.dst = rd_i32(r);
            o->as.global_binding_query.name_string_index = rd_i32(r);
            o->as.global_binding_query.query = rd_u8(r);
            if (o->as.global_binding_query.query > 2) r->ok = false;
            return;
        case WIRE_INIT_GLOBAL_VARS: {
            o->opcode = MAL_OP_INIT_GLOBAL_VARS;
            i32 count = rd_i32(r);
            if (count < 1) {
                r->ok = false;
                return;
            }
            o->as.init_global_vars.data_offset = rd_side_single(r, side_data, count);
            o->as.init_global_vars.declaration_configurable = rd_u8(r) != 0;
            return;
        }
        case WIRE_THROW_IF_TDZ:
            o->opcode = MAL_OP_THROW_IF_TDZ;
            o->as.throw_if_tdz.src = rd_i32(r);
            o->as.throw_if_tdz.name_string_index = rd_i32(r);
            return;
        case WIRE_WITH_ENTER:
            o->opcode = MAL_OP_WITH_ENTER;
            o->as.with_enter.object = rd_i32(r);
            o->as.with_enter.function_index = rd_i32(r);
            o->as.with_enter.scope_index = rd_i32(r);
            o->as.with_enter.record_kind = rd_u8(r);
            if (o->as.with_enter.record_kind != MAL_RECORD_WITH &&
                    o->as.with_enter.record_kind != MAL_RECORD_VAR) r->ok = false;
            return;
        case WIRE_WITH_CAPTURE_OBJECT:
            o->opcode = MAL_OP_WITH_CAPTURE_OBJECT;
            o->as.with_capture_object.dst = rd_i32(r);
            o->as.with_capture_object.function_index = rd_i32(r);
            o->as.with_capture_object.scope_index = rd_i32(r);
            o->as.with_capture_object.record_kind = rd_u8(r);
            if (o->as.with_capture_object.record_kind != MAL_RECORD_WITH &&
                    o->as.with_capture_object.record_kind != MAL_RECORD_VAR) r->ok = false;
            return;
        case WIRE_WITH_EXIT:
            o->opcode = MAL_OP_WITH_EXIT;
            return;
        case WIRE_WITH_SET:
            o->opcode = MAL_OP_WITH_SET;
            o->as.with_set.found = rd_i32(r);
            o->as.with_set.value = rd_i32(r);
            o->as.with_set.name_string_index = rd_i32(r);
            o->as.with_set.strict = rd_u8(r) != 0;
            return;
        case WIRE_IS_EMPTY:
            o->opcode = MAL_OP_IS_EMPTY;
            o->as.is_empty.dst = rd_i32(r);
            o->as.is_empty.src = rd_i32(r);
            return;
        case WIRE_REQUIRE_COERCIBLE:
            o->opcode = MAL_OP_REQUIRE_COERCIBLE;
            o->as.require_coercible.src = rd_i32(r);
            return;
        case WIRE_CHECK_SUPER_CLASS:
            o->opcode = MAL_OP_CHECK_SUPER_CLASS;
            o->as.check_super_class.parent = rd_i32(r);
            return;
        case WIRE_CREATE_REST_ARGUMENTS:
            o->opcode = MAL_OP_CREATE_REST_ARGUMENTS;
            o->as.create_rest_arguments.dst = rd_i32(r);
            o->as.create_rest_arguments.start_index = rd_i32(r);
            return;
        case WIRE_ARRAY_REST:
            o->opcode = MAL_OP_ARRAY_REST;
            o->as.array_rest.dst = rd_i32(r);
            o->as.array_rest.src = rd_i32(r);
            o->as.array_rest.start_index = rd_i32(r);
            return;
        case WIRE_COPY_DATA_PROPERTIES: {
            o->opcode = MAL_OP_COPY_DATA_PROPERTIES;
            o->as.copy_data_properties.copy_mode = rd_u8(r);
            o->as.copy_data_properties.slot_reserve = rd_u8(r);
            if (o->as.copy_data_properties.copy_mode > 2 ||
                o->as.copy_data_properties.slot_reserve > MAL_SHAPE_MAX_INLINE_SLOTS) r->ok = false;
            o->as.copy_data_properties.dst = rd_i32(r);
            o->as.copy_data_properties.src = rd_i32(r);
            i32 count = rd_i32(r);
            if (o->as.copy_data_properties.copy_mode != 0 && count != 0) r->ok = false;
            o->as.copy_data_properties.data_offset =
                rd_side_single(r, side_data, count);
            return;
        }
        case WIRE_BINARY: {
            o->opcode = MAL_OP_BINARY;
            o->as.binary.dst = rd_i32(r);
            o->as.binary.left = rd_i32(r);
            o->as.binary.right = rd_i32(r);
            u8 idx = rd_u8(r);
            if (r->ok && idx < countof(wire_binops)) {
                o->as.binary.op = wire_binops[idx];
            } else {
                r->ok = false;
            }
            return;
        }
        case WIRE_UNARY: {
            o->opcode = MAL_OP_UNARY;
            o->as.unary.dst = rd_i32(r);
            o->as.unary.src = rd_i32(r);
            u8 idx = rd_u8(r);
            if (r->ok && idx < countof(wire_unops)) {
                o->as.unary.op = wire_unops[idx];
            } else {
                r->ok = false;
            }
            return;
        }
        case WIRE_MATH_UNARY_NUMBER: {
            o->opcode = MAL_OP_MATH_UNARY_NUMBER;
            o->as.math_unary_number.dst = rd_i32(r);
            o->as.math_unary_number.src = rd_i32(r);
            u8 idx = rd_u8(r);
            if (r->ok && idx < countof(wire_math_unary_number_ops)) {
                o->as.math_unary_number.operation = wire_math_unary_number_ops[idx];
            } else {
                r->ok = false;
            }
            return;
        }
        case WIRE_MATH_BINARY_NUMBER: {
            o->opcode = MAL_OP_MATH_BINARY_NUMBER;
            o->as.math_binary_number.dst = rd_i32(r);
            o->as.math_binary_number.left = rd_i32(r);
            o->as.math_binary_number.right = rd_i32(r);
            u8 idx = rd_u8(r);
            if (r->ok && idx < countof(wire_math_binary_number_ops)) {
                o->as.math_binary_number.operation = wire_math_binary_number_ops[idx];
            } else {
                r->ok = false;
            }
            return;
        }
        case WIRE_TYPEOF_COMPARE: {
            o->opcode = MAL_OP_TYPEOF_COMPARE;
            o->as.typeof_compare.dst = rd_i32(r);
            o->as.typeof_compare.src = rd_i32(r);
            u8 idx = rd_u8(r);
            if (r->ok && idx < countof(wire_typeof_results)) {
                o->as.typeof_compare.expected = wire_typeof_results[idx];
            } else {
                r->ok = false;
            }
            o->as.typeof_compare.negated = rd_u8(r) != 0;
            return;
        }
        case WIRE_UNREACHABLE_METHOD:
            o->opcode = MAL_OP_UNREACHABLE_METHOD;
            return;
        case WIRE_OP_COUNT:
        default:
            r->ok = false;
            return;
    }
}

static i32 *rd_property_cache_index(Rd *r, MalInstruction *instruction, I32Builder *side_data) {
    switch (instruction->opcode) {
        case MAL_OP_PROBE_READ: {
            i32 offset = instruction->as.probe_read.data_offset;
            if (offset < 0 || offset > (i32) side_data->count - 4) {
                r->ok = false;
                return nullptr;
            }
            return mal_vm_probe_read_kind_named((u8) side_data->data[offset + 1])
                ? &side_data->data[offset + 3] : nullptr;
        }
        case MAL_OP_LOAD_SUPER_PROPERTY:
            return &instruction->as.load_super_property.ic_index;
        case MAL_OP_LOAD_PROPERTY:
            return &instruction->as.load_property.ic_index;
        case MAL_OP_LOAD_PROPERTY_STATIC:
        case MAL_OP_LOAD_PROPERTY_STATIC_ARRAY_LENGTH:
            return &instruction->as.load_property_static.ic_index;
        case MAL_OP_LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT:
            return &instruction->as.load_property_static_known_own_slot.ic_index;
        case MAL_OP_STORE_PROPERTY:
            return &instruction->as.store_property.ic_index;
        case MAL_OP_STORE_PROPERTY_STATIC:
            return &instruction->as.store_property_static.ic_index;
        case MAL_OP_STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT:
            return &instruction->as.store_property_static_known_own_slot.ic_index;
        case MAL_OP_LOAD_PROPERTY_STATIC_SHAPE_CASE:
        case MAL_OP_GUARD_BASE_CONSTRUCTOR_LAYOUT: {
            i32 offset = instruction->opcode == MAL_OP_LOAD_PROPERTY_STATIC_SHAPE_CASE
                ? instruction->as.load_property_static_shape_case.data_offset
                : instruction->as.guard_base_constructor_layout.data_offset;
            if (offset < 0 || offset > (i32) side_data->count - 2) {
                r->ok = false;
                return nullptr;
            }
            return &side_data->data[offset + 1];
        }
        default:
            return nullptr;
    }
}

static void rd_instruction(Rd *r, MalInstruction *instruction, I32Builder *side_data) {
    rd_instruction_operands(r, instruction, side_data);
    if (!r->ok) return;
    i32 *index = rd_property_cache_index(r, instruction, side_data);
    if (index != nullptr) *index = rd_i32(r);
}

static bool mal_loaded_static_query_valid(const MalRuntimeImage *image, const MalFunction *fn, const MalInstruction *instruction) {
    i32 side_offset = instruction->as.query_static_data.data_offset;
    if (side_offset < 0 || side_offset >= fn->instruction_data_count - 1) return false;
    i32 offset = fn->instruction_data[side_offset];
    i32 kind = fn->instruction_data[side_offset + 1];
    i32 registers[] = { instruction->as.query_static_data.dst, instruction->as.query_static_data.needle, instruction->as.query_static_data.from_index };
    for (usize index = 0; index < sizeof(registers) / sizeof(registers[0]); index++)
        if (registers[index] < 0 || registers[index] >= fn->register_count) return false;
    if (kind < 0 || kind > 3 || offset < 0 || offset >= image->literal_template_data_count - 1) return false;
    const u32 *data = image->literal_template_data;
    u32 position = (u32) offset, end = (u32) image->literal_template_data_count;
    if (data[position++] != MAL_LITERAL_ARRAY) return false;
    u32 length = data[position++];
    if (length > end - position) return false;
    for (u32 index = 0; index < length; index++) {
        if (position >= end) return false;
        u32 tag = data[position++];
        if (kind == 1 && tag != MAL_LITERAL_STRING) return false;
        u32 words = 0;
        switch (tag) {
            case MAL_LITERAL_NULL: case MAL_LITERAL_FALSE: case MAL_LITERAL_TRUE:
            case MAL_LITERAL_HOLE: case MAL_LITERAL_UNDEFINED: break;
            case MAL_LITERAL_I32: words = 1; break;
            case MAL_LITERAL_F64: words = 2; break;
            case MAL_LITERAL_STRING:
                if (position >= end || data[position] >= (u32) image->string_constant_count) return false;
                words = 1; break;
            case MAL_LITERAL_BIGINT:
                if (position >= end || data[position] >= (u32) image->bigint_constant_count) return false;
                words = 1; break;
            default: return false;
        }
        if (words > end - position) return false;
        position += words;
    }
    return true;
}

static bool mal_loaded_instruction_writes_register(
    const MalInstruction *instruction, i32 target_register
) {
#define MAL_WRITES_DST(opcode, member) \
    case opcode: return instruction->as.member.dst == target_register
    switch (instruction->opcode) {
        MAL_WRITES_DST(MAL_OP_MOVE, move);
        MAL_WRITES_DST(MAL_OP_BASE_CONSTRUCT_RESULT, base_construct_result);
        MAL_WRITES_DST(MAL_OP_CREATE_NUMBER, create_number);
        MAL_WRITES_DST(MAL_OP_CREATE_F64, create_f64);
        MAL_WRITES_DST(MAL_OP_CREATE_BOOLEAN, create_boolean);
        MAL_WRITES_DST(MAL_OP_CREATE_STRING, create_string);
        MAL_WRITES_DST(MAL_OP_CREATE_BIGINT, create_bigint);
        MAL_WRITES_DST(MAL_OP_CREATE_OBJECT, create_object);
        MAL_WRITES_DST(
            MAL_OP_CREATE_BASE_CONSTRUCT_RECEIVER,
            create_base_construct_receiver);
        MAL_WRITES_DST(MAL_OP_CREATE_OBJECT_SHAPED, create_object_shaped);
        MAL_WRITES_DST(MAL_OP_CREATE_ARRAY, create_array);
        MAL_WRITES_DST(MAL_OP_CREATE_ARRAY_FROM_ITERABLE, create_array_from_iterable);
        MAL_WRITES_DST(MAL_OP_INSTANTIATE_LITERAL_TEMPLATE, instantiate_literal_template);
        MAL_WRITES_DST(MAL_OP_QUERY_STATIC_DATA, query_static_data);
        MAL_WRITES_DST(MAL_OP_GET_OWN_DESCRIPTOR_VALUE, get_own_descriptor_value);
        MAL_WRITES_DST(MAL_OP_CREATE_MODULE_NAMESPACE, create_module_namespace);
        MAL_WRITES_DST(MAL_OP_CREATE_TEMPLATE_OBJECT, create_template_object);
        MAL_WRITES_DST(MAL_OP_CREATE_UNDEFINED, create_undefined);
        MAL_WRITES_DST(MAL_OP_CREATE_EMPTY, create_empty);
        MAL_WRITES_DST(MAL_OP_CREATE_NULL, create_null);
        MAL_WRITES_DST(MAL_OP_CREATE_FUNCTION, create_function);
        MAL_WRITES_DST(MAL_OP_CREATE_ARGUMENTS_OBJECT, create_arguments_object);
        MAL_WRITES_DST(MAL_OP_LOAD_ARGUMENT_COUNT, load_argument_count);
        MAL_WRITES_DST(MAL_OP_LOAD_ARGUMENT, load_argument);
        MAL_WRITES_DST(MAL_OP_LOAD_DYNAMIC_ARGUMENT, load_dynamic_argument);
        case MAL_OP_LOAD_STATIC_ARGUMENT:
            return instruction->as.load_static_argument.dst == target_register ||
                instruction->as.load_static_argument.fallback == target_register;
        case MAL_OP_CHECKED_INT32_ADD:
            return instruction->as.checked_int32_add.dst == target_register ||
                instruction->as.checked_int32_add.success == target_register;
        case MAL_OP_PROBE_READ:
            return instruction->as.probe_read.dst == target_register || instruction->as.probe_read.success == target_register;
        MAL_WRITES_DST(MAL_OP_GUARD_SERVICE_EPOCH, guard_service_epoch);
        MAL_WRITES_DST(MAL_OP_READ_SERVICE_EPOCH, read_service_epoch);
        MAL_WRITES_DST(MAL_OP_GUARD_SEMANTIC_EPOCH, guard_semantic_epoch);
        MAL_WRITES_DST(MAL_OP_LOAD_THIS, load_this);
        MAL_WRITES_DST(MAL_OP_LOAD_NEW_TARGET, load_new_target);
        MAL_WRITES_DST(MAL_OP_LOAD_CALLEE, load_callee);
        MAL_WRITES_DST(MAL_OP_CALL, call);
        MAL_WRITES_DST(MAL_OP_CALL_KNOWN, call_known);
        MAL_WRITES_DST(MAL_OP_BUILTIN_ERROR, builtin_error);
        MAL_WRITES_DST(MAL_OP_PRECISE_NUMBER_SUM, precise_number_sum);
        MAL_WRITES_DST(MAL_OP_STRING_CONCAT_LENGTH, string_concat_length);
        MAL_WRITES_DST(MAL_OP_CONCAT_STRINGS, concat_strings);
        MAL_WRITES_DST(MAL_OP_PREPARED_STRING_COMPARE, prepared_string_compare);
        MAL_WRITES_DST(MAL_OP_CONSTRUCT, construct);
        MAL_WRITES_DST(MAL_OP_CATCH, caught);
        MAL_WRITES_DST(MAL_OP_ENV_SAVE, env_save);
        MAL_WRITES_DST(MAL_OP_LOAD_INTRINSIC, load_intrinsic);
        MAL_WRITES_DST(MAL_OP_LOAD_PRIMORDIAL, load_intrinsic);
        MAL_WRITES_DST(MAL_OP_LOAD_CAPTURED, load_captured);
        MAL_WRITES_DST(MAL_OP_GUARD_FUNCTION_INDEX, guard_function_index);
        MAL_WRITES_DST(MAL_OP_GUARD_BOUND_FUNCTION, guard_bound_function);
        MAL_WRITES_DST(MAL_OP_GUARD_CLOSURE_ENVIRONMENT, guard_closure_environment);
        MAL_WRITES_DST(MAL_OP_LOAD_BOUND_FUNCTION_SLOT, load_bound_function_slot);
        MAL_WRITES_DST(
            MAL_OP_GUARD_BASE_CONSTRUCTOR_LAYOUT,
            guard_base_constructor_layout);
        MAL_WRITES_DST(MAL_OP_LOAD_GLOBAL_INDEX, load_global_index);
        MAL_WRITES_DST(MAL_OP_LOAD_GLOBAL, load_global);
        MAL_WRITES_DST(MAL_OP_LOAD_PROPERTY, load_property);
        MAL_WRITES_DST(MAL_OP_LOAD_PROPERTY_STATIC, load_property_static);
        MAL_WRITES_DST(MAL_OP_LOAD_PROPERTY_STATIC_ARRAY_LENGTH, load_property_static);
        MAL_WRITES_DST(
            MAL_OP_LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT,
            load_property_static_known_own_slot);
        MAL_WRITES_DST(MAL_OP_SELECT_SHAPE_CASE, select_shape_case);
        MAL_WRITES_DST(
            MAL_OP_LOAD_PROPERTY_STATIC_SHAPE_CASE,
            load_property_static_shape_case);
        MAL_WRITES_DST(MAL_OP_DELETE_PROPERTY, delete_property);
        MAL_WRITES_DST(MAL_OP_TO_PROPERTY_KEY, to_property_key);
        MAL_WRITES_DST(MAL_OP_LOAD_PRIVATE, load_private);
        MAL_WRITES_DST(MAL_OP_HAS_PRIVATE, has_private);
        MAL_WRITES_DST(MAL_OP_LOAD_SUPER_PROPERTY, load_super_property);
        MAL_WRITES_DST(MAL_OP_LOAD_PROTOTYPE, load_prototype);
        MAL_WRITES_DST(MAL_OP_FOR_IN_KEYS, for_in_keys);
        MAL_WRITES_DST(MAL_OP_FOR_IN_HAS, for_in_has);
        MAL_WRITES_DST(MAL_OP_CALL_SPREAD, call_spread);
        MAL_WRITES_DST(MAL_OP_CALL_SPREAD_ITERABLE, call_spread_iterable);
        MAL_WRITES_DST(MAL_OP_CALL_REST_ARGUMENTS, call_rest_arguments);
        MAL_WRITES_DST(MAL_OP_CONSTRUCT_REST_ARGUMENTS, call_rest_arguments);
        MAL_WRITES_DST(MAL_OP_CONSTRUCT_SPREAD, construct_spread);
        MAL_WRITES_DST(MAL_OP_CONSTRUCT_SPREAD_ITERABLE, construct_spread_iterable);
        MAL_WRITES_DST(MAL_OP_CONSTRUCT_SUPER, construct_super);
        MAL_WRITES_DST(MAL_OP_CONSTRUCT_SUPER_FORWARD, construct_super_forward);
        MAL_WRITES_DST(MAL_OP_CONSTRUCT_SUPER_SPREAD, construct_super_spread);
        MAL_WRITES_DST(MAL_OP_CONSTRUCT_SUPER_EXPLICIT, construct_super_explicit);
        MAL_WRITES_DST(MAL_OP_CREATE_PRIVATE_NAME, create_private_name);
        MAL_WRITES_DST(MAL_OP_LOAD_UNDECLARED, load_undeclared);
        MAL_WRITES_DST(MAL_OP_LOAD_GLOBAL_PROPERTY, load_global_property);
        MAL_WRITES_DST(MAL_OP_GLOBAL_BINDING_QUERY, global_binding_query);
        MAL_WRITES_DST(MAL_OP_WITH_GET, with_get);
        MAL_WRITES_DST(MAL_OP_WITH_CAPTURE_OBJECT, with_capture_object);
        case MAL_OP_WITH_RESOLVE_BASE:
            return instruction->as.with_resolve_base.dst == target_register ||
                instruction->as.with_resolve_base.kind_dst == target_register;
        MAL_WRITES_DST(MAL_OP_IS_EMPTY, is_empty);
        MAL_WRITES_DST(MAL_OP_CREATE_REST_ARGUMENTS, create_rest_arguments);
        MAL_WRITES_DST(MAL_OP_ARRAY_REST, array_rest);
        MAL_WRITES_DST(MAL_OP_COPY_DATA_PROPERTIES, copy_data_properties);
        MAL_WRITES_DST(MAL_OP_BINARY, binary);
        MAL_WRITES_DST(MAL_OP_UNARY, unary);
        MAL_WRITES_DST(MAL_OP_MATH_UNARY_NUMBER, math_unary_number);
        MAL_WRITES_DST(MAL_OP_MATH_BINARY_NUMBER, math_binary_number);
        MAL_WRITES_DST(MAL_OP_TYPEOF_COMPARE, typeof_compare);
        case MAL_OP_YIELD:
            return instruction->as.yield.value_dst == target_register ||
                instruction->as.yield.mode_dst == target_register;
        case MAL_OP_AWAIT:
            return instruction->as.await.value_dst == target_register ||
                instruction->as.await.mode_dst == target_register;
        case MAL_OP_GET_ITERATOR:
            return instruction->as.get_iterator.iterator_dst == target_register ||
                instruction->as.get_iterator.next_dst == target_register;
        case MAL_OP_GET_ASYNC_ITERATOR:
            return instruction->as.get_async_iterator.iterator_dst == target_register ||
                instruction->as.get_async_iterator.next_dst == target_register;
        case MAL_OP_ITERATOR_NEXT:
            return instruction->as.iterator_next.result_dst == target_register;
        case MAL_OP_ITERATOR_STEP:
            return instruction->as.iterator_step.value_dst == target_register ||
                instruction->as.iterator_step.done_dst == target_register;
        case MAL_OP_WITH_SET:
            return instruction->as.with_set.found == target_register;
        default:
            return false;
    }
#undef MAL_WRITES_DST
}

static const MalInstruction *mal_loaded_latest_definition(
    const MalFunction *fn, i32 target_register, i32 before_ip
) {
    for (i32 ip = before_ip - 1; ip >= 0; ip--) {
        const MalInstruction *instruction = &fn->instructions[ip];
        if (mal_loaded_instruction_writes_register(instruction, target_register)) {
            return instruction;
        }
    }
    return nullptr;
}

static bool mal_loaded_static_property_matches(
    const MalFunction *fn,
    const MalString *strings,
    u32 string_count,
    i32 ip,
    i32 object,
    const char *name
) {
    if (ip < 0 || ip >= fn->instruction_count) return false;
    const MalInstruction *property = &fn->instructions[ip];
    if (property->opcode != MAL_OP_LOAD_PROPERTY_STATIC ||
        property->as.load_property_static.object != object) return false;
    i32 string_index = property->as.load_property_static.string_index;
    if (string_index < 0 || string_index >= (i32) string_count) return false;
    const MalString *string = &strings[string_index];
    usize length = strlen(name);
    if (string->length != length) return false;
    for (usize index = 0; index < length; index++) {
        if (mal_string_flat_code_unit_at(string, index) != (u8) name[index]) return false;
    }
    return true;
}

/*
 * Re-check a region's Core property placement. Placement is Core metadata: only a
 * compiled backend acts on it by skipping the load on the fast path, so the
 * interpreter needs no behavior here. What the image must still prove is what
 * corruption or a stale writer could break — a deferred load produces the call's
 * callee and shares its handler coverage, so its throw is caught where it was.
 */
static bool mal_loaded_property_placement_holds(
    const MalFunction *fn, u8 placement, i32 property_ip, i32 call_ip
) {
    if (placement == 0) return true;
    if (placement != 1) return false;
    if (property_ip < 0 || property_ip >= fn->instruction_count) return false;
    if (call_ip < 0 || call_ip >= fn->instruction_count) return false;
    const MalInstruction *property = &fn->instructions[property_ip];
    const MalInstruction *call = &fn->instructions[call_ip];
    if (property->opcode != MAL_OP_LOAD_PROPERTY_STATIC || call->opcode != MAL_OP_CALL) {
        return false;
    }
    if (call->as.call.callee != property->as.load_property_static.dst) return false;
    for (i32 handler = 0; handler < fn->handler_count; handler++) {
        const MalExceptionHandler *entry = &fn->handlers[handler];
        bool covers_property = property_ip >= entry->start_ip && property_ip < entry->end_ip;
        bool covers_call = call_ip >= entry->start_ip && call_ip < entry->end_ip;
        if (covers_property != covers_call) return false;
    }
    return true;
}

static i32 argument_retention_limit(const MalFunction *fn) {
    i32 limit = -1;
    for (i32 i = fn->argument_snapshot_count; i < fn->instruction_count; i++) {
        const MalInstruction *instruction = &fn->instructions[i];
        if (instruction->opcode == MAL_OP_CREATE_ARGUMENTS_OBJECT ||
            instruction->opcode == MAL_OP_CREATE_REST_ARGUMENTS ||
            instruction->opcode == MAL_OP_CONSTRUCT_SUPER_FORWARD ||
            instruction->opcode == MAL_OP_LOAD_ARGUMENT ||
            instruction->opcode == MAL_OP_LOAD_DYNAMIC_ARGUMENT) {
            return INT32_MAX;
        }
        if ((instruction->opcode == MAL_OP_CALL_REST_ARGUMENTS ||
             instruction->opcode == MAL_OP_CONSTRUCT_REST_ARGUMENTS) &&
            (fn->instruction_data[instruction->as.call_rest_arguments.data_offset + 2] &
             MAL_REST_FORWARD_POSITIONAL) == 0) {
            return INT32_MAX;
        }
        if (instruction->opcode == MAL_OP_LOAD_STATIC_ARGUMENT &&
            instruction->as.load_static_argument.index > limit) {
            limit = instruction->as.load_static_argument.index;
        }
    }
    return limit;
}

static const char *rd_source_builtin_text(MalLoadedRuntimeImage *loaded, Rd *reader, bool module_id) {
    u32 length = rd_count(reader, 1);
    char *text = arena_array(loaded, reader, (usize) length + 1, sizeof(char), alignof(char));
    for (u32 i = 0; reader->ok && i < length; i++) {
        text[i] = (char) rd_u8(reader);
        if (text[i] == '\0') reader->ok = false;
    }
    if (!reader->ok) return nullptr;
    text[length] = '\0';
    if (length == 0 || (module_id && (length <= 5 || strncmp(text, "node:", 5) != 0))) reader->ok = false;
    if (module_id) for (u32 i = 5; reader->ok && i < length; i++) {
        unsigned char c = (unsigned char) text[i];
        if (!((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
              (c >= '0' && c <= '9') || c == '_' || c == '.' || c == '/' || c == '-')) reader->ok = false;
    }
    return text;
}

static void rd_function(MalLoadedRuntimeImage *L, Rd *r, MalFunction *fn, bool debug) {
    fn->name_string_index = rd_i32(r);
    u8 kind = rd_u8(r);
    switch (kind) {
        case 1:
            fn->kind = MAL_FUNCTION_KIND_GENERATOR;
            break;
        case 2:
            fn->kind = MAL_FUNCTION_KIND_ASYNC;
            break;
        case 3:
            fn->kind = MAL_FUNCTION_KIND_ASYNC_GENERATOR;
            break;
        default:
            fn->kind = MAL_FUNCTION_KIND_NORMAL;
            break;
    }
    fn->strict = rd_u8(r) != 0;
    fn->gc_safepoints_trusted = false;
    fn->needs_arguments = rd_u8(r) != 0;
    fn->is_derived_constructor = rd_u8(r) != 0;
    fn->is_class_constructor = rd_u8(r) != 0;
    fn->constructor_slot_reserve = rd_u8(r);
    fn->has_prototype = rd_u8(r) != 0;
    fn->mapped_arguments = rd_u8(r) != 0;
    fn->argument_snapshot_count = (i32) rd_count(r, 1);
    u32 argument_snapshot_plan_count = rd_count(r, 2);
    fn->argument_snapshot_plan_count = (i32) argument_snapshot_plan_count;
    MalArgumentSnapshotMove *argument_snapshot_plan = arena_array(
        L, r, argument_snapshot_plan_count, sizeof(MalArgumentSnapshotMove),
        alignof(MalArgumentSnapshotMove));
    for (u32 i = 0; r->ok && i < argument_snapshot_plan_count; i++) {
        argument_snapshot_plan[i].destination = rd_i32(r);
        argument_snapshot_plan[i].source = rd_i32(r);
    }
    fn->argument_snapshot_plan = argument_snapshot_plan;
    u32 mapped_argument_count = rd_count(r, 1);
    fn->mapped_argument_count = (i32) mapped_argument_count;
    i32 *mapped_argument_slots = arena_array(
        L, r, mapped_argument_count, sizeof(i32), alignof(i32));
    for (u32 i = 0; r->ok && i < mapped_argument_count; i++) {
        mapped_argument_slots[i] = rd_i32(r);
    }
    fn->mapped_argument_slots = mapped_argument_slots;
    fn->parameter_count = rd_i32(r);
    fn->length = rd_i32(r);
    fn->register_count = rd_i32(r);
    fn->captured_count = rd_i32(r);
    fn->closure_captures = nullptr;
    fn->closure_capture_owner_count = -1;
    fn->file_index = rd_i32(r);
    fn->property_ic_count = (i32) rd_count(r, 1);
    fn->literal_shape_count = (i32) rd_count(r, 1);
    if (fn->parameter_count < 0 || fn->register_count < fn->parameter_count ||
        fn->argument_snapshot_count > fn->register_count - fn->parameter_count ||
        fn->captured_count < 0 || fn->mapped_argument_count > fn->parameter_count ||
        fn->constructor_slot_reserve > MAL_SHAPE_MAX_INLINE_SLOTS ||
        (fn->constructor_slot_reserve != 0 &&
         (fn->kind != MAL_FUNCTION_KIND_NORMAL ||
          (!fn->is_class_constructor && (fn->is_derived_constructor || !fn->has_prototype)))) ||
        (!fn->mapped_arguments && fn->mapped_argument_count != 0) ||
        (fn->mapped_arguments && fn->strict)) {
        r->ok = false;
        return;
    }
    for (i32 i = 0; i < fn->mapped_argument_count; i++) {
        if (fn->mapped_argument_slots[i] < -1 ||
            fn->mapped_argument_slots[i] >= fn->captured_count) {
            r->ok = false;
            return;
        }
    }
    fn->compiled = nullptr; // loaded code is always interpreted

    u32 instruction_count = rd_count(r, 1);
    fn->instruction_count = (i32) instruction_count;
    MalInstruction *instructions = arena_array(
        L, r, instruction_count, sizeof(MalInstruction), alignof(MalInstruction));
    I32Builder side_data = {0};
    for (u32 i = 0; r->ok && i < instruction_count; i++) {
        rd_instruction(r, &instructions[i], &side_data);
    }
    bool *property_cache_seen = fn->property_ic_count > 0
        ? calloc((usize) fn->property_ic_count, sizeof(bool))
        : nullptr;
    bool *literal_shape_seen = fn->literal_shape_count > 0
        ? calloc((usize) fn->literal_shape_count, sizeof(bool))
        : nullptr;
    if ((fn->property_ic_count > 0 && property_cache_seen == nullptr) ||
        (fn->literal_shape_count > 0 && literal_shape_seen == nullptr)) {
        r->ok = false;
    }
    for (u32 i = 0; r->ok && i < instruction_count; i++) {
        i32 *property_index = rd_property_cache_index(r, &instructions[i], &side_data);
        if (property_index != nullptr) {
            i32 index = *property_index;
            if (index < 0 || index >= fn->property_ic_count || property_cache_seen[index]) {
                r->ok = false;
                break;
            }
            property_cache_seen[index] = true;
        }
        if (instructions[i].opcode == MAL_OP_CREATE_OBJECT_SHAPED) {
            i32 index = instructions[i].as.create_object_shaped.shape_cache_index;
            if (index < 0 || index >= fn->literal_shape_count || literal_shape_seen[index]) {
                r->ok = false;
                break;
            }
            literal_shape_seen[index] = true;
            const i32 *data = side_data.data + instructions[i].as.create_object_shaped.data_offset;
            for (i32 key = 0; key < data[0]; key++) {
                i32 selector = data[key + 1];
                if (selector >= L->runtime_image.string_constant_count ||
                    (selector < 0 && ~selector >= MAL_KNOWN_PRIMORDIAL_COUNT)) {
                    r->ok = false;
                    break;
                }
            }
        }
    }
    free(property_cache_seen);
    free(literal_shape_seen);
    fn->instructions = instructions;
    fn->argument_retention_limit = -1;
    if ((u32) fn->argument_snapshot_count > instruction_count) {
        r->ok = false;
    }
    for (i32 i = 0; r->ok && i < fn->argument_snapshot_count; i++) {
        MalOpcode opcode = instructions[i].opcode;
        if (opcode != MAL_OP_LOAD_ARGUMENT_COUNT && opcode != MAL_OP_LOAD_ARGUMENT) {
            r->ok = false;
            continue;
        }
        i32 destination = opcode == MAL_OP_LOAD_ARGUMENT_COUNT
            ? instructions[i].as.load_argument_count.dst
            : instructions[i].as.load_argument.dst;
        if (destination != fn->parameter_count + i) {
            r->ok = false;
        }
    }
    if (r->ok && (u32) fn->argument_snapshot_count < instruction_count) {
        MalOpcode opcode = instructions[fn->argument_snapshot_count].opcode;
        if (opcode == MAL_OP_LOAD_ARGUMENT_COUNT || opcode == MAL_OP_LOAD_ARGUMENT) {
            r->ok = false;
        }
    }
    if (r->ok && (
        (u32) fn->argument_snapshot_count > UINT32_MAX / 2 ||
        argument_snapshot_plan_count < (u32) fn->argument_snapshot_count ||
        argument_snapshot_plan_count > (u32) fn->argument_snapshot_count * 2
    )) {
        r->ok = false;
    }
    bool *snapshot_destinations = fn->argument_snapshot_count > 0
        ? calloc((usize) fn->argument_snapshot_count, sizeof(bool))
        : nullptr;
    if (r->ok && fn->argument_snapshot_count > 0 && snapshot_destinations == nullptr) {
        r->ok = false;
    }
    bool scratch_live = false;
    i32 scratch_destination = -1;
    i32 scratch_source = -1;
    i32 destination_writes = 0;
    for (u32 i = 0; r->ok && i < argument_snapshot_plan_count; i++) {
        i32 destination = argument_snapshot_plan[i].destination;
        i32 source = argument_snapshot_plan[i].source;
        if (destination < 0) {
            i32 saved_destination = ~destination;
            if (scratch_live || source < 0 || saved_destination < fn->parameter_count ||
                saved_destination >= fn->parameter_count + fn->argument_snapshot_count) {
                r->ok = false;
                break;
            }
            i32 dense_index = saved_destination - fn->parameter_count;
            const MalInstruction *snapshot = &instructions[dense_index];
            if (snapshot->opcode != MAL_OP_LOAD_ARGUMENT ||
                snapshot->as.load_argument.index != source ||
                (source >= fn->parameter_count &&
                 source < fn->parameter_count + fn->argument_snapshot_count &&
                 snapshot_destinations[source - fn->parameter_count])) {
                r->ok = false;
                break;
            }
            scratch_live = true;
            scratch_destination = saved_destination;
            scratch_source = source;
            continue;
        }
        if (destination < fn->parameter_count ||
            destination >= fn->parameter_count + fn->argument_snapshot_count ||
            (source < 0 && source != MAL_ARGUMENT_SNAPSHOT_SOURCE_COUNT &&
             source != MAL_ARGUMENT_SNAPSHOT_SOURCE_SCRATCH)) {
            r->ok = false;
            break;
        }
        if (source == MAL_ARGUMENT_SNAPSHOT_SOURCE_SCRATCH) {
            if (!scratch_live || destination != scratch_destination) {
                r->ok = false;
                break;
            }
            scratch_live = false;
            scratch_destination = -1;
        } else if (source >= fn->parameter_count &&
                   source < fn->parameter_count + fn->argument_snapshot_count &&
                   snapshot_destinations[source - fn->parameter_count]) {
            // This aliased argument slot has already been overwritten by an
            // earlier destination write, so the plan is not a parallel move.
            r->ok = false;
            break;
        }
        i32 dense_index = destination - fn->parameter_count;
        const MalInstruction *snapshot = &instructions[dense_index];
        i32 expected_source = snapshot->opcode == MAL_OP_LOAD_ARGUMENT_COUNT
            ? MAL_ARGUMENT_SNAPSHOT_SOURCE_COUNT
            : snapshot->as.load_argument.index;
        i32 actual_source = source == MAL_ARGUMENT_SNAPSHOT_SOURCE_SCRATCH
            ? scratch_source
            : source;
        if (actual_source != expected_source) {
            r->ok = false;
            break;
        }
        if (snapshot_destinations[dense_index]) {
            r->ok = false;
            break;
        }
        snapshot_destinations[dense_index] = true;
        destination_writes++;
        if (source == MAL_ARGUMENT_SNAPSHOT_SOURCE_SCRATCH) {
            scratch_source = -1;
        }
    }
    if (r->ok && (scratch_live || destination_writes != fn->argument_snapshot_count)) {
        r->ok = false;
    }
    free(snapshot_destinations);
    i32 *instruction_data = arena_array(
        L, r, side_data.count, sizeof(i32), alignof(i32));
    if (r->ok && side_data.count > 0) {
        memcpy(instruction_data, side_data.data, side_data.count * sizeof(i32));
    }
    free(side_data.data);
    fn->instruction_data_count = (i32) side_data.count;
    fn->instruction_data = instruction_data;
    if (r->ok) {
        fn->argument_retention_limit = argument_retention_limit(fn);
        if ((fn->argument_retention_limit >= 0) != fn->needs_arguments) {
            r->ok = false;
        }
    }
    // `inlineInterpreterCall` in emit-program-image.ts mirrors this for static images.
    fn->inline_interp_call = fn->kind == MAL_FUNCTION_KIND_NORMAL &&
        !fn->is_class_constructor && !fn->needs_arguments &&
        fn->argument_snapshot_count == 0 && fn->captured_count == 0;

    u32 gc_safepoint_count = rd_count(r, 2);
    I32Builder gc_safepoints = {0};
    // The [ip, offset] index leads the rows, as MalFunction.gc_safepoints describes.
    if (i32_builder_reserve(&gc_safepoints, r, (usize) gc_safepoint_count * 2)) {
        gc_safepoints.count = (usize) gc_safepoint_count * 2;
    }
    i32 previous_ip = -1;
    for (u32 i = 0; r->ok && i < gc_safepoint_count; i++) {
        i32 instruction_ip = rd_i32(r);
        u32 root_count = rd_count(r, 1);
        if (instruction_ip <= previous_ip || instruction_ip < 0 ||
            instruction_ip >= fn->instruction_count ||
            root_count > (u32) fn->register_count ||
            !i32_builder_reserve(&gc_safepoints, r, (usize) root_count + 1)) {
            r->ok = false;
            break;
        }
        previous_ip = instruction_ip;
        gc_safepoints.data[2 * (usize) i] = instruction_ip;
        gc_safepoints.data[2 * (usize) i + 1] = (i32) gc_safepoints.count;
        gc_safepoints.data[gc_safepoints.count++] = (i32) root_count;
        usize root_base = gc_safepoints.count;
        i32 previous_register = -1;
        for (u32 root = 0; r->ok && root < root_count; root++) {
            i32 reg = rd_i32(r);
            if (reg <= previous_register || reg < 0 || reg >= fn->register_count) {
                r->ok = false;
                break;
            }
            previous_register = reg;
            gc_safepoints.data[gc_safepoints.count++] = reg;
        }
        u32 clear_count = rd_count(r, 1);
        if (clear_count > root_count ||
            !i32_builder_reserve(&gc_safepoints, r, (usize) clear_count + 1)) {
            r->ok = false;
            break;
        }
        gc_safepoints.data[gc_safepoints.count++] = (i32) clear_count;
        previous_register = -1;
        u32 root_cursor = 0;
        for (u32 clear = 0; r->ok && clear < clear_count; clear++) {
            i32 reg = rd_i32(r);
            while (root_cursor < root_count &&
                   gc_safepoints.data[root_base + root_cursor] < reg) {
                root_cursor++;
            }
            if (root_cursor == root_count ||
                gc_safepoints.data[root_base + root_cursor] != reg ||
                reg <= previous_register) {
                r->ok = false;
                break;
            }
            previous_register = reg;
            gc_safepoints.data[gc_safepoints.count++] = reg;
        }
    }
    i32 *gc_safepoint_data = arena_array(
        L, r, gc_safepoints.count, sizeof(i32), alignof(i32));
    if (r->ok && gc_safepoints.count > 0) {
        memcpy(
            gc_safepoint_data,
            gc_safepoints.data,
            gc_safepoints.count * sizeof(i32));
    }
    free(gc_safepoints.data);
    fn->gc_safepoint_count = (i32) gc_safepoint_count;
    fn->gc_safepoints = gc_safepoint_data;

    u32 handler_count = rd_count(r, 3);
    fn->handler_count = (i32) handler_count;
    MalExceptionHandler *handlers = arena_array(
        L, r, handler_count, sizeof(MalExceptionHandler), alignof(MalExceptionHandler));
    for (u32 i = 0; r->ok && i < handler_count; i++) {
        handlers[i].start_ip = rd_i32(r);
        handlers[i].end_ip = rd_i32(r);
        handlers[i].handler_ip = rd_i32(r);
    }
    fn->handlers = handlers;

    u32 run_count = rd_count(r, 2);
    fn->position_count = (i32) run_count;
    MalLineEntry *positions = arena_array(
        L, r, run_count, sizeof(MalLineEntry), alignof(MalLineEntry));
    for (u32 i = 0; r->ok && i < run_count; i++) {
        positions[i].start_ip = rd_i32(r);
        positions[i].pos_id = rd_i32(r);
    }
    fn->positions = positions;

    if (!debug) {
        fn->file_index = 0;
        fn->position_count = 0;
        fn->positions = nullptr;
    }
}

static i32 mal_loaded_known_own_slot_offset(const MalInstruction *instruction) {
    if (instruction->opcode == MAL_OP_LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT) {
        return instruction->as.load_property_static_known_own_slot.data_offset;
    }
    if (instruction->opcode == MAL_OP_STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT) {
        return instruction->as.store_property_static_known_own_slot.data_offset;
    }
    return -1;
}

static const MalPrecompiledLiteralShape *mal_loaded_literal_shape(
    const MalRuntimeImage *program, i32 function_index, i32 shape_cache_index
) {
    const MalPrecompiledLiteralShape *result = nullptr;
    for (i32 index = 0; index < program->precompiled_literal_shape_count; index++) {
        const MalPrecompiledLiteralShape *candidate =
            &program->precompiled_literal_shapes[index];
        if (candidate->function_index != function_index ||
            candidate->shape_cache_index != shape_cache_index) {
            continue;
        }
        if (result != nullptr) return nullptr;
        result = candidate;
    }
    return result;
}

static bool mal_loaded_shape_key_is_named(const MalString *string) {
    static const char proto[] = "__proto__";
    if (string->length == sizeof(proto) - 1) {
        bool equal = true;
        for (usize index = 0; index < sizeof(proto) - 1; index++) {
            if (mal_string_flat_code_unit_at(string, index) != (u8) proto[index]) {
                equal = false;
                break;
            }
        }
        if (equal) return false;
    }
    if (string->length == 0 ||
        (string->length > 1 && mal_string_flat_code_unit_at(string, 0) == (c16) '0')) {
        return true;
    }
    u64 value = 0;
    for (usize index = 0; index < string->length; index++) {
        c16 unit = mal_string_flat_code_unit_at(string, index);
        if (unit < (c16) '0' || unit > (c16) '9') return true;
        value = value * 10 + (u64) (unit - (c16) '0');
        if (value > UINT32_MAX) return true;
    }
    return value == UINT32_MAX;
}

static bool mal_loaded_strings_equal(const MalString *left, const MalString *right) {
    if (left->length != right->length) return false;
    for (usize index = 0; index < left->length; index++) {
        if (mal_string_flat_code_unit_at(left, index) != mal_string_flat_code_unit_at(right, index)) {
            return false;
        }
    }
    return true;
}

/**
 * Links name this image's own globals and CommonJS modules. Each import claims one
 * slot the splice aliases, and CommonJS imports number the ids that follow the
 * image's own modules, where the splice appends their registry entries.
 */
static bool mal_loaded_module_links_valid(const MalRuntimeImage *def) {
    i32 cjs_imports = 0;
    for (i32 index = 0; index < def->module_import_count; index++) {
        if (def->module_imports[index].kind == MAL_MODULE_LINK_CJS) cjs_imports++;
    }
    bool *claimed = calloc((usize) def->global_count + (usize) cjs_imports + 1, sizeof(bool));
    if (claimed == nullptr) return false;
    bool valid = true;
    for (i32 index = 0; valid && index < def->module_import_count; index++) {
        const MalModuleLink *link = &def->module_imports[index];
        i32 claim;
        if (link->kind == MAL_MODULE_LINK_CJS) {
            i32 ordinal = link->slot - def->cjs_module_count;
            valid = ordinal >= 0 && ordinal < cjs_imports;
            claim = def->global_count + ordinal;
        } else {
            valid = link->kind >= MAL_MODULE_LINK_BINDING &&
                link->kind <= MAL_MODULE_LINK_NAMESPACE && link->slot >= 0 &&
                link->slot < def->global_count;
            claim = link->slot;
        }
        if (valid) {
            valid = !claimed[claim];
            claimed[claim] = true;
        }
    }
    for (i32 index = 0; valid && index < def->module_export_count; index++) {
        const MalModuleLink *link = &def->module_exports[index];
        valid = link->kind == MAL_MODULE_LINK_CJS
            ? link->slot >= 0 && link->slot < def->cjs_module_count
            : link->kind >= MAL_MODULE_LINK_BINDING && link->kind <= MAL_MODULE_LINK_NAMESPACE &&
                link->slot >= 0 && link->slot < def->global_count;
    }
    free(claimed);
    return valid;
}

/** A splice remaps every global slot an instruction names, so each must exist. */
static bool mal_loaded_global_operands_valid(
    const MalFunction *owner, const MalInstruction *instruction, i32 global_count
) {
    i32 slot;
    switch (instruction->opcode) {
        case MAL_OP_LOAD_GLOBAL_INDEX:
            slot = instruction->as.load_global_index.index;
            break;
        case MAL_OP_LOAD_GLOBAL:
            slot = instruction->as.load_global.index;
            break;
        case MAL_OP_STORE_GLOBAL:
            slot = instruction->as.store_global.index;
            break;
        case MAL_OP_DECLARE_GLOBAL_LEXICAL:
            slot = instruction->as.declare_global_lexical.index;
            break;
        case MAL_OP_INSTANTIATE_LITERAL_TEMPLATE:
            slot = instruction->as.instantiate_literal_template.cache_slot;
            if (slot == -1) return true;
            break;
        case MAL_OP_CREATE_TEMPLATE_OBJECT:
            slot = instruction->as.create_template_object.cache_slot;
            break;
        case MAL_OP_CREATE_MODULE_NAMESPACE: {
            slot = instruction->as.create_module_namespace.cache_slot;
            if (slot < -1 || slot >= global_count) return false;
            const i32 *data =
                &owner->instruction_data[instruction->as.create_module_namespace.data_offset];
            for (i32 index = 0; index < data[0]; index++) {
                i32 export_slot = data[1 + data[0] + index];
                if (export_slot < 0 || export_slot >= global_count) return false;
            }
            return true;
        }
        default:
            return true;
    }
    return slot >= 0 && slot < global_count;
}

static bool mal_loaded_value_operand_valid(
    const MalFunction *owner, u32 string_count, i32 operand
) {
    if (operand >= 0) return operand < owner->register_count;
    if (operand >= MAL_VALUE_OPERAND_TRUE) return true;
    if (operand <= MAL_VALUE_OPERAND_STRING_BASE &&
        operand >= MAL_VALUE_OPERAND_STRING_MIN) {
        return MAL_VALUE_OPERAND_STRING_BASE - operand < (i32) string_count;
    }
    return operand <= MAL_VALUE_OPERAND_I28_BASE &&
        operand >= MAL_VALUE_OPERAND_I28_MIN;
}

static bool mal_loaded_exact_array_length_valid(
    const MalString *strings,
    u32 string_count,
    const MalFunction *owner,
    const MalInstruction *instruction
) {
    i32 dst = instruction->as.load_property_static.dst;
    i32 object = instruction->as.load_property_static.object;
    i32 string_index = instruction->as.load_property_static.string_index;
    if (dst < 0 || dst >= owner->register_count ||
        object < 0 || object >= owner->register_count ||
        string_index < 0 || string_index >= (i32) string_count) {
        return false;
    }
    static const c16 length_key[] = {'l', 'e', 'n', 'g', 't', 'h'};
    const MalString *key = &strings[string_index];
    if (key->length != countof(length_key)) return false;
    for (usize index = 0; index < countof(length_key); index++) {
        if (mal_string_flat_code_unit_at(key, index) != length_key[index]) return false;
    }
    return true;
}

static bool mal_loaded_known_own_slot_valid(
    const MalRuntimeImage *program,
    u32 string_count,
    const MalFunction *owner,
    const MalInstruction *instruction
) {
    i32 offset = mal_loaded_known_own_slot_offset(instruction);
    if (offset < 0 || offset > owner->instruction_data_count - 2) return false;
    const i32 *data = &owner->instruction_data[offset];
    i32 string_index = data[0];
    i32 candidate_count = data[1];
    if (string_index < 0 || string_index >= (i32) string_count ||
        candidate_count < 1 || candidate_count > 4 ||
        offset > owner->instruction_data_count - 2 - candidate_count * 3) {
        return false;
    }
    for (i32 index = 0; index < candidate_count; index++) {
        i32 shape_function_index = data[2 + index * 3];
        i32 shape_cache_index = data[3 + index * 3];
        i32 slot = data[4 + index * 3];
        if (shape_function_index < 0 ||
            shape_function_index >= program->function_count ||
            shape_cache_index < 0 || slot < 0) {
            return false;
        }
        for (i32 previous = 0; previous < index; previous++) {
            if (data[2 + previous * 3] == shape_function_index &&
                data[3 + previous * 3] == shape_cache_index) {
                return false;
            }
        }
        const MalPrecompiledLiteralShape *shape = mal_loaded_literal_shape(
            program, shape_function_index, shape_cache_index);
        if (shape == nullptr || slot >= shape->key_count ||
            shape->key_string_indices[slot] != string_index) {
            return false;
        }
    }
    return true;
}

static bool mal_loaded_shape_case_transparent(const MalInstruction *instruction) {
    switch (instruction->opcode) {
        case MAL_OP_MOVE:
        case MAL_OP_BASE_CONSTRUCT_RESULT:
        case MAL_OP_CREATE_NUMBER:
        case MAL_OP_CREATE_F64:
        case MAL_OP_CREATE_BOOLEAN:
        case MAL_OP_CREATE_UNDEFINED:
        case MAL_OP_CREATE_EMPTY:
        case MAL_OP_CREATE_NULL:
        case MAL_OP_GUARD_FUNCTION_INDEX:
        case MAL_OP_LOAD_CAPTURED:
        case MAL_OP_STORE_CAPTURED:
        case MAL_OP_LOAD_GLOBAL:
        case MAL_OP_STORE_GLOBAL:
        case MAL_OP_LOAD_INTRINSIC:
        case MAL_OP_LOAD_NEW_TARGET:
        case MAL_OP_LOAD_THIS:
        case MAL_OP_SET_THIS:
        case MAL_OP_IS_EMPTY:
        case MAL_OP_TYPEOF_COMPARE:
        case MAL_OP_MATH_UNARY_NUMBER:
        case MAL_OP_MATH_BINARY_NUMBER:
        case MAL_OP_WITH_EXIT:
        case MAL_OP_SELECT_SHAPE_CASE:
            return true;
        default:
            return false;
    }
}

static bool mal_loaded_shape_case_load_valid(
    const MalRuntimeImage *program,
    u32 string_count,
    const MalFunction *fn,
    i32 ip,
    const MalInstruction *selector,
    const MalInstruction *load
) {
    if (selector == nullptr || selector->opcode != MAL_OP_SELECT_SHAPE_CASE ||
        load->opcode != MAL_OP_LOAD_PROPERTY_STATIC_SHAPE_CASE ||
        load->as.load_property_static_shape_case.dst < 0 ||
        load->as.load_property_static_shape_case.dst >= fn->register_count ||
        load->as.load_property_static_shape_case.object < 0 ||
        load->as.load_property_static_shape_case.object >= fn->register_count ||
        load->as.load_property_static_shape_case.shape_case < 0 ||
        load->as.load_property_static_shape_case.shape_case >= fn->register_count ||
        load->as.load_property_static_shape_case.object !=
            selector->as.select_shape_case.object) {
        return false;
    }
    i32 offset = load->as.load_property_static_shape_case.data_offset;
    if (offset < 0 || offset > fn->instruction_data_count - 3) return false;
    const i32 *load_data = &fn->instruction_data[offset];
    i32 string_index = load_data[0];
    i32 slot_count = load_data[2];
    i32 candidate_count = selector->as.select_shape_case.candidate_count;
    if (string_index < 0 || string_index >= (i32) string_count ||
        slot_count != candidate_count || slot_count < 1 || slot_count > 4 ||
        offset > fn->instruction_data_count - 3 - slot_count) {
        return false;
    }
    i32 selector_offset = selector->as.select_shape_case.data_offset;
    if (selector_offset < 0 || candidate_count < 1 || candidate_count > 4 ||
        selector_offset > fn->instruction_data_count - candidate_count * 2) {
        return false;
    }
    const i32 *candidates = &fn->instruction_data[selector_offset];
    for (i32 index = 0; index < candidate_count; index++) {
        i32 function_index = candidates[index * 2];
        i32 shape_cache_index = candidates[index * 2 + 1];
        i32 slot = load_data[3 + index];
        const MalPrecompiledLiteralShape *shape = mal_loaded_literal_shape(
            program, function_index, shape_cache_index);
        if (shape == nullptr || slot < 0 || slot >= shape->key_count ||
            shape->key_string_indices[slot] != string_index) {
            return false;
        }
    }
    const MalInstruction *latest = mal_loaded_latest_definition(
        fn, load->as.load_property_static_shape_case.shape_case, ip);
    return latest == selector;
}

static bool mal_loaded_shape_case_selector_valid(
    const MalRuntimeImage *program,
    u32 string_count,
    const MalFunction *fn,
    i32 selector_ip
) {
    const MalInstruction *selector = &fn->instructions[selector_ip];
    i32 dst = selector->as.select_shape_case.dst;
    i32 object = selector->as.select_shape_case.object;
    i32 count = selector->as.select_shape_case.candidate_count;
    i32 offset = selector->as.select_shape_case.data_offset;
    if (dst < 0 || dst >= fn->register_count || object < 0 ||
        object >= fn->register_count || count < 1 || count > 4 || offset < 0 ||
        offset > fn->instruction_data_count - count * 2) {
        return false;
    }
    const i32 *candidates = &fn->instruction_data[offset];
    for (i32 index = 0; index < count; index++) {
        i32 function_index = candidates[index * 2];
        i32 shape_cache_index = candidates[index * 2 + 1];
        if (mal_loaded_literal_shape(program, function_index, shape_cache_index) == nullptr) {
            return false;
        }
        for (i32 previous = 0; previous < index; previous++) {
            if (candidates[previous * 2] == function_index &&
                candidates[previous * 2 + 1] == shape_cache_index) {
                return false;
            }
        }
    }
    i32 uses = 0;
    i32 last_ip = selector_ip;
    bool crossed_barrier = false;
    bool receiver_redefined = false;
    for (i32 ip = selector_ip + 1; ip < fn->instruction_count; ip++) {
        const MalInstruction *instruction = &fn->instructions[ip];
        bool writes_selector = mal_loaded_instruction_writes_register(instruction, dst);
        if (instruction->opcode == MAL_OP_LOAD_PROPERTY_STATIC_SHAPE_CASE &&
            instruction->as.load_property_static_shape_case.shape_case == dst) {
            if (crossed_barrier || receiver_redefined ||
                !mal_loaded_shape_case_load_valid(
                    program, string_count, fn, ip, selector, instruction)) {
                return false;
            }
            uses++;
            last_ip = ip;
            receiver_redefined = mal_loaded_instruction_writes_register(
                instruction, object);
            if (writes_selector) break;
            continue;
        }
        if (writes_selector) break;
        if (!mal_loaded_shape_case_transparent(instruction)) crossed_barrier = true;
        if (mal_loaded_instruction_writes_register(instruction, object)) {
            receiver_redefined = true;
        }
    }
    return uses >= 2 && uses <= 16 && last_ip - selector_ip <= 64;
}

static i32 mal_loaded_forward_jump_end(const MalInstruction *code, i32 count, i32 target) {
    while (target < count && code[target].opcode == MAL_OP_JUMP &&
           code[target].as.jump.target_ip > target) {
        target = code[target].as.jump.target_ip;
    }
    return target;
}

/**
 * Remove the jumps block layout leaves for the interpreter to dispatch: forward jumps
 * to the next instruction, and the JUMP a JUMP_IF skips over, which becomes a negated
 * JUMP_IF. Forward chains are threaded first. A JUMP that something else targets
 * stays, and so does the argument snapshot prefix. Loaded images never trust their
 * safepoint maps, so dropping a removed jump's row loses nothing.
 */
static bool mal_loaded_compact_jumps(MalFunction *fn) {
    MalInstruction *code = (MalInstruction *) fn->instructions;
    i32 count = fn->instruction_count;
    i32 prefix = fn->argument_snapshot_count;
    if (count < 2) return true;
    for (i32 ip = 0; ip < count; ip++) {
        MalInstruction *in = &code[ip];
        if (in->opcode == MAL_OP_JUMP && in->as.jump.target_ip > ip) {
            in->as.jump.target_ip = mal_loaded_forward_jump_end(code, count, in->as.jump.target_ip);
        } else if (in->opcode == MAL_OP_JUMP_IF && in->as.jump_if.target_ip > ip) {
            in->as.jump_if.target_ip =
                mal_loaded_forward_jump_end(code, count, in->as.jump_if.target_ip);
        }
    }
    u8 *targeted = calloc((usize) count + 1, 1);
    bool *removed = calloc((usize) count, sizeof(bool));
    i32 *remap = malloc(sizeof(i32) * ((usize) count + 1));
    if (targeted == nullptr || removed == nullptr || remap == nullptr) {
        free(targeted);
        free(removed);
        free(remap);
        return false;
    }
    for (i32 ip = 0; ip < count; ip++) {
        if (code[ip].opcode == MAL_OP_JUMP) targeted[code[ip].as.jump.target_ip] = 1;
        else if (code[ip].opcode == MAL_OP_JUMP_IF) targeted[code[ip].as.jump_if.target_ip] = 1;
    }
    for (i32 h = 0; h < fn->handler_count; h++) targeted[fn->handlers[h].handler_ip] = 1;
    for (i32 ip = prefix; ip + 1 < count; ip++) {
        MalInstruction *branch = &code[ip];
        MalInstruction *jump = &code[ip + 1];
        if (branch->opcode == MAL_OP_JUMP_IF && branch->as.jump_if.target_ip == ip + 2 &&
            jump->opcode == MAL_OP_JUMP && !targeted[ip + 1]) {
            branch->as.jump_if.target_ip = jump->as.jump.target_ip;
            branch->as.jump_if.negate = !branch->as.jump_if.negate;
            removed[ip + 1] = true;
            ip++;
        }
    }
    for (i32 ip = count - 1; ip >= prefix; ip--) {
        if (!removed[ip] && code[ip].opcode == MAL_OP_JUMP && code[ip].as.jump.target_ip > ip) {
            i32 after = ip + 1;
            while (after < count && removed[after]) after++;
            if (code[ip].as.jump.target_ip == after) removed[ip] = true;
        }
    }
    i32 kept = 0;
    for (i32 ip = 0; ip < count; ip++) {
        remap[ip] = kept;
        if (!removed[ip]) kept++;
    }
    remap[count] = kept;
    if (kept == count) {
        free(targeted);
        free(removed);
        free(remap);
        return true;
    }
    for (i32 ip = 0, out = 0; ip < count; ip++) {
        if (removed[ip]) continue;
        MalInstruction in = code[ip];
        if (in.opcode == MAL_OP_JUMP) in.as.jump.target_ip = remap[in.as.jump.target_ip];
        else if (in.opcode == MAL_OP_JUMP_IF) in.as.jump_if.target_ip = remap[in.as.jump_if.target_ip];
        code[out++] = in;
    }
    MalExceptionHandler *handlers = (MalExceptionHandler *) fn->handlers;
    for (i32 h = 0; h < fn->handler_count; h++) {
        handlers[h].start_ip = remap[handlers[h].start_ip];
        handlers[h].end_ip = remap[handlers[h].end_ip];
        handlers[h].handler_ip = remap[handlers[h].handler_ip];
    }
    MalLineEntry *positions = (MalLineEntry *) fn->positions;
    for (i32 p = 0; p < fn->position_count; p++) {
        positions[p].start_ip = remap[positions[p].start_ip];
    }
    // Dropped safepoints leave their rows unreferenced rather than moving the rest.
    i32 *safepoint_index = (i32 *) fn->gc_safepoints;
    i32 rows_kept = 0;
    for (i32 row = 0; row < fn->gc_safepoint_count; row++) {
        i32 ip = safepoint_index[2 * row];
        if (removed[ip]) continue;
        safepoint_index[2 * rows_kept] = remap[ip];
        safepoint_index[2 * rows_kept + 1] = safepoint_index[2 * row + 1];
        rows_kept++;
    }
    fn->gc_safepoint_count = rows_kept;
    fn->argument_snapshot_count = remap[prefix];
    fn->instruction_count = kept;
    free(targeted);
    free(removed);
    free(remap);
    return true;
}

static MalOpcode mal_loaded_quick_binary_opcode(MalBinaryOp op, bool branch) {
    switch (op) {
        case MAL_BIN_ADD: return MAL_OP_BINARY_ADD;
        case MAL_BIN_SUB: return MAL_OP_BINARY_SUB;
        case MAL_BIN_MUL: return MAL_OP_BINARY_MUL;
        case MAL_BIN_DIV: return MAL_OP_BINARY_DIV;
        case MAL_BIN_REM: return MAL_OP_BINARY_REM;
        case MAL_BIN_BIT_AND: return MAL_OP_BINARY_BIT_AND;
        case MAL_BIN_BIT_OR: return MAL_OP_BINARY_BIT_OR;
        case MAL_BIN_BIT_XOR: return MAL_OP_BINARY_BIT_XOR;
        case MAL_BIN_SHL: return MAL_OP_BINARY_SHL;
        case MAL_BIN_SHR: return MAL_OP_BINARY_SHR;
        case MAL_BIN_USHR: return MAL_OP_BINARY_USHR;
        case MAL_BIN_LT: return branch ? MAL_OP_BINARY_LT_BRANCH : MAL_OP_BINARY_LT;
        case MAL_BIN_LTE: return branch ? MAL_OP_BINARY_LTE_BRANCH : MAL_OP_BINARY_LTE;
        case MAL_BIN_GT: return branch ? MAL_OP_BINARY_GT_BRANCH : MAL_OP_BINARY_GT;
        case MAL_BIN_GTE: return branch ? MAL_OP_BINARY_GTE_BRANCH : MAL_OP_BINARY_GTE;
        case MAL_BIN_EQ: return branch ? MAL_OP_BINARY_EQ_BRANCH : MAL_OP_BINARY_EQ;
        case MAL_BIN_NEQ: return branch ? MAL_OP_BINARY_NEQ_BRANCH : MAL_OP_BINARY_NEQ;
        case MAL_BIN_STRICT_EQ:
            return branch ? MAL_OP_BINARY_STRICT_EQ_BRANCH : MAL_OP_BINARY_STRICT_EQ;
        case MAL_BIN_STRICT_NEQ:
            return branch ? MAL_OP_BINARY_STRICT_NEQ_BRANCH : MAL_OP_BINARY_STRICT_NEQ;
        case MAL_BIN_IN: return branch ? MAL_OP_BINARY_IN_BRANCH : MAL_OP_BINARY_IN;
        default: return MAL_OP_BINARY;
    }
}

// Quicken after validation. Leave trailing instructions at their own IPs so
// direct branches and exception handlers can still enter them. Static images
// skip this loader: `quickenedOpcodes` in emit-program-image.ts applies the same
// rules to their instruction arrays, so change both together.
static void mal_loaded_quicken_instructions(MalFunction *fn) {
    MalInstruction *instructions = (MalInstruction *) fn->instructions;
    for (i32 ip = fn->argument_snapshot_count; ip < fn->instruction_count; ip++) {
        MalInstruction *instruction = &instructions[ip];
        MalInstruction *next =
            ip + 1 < fn->instruction_count ? &instructions[ip + 1] : nullptr;
        if (instruction->opcode == MAL_OP_BINARY) {
            MalBinaryOp op = instruction->as.binary.op;
            if (op == MAL_BIN_ADD && next != nullptr &&
                next->opcode == MAL_OP_BINARY && next->as.binary.op == MAL_BIN_ADD) {
                instruction->opcode = MAL_OP_BINARY_ADD_ADD;
                next->opcode = MAL_OP_BINARY_ADD;
                ip++;
                continue;
            }
            // Only the forward branch can be fused without skipping a backedge poll.
            bool branch = next != nullptr && next->opcode == MAL_OP_JUMP_IF &&
                next->as.jump_if.cond == instruction->as.binary.dst &&
                next->as.jump_if.target_ip > ip + 1;
            instruction->opcode = mal_loaded_quick_binary_opcode(op, branch);
        } else if (instruction->opcode == MAL_OP_LOAD_PROPERTY_STATIC &&
                   ip < fn->instruction_count - 2 &&
                   next->opcode == MAL_OP_LOAD_PROPERTY_STATIC &&
                   next[1].opcode == MAL_OP_LOAD_PROPERTY_STATIC) {
            i32 receiver = instruction->as.load_property_static.object;
            if (next->as.load_property_static.object == receiver &&
                next[1].as.load_property_static.object == receiver &&
                instruction->as.load_property_static.dst != receiver &&
                next->as.load_property_static.dst != receiver) {
                instruction->opcode = MAL_OP_LOAD_PROPERTY_STATIC_OWN_TRIPLE;
                ip += 2;
            }
        }
    }
}

MalLoadedRuntimeImage *mal_runtime_image_load_with_host_resolver(
    const u8 *buf,
    usize len,
    const char **out_err,
    MalHostInstallerResolver resolver) {
    const char *err = "ok";
    MalLoadedRuntimeImage *L = calloc(1, sizeof(MalLoadedRuntimeImage));
    if (L == nullptr) {
        if (out_err != nullptr) {
            *out_err = "out of memory";
        }
        return nullptr;
    }

    Rd r = {.buf = buf, .len = len, .pos = 0, .ok = true};

    u32 magic = rd_fixed_u32(&r);
    if (!r.ok || magic != WIRE_MAGIC) {
        err = "bad magic";
        goto fail;
    }
    u32 version = rd_fixed_u32(&r);
    if (!r.ok || version != WIRE_VERSION) {
        err = "version mismatch";
        goto fail;
    }
    u32 flags = rd_u32(&r);
    bool debug = (flags & WIRE_FLAG_HAS_DEBUG) != 0;
    MalRuntimeImage *def = &L->runtime_image;
    u32 engine_policy = rd_u32(&r);
    if (r.ok && (engine_policy & ~(u32) MAL_ENGINE_POLICY_MASK) != 0) {
        err = "unknown engine policy";
        goto fail;
    }
    def->engine_policy = engine_policy;
    def->module_entry = (flags & WIRE_FLAG_MODULE_ENTRY) != 0;
    def->interpret = mal_vm_interpret;
    def->builtin_member_lists = wire_builtin_members;
    u32 global_count = rd_u32(&r);
    if (global_count > (u32) INT32_MAX) {
        r.ok = false;
    }
    def->global_count = (i32) global_count;
    u32 entry_path_length = rd_count(&r, 1);
    char *entry_path = arena(
        L, &r, (usize) entry_path_length + 1, alignof(char));
    for (u32 index = 0; r.ok && index < entry_path_length; index++) {
        entry_path[index] = (char) rd_u8(&r);
    }
    def->entry_path = entry_path;

    // Strings: immortal, external code units copied into the arena.
    u32 string_count = rd_count(&r, 1);
    def->string_constant_count = (i32) string_count;
    MalString *strings = arena_array(
        L, &r, string_count, sizeof(MalString), alignof(MalString));
    def->string_constants = strings;
    for (u32 s = 0; r.ok && s < string_count; s++) {
        // The encoder computed mal_string_hash_slow's value; loading never rehashes.
        u64 hash = rd_u64(&r);
        u32 length = rd_count(&r, sizeof(c16));
        if (!r.ok) {
            break;
        }
        if ((usize) length > MAL_STRING_MAX_CODE_UNITS) {
            err = "string constant exceeds engine limit";
            goto fail;
        }
        if (hash > MAL_STRING_HASH_MASK) {
            err = "string constant hash exceeds its cached width";
            goto fail;
        }
        // rd_count bounded the length by the remaining input, so the units can
        // be classified in place before choosing their arena encoding.
        bool latin1 = true;
        for (u32 u = 0; latin1 && u < length; u++) {
            latin1 = mal_load_u16_le(r.buf + r.pos + (usize) u * sizeof(c16)) <= 0xFF;
        }
        mal_heap_header_init(&strings[s].header, MAL_HEAP_STRING, MAL_HEAP_STORAGE_IMMORTAL, 0, false);
        strings[s].storage = MAL_STRING_STORAGE_EXTERNAL;
        strings[s].hash_valid = true;
        strings[s].array_index_impossible = false;
        strings[s].property_atom = false;
        strings[s].latin1 = latin1;
        strings[s].hash = hash;
        strings[s].length = length;
        if (latin1) {
            u8 *units = arena_array(L, &r, length, sizeof(u8), alignof(u8));
            for (u32 u = 0; r.ok && u < length; u++) {
                units[u] = (u8) rd_u16(&r);
            }
            strings[s].latin1_units = units;
        } else {
            c16 *units = arena_array(L, &r, length, sizeof(c16), alignof(c16));
            for (u32 u = 0; r.ok && u < length; u++) {
                units[u] = rd_u16(&r);
            }
            strings[s].code_units = units;
        }
        if (!r.ok) {
            break;
        }
    }

    u32 bigint_count = rd_count(&r, 2);
    def->bigint_constant_count = (i32) bigint_count;
    MalBigInt *bigints = arena_array(L, &r, bigint_count, sizeof(MalBigInt), alignof(MalBigInt));
    def->bigint_constants = bigints;
    // The wire carries base-2^32 digits; pairs pack into the runtime's 64-bit limbs.
    for (u32 b = 0; r.ok && b < bigint_count; b++) {
        u32 negative = rd_u32(&r);
        u32 count = rd_count(&r, sizeof(u32));
        if (negative > 1 || count > 2 * MAL_BIGINT_MAX_DIGITS || (count == 0 && negative != 0)) {
            r.ok = false;
            break;
        }
        u32 limbs = (count + 1) / 2;
        MalBigInt *bigint = &bigints[b];
        mal_heap_header_init(&bigint->header, MAL_HEAP_BIGINT, MAL_HEAP_STORAGE_IMMORTAL, 0, false);
        bigint->sign = count == 0 ? 0 : negative != 0 ? -1 : 1;
        bigint->digit_count = limbs;
        memset(bigint->data.inline_digits, 0, sizeof bigint->data.inline_digits);
        u64 *digits = limbs <= 2 ? bigint->data.inline_digits
            : arena_array(L, &r, limbs, sizeof(u64), alignof(u64));
        if (limbs > 2) bigint->data.digits = digits;
        u32 top = 0;
        for (u32 i = 0; r.ok && i < count; i++) {
            top = rd_fixed_u32(&r);
            if (i % 2 == 0) digits[i / 2] = top;
            else digits[i / 2] |= (u64) top << 32;
        }
        if (r.ok && count != 0 && top == 0) r.ok = false;
    }

    // Packed literal-template u32 stream.
    u32 literal_template_count = rd_count(&r, sizeof(u32));
    u32 *literal_templates = arena_array(
        L, &r, literal_template_count, sizeof(u32), alignof(u32));
    for (u32 i = 0; r.ok && i < literal_template_count; i++) {
        literal_templates[i] = rd_fixed_u32(&r);
    }
    def->literal_template_data_count = (i32) literal_template_count;
    def->literal_template_data = literal_templates;

    // CommonJS module table.
    i32 cjs_count;
    const i32 *cjs = rd_i32_array(L, &r, &cjs_count);
    def->cjs_module_count = cjs_count;
    def->cjs_module_function_indices = cjs;
    u32 provider_count = rd_count(&r, 3);
    MalSourceBuiltinProvider *providers = arena_array(
        L, &r, provider_count, sizeof(*providers), alignof(MalSourceBuiltinProvider));
    def->source_builtin_provider_count = (i32) provider_count;
    def->source_builtin_providers = providers;
    for (u32 provider = 0; r.ok && provider < provider_count; provider++) {
        const char *id = rd_source_builtin_text(L, &r, true);
        i32 function_index = rd_i32(&r);
        u32 state_count = rd_count(&r, 2);
        MalHostInstallSlot *state = arena_array(L, &r, state_count, sizeof(*state), alignof(MalHostInstallSlot));
        for (u32 i = 0; r.ok && i < state_count; i++) {
            const char *name = rd_source_builtin_text(L, &r, false);
            i32 slot = rd_i32(&r);
            if (slot < 0 || slot >= def->global_count) r.ok = false;
            for (u32 previous = 0; r.ok && previous < i; previous++)
                if (state[previous].slot == slot || strcmp(state[previous].name, name) == 0) r.ok = false;
            state[i] = (MalHostInstallSlot) {.name = name, .slot = slot};
        }
        u32 import_count = rd_count(&r, 3);
        MalSourceBuiltinImport *imports = arena_array(L, &r, import_count, sizeof(*imports), alignof(MalSourceBuiltinImport));
        for (u32 i = 0; r.ok && i < import_count; i++) {
            const char *module_id = rd_source_builtin_text(L, &r, true);
            const char *name = rd_source_builtin_text(L, &r, false);
            i32 slot = rd_i32(&r);
            if (slot < 0 || slot >= def->global_count) r.ok = false;
            for (u32 previous = 0; r.ok && previous < i; previous++)
                if (imports[previous].slot == slot) r.ok = false;
            imports[i] = (MalSourceBuiltinImport) {.module_id = module_id, .name = name, .slot = slot};
        }
        for (u32 previous = 0; r.ok && previous < provider; previous++)
            if (strcmp(providers[previous].id, id) == 0) r.ok = false;
        providers[provider] = (MalSourceBuiltinProvider) {
            .id = id, .function_index = function_index, .state_count = (i32) state_count, .state = state,
            .import_count = (i32) import_count, .imports = imports,
        };
    }

    // Functions.
    u32 function_count = rd_count(&r, 1);
    def->function_count = (i32) function_count;
    MalFunction *functions = arena_array(
        L, &r, function_count, sizeof(MalFunction), alignof(MalFunction));
    def->functions = functions;
    for (u32 f = 0; r.ok && f < function_count; f++) {
        rd_function(L, &r, &functions[f], debug);
    }

    for (u32 provider = 0; r.ok && provider < provider_count; provider++) {
        i32 function_index = providers[provider].function_index;
        if (function_index < 0 || function_index >= (i32) function_count) r.ok = false;
    }
    u32 precompiled_literal_shape_count = rd_count(&r, 3);
    MalPrecompiledLiteralShape *precompiled_literal_shapes = arena_array(
        L, &r, precompiled_literal_shape_count,
        sizeof(MalPrecompiledLiteralShape), alignof(MalPrecompiledLiteralShape));
    def->precompiled_literal_shape_count = (i32) precompiled_literal_shape_count;
    def->precompiled_literal_shapes = precompiled_literal_shapes;
    for (u32 shape = 0; r.ok && shape < precompiled_literal_shape_count; shape++) {
        MalPrecompiledLiteralShape *descriptor = &precompiled_literal_shapes[shape];
        descriptor->function_index = rd_i32(&r);
        descriptor->shape_cache_index = rd_i32(&r);
        descriptor->key_string_indices = rd_i32_array(L, &r, &descriptor->key_count);
        if (descriptor->function_index < 0 ||
            descriptor->function_index >= (i32) function_count ||
            descriptor->shape_cache_index < 0 ||
            descriptor->shape_cache_index >=
                functions[descriptor->function_index].literal_shape_count ||
            descriptor->key_count < 1 ||
            descriptor->key_count > MAL_SHAPE_MAX_INLINE_SLOTS) {
            r.ok = false;
            continue;
        }
        for (i32 key = 0; r.ok && key < descriptor->key_count; key++) {
            i32 string_index = descriptor->key_string_indices[key];
            if (string_index < 0 || string_index >= (i32) string_count ||
                !mal_loaded_shape_key_is_named(&strings[string_index])) {
                r.ok = false;
            }
            for (i32 previous = 0; r.ok && previous < key; previous++) {
                i32 previous_string_index = descriptor->key_string_indices[previous];
                if (mal_loaded_strings_equal(
                        &strings[previous_string_index], &strings[string_index])) {
                    r.ok = false;
                }
            }
        }
        for (u32 previous = 0; r.ok && previous < shape; previous++) {
            if (precompiled_literal_shapes[previous].function_index ==
                    descriptor->function_index &&
                precompiled_literal_shapes[previous].shape_cache_index ==
                    descriptor->shape_cache_index) {
                r.ok = false;
            }
        }
    }
    for (u32 f = 0; r.ok && f < function_count; f++) {
        const MalFunction *fn = &functions[f];
        for (i32 ip = 0; r.ok && ip < fn->instruction_count; ip++) {
            const MalInstruction *instruction = &fn->instructions[ip];
            if (instruction->opcode == MAL_OP_CREATE_OBJECT_SHAPED) {
                const MalPrecompiledLiteralShape *shape = mal_loaded_literal_shape(
                    def, (i32) f, instruction->as.create_object_shaped.shape_cache_index);
                if (shape != nullptr) {
                    const i32 *data = &fn->instruction_data[
                        instruction->as.create_object_shaped.data_offset];
                    if (data[0] != shape->key_count) r.ok = false;
                    for (i32 key = 0; r.ok && key < shape->key_count; key++) {
                        if (data[key + 1] != shape->key_string_indices[key]) r.ok = false;
                    }
                }
            } else if (instruction->opcode == MAL_OP_QUERY_STATIC_DATA) {
                if (!mal_loaded_static_query_valid(def, fn, instruction)) r.ok = false;
            } else if (instruction->opcode == MAL_OP_GET_OWN_DESCRIPTOR_VALUE) {
                i32 registers[] = {
                    instruction->as.get_own_descriptor_value.dst,
                    instruction->as.get_own_descriptor_value.object,
                    instruction->as.get_own_descriptor_value.key,
                };
                for (usize index = 0; index < countof(registers); index++) {
                    if (registers[index] < 0 || registers[index] >= fn->register_count) {
                        r.ok = false;
                    }
                }
            } else if (instruction->opcode == MAL_OP_BASE_CONSTRUCT_RESULT) {
                i32 registers[] = {
                    instruction->as.base_construct_result.dst,
                    instruction->as.base_construct_result.receiver,
                    instruction->as.base_construct_result.value,
                };
                for (usize index = 0; index < countof(registers); index++) {
                    if (registers[index] < 0 || registers[index] >= fn->register_count) {
                        r.ok = false;
                    }
                }
            } else if (instruction->opcode == MAL_OP_CALL_REST_ARGUMENTS ||
                       instruction->opcode == MAL_OP_CONSTRUCT_REST_ARGUMENTS) {
                i32 offset = instruction->as.call_rest_arguments.data_offset;
                if (offset < 0 || offset > fn->instruction_data_count - 6) { r.ok = false; continue; }
                const i32 *data = fn->instruction_data + offset;
                i32 prefix_count = data[5];
                i32 registers[] = { instruction->as.call_rest_arguments.dst,
                    instruction->as.call_rest_arguments.callee,
                    instruction->as.call_rest_arguments.this_value, data[0], data[3] };
                i32 flags = data[2];
                if (prefix_count < 0 || prefix_count > fn->instruction_data_count - offset - 6 ||
                    data[1] < 0 ||
                    (flags & ~(MAL_REST_FORWARD_APPLY | MAL_REST_FORWARD_ARGUMENTS_OBJECT | MAL_REST_FORWARD_POSITIONAL | MAL_REST_FORWARD_CONSTRUCT | MAL_REST_FORWARD_MAPPED)) != 0 ||
                    (((flags & MAL_REST_FORWARD_CONSTRUCT) != 0) != (instruction->opcode == MAL_OP_CONSTRUCT_REST_ARGUMENTS)) ||
                    ((flags & MAL_REST_FORWARD_CONSTRUCT) != 0 && (flags & MAL_REST_FORWARD_APPLY) != 0) ||
                    (((flags & MAL_REST_FORWARD_MAPPED) != 0) != (data[4] >= 0)) ||
                    ((flags & MAL_REST_FORWARD_MAPPED) != 0 &&
                     (!fn->mapped_arguments || (flags & MAL_REST_FORWARD_ARGUMENTS_OBJECT) == 0 ||
                      (flags & MAL_REST_FORWARD_POSITIONAL) != 0 || data[4] >= fn->register_count)) ||
                    ((flags & MAL_REST_FORWARD_APPLY) != 0 && prefix_count != 0) ||
                    ((flags & MAL_REST_FORWARD_ARGUMENTS_OBJECT) != 0 && data[1] != 0)) {
                    r.ok = false; continue;
                }
                for (usize index = 0; index < countof(registers); index++)
                    if (registers[index] < 0 || registers[index] >= fn->register_count) r.ok = false;
                for (i32 index = 0; index < prefix_count; index++)
                    if (data[6 + index] < 0 || data[6 + index] >= fn->register_count) r.ok = false;
                if ((flags & MAL_REST_FORWARD_POSITIONAL) != 0) {
                    if (offset + 6 + prefix_count >= fn->instruction_data_count) { r.ok = false; continue; }
                    i32 source_count = data[6 + prefix_count];
                    if (source_count < 0 || source_count > 16 || source_count > fn->instruction_data_count - offset - 7 - prefix_count) { r.ok = false; continue; }
                    for (i32 index = 0; index < source_count; index++)
                        if (data[7 + prefix_count + index] < 0 || data[7 + prefix_count + index] >= fn->register_count) r.ok = false;
                }
            } else if (instruction->opcode == MAL_OP_CONSTRUCT_SPREAD_ITERABLE) {
                i32 offset = instruction->as.construct_spread_iterable.data_offset;
                if (offset < 0 || offset > fn->instruction_data_count - 2) { r.ok = false; continue; }
                const i32 *data = fn->instruction_data + offset;
                i32 prefix_count = data[1];
                i32 registers[] = { instruction->as.construct_spread_iterable.dst,
                    instruction->as.construct_spread_iterable.callee, data[0] };
                if (prefix_count < 0 || prefix_count > fn->instruction_data_count - offset - 2) { r.ok = false; continue; }
                for (usize index = 0; index < countof(registers); index++)
                    if (registers[index] < 0 || registers[index] >= fn->register_count) r.ok = false;
                for (i32 index = 0; index < prefix_count; index++)
                    if (data[2 + index] < 0 || data[2 + index] >= fn->register_count) r.ok = false;
            } else if (instruction->opcode == MAL_OP_CALL) {
                const i32 *data =
                    &fn->instruction_data[instruction->as.call.data_offset];
                i32 argument_count = data[0];
                i32 exact = data[1];
                i32 target_count = data[2];
                if (!mal_loaded_value_operand_valid(
                        fn, string_count, instruction->as.call.callee) ||
                    !mal_loaded_value_operand_valid(
                        fn, string_count, instruction->as.call.this_value) ||
                    exact >= (i32) function_count || target_count < 0 || target_count > 4 ||
                    (exact >= 0 && target_count != 0)) {
                    r.ok = false;
                }
                i32 guarded_tag = data[3 + target_count + argument_count];
                if ((guarded_tag > 0 &&
                     ((guarded_tag <= MAL_MATH_UNARY_ROUND && argument_count != 1) ||
                      guarded_tag > MAL_MATH_UNARY_ROUND +
                          (i32) countof(wire_guarded_builtin_call_ops) ||
                      (guarded_tag == MAL_MATH_UNARY_ROUND + 1 +
                          MAL_GUARDED_BUILTIN_ARRAY_PUSH && argument_count > 4))) ||
                    (guarded_tag < 0 &&
                     (-guarded_tag > MAL_MATH_BINARY_MAX || argument_count != 2))) {
                    r.ok = false;
                }
                for (i32 target = 0; r.ok && target < target_count; target++) {
                    i32 function_index = data[target + 3];
                    if (function_index < 0 || function_index >= (i32) function_count ||
                        (target > 0 && function_index <= data[target + 2])) {
                        r.ok = false;
                    }
                }
                for (i32 argument = 0; r.ok && argument < argument_count; argument++) {
                    if (!mal_loaded_value_operand_valid(
                            fn, string_count, data[3 + target_count + argument])) {
                        r.ok = false;
                    }
                }
            } else if (instruction->opcode == MAL_OP_LOAD_DYNAMIC_ARGUMENT) {
                i32 dst = instruction->as.load_dynamic_argument.dst;
                i32 key = instruction->as.load_dynamic_argument.key;
                if (dst < 0 || dst >= fn->register_count ||
                    key < 0 || key >= fn->register_count) r.ok = false;
            } else if (instruction->opcode == MAL_OP_CREATE_OBJECT) {
                if (instruction->as.create_object.dst < 0 ||
                    instruction->as.create_object.dst >= fn->register_count ||
                    instruction->as.create_object.reserve_source >= fn->register_count)
                    r.ok = false;
            } else if (instruction->opcode == MAL_OP_GUARD_SERVICE_EPOCH) {
                if (instruction->as.guard_service_epoch.dst < 0 || instruction->as.guard_service_epoch.dst >= fn->register_count || instruction->as.guard_service_epoch.epoch < 0 || instruction->as.guard_service_epoch.epoch >= fn->register_count) r.ok = false;
            } else if (instruction->opcode == MAL_OP_GUARD_CLOSURE_ENVIRONMENT) {
                if (instruction->as.guard_closure_environment.dst < 0 || instruction->as.guard_closure_environment.dst >= fn->register_count || instruction->as.guard_closure_environment.callee < 0 || instruction->as.guard_closure_environment.callee >= fn->register_count || instruction->as.guard_closure_environment.function_index < 0 || instruction->as.guard_closure_environment.function_index >= (i32) function_count) r.ok = false;
            } else if (instruction->opcode == MAL_OP_GUARD_BOUND_FUNCTION) {
                if (instruction->as.guard_bound_function.dst < 0 || instruction->as.guard_bound_function.dst >= fn->register_count || instruction->as.guard_bound_function.callee < 0 || instruction->as.guard_bound_function.callee >= fn->register_count || instruction->as.guard_bound_function.bound_argument_count < 0) r.ok = false;
            } else if (instruction->opcode == MAL_OP_LOAD_BOUND_FUNCTION_SLOT) {
                if (instruction->as.load_bound_function_slot.dst < 0 || instruction->as.load_bound_function_slot.dst >= fn->register_count || instruction->as.load_bound_function_slot.callee < 0 || instruction->as.load_bound_function_slot.callee >= fn->register_count || instruction->as.load_bound_function_slot.slot < 0) r.ok = false;
            } else if (instruction->opcode == MAL_OP_READ_SERVICE_EPOCH) {
                if (instruction->as.read_service_epoch.dst < 0 || instruction->as.read_service_epoch.dst >= fn->register_count) r.ok = false;
            } else if (instruction->opcode == MAL_OP_GUARD_SEMANTIC_EPOCH) {
                const u8 known = MAL_SEMANTIC_DEPENDENCY_WATCHED_METHODS | MAL_SEMANTIC_DEPENDENCY_ARRAY_ELEMENTS | MAL_SEMANTIC_DEPENDENCY_ARRAY_ITERATION | MAL_SEMANTIC_DEPENDENCY_GENERATOR_PROTOCOL | MAL_SEMANTIC_DEPENDENCY_PRIMORDIAL_BINDINGS;
                if (instruction->as.guard_semantic_epoch.dst < 0 || instruction->as.guard_semantic_epoch.dst >= fn->register_count || instruction->as.guard_semantic_epoch.dependencies == 0 || (instruction->as.guard_semantic_epoch.dependencies & ~known) != 0) r.ok = false;
            } else if (instruction->opcode == MAL_OP_CHECKED_INT32_ADD) {
                const i32 registers[] = { instruction->as.checked_int32_add.dst, instruction->as.checked_int32_add.success,
                    instruction->as.checked_int32_add.left, instruction->as.checked_int32_add.right };
                if (registers[0] == registers[1]) r.ok = false;
                for (u32 index = 0; index < 4; index++)
                    if (registers[index] < 0 || registers[index] >= fn->register_count) r.ok = false;
            } else if (instruction->opcode == MAL_OP_PROBE_READ) {
                i32 offset = instruction->as.probe_read.data_offset;
                if (offset < 0 || offset > fn->instruction_data_count - 4) { r.ok = false; continue; }
                const i32 *data = fn->instruction_data + offset;
                const i32 registers[] = { instruction->as.probe_read.dst,
                    instruction->as.probe_read.success, instruction->as.probe_read.object,
                    data[0] };
                for (u32 index = 0; index < 4; index++) {
                    if (registers[index] < 0 || registers[index] >= fn->register_count) r.ok = false;
                }
                i32 string_index = data[2];
                if (mal_vm_probe_read_kind_named((u8) data[1]) ?
                    string_index < 0 || string_index >= (i32) string_count :
                    string_index != -1) r.ok = false;
            } else if (instruction->opcode == MAL_OP_BUILTIN_ERROR) {
                if (instruction->as.builtin_error.dst < 0 || instruction->as.builtin_error.dst >= fn->register_count) r.ok = false;
            } else if (instruction->opcode == MAL_OP_PRECISE_NUMBER_SUM) {
                const i32 *data = &fn->instruction_data[instruction->as.precise_number_sum.data_offset];
                if (instruction->as.precise_number_sum.dst < 0 || instruction->as.precise_number_sum.dst >= fn->register_count) r.ok = false;
                for (i32 index = 0; r.ok && index < data[0]; index++)
                    if (data[index + 1] < 0 || data[index + 1] >= fn->register_count) r.ok = false;
            } else if (instruction->opcode == MAL_OP_STRING_CONCAT_LENGTH) {
                i32 registers[] = {instruction->as.string_concat_length.dst,
                    instruction->as.string_concat_length.prefix_length, instruction->as.string_concat_length.part};
                for (usize index = 0; index < countof(registers); index++)
                    if (registers[index] < 0 || registers[index] >= fn->register_count) r.ok = false;
            } else if (instruction->opcode == MAL_OP_CONCAT_STRINGS) {
                const i32 *data = &fn->instruction_data[instruction->as.concat_strings.data_offset];
                if (instruction->as.concat_strings.dst < 0 || instruction->as.concat_strings.dst >= fn->register_count) r.ok = false;
                for (i32 index = 0; r.ok && index < data[0]; index++)
                    if (data[index + 1] < 0 || data[index + 1] >= fn->register_count) r.ok = false;
            } else if (instruction->opcode == MAL_OP_GUARD_BASE_CONSTRUCTOR_LAYOUT) {
                const i32 *data = &fn->instruction_data[
                    instruction->as.guard_base_constructor_layout.data_offset];
                if (instruction->as.guard_base_constructor_layout.dst < 0 ||
                    instruction->as.guard_base_constructor_layout.dst >= fn->register_count ||
                    instruction->as.guard_base_constructor_layout.callee < 0 ||
                    instruction->as.guard_base_constructor_layout.callee >= fn->register_count ||
                    instruction->as.guard_base_constructor_layout.function_index < 0 ||
                    instruction->as.guard_base_constructor_layout.function_index >=
                        (i32) function_count ||
                    data[0] < 1 || data[0] > MAL_SHAPE_MAX_INLINE_SLOTS ||
                    data[2] < -1 || data[3] < -1 ||
                    (data[2] < 0) != (data[3] < 0) ||
                    data[2] >= (i32) string_count ||
                    data[3] >= (i32) function_count) {
                    r.ok = false;
                }
                if (r.ok && data[2] >= 0 &&
                    !mal_loaded_shape_key_is_named(&strings[data[2]])) {
                    r.ok = false;
                }
                for (i32 key = 0; r.ok && key < data[0]; key++) {
                    i32 string_index = data[key + 4];
                    if (string_index < 0 || string_index >= (i32) string_count ||
                        !mal_loaded_shape_key_is_named(&strings[string_index])) {
                        r.ok = false;
                    }
                    for (i32 previous = 0; r.ok && previous < key; previous++) {
                        if (mal_loaded_strings_equal(
                                &strings[data[previous + 4]], &strings[string_index])) {
                            r.ok = false;
                        }
                    }
                }
            } else if (instruction->opcode == MAL_OP_PREPARED_STRING_COMPARE) {
                i32 registers[] = {instruction->as.prepared_string_compare.dst, instruction->as.prepared_string_compare.left, instruction->as.prepared_string_compare.right};
                for (usize i = 0; i < countof(registers); i++)
                    if (registers[i] < 0 || registers[i] >= fn->register_count) r.ok = false;
                u32 locale_index = instruction->as.prepared_string_compare.locale_options >> 6;
                if (locale_index >= string_count) r.ok = false;
                else {
                    MalString *locale = &strings[locale_index];
                    usize length = mal_string_length(locale);
                    if (length > 128) r.ok = false;
                    for (usize i = 0; r.ok && i < length; i++) {
                        if (mal_string_flat_code_unit_at(locale, i) > 127) r.ok = false;
                    }
                }
            } else if ((instruction->opcode == MAL_OP_CALL_KNOWN)) {
                const i32 *data =
                    &fn->instruction_data[instruction->as.call_known.data_offset];
                if (!mal_loaded_value_operand_valid(
                        fn, string_count, instruction->as.call_known.this_value)) {
                    r.ok = false;
                }
                for (i32 argument = 0; r.ok && argument < data[0]; argument++) {
                    if (!mal_loaded_value_operand_valid(
                            fn, string_count, data[argument + 1])) {
                        r.ok = false;
                    }
                }
            } else if (instruction->opcode == MAL_OP_CONSTRUCT_SUPER) {
                const i32 *data = &fn->instruction_data[instruction->as.construct_super.data_offset];
                if (instruction->as.construct_super.parent < 0 ||
                    instruction->as.construct_super.parent >= fn->register_count) r.ok = false;
                for (i32 index = 0; r.ok && index < data[0]; index++)
                    if (data[index + 1] < 0 || data[index + 1] >= fn->register_count) r.ok = false;
            } else if (instruction->opcode == MAL_OP_CONSTRUCT_SUPER_FORWARD) {
                if (instruction->as.construct_super_forward.parent < 0 ||
                    instruction->as.construct_super_forward.parent >= fn->register_count) r.ok = false;
            } else if (instruction->opcode == MAL_OP_CONSTRUCT) {
                const i32 *data =
                    &fn->instruction_data[instruction->as.construct.data_offset];
                if (!mal_loaded_value_operand_valid(
                        fn, string_count, instruction->as.construct.callee) ||
                    data[1] >= (i32) function_count || data[2] != 0) {
                    r.ok = false;
                }
                for (i32 argument = 0; r.ok && argument < data[0]; argument++) {
                    if (!mal_loaded_value_operand_valid(
                            fn, string_count, data[argument + 3])) {
                        r.ok = false;
                    }
                }
            }
            if (!mal_loaded_global_operands_valid(fn, instruction, def->global_count)) {
                r.ok = false;
            }
            if ((instruction->opcode == MAL_OP_LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT ||
                 instruction->opcode == MAL_OP_STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT) &&
                !mal_loaded_known_own_slot_valid(
                    def, string_count, fn, instruction)) {
                r.ok = false;
            }
            if (instruction->opcode == MAL_OP_LOAD_PROPERTY_STATIC_ARRAY_LENGTH &&
                !mal_loaded_exact_array_length_valid(
                    strings, string_count, fn, instruction)) {
                r.ok = false;
            }
            if (instruction->opcode == MAL_OP_SELECT_SHAPE_CASE &&
                !mal_loaded_shape_case_selector_valid(
                    def, string_count, fn, ip)) {
                r.ok = false;
            }
            if (instruction->opcode == MAL_OP_LOAD_PROPERTY_STATIC_SHAPE_CASE) {
                const MalInstruction *selector = mal_loaded_latest_definition(
                    fn,
                    instruction->as.load_property_static_shape_case.shape_case,
                    ip);
                if (!mal_loaded_shape_case_load_valid(
                        def, string_count, fn, ip, selector, instruction)) {
                    r.ok = false;
                }
            }
        }
    }

    // Debug-info: files + source positions.
    u32 file_count = rd_count(&r, 1);
    const char **files = arena_array(
        L, &r, file_count, sizeof(char *), alignof(char *));
    for (u32 f = 0; r.ok && f < file_count; f++) {
        u32 length = rd_count(&r, 1);
        char *str = arena(L, &r, (usize) length + 1, alignof(char));
        for (u32 i = 0; r.ok && i < length; i++) {
            str[i] = (char) rd_u8(&r);
        }
        if (r.ok) {
            files[f] = str;
        }
    }
    u32 source_pos_count = rd_count(&r, 4);
    MalSourcePos *source_positions = arena_array(
        L, &r, source_pos_count, sizeof(MalSourcePos), alignof(MalSourcePos));
    for (u32 p = 0; r.ok && p < source_pos_count; p++) {
        source_positions[p].line = rd_i32(&r);
        source_positions[p].column = rd_i32(&r);
        source_positions[p].inlined_function_index = rd_i32(&r);
        source_positions[p].caller_pos_id = rd_i32(&r);
    }
    if (debug) {
        def->file_count = (i32) file_count;
        def->files = files;
        def->source_position_count = (i32) source_pos_count;
        def->source_positions = source_positions;
    }

    u32 host_install_count = rd_u32(&r);
    MalHostInstall *host_installs = arena_array(
        L, &r, host_install_count, sizeof(MalHostInstall), alignof(MalHostInstall));
    def->host_install_count = (i32) host_install_count;
    def->host_installs = host_installs;
    for (u32 i = 0; r.ok && i < host_install_count; i++) {
        u32 installer_length = rd_count(&r, 1);
        char *installer_name = arena(
            L, &r, (usize) installer_length + 1, alignof(char));
        for (u32 byte = 0; r.ok && byte < installer_length; byte++) {
            installer_name[byte] = (char) rd_u8(&r);
        }
        host_installs[i].installer = resolver == nullptr
            ? nullptr
            : resolver(installer_name, installer_length);
        if (r.ok && host_installs[i].installer == nullptr) {
            err = "unsupported host installer";
            goto fail;
        }
        // Names, destinations, payload kinds and data lengths each occupy at least one byte.
        u32 slot_count = rd_count(&r, 4);
        MalHostInstallSlot *slots = arena_array(
            L, &r, slot_count, sizeof(MalHostInstallSlot), alignof(MalHostInstallSlot));
        host_installs[i].slots = slots;
        host_installs[i].slot_count = (i32) slot_count;
        for (u32 slot = 0; r.ok && slot < slot_count; slot++) {
            u32 name_length = rd_count(&r, 1);
            char *name = arena(L, &r, (usize) name_length + 1, alignof(char));
            for (u32 byte = 0; r.ok && byte < name_length; byte++) {
                name[byte] = (char) rd_u8(&r);
            }
            slots[slot].name = name;
            slots[slot].slot = rd_i32(&r);
            // A folded constant or installer configuration; installers read both alike.
            if (rd_u8(&r) > 2) {
                err = "invalid host slot payload";
                goto fail;
            }
            u32 data_length = rd_count(&r, 1);
            if (data_length > 0) {
                char *data = arena(L, &r, (usize) data_length + 1, alignof(char));
                for (u32 byte = 0; r.ok && byte < data_length; byte++) {
                    data[byte] = (char) rd_u8(&r);
                }
                slots[slot].data = data;
            }
        }
    }

    for (i32 table = 0; r.ok && table < 2; table++) {
        // The kind, both text length prefixes, and the slot can each fit in one byte.
        u32 link_count = rd_count(&r, 4);
        MalModuleLink *links = arena_array(
            L, &r, link_count, sizeof(MalModuleLink), alignof(MalModuleLink));
        for (u32 index = 0; r.ok && index < link_count; index++) {
            links[index].kind = rd_u8(&r);
            const char **texts[] = {&links[index].module, &links[index].name};
            for (usize text = 0; r.ok && text < countof(texts); text++) {
                u32 length = rd_count(&r, 1);
                char *bytes = arena(L, &r, (usize) length + 1, alignof(char));
                for (u32 byte = 0; r.ok && byte < length; byte++) bytes[byte] = (char) rd_u8(&r);
                *texts[text] = bytes;
            }
            links[index].slot = rd_i32(&r);
            links[index].target = -1;
        }
        if (table == 0) {
            def->module_import_count = (i32) link_count;
            def->module_imports = links;
        } else {
            def->module_export_count = (i32) link_count;
            def->module_exports = links;
        }
    }
    if (r.ok && !mal_loaded_module_links_valid(def)) {
        err = "invalid module link";
        goto fail;
    }

    if (!r.ok || r.pos != r.len) {
		if (err[0] == 'o' && err[1] == 'k' && err[2] == '\0') {
			err = "truncated or corrupt buffer";
		}
        goto fail;
    }

    for (u32 f = 0; f < function_count; f++) {
        if (!mal_loaded_compact_jumps(&functions[f])) {
            err = "out of memory";
            goto fail;
        }
        mal_loaded_quicken_instructions(&functions[f]);
    }
#if !defined(__wasi__)
    // Code stores constants into heap cells only after the image is returned, and a
    // concurrent helper that reads one acquires its mark, so this one fence orders
    // every constant header before that publication.
    atomic_thread_fence(memory_order_release);
#endif
    return L;

fail:
    if (out_err != nullptr) {
        *out_err = err;
    }
    mal_loaded_runtime_image_free(L);
    return nullptr;
}

MalLoadedRuntimeImage *mal_runtime_image_load(const u8 *buf, usize len, const char **out_err) {
    return mal_runtime_image_load_with_host_resolver(buf, len, out_err, nullptr);
}
