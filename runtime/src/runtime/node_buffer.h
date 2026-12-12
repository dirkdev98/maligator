#pragma once

#include "endian.h"
#include "function_object.h"
#include "scalar_bits.h"
#include "typed_array_object.h"
#include "value_ops.h"
#include "vm.h"

/** Install the realm's intrinsic Buffer constructor on first use. */
void mal_node_buffer_ensure(MalVm *vm);

void mal_host_install_node_buffer_global(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch
);
/** Fetch's public body reader can expose the Buffer identity without reading the global. */
void mal_host_install_node_fetch_body_buffer(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch
);

/** Install the global Buffer constructor and the node:buffer module exports. */
void mal_host_install_node_buffer(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch
);

/**
 * Consume a malloc-compatible byte allocation and return a Buffer backed by it.
 * Ownership is consumed on success and failure. `bytes` may be null only when
 * `length` is zero. Installs the current realm's Buffer identity if necessary.
 */
MalValue mal_node_buffer_from_owned_bytes(MalVm *vm, byte *bytes, usize length);

/** Convert a value and optional encoding using the realm's intrinsic Buffer.from semantics. */
MalValue mal_node_buffer_from_value(MalVm *vm, MalValue value, MalValue encoding);

/** A built-in Buffer view call with primitive bounds. A decline leaves allocation and coercion to the caller. */
MalValue mal_node_buffer_try_subarray(MalVm *vm, MalValue callee, MalValue self, const MalValue *args, i32 argc);

/** Share a view's current byte range with a Buffer whose length stays fixed. */
MalValue mal_node_buffer_fixed_view(MalVm *vm, MalValue view);

/**
 * As mal_node_buffer_from_owned_bytes, but the resulting Buffer's backing store
 * is marked secret-bearing, so it is scrubbed before release instead of being
 * plain-freed. For crypto key/token output only (randomBytes, PBKDF2, Argon2
 * tags) — not for ordinary Buffers, whose bytes are not secrets and whose scrub
 * would be pure cost.
 */
MalValue mal_node_buffer_from_owned_secret_bytes(MalVm *vm, byte *bytes, usize length);

/**
 * Render bytes as a string in a Buffer encoding (`utf8`, `latin1`/`binary`,
 * `ascii`, `hex`, `base64`, `base64url`, `ucs2`/`utf16le`; case-insensitive).
 * An `undefined` encoding returns a Buffer over a copy of the bytes.
 *
 * `throw_on_unknown` selects between the two Node behaviors that share this
 * code: `Hash`/`Hmac` `digest` silently falls back to a Buffer for an
 * unrecognized encoding, while `crypto.hash` throws a TypeError. Returns
 * undefined with a pending exception on failure.
 */
MalValue mal_node_buffer_encode_bytes(
    MalVm *vm, const byte *bytes, usize length, MalValue encoding,
    bool throw_on_unknown);

/**
 * As mal_node_buffer_encode_bytes, but any Buffer it returns owns a
 * secret-bearing backing store (see mal_node_buffer_from_owned_secret_bytes).
 * A string result cannot be scrubbed and is unaffected.
 */
MalValue mal_node_buffer_encode_secret_bytes(
    MalVm *vm, const byte *bytes, usize length, MalValue encoding,
    bool throw_on_unknown);

/** Whether `encoding` names a Buffer encoding (case-insensitively). */
bool mal_node_buffer_encoding_is_known(MalValue encoding);

typedef enum MalBufferEncoding {
    MAL_BUFFER_UTF8,
    MAL_BUFFER_LATIN1,
    MAL_BUFFER_ASCII,
    MAL_BUFFER_HEX,
    MAL_BUFFER_BASE64,
    MAL_BUFFER_BASE64URL,
    MAL_BUFFER_UTF16LE,
} MalBufferEncoding;

/** Match a Buffer encoding name using ASCII case folding, leaving `out` untouched on a miss. */
bool mal_node_buffer_resolve_encoding(MalString *string, MalBufferEncoding *out);

typedef struct MalBufferStringDecodePlan {
    MalBufferEncoding encoding;
    usize byte_capacity;
} MalBufferStringDecodePlan;

/** Size the encoded allocation before admission to a retained-work budget. Unknown encodings use UTF-8. */
MalBufferStringDecodePlan mal_node_buffer_plan_string_decode(MalValue string, MalValue encoding);

/** Allocate the planned bytes for the same immutable string. Null signals allocation failure. */
byte *mal_node_buffer_decode_planned_string(
    MalValue string, MalBufferStringDecodePlan plan, usize *length_out);

/**
 * Decode a JS string into bytes using a Buffer encoding, matching
 * `Buffer.from(string, encoding)`. An unrecognized or non-string encoding falls
 * back to UTF-8, as `hash.update` does. The returned allocation is the caller's;
 * null signals an allocation failure with no exception thrown.
 */
byte *mal_node_buffer_decode_string(
    MalVm *vm, MalValue string, MalValue encoding, usize *length_out);

typedef enum MalBufferNumberKind {
    MAL_BUFFER_NUMBER_UINT,
    MAL_BUFFER_NUMBER_INT,
    MAL_BUFFER_NUMBER_FLOAT,
    MAL_BUFFER_NUMBER_BIG_UINT,
    MAL_BUFFER_NUMBER_BIG_INT,
} MalBufferNumberKind;

/* A numeric accessor's slot-1 descriptor; width 0 takes the byteLength argument. */
#define MAL_BUFFER_ACCESS(kind, width, little) \
    ((i32) ((kind) | ((width) << 4) | ((little) ? 0x100 : 0)))
#define MAL_BUFFER_ACCESS_KIND(access) ((MalBufferNumberKind) ((access) & 0xf))
#define MAL_BUFFER_ACCESS_WIDTH(access) ((u32) (((access) >> 4) & 0xf))
#define MAL_BUFFER_ACCESS_LITTLE(access) (((access) & 0x100) != 0)

/* The fixed-width accessors compiled call sites perform directly, named by method suffix. */
#define MAL_BUFFER_ACCESS_UINT8 MAL_BUFFER_ACCESS(MAL_BUFFER_NUMBER_UINT, 1, true)
#define MAL_BUFFER_ACCESS_INT8 MAL_BUFFER_ACCESS(MAL_BUFFER_NUMBER_INT, 1, true)
#define MAL_BUFFER_ACCESS_UINT16LE MAL_BUFFER_ACCESS(MAL_BUFFER_NUMBER_UINT, 2, true)
#define MAL_BUFFER_ACCESS_UINT16BE MAL_BUFFER_ACCESS(MAL_BUFFER_NUMBER_UINT, 2, false)
#define MAL_BUFFER_ACCESS_INT16LE MAL_BUFFER_ACCESS(MAL_BUFFER_NUMBER_INT, 2, true)
#define MAL_BUFFER_ACCESS_INT16BE MAL_BUFFER_ACCESS(MAL_BUFFER_NUMBER_INT, 2, false)
#define MAL_BUFFER_ACCESS_UINT32LE MAL_BUFFER_ACCESS(MAL_BUFFER_NUMBER_UINT, 4, true)
#define MAL_BUFFER_ACCESS_UINT32BE MAL_BUFFER_ACCESS(MAL_BUFFER_NUMBER_UINT, 4, false)
#define MAL_BUFFER_ACCESS_INT32LE MAL_BUFFER_ACCESS(MAL_BUFFER_NUMBER_INT, 4, true)
#define MAL_BUFFER_ACCESS_INT32BE MAL_BUFFER_ACCESS(MAL_BUFFER_NUMBER_INT, 4, false)
#define MAL_BUFFER_ACCESS_FLOATLE MAL_BUFFER_ACCESS(MAL_BUFFER_NUMBER_FLOAT, 4, true)
#define MAL_BUFFER_ACCESS_FLOATBE MAL_BUFFER_ACCESS(MAL_BUFFER_NUMBER_FLOAT, 4, false)
#define MAL_BUFFER_ACCESS_DOUBLELE MAL_BUFFER_ACCESS(MAL_BUFFER_NUMBER_FLOAT, 8, true)
#define MAL_BUFFER_ACCESS_DOUBLEBE MAL_BUFFER_ACCESS(MAL_BUFFER_NUMBER_FLOAT, 8, false)

/** Buffer.prototype's numeric read* and write* callbacks; slot 1 holds the descriptor. */
MalValue mal_node_buffer_read_number(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee);
MalValue mal_node_buffer_write_number(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee);

/**
 * Whether a loaded callee is the Buffer accessor `callback` with descriptor `access`.
 * Aliases such as readUint16BE are the same function objects, and every realm's
 * accessors share these callbacks and perform the same direct access.
 */
static inline __attribute__((always_inline)) bool mal_node_buffer_accessor_is(
    MalValue callee, MalNativeFunctionCallback callback, i32 access
) {
    if (!mal_value_is_heap_type(callee, MAL_HEAP_NATIVE_FUNCTION_OBJECT)) return false;
    const MalNativeFunctionObject *function =
        (const MalNativeFunctionObject *) mal_value_to_heap(callee);
    // Both callbacks are only installed with their two slots, which never change.
    return function->callback == callback && function->slots[1] == mal_value_from_i32(access);
}

/*
 * The field a fixed-width number access of `width` bytes at `offset_value` covers,
 * when the receiver is a Uint8Array over attached, unshared, fixed-size storage and
 * the offset is absent or an int32 inside it. Such an access performs no coercion and
 * cannot throw. False leaves it to the checked accessor, which repeats every step,
 * coercion and error in Node's order.
 */
static inline __attribute__((always_inline)) bool mal_node_buffer_try_field(
    MalValue self, MalValue offset_value, u32 width, bool write, byte **at, u32 *offset
) {
    if (!mal_value_is_typed_array_object(self)) return false;
    const MalTypedArrayObject *array = mal_value_to_typed_array_object(self);
    MalTypedArraySpan span;
    if (array->kind != MAL_TA_UINT8 || !mal_typed_array_object_fixed_span(array, &span) ||
        (write && array->buffer->immutable)) {
        return false;
    }
    u32 index = 0;
    if (!mal_value_is_undefined(offset_value)) {
        if (!mal_value_is_int32(offset_value) || mal_value_to_i32(offset_value) < 0) return false;
        index = (u32) mal_value_to_i32(offset_value);
    }
    if (index > span.length || width > span.length - index) return false;
    *at = span.data + index;
    *offset = index;
    return true;
}

/** The direct read of a fixed-width number field; false defers to the checked accessor. */
static inline __attribute__((always_inline)) bool mal_node_buffer_try_read(
    MalValue self, MalValue offset_value, i32 access, MalValue *out
) {
    u32 width = MAL_BUFFER_ACCESS_WIDTH(access);
    MalBufferNumberKind kind = MAL_BUFFER_ACCESS_KIND(access);
    bool little = MAL_BUFFER_ACCESS_LITTLE(access);
    byte *at;
    u32 offset;
    if (width == 0 || kind > MAL_BUFFER_NUMBER_FLOAT ||
        !mal_node_buffer_try_field(self, offset_value, width, false, &at, &offset)) {
        return false;
    }
    // `byte` is a plain char, so a single byte loads through u8 to stay unsigned.
    const u8 *field = (const u8 *) at;
    u64 bits;
    switch (width) {
        case 1: bits = field[0]; break;
        case 2: bits = little ? mal_load_u16_le(field) : mal_load_u16_be(field); break;
        case 4: bits = little ? mal_load_u32_le(field) : mal_load_u32_be(field); break;
        default: bits = little ? mal_load_u64_le(field) : mal_load_u64_be(field); break;
    }
    if (kind == MAL_BUFFER_NUMBER_FLOAT) {
        *out = mal_value_from_f64(width == 4
            ? (f64) mal_scalar_f32_from_bits((u32) bits) : mal_scalar_f64_from_bits(bits));
    } else if (kind == MAL_BUFFER_NUMBER_UINT) {
        // Integer fields here are at most four bytes wide.
        *out = mal_value_from_u32((u32) bits);
    } else {
        u32 shift = 64 - width * 8;
        *out = mal_value_from_i32((i32) ((i64) (bits << shift) >> shift));
    }
    return true;
}

/** The direct write of a fixed-width number field; false defers to the checked accessor. */
static inline __attribute__((always_inline)) bool mal_node_buffer_try_write(
    MalValue self, MalValue value, MalValue offset_value, i32 access, MalValue *out
) {
    u32 width = MAL_BUFFER_ACCESS_WIDTH(access);
    MalBufferNumberKind kind = MAL_BUFFER_ACCESS_KIND(access);
    if (width == 0 || kind > MAL_BUFFER_NUMBER_FLOAT || !mal_ops_is_number(value)) return false;
    f64 number = mal_ops_number_as_f64(value);
    if (kind != MAL_BUFFER_NUMBER_FLOAT) {
        // Integer fields here are at most four bytes wide, so both bounds are exact
        // doubles. NaN fails both comparisons and keeps the checked path's handling.
        u32 value_bits = width * 8;
        f64 max = kind == MAL_BUFFER_NUMBER_INT
            ? (f64) ((1LL << (value_bits - 1)) - 1) : (f64) ((1LL << value_bits) - 1);
        f64 min = kind == MAL_BUFFER_NUMBER_INT ? (f64) -(1LL << (value_bits - 1)) : 0;
        if (!(number <= max && number >= min)) return false;
    }
    byte *at;
    u32 offset;
    if (!mal_node_buffer_try_field(self, offset_value, width, true, &at, &offset)) return false;
    u64 bits;
    if (kind == MAL_BUFFER_NUMBER_FLOAT) {
        bits = width == 4 ? mal_scalar_f32_to_bits((f32) number) : mal_scalar_f64_to_bits(number);
    } else {
        bits = mal_value_is_int32(value)
            ? (u32) mal_value_to_i32(value) : mal_ops_number_to_uint32(number);
    }
    bool little = MAL_BUFFER_ACCESS_LITTLE(access);
    switch (width) {
        case 1: at[0] = (byte) bits; break;
        case 2:
            if (little) mal_store_u16_le(at, (u16) bits);
            else mal_store_u16_be(at, (u16) bits);
            break;
        case 4:
            if (little) mal_store_u32_le(at, (u32) bits);
            else mal_store_u32_be(at, (u32) bits);
            break;
        default:
            if (little) mal_store_u64_le(at, bits);
            else mal_store_u64_be(at, bits);
            break;
    }
    *out = mal_value_from_u32(offset + width);
    return true;
}
