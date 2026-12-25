// Portions derived from Node.js lib/internal/crypto/hash.js, lib/internal/crypto/cipher.js, lib/internal/crypto/keygen.js, lib/internal/streams/lazy_transform.js (MIT); see THIRD_PARTY_NOTICES.md.
#include "node_crypto.h"

#include <limits.h>
#include <math.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>

#include "ascii.h"
#include "argon2.h"
#include "array_buffer_object.h"
#include "async_context.h"
#include "base64.h"
#include "blocking_job.h"
#include "blocking_work.h"
#include "promise_object.h"
#include "array_object.h"
#include "web_events_object.h"
#include <time.h>
#include "builtin_data_view.h"
#include "builtin_error.h"
#include "builtin_json.h"
#include "builtin_math.h"
#include "builtin_promise.h"
#include "function_object.h"
#include "gc.h"
#include "entropy.h"
#include "heap_bigint.h"
#include "heap_string.h"
#include "heap_symbol.h"
#include "hex.h"
#include "host.h"
#include "intrinsics.h"
#include "node_buffer.h"
#include "node_inspect.h"
#include "node_module.h"
#include "node_stream.h"
#include "object.h"
#include "object_ops.h"
#include "secure_scrub.h"
#include "utf8.h"
#include "typed_array_object.h"
#include "value.h"
#include "value_ops.h"
#include "vm.h"
#include "vm_ops.h"
#include "mal_crypto_x509.h"
#include "date_object.h"
#include "web_host_timer.h"

#include "mal_argon2.h"
#include "mal_crypto_cipher.h"
#include "mal_crypto_dh.h"
#include "mal_crypto_digest.h"
#include "mal_crypto_pkey.h"
#include "mal_crypto_random.h"

#define MAL_ROTL(x, n) (((x) << (n)) | ((x) >> (32 - (n))))

/* MD5 (RFC 1321). No CPU has MD5 instructions and its rounds form one dependency chain, so
 * the unrolled scalar loop is as fast as OpenSSL's assembly. The round functions are written
 * so the operand produced by the previous step enters last: F as d ^ (b & (c ^ d)) and G
 * with an addition, since its two masked terms never overlap. */
typedef struct {
    u32 state[4];
    u64 bit_len;
    u8 block[64];
    usize block_len;
} MalMd5;

static void mal_md5_init(MalMd5 *ctx) {
    ctx->state[0] = 0x67452301;
    ctx->state[1] = 0xefcdab89;
    ctx->state[2] = 0x98badcfe;
    ctx->state[3] = 0x10325476;
    ctx->bit_len = 0;
    ctx->block_len = 0;
}

#define MAL_MD5_F(b, c, d) ((d) ^ ((b) & ((c) ^ (d))))
#define MAL_MD5_G(b, c, d) (((b) & (d)) + ((c) & ~(d)))
#define MAL_MD5_H(b, c, d) ((b) ^ (c) ^ (d))
#define MAL_MD5_I(b, c, d) ((c) ^ ((b) | ~(d)))
#define MAL_MD5_STEP(f, a, b, c, d, word, constant, shift) \
    (a) += f((b), (c), (d)) + (word) + (constant); \
    (a) = MAL_ROTL((a), (shift)) + (b);

static void mal_md5_blocks(u32 state[4], const u8 *data, usize blocks) {
    u32 a = state[0], b = state[1], c = state[2], d = state[3];
    for (; blocks > 0; blocks--, data += 64) {
        u32 x[16];
        for (usize i = 0; i < countof(x); i++) {
            x[i] = (u32) data[i * 4] | ((u32) data[i * 4 + 1] << 8) | ((u32) data[i * 4 + 2] << 16)
                | ((u32) data[i * 4 + 3] << 24);
        }
        const u32 a0 = a, b0 = b, c0 = c, d0 = d;
        MAL_MD5_STEP(MAL_MD5_F, a, b, c, d, x[0], 0xd76aa478, 7)
        MAL_MD5_STEP(MAL_MD5_F, d, a, b, c, x[1], 0xe8c7b756, 12)
        MAL_MD5_STEP(MAL_MD5_F, c, d, a, b, x[2], 0x242070db, 17)
        MAL_MD5_STEP(MAL_MD5_F, b, c, d, a, x[3], 0xc1bdceee, 22)
        MAL_MD5_STEP(MAL_MD5_F, a, b, c, d, x[4], 0xf57c0faf, 7)
        MAL_MD5_STEP(MAL_MD5_F, d, a, b, c, x[5], 0x4787c62a, 12)
        MAL_MD5_STEP(MAL_MD5_F, c, d, a, b, x[6], 0xa8304613, 17)
        MAL_MD5_STEP(MAL_MD5_F, b, c, d, a, x[7], 0xfd469501, 22)
        MAL_MD5_STEP(MAL_MD5_F, a, b, c, d, x[8], 0x698098d8, 7)
        MAL_MD5_STEP(MAL_MD5_F, d, a, b, c, x[9], 0x8b44f7af, 12)
        MAL_MD5_STEP(MAL_MD5_F, c, d, a, b, x[10], 0xffff5bb1, 17)
        MAL_MD5_STEP(MAL_MD5_F, b, c, d, a, x[11], 0x895cd7be, 22)
        MAL_MD5_STEP(MAL_MD5_F, a, b, c, d, x[12], 0x6b901122, 7)
        MAL_MD5_STEP(MAL_MD5_F, d, a, b, c, x[13], 0xfd987193, 12)
        MAL_MD5_STEP(MAL_MD5_F, c, d, a, b, x[14], 0xa679438e, 17)
        MAL_MD5_STEP(MAL_MD5_F, b, c, d, a, x[15], 0x49b40821, 22)
        MAL_MD5_STEP(MAL_MD5_G, a, b, c, d, x[1], 0xf61e2562, 5)
        MAL_MD5_STEP(MAL_MD5_G, d, a, b, c, x[6], 0xc040b340, 9)
        MAL_MD5_STEP(MAL_MD5_G, c, d, a, b, x[11], 0x265e5a51, 14)
        MAL_MD5_STEP(MAL_MD5_G, b, c, d, a, x[0], 0xe9b6c7aa, 20)
        MAL_MD5_STEP(MAL_MD5_G, a, b, c, d, x[5], 0xd62f105d, 5)
        MAL_MD5_STEP(MAL_MD5_G, d, a, b, c, x[10], 0x02441453, 9)
        MAL_MD5_STEP(MAL_MD5_G, c, d, a, b, x[15], 0xd8a1e681, 14)
        MAL_MD5_STEP(MAL_MD5_G, b, c, d, a, x[4], 0xe7d3fbc8, 20)
        MAL_MD5_STEP(MAL_MD5_G, a, b, c, d, x[9], 0x21e1cde6, 5)
        MAL_MD5_STEP(MAL_MD5_G, d, a, b, c, x[14], 0xc33707d6, 9)
        MAL_MD5_STEP(MAL_MD5_G, c, d, a, b, x[3], 0xf4d50d87, 14)
        MAL_MD5_STEP(MAL_MD5_G, b, c, d, a, x[8], 0x455a14ed, 20)
        MAL_MD5_STEP(MAL_MD5_G, a, b, c, d, x[13], 0xa9e3e905, 5)
        MAL_MD5_STEP(MAL_MD5_G, d, a, b, c, x[2], 0xfcefa3f8, 9)
        MAL_MD5_STEP(MAL_MD5_G, c, d, a, b, x[7], 0x676f02d9, 14)
        MAL_MD5_STEP(MAL_MD5_G, b, c, d, a, x[12], 0x8d2a4c8a, 20)
        MAL_MD5_STEP(MAL_MD5_H, a, b, c, d, x[5], 0xfffa3942, 4)
        MAL_MD5_STEP(MAL_MD5_H, d, a, b, c, x[8], 0x8771f681, 11)
        MAL_MD5_STEP(MAL_MD5_H, c, d, a, b, x[11], 0x6d9d6122, 16)
        MAL_MD5_STEP(MAL_MD5_H, b, c, d, a, x[14], 0xfde5380c, 23)
        MAL_MD5_STEP(MAL_MD5_H, a, b, c, d, x[1], 0xa4beea44, 4)
        MAL_MD5_STEP(MAL_MD5_H, d, a, b, c, x[4], 0x4bdecfa9, 11)
        MAL_MD5_STEP(MAL_MD5_H, c, d, a, b, x[7], 0xf6bb4b60, 16)
        MAL_MD5_STEP(MAL_MD5_H, b, c, d, a, x[10], 0xbebfbc70, 23)
        MAL_MD5_STEP(MAL_MD5_H, a, b, c, d, x[13], 0x289b7ec6, 4)
        MAL_MD5_STEP(MAL_MD5_H, d, a, b, c, x[0], 0xeaa127fa, 11)
        MAL_MD5_STEP(MAL_MD5_H, c, d, a, b, x[3], 0xd4ef3085, 16)
        MAL_MD5_STEP(MAL_MD5_H, b, c, d, a, x[6], 0x04881d05, 23)
        MAL_MD5_STEP(MAL_MD5_H, a, b, c, d, x[9], 0xd9d4d039, 4)
        MAL_MD5_STEP(MAL_MD5_H, d, a, b, c, x[12], 0xe6db99e5, 11)
        MAL_MD5_STEP(MAL_MD5_H, c, d, a, b, x[15], 0x1fa27cf8, 16)
        MAL_MD5_STEP(MAL_MD5_H, b, c, d, a, x[2], 0xc4ac5665, 23)
        MAL_MD5_STEP(MAL_MD5_I, a, b, c, d, x[0], 0xf4292244, 6)
        MAL_MD5_STEP(MAL_MD5_I, d, a, b, c, x[7], 0x432aff97, 10)
        MAL_MD5_STEP(MAL_MD5_I, c, d, a, b, x[14], 0xab9423a7, 15)
        MAL_MD5_STEP(MAL_MD5_I, b, c, d, a, x[5], 0xfc93a039, 21)
        MAL_MD5_STEP(MAL_MD5_I, a, b, c, d, x[12], 0x655b59c3, 6)
        MAL_MD5_STEP(MAL_MD5_I, d, a, b, c, x[3], 0x8f0ccc92, 10)
        MAL_MD5_STEP(MAL_MD5_I, c, d, a, b, x[10], 0xffeff47d, 15)
        MAL_MD5_STEP(MAL_MD5_I, b, c, d, a, x[1], 0x85845dd1, 21)
        MAL_MD5_STEP(MAL_MD5_I, a, b, c, d, x[8], 0x6fa87e4f, 6)
        MAL_MD5_STEP(MAL_MD5_I, d, a, b, c, x[15], 0xfe2ce6e0, 10)
        MAL_MD5_STEP(MAL_MD5_I, c, d, a, b, x[6], 0xa3014314, 15)
        MAL_MD5_STEP(MAL_MD5_I, b, c, d, a, x[13], 0x4e0811a1, 21)
        MAL_MD5_STEP(MAL_MD5_I, a, b, c, d, x[4], 0xf7537e82, 6)
        MAL_MD5_STEP(MAL_MD5_I, d, a, b, c, x[11], 0xbd3af235, 10)
        MAL_MD5_STEP(MAL_MD5_I, c, d, a, b, x[2], 0x2ad7d2bb, 15)
        MAL_MD5_STEP(MAL_MD5_I, b, c, d, a, x[9], 0xeb86d391, 21)
        a += a0;
        b += b0;
        c += c0;
        d += d0;
    }
    state[0] = a;
    state[1] = b;
    state[2] = c;
    state[3] = d;
}

static void mal_md5_update(MalMd5 *ctx, const u8 *data, usize length) {
    if (ctx->block_len > 0) {
        usize take = 64 - ctx->block_len < length ? 64 - ctx->block_len : length;
        memcpy(ctx->block + ctx->block_len, data, take);
        ctx->block_len += take;
        data += take;
        length -= take;
        if (ctx->block_len < 64) return;
        mal_md5_blocks(ctx->state, ctx->block, 1);
        ctx->bit_len += 512;
        ctx->block_len = 0;
    }
    usize blocks = length / 64;
    if (blocks > 0) {
        mal_md5_blocks(ctx->state, data, blocks);
        ctx->bit_len += (u64) blocks * 512;
        data += blocks * 64;
        length -= blocks * 64;
    }
    if (length > 0) memcpy(ctx->block, data, length);
    ctx->block_len = length;
}

static void mal_md5_final(MalMd5 *ctx, u8 out[16]) {
    usize i = ctx->block_len;
    ctx->bit_len += (u64) ctx->block_len * 8;
    ctx->block[i++] = 0x80;
    if (i > 56) {
        while (i < 64) ctx->block[i++] = 0;
        mal_md5_blocks(ctx->state, ctx->block, 1);
        i = 0;
    }
    while (i < 56) ctx->block[i++] = 0;
    for (int k = 0; k < 8; k++) ctx->block[56 + k] = (u8) (ctx->bit_len >> (k * 8));
    mal_md5_blocks(ctx->state, ctx->block, 1);
    for (int j = 0; j < 4; j++) {
        out[j * 4] = (u8) ctx->state[j];
        out[j * 4 + 1] = (u8) (ctx->state[j] >> 8);
        out[j * 4 + 2] = (u8) (ctx->state[j] >> 16);
        out[j * 4 + 3] = (u8) (ctx->state[j] >> 24);
    }
}

/* ---------------------------------------------------------------------------
 * Node-shaped errors.
 *
 * These messages are compared verbatim against the supported Node release by
 * tests/local/node-crypto-differential.mts, so the wording, punctuation, and
 * the "Received ..." clause are all load-bearing.
 * --------------------------------------------------------------------------- */

#define CRYPTO_MESSAGE_CAPACITY 512

/* The byte-source list Node names in its Argon2 / hash type errors. */
#define CRYPTO_BYTE_SOURCE_TEXT \
    "of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView"

static void crypto_throw(MalVm *vm, MalIntrinsic prototype, const char *message) {
    mal_vm_throw_error(vm, prototype, (const byte *) message);
}

static void crypto_copy_string(const MalString *string, char *out, usize capacity) {
    usize length = 0;
    byte *utf8 = mal_string_to_utf8((MalString *) string, &length);
    if (utf8 == nullptr) {
        out[0] = '\0';
        return;
    }
    if (length >= capacity) length = capacity - 1;
    memcpy(out, utf8, length);
    out[length] = '\0';
    free(utf8);
}

/* Node renders `${value}` for numbers, i.e. Number::toString. */
static bool crypto_number_text(MalVm *vm, MalValue value, char *out, usize capacity) {
    MalString *string = mal_ops_to_string(&vm->heap, value);
    if (string == nullptr) return false;
    crypto_copy_string(string, out, capacity);
    return true;
}

/* ERR_OUT_OF_RANGE groups an integer received value in threes, but only above
 * 2^32 (`281_474_976_710_656`, yet a plain `2147483648`). */
static bool crypto_received_number(MalVm *vm, MalValue value, char *out, usize capacity) {
    char plain[128];
    if (!crypto_number_text(vm, value, plain, sizeof(plain))) return false;
    if (!mal_ops_is_number(value)) {
        snprintf(out, capacity, "%s", plain);
        return true;
    }
    f64 raw = mal_ops_number_as_f64(value);
    if (!isfinite(raw) || trunc(raw) != raw
        || (raw <= 4294967296.0 && raw >= -4294967296.0)) {
        snprintf(out, capacity, "%s", plain);
        return true;
    }
    // Group the digits (not the sign) in threes from the right.
    usize start = plain[0] == '-' ? 1 : 0;
    usize digits = strlen(plain) - start;
    usize written = 0;
    for (usize i = 0; i < start && written + 1 < capacity; i++) out[written++] = plain[i];
    for (usize i = 0; i < digits && written + 2 < capacity; i++) {
        if (i > 0 && (digits - i) % 3 == 0) out[written++] = '_';
        out[written++] = plain[start + i];
    }
    out[written] = '\0';
    return true;
}

static bool crypto_constructor_name(MalVm *vm, MalValue value, char *out, usize capacity) {
    MalValue constructor;
    MalKey constructor_key = mal_key_from_value(
        mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "constructor")));
    if (!mal_vm_get_property(vm, value, constructor_key, &constructor)) {
        vm->completion.kind = MAL_COMPLETION_NORMAL;
        return false;
    }
    if (!mal_value_is_object(constructor)) return false;
    MalValue name;
    MalKey name_key = mal_key_from_value(
        mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "name")));
    if (!mal_vm_get_property(vm, constructor, name_key, &name)) {
        vm->completion.kind = MAL_COMPLETION_NORMAL;
        return false;
    }
    if (!mal_value_is_string(name) || mal_string_length(mal_value_to_string(name)) == 0) {
        return false;
    }
    crypto_copy_string(mal_value_to_string(name), out, capacity);
    return true;
}

/* The clause Node appends after "Received ". Mirrors lib/internal/errors.js:
 * nullish values print bare, objects print their constructor, and every other
 * primitive prints `type <typeof> (<inspected>)` with the inspected form
 * truncated at 25 characters. */
static bool crypto_received(MalVm *vm, MalValue value, char *out, usize capacity) {
    if (mal_value_is_null(value)) {
        snprintf(out, capacity, "null");
        return true;
    }
    if (mal_value_is_undefined(value)) {
        snprintf(out, capacity, "undefined");
        return true;
    }
    if (mal_value_is_callable(value)) {
        char name[128] = {0};
        MalValue function_name;
        MalKey name_key = mal_key_from_value(
            mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "name")));
        if (mal_vm_get_property(vm, value, name_key, &function_name)
            && mal_value_is_string(function_name)
            && mal_string_length(mal_value_to_string(function_name)) > 0) {
            crypto_copy_string(mal_value_to_string(function_name), name, sizeof(name));
            snprintf(out, capacity, "function %s", name);
            return true;
        }
        vm->completion.kind = MAL_COMPLETION_NORMAL;
    }
    if (mal_value_is_object(value)) {
        char name[128] = {0};
        if (crypto_constructor_name(vm, value, name, sizeof(name))) {
            snprintf(out, capacity, "an instance of %s", name);
        } else {
            snprintf(out, capacity, "[Object: null prototype] {}");
        }
        return true;
    }
    char inspected[64] = {0};
    const char *type_name = "object";
    if (mal_value_is_boolean(value)) {
        type_name = "boolean";
        snprintf(inspected, sizeof(inspected), "%s",
            mal_value_is_truthy(value) ? "true" : "false");
    } else if (mal_value_is_string(value)) {
        type_name = "string";
        char text[64] = {0};
        crypto_copy_string(mal_value_to_string(value), text, sizeof(text));
        snprintf(inspected, sizeof(inspected), "'%s'", text);
    } else if (mal_value_is_symbol(value)) {
        type_name = "symbol";
        snprintf(inspected, sizeof(inspected), "Symbol()");
    } else if (mal_value_is_bigint(value)) {
        type_name = "bigint";
        char text[48] = {0};
        MalString *string = mal_ops_to_string(&vm->heap, value);
        if (string == nullptr) return false;
        crypto_copy_string(string, text, sizeof(text));
        snprintf(inspected, sizeof(inspected), "%sn", text);
    } else {
        type_name = "number";
        if (!crypto_number_text(vm, value, inspected, sizeof(inspected))) return false;
    }
    if (strlen(inspected) > 25) {
        inspected[25] = '\0';
        snprintf(out, capacity, "type %s (%s...)", type_name, inspected);
        return true;
    }
    snprintf(out, capacity, "type %s (%s)", type_name, inspected);
    return true;
}

/* ERR_INVALID_ARG_TYPE for a positional argument. */
static void crypto_throw_arg_type(
    MalVm *vm, const char *name, const char *expected, MalValue actual) {
    char received[CRYPTO_MESSAGE_CAPACITY / 2];
    if (!crypto_received(vm, actual, received, sizeof(received))) return;
    char message[CRYPTO_MESSAGE_CAPACITY];
    snprintf(message, sizeof(message), "The \"%s\" argument must be %s. Received %s",
        name, expected, received);
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_TYPE");
}

/* ERR_INVALID_ARG_TYPE for an option-bag property. */
static void crypto_throw_property_type(
    MalVm *vm, const char *name, const char *expected, MalValue actual) {
    char received[CRYPTO_MESSAGE_CAPACITY / 2];
    if (!crypto_received(vm, actual, received, sizeof(received))) return;
    char message[CRYPTO_MESSAGE_CAPACITY];
    snprintf(message, sizeof(message), "The \"%s\" property must be %s. Received %s",
        name, expected, received);
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_TYPE");
}

static void crypto_throw_out_of_range(
    MalVm *vm, const char *name, const char *range, MalValue actual) {
    char received[CRYPTO_MESSAGE_CAPACITY / 2];
    if (!crypto_received_number(vm, actual, received, sizeof(received))) return;
    char message[CRYPTO_MESSAGE_CAPACITY];
    snprintf(message, sizeof(message),
        "The value of \"%s\" is out of range. It must be %s. Received %s",
        name, range, received);
    mal_node_throw_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, message, "ERR_OUT_OF_RANGE");
}

/* ---------------------------------------------------------------------------
 * Shared argument helpers.
 * --------------------------------------------------------------------------- */

static void crypto_scrub_free(byte *bytes, usize length) {
    mal_secure_scrub(bytes, length);
    free(bytes);
}

// SIMD cipher backends (AVX2 on x86_64) need more than malloc's 16-byte alignment, and the
// Rust side refuses misaligned state storage.
static byte *crypto_cipher_storage(usize size) {
    usize rounded = (size + 63) & ~(usize) 63;
    byte *storage = aligned_alloc(64, rounded);
    if (storage != nullptr) memset(storage, 0, rounded);
    return storage;
}

/* True when `str` is exactly the ASCII literal `ascii` of length `n`. Used for the
 * algorithm and output-encoding checks — both must match one fixed lowercase word,
 * so a code-unit-wise compare (no allocation, no ToLower) is enough. */
static bool mal_node_crypto_str_is(const MalString *str, const char *ascii, usize n) {
    return strlen(ascii) == n && mal_string_equals_ascii(str, ascii);
}

// Validate the complete view before applying its byte offset. In particular,
// detached stores have null data, so even adding a zero offset would be undefined.
// Shared input is snapshotted so the digest never reads bytes another agent is
// writing; *owned (null for unshared spans) is freed with crypto_scrub_free.
static bool crypto_private_span(MalVm *vm, MalBufferSourceSpan *span, byte **owned) {
    *owned = nullptr;
    if (!span->shared) return true;
    const byte *data = mal_buffer_source_span_private(span, owned);
    if (span->length > 0 && data == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    *span = (MalBufferSourceSpan) {.data = *owned, .length = span->length};
    return true;
}

static bool mal_node_crypto_byte_span(
    MalVm *vm, MalValue value, MalBufferSourceSpan *out, byte **owned) {
    *owned = nullptr;
    if (mal_buffer_source_span(value, out) == MAL_BUFFER_SOURCE_SPAN_OK) {
        return crypto_private_span(vm, out, owned);
    }
    crypto_throw(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "crypto: detached or out-of-bounds byte source");
    return false;
}

static bool crypto_is_byte_source(MalValue value) {
    return mal_value_is_typed_array_object(value) || mal_value_is_data_view_object(value)
        || mal_value_is_array_buffer_object(value);
}

/* Node accepts an ArrayBuffer wherever it accepts a view for these APIs
 * (timingSafeEqual, the HMAC key, every Argon2 byte input). */
static bool crypto_byte_source_span(
    MalVm *vm, MalValue value, const char *name, MalBufferSourceSpan *out, byte **owned) {
    *owned = nullptr;
    if (!crypto_is_byte_source(value)) {
        char message[CRYPTO_MESSAGE_CAPACITY];
        snprintf(message, sizeof(message),
            "The \"%s\" argument must be an instance of ArrayBuffer, Buffer, "
            "TypedArray, or DataView.", name);
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_TYPE");
        return false;
    }
    return mal_node_crypto_byte_span(vm, value, out, owned);
}

typedef enum {
    MAL_NODE_CRYPTO_SHA1,
    MAL_NODE_CRYPTO_SHA256,
    MAL_NODE_CRYPTO_SHA384,
    MAL_NODE_CRYPTO_SHA512,
    MAL_NODE_CRYPTO_MD5,
    MAL_NODE_CRYPTO_SHA224,
    /* SHA-256 truncated to 192 bits, OpenSSL's SHA2-256/192. */
    MAL_NODE_CRYPTO_SHA256_192,
    /* The MD5 and SHA-1 digests concatenated, as TLS 1.0 signs. */
    MAL_NODE_CRYPTO_MD5_SHA1,
    MAL_NODE_CRYPTO_SHA512_224,
    MAL_NODE_CRYPTO_SHA512_256,
    MAL_NODE_CRYPTO_SHA3_224,
    MAL_NODE_CRYPTO_SHA3_256,
    MAL_NODE_CRYPTO_SHA3_384,
    MAL_NODE_CRYPTO_SHA3_512,
    MAL_NODE_CRYPTO_KECCAK_224,
    MAL_NODE_CRYPTO_KECCAK_256,
    MAL_NODE_CRYPTO_KECCAK_384,
    MAL_NODE_CRYPTO_KECCAK_512,
    MAL_NODE_CRYPTO_RIPEMD160,
    MAL_NODE_CRYPTO_BLAKE2B512,
    MAL_NODE_CRYPTO_BLAKE2S256,
    MAL_NODE_CRYPTO_SM3,
    /* Extendable-output functions: createHash and crypto.hash only, never an HMAC or KDF. */
    MAL_NODE_CRYPTO_SHAKE128,
    MAL_NODE_CRYPTO_SHAKE256,
} MalNodeCryptoStateKind;

typedef union {
    MalMd5 md5;
    _Alignas(16) u8 rust[MAL_DIGEST_STATE_BYTES];
} MalNodeCryptoDigest;

typedef enum {
    CRYPTO_DIGEST_ACTIVE,
    CRYPTO_DIGEST_FLUSHED,
    CRYPTO_DIGEST_FINALIZED,
    CRYPTO_DIGEST_COPIED_AFTER_FLUSH,
} CryptoDigestPhase;

typedef struct {
    MalNodeCryptoStateKind kind;
    CryptoDigestPhase phase;
    bool hmac;
    /* An XOF's requested output length; other digests have a fixed one. */
    u32 output_length;
    union {
        MalNodeCryptoDigest digest;
        u8 result[64];
    };
} MalNodeCryptoState;

typedef struct {
    MalNodeCryptoState inner;
    MalNodeCryptoDigest outer;
} CryptoHmac;

/* The Rust hasher behind every digest kind but MD5. SHA-256/192 is SHA-256 truncated. */
static u32 crypto_rust_digest(MalNodeCryptoStateKind kind) {
    switch (kind) {
    case MAL_NODE_CRYPTO_SHA1: return MAL_DIGEST_SHA1;
    case MAL_NODE_CRYPTO_SHA224: return MAL_DIGEST_SHA224;
    case MAL_NODE_CRYPTO_SHA256: case MAL_NODE_CRYPTO_SHA256_192: return MAL_DIGEST_SHA256;
    case MAL_NODE_CRYPTO_SHA384: return MAL_DIGEST_SHA384;
    case MAL_NODE_CRYPTO_SHA512: return MAL_DIGEST_SHA512;
    case MAL_NODE_CRYPTO_MD5_SHA1: return MAL_DIGEST_MD5_SHA1;
    case MAL_NODE_CRYPTO_SHA512_224: return MAL_DIGEST_SHA512_224;
    case MAL_NODE_CRYPTO_SHA512_256: return MAL_DIGEST_SHA512_256;
    case MAL_NODE_CRYPTO_SHA3_224: return MAL_DIGEST_SHA3_224;
    case MAL_NODE_CRYPTO_SHA3_256: return MAL_DIGEST_SHA3_256;
    case MAL_NODE_CRYPTO_SHA3_384: return MAL_DIGEST_SHA3_384;
    case MAL_NODE_CRYPTO_SHA3_512: return MAL_DIGEST_SHA3_512;
    case MAL_NODE_CRYPTO_KECCAK_224: return MAL_DIGEST_KECCAK_224;
    case MAL_NODE_CRYPTO_KECCAK_256: return MAL_DIGEST_KECCAK_256;
    case MAL_NODE_CRYPTO_KECCAK_384: return MAL_DIGEST_KECCAK_384;
    case MAL_NODE_CRYPTO_KECCAK_512: return MAL_DIGEST_KECCAK_512;
    case MAL_NODE_CRYPTO_RIPEMD160: return MAL_DIGEST_RIPEMD160;
    case MAL_NODE_CRYPTO_BLAKE2B512: return MAL_DIGEST_BLAKE2B512;
    case MAL_NODE_CRYPTO_BLAKE2S256: return MAL_DIGEST_BLAKE2S256;
    case MAL_NODE_CRYPTO_SM3: return MAL_DIGEST_SM3;
    case MAL_NODE_CRYPTO_SHAKE128: return MAL_DIGEST_SHAKE128;
    case MAL_NODE_CRYPTO_SHAKE256: return MAL_DIGEST_SHAKE256;
    default: return 0;
    }
}

static bool crypto_digest_is_xof(MalNodeCryptoStateKind kind) {
    return kind == MAL_NODE_CRYPTO_SHAKE128 || kind == MAL_NODE_CRYPTO_SHAKE256;
}

/* SHA-1 and SHA-2 hash through mal_digest_*, every other Rust digest through
 * crypto_extra_digests, so programs that need only the former can link without the latter. */
static bool crypto_digest_is_sha(MalNodeCryptoStateKind kind) {
    switch (kind) {
    case MAL_NODE_CRYPTO_SHA1: case MAL_NODE_CRYPTO_SHA224: case MAL_NODE_CRYPTO_SHA256:
    case MAL_NODE_CRYPTO_SHA256_192: case MAL_NODE_CRYPTO_SHA384: case MAL_NODE_CRYPTO_SHA512:
    case MAL_NODE_CRYPTO_SHA512_224: case MAL_NODE_CRYPTO_SHA512_256:
        return true;
    default:
        return false;
    }
}

/* The hashers behind mal_digest_extra_*. Only the installers whose exports can name such a
 * digest set this, so a program the compiler proved to name only MD5, SHA-1 and SHA-2 links
 * none of them. While it is unset, crypto_digest_lookup knows only those names. */
typedef struct CryptoExtraDigests {
    bool (*init)(u32, void *);
    void (*update)(void *, const u8 *, usize);
    void (*finish)(void *, u8 *, usize);
} CryptoExtraDigests;

static _Atomic(const CryptoExtraDigests *) crypto_extra_digests = nullptr;

static const CryptoExtraDigests *crypto_extras(void) {
    return atomic_load_explicit(&crypto_extra_digests, memory_order_acquire);
}

static void crypto_enable_extra_digests(void) {
    static const CryptoExtraDigests extras = {
        .init = mal_digest_extra_init,
        .update = mal_digest_extra_update,
        .finish = mal_digest_extra_finish,
    };
    atomic_store_explicit(&crypto_extra_digests, &extras, memory_order_release);
}

static void crypto_digest_init(MalNodeCryptoStateKind kind, MalNodeCryptoDigest *digest) {
    if (kind == MAL_NODE_CRYPTO_MD5) mal_md5_init(&digest->md5);
    else if (crypto_digest_is_sha(kind)) mal_digest_init(crypto_rust_digest(kind), digest->rust);
    else crypto_extras()->init(crypto_rust_digest(kind), digest->rust);
}

/* An XOF's size is its default output length. */
static usize crypto_digest_size(MalNodeCryptoStateKind kind) {
    switch (kind) {
        case MAL_NODE_CRYPTO_SHA1: return 20;
        case MAL_NODE_CRYPTO_MD5: case MAL_NODE_CRYPTO_SHAKE128: return 16;
        case MAL_NODE_CRYPTO_SHA224: case MAL_NODE_CRYPTO_SHA512_224: case MAL_NODE_CRYPTO_SHA3_224:
        case MAL_NODE_CRYPTO_KECCAK_224: return 28;
        case MAL_NODE_CRYPTO_SHA256_192: return 24;
        case MAL_NODE_CRYPTO_MD5_SHA1: return 36;
        case MAL_NODE_CRYPTO_RIPEMD160: return 20;
        case MAL_NODE_CRYPTO_SHA384: case MAL_NODE_CRYPTO_SHA3_384: case MAL_NODE_CRYPTO_KECCAK_384: return 48;
        case MAL_NODE_CRYPTO_SHA512: case MAL_NODE_CRYPTO_SHA3_512: case MAL_NODE_CRYPTO_KECCAK_512:
        case MAL_NODE_CRYPTO_BLAKE2B512: return 64;
        default: return 32;
    }
}

/* The HMAC block size: the Keccak rate for SHA-3, at most CRYPTO_MAX_BLOCK_SIZE. */
static usize crypto_digest_block_size(MalNodeCryptoStateKind kind) {
    switch (kind) {
        case MAL_NODE_CRYPTO_SHA384: case MAL_NODE_CRYPTO_SHA512: case MAL_NODE_CRYPTO_SHA512_224:
        case MAL_NODE_CRYPTO_SHA512_256: case MAL_NODE_CRYPTO_BLAKE2B512: return 128;
        case MAL_NODE_CRYPTO_SHA3_224: case MAL_NODE_CRYPTO_KECCAK_224: return 144;
        case MAL_NODE_CRYPTO_SHA3_256: case MAL_NODE_CRYPTO_KECCAK_256: case MAL_NODE_CRYPTO_SHAKE256: return 136;
        case MAL_NODE_CRYPTO_SHA3_384: case MAL_NODE_CRYPTO_KECCAK_384: return 104;
        case MAL_NODE_CRYPTO_SHA3_512: case MAL_NODE_CRYPTO_KECCAK_512: return 72;
        case MAL_NODE_CRYPTO_SHAKE128: return 168;
        default: return 64;
    }
}

#define CRYPTO_MAX_BLOCK_SIZE 168

static void crypto_digest_absorb(
    MalNodeCryptoStateKind kind, MalNodeCryptoDigest *digest, const u8 *data, usize length) {
    if (kind == MAL_NODE_CRYPTO_MD5) mal_md5_update(&digest->md5, data, length);
    else if (crypto_digest_is_sha(kind)) mal_digest_update(digest->rust, data, length);
    else crypto_extras()->update(digest->rust, data, length);
}

/* Writes crypto_digest_size(kind) bytes; an XOF's default length. */
static void crypto_digest_emit(MalNodeCryptoStateKind kind, MalNodeCryptoDigest *digest, u8 *out) {
    if (kind == MAL_NODE_CRYPTO_MD5) mal_md5_final(&digest->md5, out);
    else if (crypto_digest_is_sha(kind)) mal_digest_finish(digest->rust, out, crypto_digest_size(kind));
    else crypto_extras()->finish(digest->rust, out, crypto_digest_size(kind));
}

static void crypto_digest_start(MalNodeCryptoState *state, MalNodeCryptoStateKind kind) {
    state->kind = kind;
    state->phase = CRYPTO_DIGEST_ACTIVE;
    state->hmac = false;
    state->output_length = (u32) crypto_digest_size(kind);
    crypto_digest_init(kind, &state->digest);
}

/* Finishes a plain digest into state->output_length bytes, which only an XOF may change. */
static void crypto_digest_finish_plain(MalNodeCryptoState *state, u8 *out) {
    if (crypto_digest_is_xof(state->kind)) crypto_extras()->finish(state->digest.rust, out, state->output_length);
    else crypto_digest_emit(state->kind, &state->digest, out);
}

/* Writes crypto_digest_size(state->kind) bytes; an HMAC runs its outer pass here. */
static void crypto_digest_finish(MalNodeCryptoState *state, u8 *out) {
    if (!state->hmac) {
        crypto_digest_emit(state->kind, &state->digest, out);
        return;
    }
    u8 inner[64];
    crypto_digest_emit(state->kind, &state->digest, inner);
    CryptoHmac *hmac = (CryptoHmac *) state;
    crypto_digest_absorb(state->kind, &hmac->outer, inner, crypto_digest_size(state->kind));
    crypto_digest_emit(state->kind, &hmac->outer, out);
    mal_secure_scrub((byte *) inner, sizeof(inner));
}

/* OpenSSL's digest names as Node 26 lists them in getHashes, which resolve
 * case-insensitively. The common names come first because lookup scans in order.
 * OpenSSL's KECCAK-KMAC digests are missing: no Rust crate exposes the raw sponge. */
static const struct {
    const char *name;
    MalNodeCryptoStateKind kind;
} CRYPTO_DIGEST_NAMES[] = {
    {"sha256", MAL_NODE_CRYPTO_SHA256}, {"sha1", MAL_NODE_CRYPTO_SHA1},
    {"md5", MAL_NODE_CRYPTO_MD5}, {"sha512", MAL_NODE_CRYPTO_SHA512},
    {"sha384", MAL_NODE_CRYPTO_SHA384}, {"sha224", MAL_NODE_CRYPTO_SHA224},
    {"RSA-MD5", MAL_NODE_CRYPTO_MD5}, {"RSA-RIPEMD160", MAL_NODE_CRYPTO_RIPEMD160},
    {"RSA-SHA1", MAL_NODE_CRYPTO_SHA1}, {"RSA-SHA1-2", MAL_NODE_CRYPTO_SHA1},
    {"RSA-SHA224", MAL_NODE_CRYPTO_SHA224}, {"RSA-SHA256", MAL_NODE_CRYPTO_SHA256},
    {"RSA-SHA3-224", MAL_NODE_CRYPTO_SHA3_224}, {"RSA-SHA3-256", MAL_NODE_CRYPTO_SHA3_256},
    {"RSA-SHA3-384", MAL_NODE_CRYPTO_SHA3_384}, {"RSA-SHA3-512", MAL_NODE_CRYPTO_SHA3_512},
    {"RSA-SHA384", MAL_NODE_CRYPTO_SHA384}, {"RSA-SHA512", MAL_NODE_CRYPTO_SHA512},
    {"RSA-SHA512/224", MAL_NODE_CRYPTO_SHA512_224}, {"RSA-SHA512/256", MAL_NODE_CRYPTO_SHA512_256},
    {"RSA-SM3", MAL_NODE_CRYPTO_SM3},
    {"blake2b-512", MAL_NODE_CRYPTO_BLAKE2B512}, {"blake2b512", MAL_NODE_CRYPTO_BLAKE2B512},
    {"blake2s-256", MAL_NODE_CRYPTO_BLAKE2S256}, {"blake2s256", MAL_NODE_CRYPTO_BLAKE2S256},
    {"id-rsassa-pkcs1-v1_5-with-sha3-224", MAL_NODE_CRYPTO_SHA3_224},
    {"id-rsassa-pkcs1-v1_5-with-sha3-256", MAL_NODE_CRYPTO_SHA3_256},
    {"id-rsassa-pkcs1-v1_5-with-sha3-384", MAL_NODE_CRYPTO_SHA3_384},
    {"id-rsassa-pkcs1-v1_5-with-sha3-512", MAL_NODE_CRYPTO_SHA3_512},
    {"keccak-224", MAL_NODE_CRYPTO_KECCAK_224}, {"keccak-256", MAL_NODE_CRYPTO_KECCAK_256},
    {"keccak-384", MAL_NODE_CRYPTO_KECCAK_384}, {"keccak-512", MAL_NODE_CRYPTO_KECCAK_512},
    {"md5-sha1", MAL_NODE_CRYPTO_MD5_SHA1}, {"md5WithRSAEncryption", MAL_NODE_CRYPTO_MD5},
    {"ripemd", MAL_NODE_CRYPTO_RIPEMD160}, {"ripemd-160", MAL_NODE_CRYPTO_RIPEMD160},
    {"ripemd160", MAL_NODE_CRYPTO_RIPEMD160}, {"ripemd160WithRSA", MAL_NODE_CRYPTO_RIPEMD160},
    {"rmd160", MAL_NODE_CRYPTO_RIPEMD160},
    {"sha-1", MAL_NODE_CRYPTO_SHA1}, {"sha-224", MAL_NODE_CRYPTO_SHA224},
    {"sha-256", MAL_NODE_CRYPTO_SHA256}, {"sha-256/192", MAL_NODE_CRYPTO_SHA256_192},
    {"sha-384", MAL_NODE_CRYPTO_SHA384}, {"sha-512", MAL_NODE_CRYPTO_SHA512},
    {"sha-512/224", MAL_NODE_CRYPTO_SHA512_224}, {"sha-512/256", MAL_NODE_CRYPTO_SHA512_256},
    {"sha1WithRSAEncryption", MAL_NODE_CRYPTO_SHA1},
    {"sha2-224", MAL_NODE_CRYPTO_SHA224}, {"sha2-256", MAL_NODE_CRYPTO_SHA256},
    {"sha2-256/192", MAL_NODE_CRYPTO_SHA256_192}, {"sha2-384", MAL_NODE_CRYPTO_SHA384},
    {"sha2-512", MAL_NODE_CRYPTO_SHA512}, {"sha2-512/224", MAL_NODE_CRYPTO_SHA512_224},
    {"sha2-512/256", MAL_NODE_CRYPTO_SHA512_256},
    {"sha224WithRSAEncryption", MAL_NODE_CRYPTO_SHA224},
    {"sha256-192", MAL_NODE_CRYPTO_SHA256_192}, {"sha256WithRSAEncryption", MAL_NODE_CRYPTO_SHA256},
    {"sha3-224", MAL_NODE_CRYPTO_SHA3_224}, {"sha3-256", MAL_NODE_CRYPTO_SHA3_256},
    {"sha3-384", MAL_NODE_CRYPTO_SHA3_384}, {"sha3-512", MAL_NODE_CRYPTO_SHA3_512},
    {"sha384WithRSAEncryption", MAL_NODE_CRYPTO_SHA384},
    {"sha512-224", MAL_NODE_CRYPTO_SHA512_224},
    {"sha512-224WithRSAEncryption", MAL_NODE_CRYPTO_SHA512_224},
    {"sha512-256", MAL_NODE_CRYPTO_SHA512_256},
    {"sha512-256WithRSAEncryption", MAL_NODE_CRYPTO_SHA512_256},
    {"sha512WithRSAEncryption", MAL_NODE_CRYPTO_SHA512},
    {"shake-128", MAL_NODE_CRYPTO_SHAKE128}, {"shake-256", MAL_NODE_CRYPTO_SHAKE256},
    {"shake128", MAL_NODE_CRYPTO_SHAKE128}, {"shake256", MAL_NODE_CRYPTO_SHAKE256},
    {"sm3", MAL_NODE_CRYPTO_SM3}, {"sm3WithRSAEncryption", MAL_NODE_CRYPTO_SM3},
    {"ssl3-md5", MAL_NODE_CRYPTO_MD5}, {"ssl3-sha1", MAL_NODE_CRYPTO_SHA1},
};

/* Any digest createHash accepts, the XOFs included. */
static bool crypto_digest_lookup(const MalString *name, MalNodeCryptoStateKind *kind) {
    for (usize i = 0; i < countof(CRYPTO_DIGEST_NAMES); i++) {
        if (mal_string_equals_ascii_ci(name, CRYPTO_DIGEST_NAMES[i].name)) {
            *kind = CRYPTO_DIGEST_NAMES[i].kind;
            return *kind == MAL_NODE_CRYPTO_MD5 || crypto_digest_is_sha(*kind) || crypto_extras() != nullptr;
        }
    }
    return false;
}

/* A fixed-length digest, the only kind an HMAC, a KDF or a signature can use. */
static bool crypto_digest_kind(const MalString *name, MalNodeCryptoStateKind *kind) {
    return crypto_digest_lookup(name, kind) && !crypto_digest_is_xof(*kind);
}

/* Absorbs both pads once, so each later MAC costs only the message and two finals. */
static void crypto_hmac_init(CryptoHmac *state, MalNodeCryptoStateKind kind, const u8 *key, usize length) {
    usize block_size = crypto_digest_block_size(kind);
    u8 block[CRYPTO_MAX_BLOCK_SIZE] = {0};
    if (length > block_size) {
        MalNodeCryptoDigest digest;
        crypto_digest_init(kind, &digest);
        crypto_digest_absorb(kind, &digest, key, length);
        crypto_digest_emit(kind, &digest, block);
        mal_secure_scrub((byte *) &digest, sizeof(digest));
    } else if (length > 0) {
        memcpy(block, key, length);
    }
    u8 pad[CRYPTO_MAX_BLOCK_SIZE];
    crypto_digest_start(&state->inner, kind);
    state->inner.hmac = true;
    crypto_digest_init(kind, &state->outer);
    for (usize i = 0; i < block_size; i++) pad[i] = block[i] ^ 0x36;
    crypto_digest_absorb(kind, &state->inner.digest, pad, block_size);
    for (usize i = 0; i < block_size; i++) pad[i] = block[i] ^ 0x5c;
    crypto_digest_absorb(kind, &state->outer, pad, block_size);
    mal_secure_scrub((byte *) block, sizeof(block));
    mal_secure_scrub((byte *) pad, sizeof(pad));
}

static void crypto_hmac(const CryptoHmac *hmac, const u8 *a, usize a_length, const u8 *b,
    usize b_length, const u8 *c, usize c_length, u8 *out) {
    CryptoHmac context = *hmac;
    if (a_length > 0) crypto_digest_absorb(context.inner.kind, &context.inner.digest, a, a_length);
    if (b_length > 0) crypto_digest_absorb(context.inner.kind, &context.inner.digest, b, b_length);
    if (c_length > 0) crypto_digest_absorb(context.inner.kind, &context.inner.digest, c, c_length);
    crypto_digest_finish(&context.inner, out);
    mal_secure_scrub((byte *) &context, sizeof(context));
}

static MalNodeCryptoState *mal_node_crypto_read_state(
    MalVm *vm, MalValue receiver, MalValue callee
) {
    if (mal_value_is_object(receiver)) {
        MalValue store;
        MalValue marker = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
        if (mal_object_get_private(mal_value_to_object(receiver), mal_value_to_symbol(marker), &store)) {
            return (MalNodeCryptoState *) mal_value_to_array_buffer_object(store)->data;
        }
    }
    crypto_throw(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "crypto digest method called on incompatible receiver");
    return nullptr;
}

static bool crypto_require_unfinalized(MalVm *vm, MalNodeCryptoState *state) {
    if (state->phase != CRYPTO_DIGEST_FINALIZED) return true;
    mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Digest already called", "ERR_CRYPTO_HASH_FINALIZED");
    return false;
}

static void mal_node_crypto_state_update(
    MalNodeCryptoState *state, const u8 *data, usize length
) {
    crypto_digest_absorb(state->kind, &state->digest, data, length);
}

static MalValue crypto_update_bytes(MalVm *vm, MalValue receiver, MalNodeCryptoState *state,
    const u8 *bytes, usize length) {
    if (state->phase != CRYPTO_DIGEST_ACTIVE && (length != 0 || state->hmac)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Hash update failed", "ERR_CRYPTO_HASH_UPDATE_FAILED");
        return mal_value_new_undefined();
    }
    if (length != 0) mal_node_crypto_state_update(state, bytes, length);
    return receiver;
}

static MalValue crypto_digest_update(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue callee, bool stream
) {
    MalNodeCryptoState *state = mal_node_crypto_read_state(vm, receiver, callee);
    if (state == nullptr || (!stream && !crypto_require_unfinalized(vm, state))) return mal_value_new_undefined();
    MalValue data = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_string(data) && !crypto_is_byte_source(data)) {
        crypto_throw_arg_type(vm, "data", "of type string or an instance of Buffer, TypedArray, or DataView", data);
        return mal_value_new_undefined();
    }
    MalValue encoding = argc > 1 ? args[1] : mal_value_new_undefined();
    MalBufferEncoding resolved = MAL_BUFFER_UTF8;
    if (mal_value_is_string(data) && mal_value_is_string(encoding)) {
        MalString *name = mal_value_to_string(encoding);
        (void) mal_node_buffer_resolve_encoding(name, &resolved);
        if (!stream && resolved == MAL_BUFFER_HEX && (mal_value_to_string(data)->length & 1) != 0) {
            char spelling[4];
            crypto_copy_string(name, spelling, sizeof(spelling));
            char message[128];
            snprintf(message, sizeof(message), "The argument 'encoding' is invalid for data of length %u. Received '%s'",
                mal_value_to_string(data)->length, spelling);
            mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_VALUE");
            return mal_value_new_undefined();
        }
    }
    if (mal_value_is_string(data)) {
        MalString *string = mal_value_to_string(data);
        MalStringSegment segment;
        if ((resolved == MAL_BUFFER_UTF8 || resolved == MAL_BUFFER_ASCII || resolved == MAL_BUFFER_LATIN1)
            && mal_string_try_get_segment(string, 0, string->length, &segment) && segment.latin1) {
            usize i = 0;
            if (resolved == MAL_BUFFER_UTF8) {
                while (i < segment.length && segment.latin1_units[i] < 0x80) i++;
            }
            if (resolved != MAL_BUFFER_UTF8 || i == segment.length) {
                return crypto_update_bytes(vm, receiver, state, segment.latin1_units, segment.length);
            }
        }
        usize length = 0;
        byte *bytes = mal_node_buffer_decode_string(vm, data, encoding, &length);
        if (bytes == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return mal_value_new_undefined();
        }
        MalValue result = crypto_update_bytes(vm, receiver, state, (const u8 *) bytes, length);
        crypto_scrub_free(bytes, length);
        return result;
    }

    MalBufferSourceSpan span;
    byte *owned;
    if (!crypto_byte_source_span(vm, data, "data", &span, &owned)) {
        return mal_value_new_undefined();
    }
    MalValue result = crypto_update_bytes(vm, receiver, state, (const u8 *) span.data, span.length);
    crypto_scrub_free(owned, span.length);
    return result;
}

static MalValue mal_node_crypto_update(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee
) {
    (void) new_target;
    return crypto_digest_update(vm, receiver, args, argc, callee, false);
}

/* An XOF may produce more bytes than state->result holds, so it squeezes a copy of the
 * sponge on every call and keeps the original for a digest() after a stream flush. */
static MalValue crypto_xof_result(MalVm *vm, MalNodeCryptoState *state, MalValue encoding, bool flush) {
    usize length = state->output_length;
    byte *out = malloc(length == 0 ? 1 : length);
    if (out == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    MalNodeCryptoState sponge = *state;
    crypto_digest_finish_plain(&sponge, (u8 *) out);
    mal_secure_scrub((byte *) &sponge, sizeof(sponge));
    if (!flush) state->phase = CRYPTO_DIGEST_FINALIZED;
    else if (state->phase == CRYPTO_DIGEST_ACTIVE) state->phase = CRYPTO_DIGEST_FLUSHED;
    MalValue value = mal_node_buffer_encode_secret_bytes(vm, out, length, encoding, false);
    crypto_scrub_free(out, length);
    return value;
}

static MalValue crypto_digest_result(MalVm *vm, MalNodeCryptoState *state, MalValue encoding, bool flush) {
    if (state->hmac && state->phase != CRYPTO_DIGEST_ACTIVE) {
        if (!flush) state->phase = CRYPTO_DIGEST_FINALIZED;
        if (mal_value_is_truthy(encoding) &&
            !(mal_value_is_string(encoding) && mal_string_equals_ascii(mal_value_to_string(encoding), "buffer"))) {
            return mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) ""));
        }
        return mal_node_buffer_from_owned_secret_bytes(vm, nullptr, 0);
    }
    if (!flush && !crypto_require_unfinalized(vm, state)) return mal_value_new_undefined();
    if (state->phase == CRYPTO_DIGEST_COPIED_AFTER_FLUSH) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "error:030000BC:digital envelope routines::final error", "ERR_OSSL_EVP_FINAL_ERROR");
        return mal_value_new_undefined();
    }
    usize length = state->output_length;
    if (crypto_digest_is_xof(state->kind)) return crypto_xof_result(vm, state, encoding, flush);
    if (state->phase == CRYPTO_DIGEST_ACTIVE) {
        u8 result[64];
        crypto_digest_finish(state, result);
        mal_secure_scrub(&state->digest, sizeof(state->digest));
        if (state->hmac) mal_secure_scrub(&((CryptoHmac *) state)->outer, sizeof(MalNodeCryptoDigest));
        memcpy(state->result, result, length);
        mal_secure_scrub(result, sizeof(result));
    }
    // Flushing finishes the native computation. A direct digest consumes the JS handle too.
    if (!flush) state->phase = CRYPTO_DIGEST_FINALIZED;
    else if (state->phase == CRYPTO_DIGEST_ACTIVE) state->phase = CRYPTO_DIGEST_FLUSHED;
    MalValue value = mal_node_buffer_encode_secret_bytes(vm, (const byte *) state->result, length, encoding, false);
    if (state->hmac) mal_secure_scrub(state->result, length);
    return value;
}

static MalValue mal_node_crypto_digest(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee
) {
    (void) new_target;
    MalNodeCryptoState *state = mal_node_crypto_read_state(vm, receiver, callee);
    return state == nullptr ? mal_value_new_undefined()
        : crypto_digest_result(vm, state, argc > 0 ? args[0] : mal_value_new_undefined(), false);
}

static MalValue mal_node_crypto_new_state(
    MalVm *vm, MalValue callee, MalValue options, bool hmac, MalNodeCryptoState **state
) {
    // An abandoned digest may still contain plaintext or HMAC key material.
    MalArrayBufferObject *buffer = mal_array_buffer_object_new_sensitive(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]),
        hmac ? sizeof(CryptoHmac) : sizeof(MalNodeCryptoState));
    *state = (MalNodeCryptoState *) buffer->data;
    if (*state == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    MalValue fields[] = {mal_value_from_array_buffer_object(buffer), options};
    MalRootSpan root;
    mal_gc_root(&root, fields, countof(fields));
    MalNativeFunctionObject *factory = mal_value_to_native_function_object(callee);
    MalObject *proto = mal_value_to_object(mal_native_function_object_get_slot(factory, 1));
    MalObject *layout = mal_value_to_object(mal_native_function_object_get_slot(factory, 2));
    MalObject *object = mal_object_new_shaped(&vm->heap, proto, layout->shape, fields, countof(fields));
    mal_gc_unroot(&root);
    return mal_value_from_object(object);
}

/* Node's validateUint32 for options.outputLength; `present` is false when it is undefined. */
static bool crypto_output_length_option(
    MalVm *vm, MalValue value, const char *name, bool *present, u32 *out) {
    *present = !mal_value_is_undefined(value);
    if (!*present) return true;
    if (!mal_ops_is_number(value)) {
        if (strchr(name, '.') != nullptr) crypto_throw_property_type(vm, name, "of type number", value);
        else crypto_throw_arg_type(vm, name, "of type number", value);
        return false;
    }
    f64 number = mal_ops_number_as_f64(value);
    if (!isfinite(number) || trunc(number) != number) {
        crypto_throw_out_of_range(vm, name, "an integer", value);
        return false;
    }
    if (number < 0 || number > 4294967295.0) {
        crypto_throw_out_of_range(vm, name, ">= 0 && <= 4294967295", value);
        return false;
    }
    *out = (u32) number;
    return true;
}

static bool crypto_hash_options_length(MalVm *vm, MalValue options, bool *present, u32 *length) {
    MalValue value = mal_value_new_undefined();
    if (mal_value_is_object(options) && !mal_vm_get_static(vm, options, (const byte *) "outputLength", &value)) {
        return false;
    }
    return crypto_output_length_option(vm, value, "options.outputLength", present, length);
}

/* OpenSSL's EVP_DigestFinalXOF rule: only an XOF takes a length other than its digest size. */
static bool crypto_hash_output_length(
    MalVm *vm, MalNodeCryptoState *state, bool present, u32 length) {
    if (!present) return true;
    if (crypto_digest_is_xof(state->kind)) state->output_length = length;
    else if (length != crypto_digest_size(state->kind)) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "error:030000B2:digital envelope routines::not XOF or invalid length",
            "ERR_OSSL_EVP_NOT_XOF_OR_INVALID_LENGTH");
        return false;
    }
    return true;
}

static MalValue mal_node_crypto_copy(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee
) {
    (void) new_target;
    MalNodeCryptoState *source = mal_node_crypto_read_state(vm, receiver, callee);
    if (source == nullptr || !crypto_require_unfinalized(vm, source)) return mal_value_new_undefined();
    if (source->hmac) {
        crypto_throw(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Hash.copy requires a Hash");
        return mal_value_new_undefined();
    }
    MalValue options = argc > 0 ? args[0] : mal_value_new_undefined();
    bool has_length;
    u32 length;
    if (!crypto_hash_options_length(vm, options, &has_length, &length)) return mal_value_new_undefined();
    MalNodeCryptoState *copy;
    MalValue value = mal_node_crypto_new_state(vm, callee, options, false, &copy);
    if (copy == nullptr) return value;
    if (source->phase == CRYPTO_DIGEST_ACTIVE) {
        *copy = *source;
        // Like Node, a copy produces the default length unless it asks for another.
        copy->output_length = (u32) crypto_digest_size(source->kind);
    } else {
        copy->kind = source->kind;
        copy->phase = CRYPTO_DIGEST_COPIED_AFTER_FLUSH;
    }
    return crypto_hash_output_length(vm, copy, has_length, length) ? value : mal_value_new_undefined();
}

static MalValue mal_node_crypto_create_hash(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee
) {
    (void) receiver;
    (void) new_target;
    MalValue algorithm = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_string(algorithm)) {
        crypto_throw_arg_type(vm, "algorithm", "of type string", algorithm);
        return mal_value_new_undefined();
    }
    MalValue options = argc > 1 ? args[1] : mal_value_new_undefined();
    bool has_length;
    u32 length;
    if (!crypto_hash_options_length(vm, options, &has_length, &length)) return mal_value_new_undefined();
    MalNodeCryptoStateKind kind;
    if (!crypto_digest_lookup(mal_value_to_string(algorithm), &kind)) {
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Digest method not supported");
        return mal_value_new_undefined();
    }
    MalNodeCryptoState *state;
    MalValue value = mal_node_crypto_new_state(vm, callee, options, false, &state);
    if (state == nullptr) return value;
    crypto_digest_start(state, kind);
    return crypto_hash_output_length(vm, state, has_length, length) ? value : mal_value_new_undefined();
}

/* Secret KeyObjects keep their bytes in a sensitive ArrayBuffer behind a
 * private symbol, so only this module can read them back. */
static MAL_ISOLATE_LOCAL MalValue crypto_key_symbol;
static MAL_ISOLATE_LOCAL MalValue crypto_key_object_constructor;
static MAL_ISOLATE_LOCAL MalValue crypto_secret_key_prototype;
static MAL_ISOLATE_LOCAL MalValue crypto_crypto_key_symbol;
static MAL_ISOLATE_LOCAL MalValue crypto_crypto_key_prototype;
static MAL_ISOLATE_LOCAL MalValue crypto_cipher_symbol;
static MAL_ISOLATE_LOCAL MalValue crypto_cipheriv_prototype;
static MAL_ISOLATE_LOCAL MalValue crypto_decipheriv_prototype;
static MAL_ISOLATE_LOCAL MalValue crypto_pkey_symbol;
static MAL_ISOLATE_LOCAL MalValue crypto_pkey_handle_symbol;
static MAL_ISOLATE_LOCAL MalValue crypto_x509_symbol;
static MAL_ISOLATE_LOCAL MalValue crypto_x509_info_symbol;
static MAL_ISOLATE_LOCAL bool crypto_x509_ready;
static MAL_ISOLATE_LOCAL MalValue crypto_signer_meta_symbol;
static MAL_ISOLATE_LOCAL MalValue crypto_asymmetric_key_prototype;
static MAL_ISOLATE_LOCAL MalValue crypto_public_key_prototype;
static MAL_ISOLATE_LOCAL MalValue crypto_private_key_prototype;
static MAL_ISOLATE_LOCAL MalValue crypto_sign_prototype;
static MAL_ISOLATE_LOCAL MalValue crypto_verify_prototype;
static MAL_ISOLATE_LOCAL MalValue crypto_ecdh_prototype;
static MAL_ISOLATE_LOCAL MalValue crypto_ecdh_symbol;
static MAL_ISOLATE_LOCAL MalValue crypto_ecdh_key_symbol;
static MAL_ISOLATE_LOCAL MalValue crypto_dh_prototype;
static MAL_ISOLATE_LOCAL MalValue crypto_dh_group_prototype;
static MAL_ISOLATE_LOCAL MalValue crypto_dh_symbol;
static MAL_ISOLATE_LOCAL bool crypto_keys_ready;

/* An asymmetric KeyObject or CryptoKey keeps its decoded key in this cell behind
 * crypto_pkey_handle_symbol, next to its DER, and an ECDH object its private key behind
 * crypto_ecdh_key_symbol, so signing, verification and key agreement skip decoding the key
 * on every call; private-key decoding derives the public point, a scalar multiplication.
 * The cell owns one reference: a pool job takes its own, so the key outlives an object the
 * collector reclaims while the job still runs. */
typedef struct CryptoPkeyCell {
    MalObject object;
    MalObjectStorage object_storage;
    MalPkey *key;
} CryptoPkeyCell;

static void crypto_pkey_cell_finalize(MalHeapHeader *cell) {
    CryptoPkeyCell *handle = (CryptoPkeyCell *) cell;
    mal_pkey_free(handle->key);
    handle->key = nullptr;
}

static bool crypto_secret_key_bytes(MalValue value, const byte **data, usize *length) {
    if (!crypto_keys_ready || !mal_value_is_object(value)) return false;
    MalPropertyLookup lookup = mal_object_get_own(mal_value_to_object(value),
        (MalKey) {.kind = MAL_KEY_SYMBOL, .value = crypto_key_symbol});
    if (!lookup.present || !mal_value_is_array_buffer_object(lookup.desc.value)) return false;
    MalArrayBufferObject *buffer = mal_value_to_array_buffer_object(lookup.desc.value);
    *data = buffer->data;
    *length = buffer->byte_length;
    return true;
}

/* Node validates the key before OpenSSL resolves the digest. */
static bool crypto_hmac_digest(MalVm *vm, MalValue algorithm, MalNodeCryptoStateKind *kind) {
    MalString *name = mal_value_to_string(algorithm);
    if (!crypto_digest_lookup(name, kind)) {
        char text[64];
        crypto_copy_string(name, text, sizeof(text));
        char message[CRYPTO_MESSAGE_CAPACITY];
        snprintf(message, sizeof(message), "Invalid digest: %s", text);
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_CRYPTO_INVALID_DIGEST");
        return false;
    }
    if (crypto_digest_is_xof(*kind)) {
        // OpenSSL's HMAC_Init_ex fails without queuing an error for an XOF digest.
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "error:00000000:lib(0)::reason(0)");
        return false;
    }
    return true;
}

static bool mal_node_crypto_hmac_init(
    MalVm *vm, CryptoHmac *state, MalValue algorithm, MalValue key, MalValue options
) {
    MalNodeCryptoStateKind kind;
    MalValue encoding = mal_value_new_undefined();
    if (mal_value_is_object(options) && !mal_vm_get_static(vm, options, (const byte *) "encoding", &encoding)) return false;
    if (!mal_value_is_nil(encoding) && !mal_value_is_string(encoding)) {
        crypto_throw_property_type(vm, "options.encoding", "of type string", encoding);
        return false;
    }
    const byte *key_data;
    usize key_length;
    if (crypto_secret_key_bytes(key, &key_data, &key_length)) {
        if (!crypto_hmac_digest(vm, algorithm, &kind)) return false;
        crypto_hmac_init(state, kind, (const u8 *) key_data, key_length);
        return true;
    }
    if (mal_value_is_string(key)) {
        if (mal_value_is_string(encoding) && mal_value_to_string(encoding)->length != 0
            && !mal_string_equals_ascii(mal_value_to_string(encoding), "buffer") && !mal_node_buffer_encoding_is_known(encoding)) {
            char name[128], message[CRYPTO_MESSAGE_CAPACITY];
            crypto_copy_string(mal_value_to_string(encoding), name, sizeof(name));
            snprintf(message, sizeof(message), "Unknown encoding: %s", name);
            mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_UNKNOWN_ENCODING");
            return false;
        }
        usize length;
        byte *bytes = mal_node_buffer_decode_string(vm, key, encoding, &length);
        if (bytes == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
        // This is the HMAC key, materialized by us from a JavaScript string.
        bool known = crypto_hmac_digest(vm, algorithm, &kind);
        if (known) crypto_hmac_init(state, kind, (const u8 *) bytes, length);
        crypto_scrub_free(bytes, length);
        return known;
    }
    if (!crypto_is_byte_source(key)) {
        crypto_throw_arg_type(vm, "key",
            "of type string or an instance of ArrayBuffer, Buffer, TypedArray, DataView, KeyObject, or CryptoKey", key);
        return false;
    }
    MalBufferSourceSpan span;
    byte *owned;
    if (!crypto_byte_source_span(vm, key, "key", &span, &owned)) return false;
    // The digest lookup cannot allocate, so it may run while the key view is borrowed;
    // its error is thrown after the view is released.
    bool known = crypto_digest_lookup(mal_value_to_string(algorithm), &kind) && !crypto_digest_is_xof(kind);
    if (known) crypto_hmac_init(state, kind, (const u8 *) span.data, span.length);
    crypto_scrub_free(owned, span.length);
    return known || crypto_hmac_digest(vm, algorithm, &kind);
}

static MalValue mal_node_crypto_create_hmac(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee
) {
    (void) receiver;
    (void) new_target;
    if (argc < 1 || !mal_value_is_string(args[0])) {
        crypto_throw_arg_type(vm, "hmac", "of type string", argc > 0 ? args[0] : mal_value_new_undefined());
        return mal_value_new_undefined();
    }
    if (argc < 2) {
        crypto_throw(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "crypto.createHmac: key is required");
        return mal_value_new_undefined();
    }
    MalValue options = argc > 2 ? args[2] : mal_value_new_undefined();
    MalNodeCryptoState *state;
    MalValue value = mal_node_crypto_new_state(vm, callee, options, true, &state);
    if (state == nullptr) return value;
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    bool ok = mal_node_crypto_hmac_init(vm, (CryptoHmac *) state, args[0], args[1], options);
    mal_gc_unroot(&root);
    return ok ? value : mal_value_new_undefined();
}

/* ---------------------------------------------------------------------------
 * Randomness.
 * --------------------------------------------------------------------------- */

/* Node's validateNumber: a primitive number, never coerced. */
static bool crypto_require_number(MalVm *vm, MalValue value, const char *name, f64 *out) {
    if (!mal_ops_is_number(value)) {
        crypto_throw_arg_type(vm, name, "of type number", value);
        return false;
    }
    *out = mal_ops_number_as_f64(value);
    return true;
}

static bool crypto_require_safe_integer(
    MalVm *vm, MalValue value, const char *name, f64 *out) {
    if (!mal_ops_is_number(value)) {
        crypto_throw_arg_type(vm, name, "a safe integer", value);
        return false;
    }
    f64 number = mal_ops_number_as_f64(value);
    if (!isfinite(number) || trunc(number) != number
        || number > 9007199254740991.0 || number < -9007199254740991.0) {
        crypto_throw_arg_type(vm, name, "a safe integer", value);
        return false;
    }
    *out = number;
    return true;
}

#define CRYPTO_ENTROPY_UNAVAILABLE "Host entropy unavailable"

/* size must be a primitive number in [0, 2^31-1]; a fractional size truncates
 * (`randomBytes(1.5)` is a one-byte Buffer), it does not throw. */
static bool crypto_random_size(MalVm *vm, MalValue value, usize *out) {
    f64 size;
    if (!crypto_require_number(vm, value, "size", &size)) return false;
    if (!(size >= 0) || size > 2147483647.0) {
        crypto_throw_out_of_range(vm, "size", ">= 0 && <= 2147483647", value);
        return false;
    }
    *out = (usize) trunc(size);
    return true;
}

/* Large draws come from the calling thread's CTR_DRBG (mal_crypto_random.h), which runs at
 * AES speed where arc4random_buf, behind a lock, tops out near 4 GiB/s on macOS. Below
 * this size the host's fixed cost per call is lower than a request's rekeying. */
#define CRYPTO_RANDOM_DRBG_MIN 1024

static int crypto_random_fill(byte *out, usize length) {
    if (length >= CRYPTO_RANDOM_DRBG_MIN) return mal_crypto_random_fill((uint8_t *) out, length);
    return mal_host_entropy(out, length);
}

/* Rejection sampling over whole bytes: draw the smallest byte count that covers
 * `range`, discard the values above the largest exact multiple, retry. Never a
 * bare modulo, which would bias the low end of the range — for a range of 200,
 * 256 % 200 = 56, so modulo would hand out 0..55 twice as often as 56..199. */
/* Reports a platform failure rather than throwing, so the callback form can
 * deliver it through the callback instead of out of the call. */
static bool crypto_random_below(u64 range, u64 *out) {
    usize bytes = 1;
    u64 span = 256;
    while (span < range) {
        bytes++;
        span <<= 8;
    }
    u64 limit = span - (span % range);
    for (;;) {
        u8 draw[8] = {0};
        if (mal_host_entropy(draw, bytes) != 0) return false;
        u64 value = 0;
        for (usize i = 0; i < bytes; i++) value = (value << 8) | draw[i];
        if (value < limit) {
            *out = value % range;
            return true;
        }
    }
}

/*
 * randomInt([min, ]max[, callback]).
 *
 * Node's shape detection is `minNotSpecified = typeof max === 'undefined' ||
 * typeof max === 'function'`, which shifts the arguments down and makes the
 * second one the callback. It then validates the callback *before* the numeric
 * bounds, so `randomInt(5, 4, 5)` is a callback TypeError, not a bounds
 * RangeError. Everything below runs before a single byte of entropy is drawn.
 */
typedef struct {
    MalValue min;
    MalValue max;
    MalValue callback;
} CryptoRandomIntArguments;

static CryptoRandomIntArguments crypto_random_int_shape(
    const MalValue *args, i32 argc) {
    MalValue first = argc >= 1 ? args[0] : mal_value_new_undefined();
    MalValue second = argc >= 2 ? args[1] : mal_value_new_undefined();
    MalValue third = argc >= 3 ? args[2] : mal_value_new_undefined();
    if (mal_value_is_undefined(second) || mal_value_is_callable(second)) {
        // `min` omitted: the second argument is the callback and the third is
        // ignored outright, exactly as Node ignores it.
        return (CryptoRandomIntArguments) {
            .min = mal_ops_number_value(0), .max = first, .callback = second};
    }
    return (CryptoRandomIntArguments) {.min = first, .max = second, .callback = third};
}

static bool crypto_random_int_bounds(
    MalVm *vm, const CryptoRandomIntArguments *shape, f64 *min_out, f64 *max_out) {
    f64 min;
    f64 max;
    if (!crypto_require_safe_integer(vm, shape->min, "min", &min)
        || !crypto_require_safe_integer(vm, shape->max, "max", &max)) {
        return false;
    }
    if (max <= min) {
        char range[96];
        char minimum[48];
        crypto_number_text(vm, mal_ops_number_value(min), minimum, sizeof(minimum));
        snprintf(range, sizeof(range),
            "greater than the value of \"min\" (%s)", minimum);
        crypto_throw_out_of_range(vm, "max", range, mal_ops_number_value(max));
        return false;
    }
    if (max - min > 281474976710655.0) {
        crypto_throw_out_of_range(vm, "max - min", "<= 281474976710655",
            mal_ops_number_value(max - min));
        return false;
    }
    *min_out = min;
    *max_out = max;
    return true;
}

/* ---------------------------------------------------------------------------
 * Key derivation (pbkdf2, scrypt, hkdf), randomFill, getRandomValues, UUIDv7.
 * --------------------------------------------------------------------------- */

static void crypto_pbkdf2(MalNodeCryptoStateKind kind, const u8 *password, usize password_length,
    const u8 *salt, usize salt_length, u64 iterations, u8 *out, usize length) {
    CryptoHmac hmac;
    crypto_hmac_init(&hmac, kind, password, password_length);
    usize digest_size = crypto_digest_size(kind);
    for (usize block = 1, offset = 0; offset < length; block++, offset += digest_size) {
        u8 index[4] = {(u8) (block >> 24), (u8) (block >> 16), (u8) (block >> 8), (u8) block};
        u8 value[64];
        u8 folded[64];
        crypto_hmac(&hmac, salt, salt_length, index, sizeof(index), nullptr, 0, value);
        memcpy(folded, value, digest_size);
        for (u64 round = 1; round < iterations; round++) {
            crypto_hmac(&hmac, value, digest_size, nullptr, 0, nullptr, 0, value);
            for (usize i = 0; i < digest_size; i++) folded[i] ^= value[i];
        }
        memcpy(out + offset, folded, length - offset < digest_size ? length - offset : digest_size);
        mal_secure_scrub((byte *) value, sizeof(value));
        mal_secure_scrub((byte *) folded, sizeof(folded));
    }
    mal_secure_scrub((byte *) &hmac, sizeof(hmac));
}

static inline u32 crypto_load32_le(const u8 *p) {
    return (u32) p[0] | ((u32) p[1] << 8) | ((u32) p[2] << 16) | ((u32) p[3] << 24);
}

static inline void crypto_store32_le(u8 *p, u32 v) {
    p[0] = (u8) v; p[1] = (u8) (v >> 8); p[2] = (u8) (v >> 16); p[3] = (u8) (v >> 24);
}

static void crypto_salsa20_8(u32 b[16]) {
    u32 x[16];
    memcpy(x, b, sizeof(x));
    for (int i = 0; i < 8; i += 2) {
#define CRYPTO_R(a, n) (((a) << (n)) | ((a) >> (32 - (n))))
        x[4] ^= CRYPTO_R(x[0] + x[12], 7);  x[8] ^= CRYPTO_R(x[4] + x[0], 9);
        x[12] ^= CRYPTO_R(x[8] + x[4], 13); x[0] ^= CRYPTO_R(x[12] + x[8], 18);
        x[9] ^= CRYPTO_R(x[5] + x[1], 7);   x[13] ^= CRYPTO_R(x[9] + x[5], 9);
        x[1] ^= CRYPTO_R(x[13] + x[9], 13); x[5] ^= CRYPTO_R(x[1] + x[13], 18);
        x[14] ^= CRYPTO_R(x[10] + x[6], 7); x[2] ^= CRYPTO_R(x[14] + x[10], 9);
        x[6] ^= CRYPTO_R(x[2] + x[14], 13); x[10] ^= CRYPTO_R(x[6] + x[2], 18);
        x[3] ^= CRYPTO_R(x[15] + x[11], 7); x[7] ^= CRYPTO_R(x[3] + x[15], 9);
        x[11] ^= CRYPTO_R(x[7] + x[3], 13); x[15] ^= CRYPTO_R(x[11] + x[7], 18);
        x[1] ^= CRYPTO_R(x[0] + x[3], 7);   x[2] ^= CRYPTO_R(x[1] + x[0], 9);
        x[3] ^= CRYPTO_R(x[2] + x[1], 13);  x[0] ^= CRYPTO_R(x[3] + x[2], 18);
        x[6] ^= CRYPTO_R(x[5] + x[4], 7);   x[7] ^= CRYPTO_R(x[6] + x[5], 9);
        x[4] ^= CRYPTO_R(x[7] + x[6], 13);  x[5] ^= CRYPTO_R(x[4] + x[7], 18);
        x[11] ^= CRYPTO_R(x[10] + x[9], 7); x[8] ^= CRYPTO_R(x[11] + x[10], 9);
        x[9] ^= CRYPTO_R(x[8] + x[11], 13); x[10] ^= CRYPTO_R(x[9] + x[8], 18);
        x[12] ^= CRYPTO_R(x[15] + x[14], 7); x[13] ^= CRYPTO_R(x[12] + x[15], 9);
        x[14] ^= CRYPTO_R(x[13] + x[12], 13); x[15] ^= CRYPTO_R(x[14] + x[13], 18);
#undef CRYPTO_R
    }
    for (int i = 0; i < 16; i++) b[i] += x[i];
}

/* scrypt BlockMix over 2r 64-byte words held as u32 little-endian lanes. */
static void crypto_scrypt_block_mix(const u32 *in, u32 *out, u32 *x, u64 r) {
    memcpy(x, &in[(2 * r - 1) * 16], 64);
    for (u64 i = 0; i < 2 * r; i++) {
        for (int j = 0; j < 16; j++) x[j] ^= in[i * 16 + (u64) j];
        crypto_salsa20_8(x);
        memcpy(&out[((i & 1) * r + i / 2) * 16], x, 64);
    }
}

/* RFC 7914; `v` holds N blocks of 128r bytes and `xy` three more. */
static void crypto_scrypt_ro_mix(u8 *block, u64 r, u64 n, u32 *v, u32 *xy) {
    u64 words = 32 * r;
    u32 *x = xy;
    u32 *y = xy + words;
    u32 *t = xy + 2 * words;
    for (u64 k = 0; k < words; k++) x[k] = crypto_load32_le(block + 4 * k);
    for (u64 i = 0; i < n; i++) {
        memcpy(&v[i * words], x, words * 4);
        crypto_scrypt_block_mix(x, y, t, r);
        memcpy(x, y, words * 4);
    }
    for (u64 i = 0; i < n; i++) {
        u64 j = x[(2 * r - 1) * 16] & (n - 1);
        for (u64 k = 0; k < words; k++) x[k] ^= v[j * words + k];
        crypto_scrypt_block_mix(x, y, t, r);
        memcpy(x, y, words * 4);
    }
    for (u64 k = 0; k < words; k++) crypto_store32_le(block + 4 * k, x[k]);
}

static bool crypto_scrypt(const u8 *password, usize password_length, const u8 *salt,
    usize salt_length, u64 n, u64 r, u64 p, u8 *out, usize length) {
    usize block_bytes = (usize) (128 * r);
    u8 *b = malloc(block_bytes * p);
    u32 *v = malloc(block_bytes * n);
    u32 *xy = malloc(block_bytes * 2 + 64);
    bool ok = b != nullptr && v != nullptr && xy != nullptr;
    if (ok) {
        crypto_pbkdf2(MAL_NODE_CRYPTO_SHA256, password, password_length, salt, salt_length, 1, b, block_bytes * p);
        for (u64 i = 0; i < p; i++) crypto_scrypt_ro_mix(b + i * block_bytes, r, n, v, xy);
        crypto_pbkdf2(MAL_NODE_CRYPTO_SHA256, password, password_length, b, block_bytes * p, 1, out, length);
    }
    if (b != nullptr) crypto_scrub_free((byte *) b, block_bytes * p);
    if (v != nullptr) crypto_scrub_free((byte *) v, block_bytes * n);
    if (xy != nullptr) crypto_scrub_free((byte *) xy, block_bytes * 2 + 64);
    return ok;
}

/* RFC 5869 extract-then-expand. */
static void crypto_hkdf(MalNodeCryptoStateKind kind, const u8 *key, usize key_length,
    const u8 *salt, usize salt_length, const u8 *info, usize info_length, u8 *out, usize length) {
    CryptoHmac hmac;
    u8 zero_salt[64] = {0};
    usize digest_size = crypto_digest_size(kind);
    crypto_hmac_init(&hmac, kind, salt_length > 0 ? salt : zero_salt, salt_length > 0 ? salt_length : digest_size);
    u8 prk[64];
    crypto_hmac(&hmac, key, key_length, nullptr, 0, nullptr, 0, prk);
    crypto_hmac_init(&hmac, kind, prk, digest_size);
    u8 t[64];
    usize t_length = 0;
    for (usize offset = 0, counter = 1; offset < length; counter++, offset += digest_size) {
        u8 c = (u8) counter;
        crypto_hmac(&hmac, t, t_length, info, info_length, &c, 1, t);
        t_length = digest_size;
        memcpy(out + offset, t, length - offset < digest_size ? length - offset : digest_size);
    }
    mal_secure_scrub(prk, sizeof(prk));
    mal_secure_scrub(t, sizeof(t));
    mal_secure_scrub((byte *) &hmac, sizeof(hmac));
}

typedef enum { CRYPTO_KDF_PBKDF2, CRYPTO_KDF_SCRYPT, CRYPTO_KDF_HKDF } CryptoKdfKind;

typedef struct {
    CryptoKdfKind kind;
    MalNodeCryptoStateKind digest;
    u8 *password;
    usize password_length;
    u8 *salt;
    usize salt_length;
    u8 *info;
    usize info_length;
    u64 iterations;
    u64 n;
    u64 r;
    u64 p;
    u8 *output;
    usize length;
    bool ok;
} CryptoKdfJob;

static void crypto_kdf_job_free(void *data) {
    CryptoKdfJob *job = data;
    if (job == nullptr) return;
    crypto_scrub_free((byte *) job->password, job->password_length);
    crypto_scrub_free((byte *) job->salt, job->salt_length);
    crypto_scrub_free((byte *) job->info, job->info_length);
    crypto_scrub_free((byte *) job->output, job->length);
    free(job);
}

static void crypto_kdf_run(void *data) {
    CryptoKdfJob *job = data;
    if (job->kind == CRYPTO_KDF_PBKDF2) {
        crypto_pbkdf2(job->digest, job->password, job->password_length, job->salt, job->salt_length,
            job->iterations, job->output, job->length);
        job->ok = true;
    } else if (job->kind == CRYPTO_KDF_SCRYPT) {
        job->ok = crypto_scrypt(job->password, job->password_length, job->salt, job->salt_length,
            job->n, job->r, job->p, job->output, job->length);
    } else {
        crypto_hkdf(job->digest, job->password, job->password_length, job->salt, job->salt_length,
            job->info, job->info_length, job->output, job->length);
        job->ok = true;
    }
}

/* A private-key output encryption: a MAL_PKEY_CIPHER_* code (0 for none) and its passphrase. */
typedef struct {
    u32 cipher;
    byte *password;
    usize password_length;
} CryptoKeyCipher;

static void crypto_key_cipher_dispose(CryptoKeyCipher *cipher) {
    if (cipher->password != nullptr) crypto_scrub_free(cipher->password, cipher->password_length);
    *cipher = (CryptoKeyCipher) {0};
}

typedef struct {
    bool encoded;
    bool jwk;
    u32 format;
    u32 type;
    /* Owns the passphrase of an encrypted private-key encoding. */
    CryptoKeyCipher cipher;
} CryptoKeyEncoding;

typedef struct {
    u32 kind;
    u32 modulus_bits;
    u32 public_exponent;
    /* An rsa-pss key's restriction, set when generateKeyPair names any PSS parameter. */
    bool pss_restricted;
    u32 pss_hash;
    u32 pss_mgf1_hash;
    u32 pss_salt;
    CryptoKeyEncoding public_encoding;
    CryptoKeyEncoding private_encoding;
    i32 status;
    MalPkey *public_key;
    MalPkey *private_key;
} CryptoKeyPairJob;

static void crypto_key_pair_dispose(CryptoKeyPairJob *job) {
    mal_pkey_free(job->public_key);
    mal_pkey_free(job->private_key);
    job->public_key = job->private_key = nullptr;
    crypto_key_cipher_dispose(&job->private_encoding.cipher);
}

static void crypto_key_pair_free(void *data) {
    CryptoKeyPairJob *job = data;
    if (job == nullptr) return;
    crypto_key_pair_dispose(job);
    free(job);
}

static void crypto_key_pair_run(void *data) {
    CryptoKeyPairJob *job = data;
    job->status = mal_pkey_generate(job->kind, job->modulus_bits,
        job->public_exponent, &job->private_key);
    if (job->status == MAL_PKEY_OK && job->pss_restricted)
        job->status = mal_pkey_restrict_pss(job->private_key, job->pss_hash, job->pss_mgf1_hash, job->pss_salt);
    if (job->status == MAL_PKEY_OK)
        job->status = mal_pkey_public(job->private_key, &job->public_key);
}

static bool crypto_key_pair_result(
    MalVm *vm, CryptoKeyPairJob *job, MalValue *public_key, MalValue *private_key);

/* Pending callbacks stay rooted until their host macrotask is drained. */

typedef enum {
    CRYPTO_ASYNC_ARGON2,
    CRYPTO_ASYNC_RANDOM_BYTES,
    CRYPTO_ASYNC_RANDOM_FILL,
    CRYPTO_ASYNC_KEY_PAIR,
    /* pbkdf2/scrypt/hkdf on the blocking-work pool; the payload stays host-owned. */
    CRYPTO_ASYNC_KDF,
    /* An operation that failed before it could be handed to a worker, carrying
     * only the reason. Shares the immediate payload and drain path below. */
    CRYPTO_ASYNC_FAILURE,
} CryptoAsyncKind;

/* Payload for the entry points that need no worker: the value is produced on
 * the main thread and posted so the callback still lands as a macrotask.
 * `failed` carries a platform entropy failure, or a transient job-start
 * failure, to the callback instead of throwing it out of a call that already
 * promised to call back. */
typedef struct {
    byte *bytes;
    usize length;
    bool failed;
    /* Fixed literal only — never a parameter value, a key, or a derived tag.
     * Null falls back to the entropy message the randomness paths use. */
    const char *error;
} CryptoImmediateResult;

typedef struct MalNodeCryptoAsync {
    MalVm *vm;
    CryptoAsyncKind kind;
    MalHostHandle operation;
    MalValue callback;
    /* The randomFill target handed back to the callback. */
    MalValue value;
    MalAsyncContext *async_context;
#if MAL_REALMS
    MalRealm *realm;
#endif
    struct MalNodeCryptoAsync *next;
} MalNodeCryptoAsync;

// Pending callbacks and their root registration belong to this mutator's isolate.
static MAL_ISOLATE_LOCAL MalNodeCryptoAsync *crypto_async_states;
static MAL_ISOLATE_LOCAL bool crypto_roots_installed;

/* Runs on the drain path and as the task's destructor (a payload dropped at
 * shutdown). Bytes still owned here never reached JavaScript, so they are
 * scrubbed; once ownership has transferred to a Buffer the pointer is already
 * null and the user's bytes are left alone. */
static void crypto_immediate_destroy(void *data) {
    CryptoImmediateResult *result = data;
    if (result == nullptr) return;
    crypto_scrub_free(result->bytes, result->length);
    free(result);
}

static void crypto_scan_roots(MalVm *vm, void *data) {
    (void) data;
    if (crypto_keys_ready) {
        mal_gc_mark_value(crypto_key_symbol);
        mal_gc_mark_value(crypto_key_object_constructor);
        mal_gc_mark_value(crypto_secret_key_prototype);
        mal_gc_mark_value(crypto_crypto_key_symbol);
        mal_gc_mark_value(crypto_crypto_key_prototype);
        mal_gc_mark_value(crypto_cipher_symbol);
        mal_gc_mark_value(crypto_cipheriv_prototype);
        mal_gc_mark_value(crypto_decipheriv_prototype);
        mal_gc_mark_value(crypto_pkey_symbol);
        mal_gc_mark_value(crypto_pkey_handle_symbol);
        mal_gc_mark_value(crypto_signer_meta_symbol);
        mal_gc_mark_value(crypto_asymmetric_key_prototype);
        mal_gc_mark_value(crypto_public_key_prototype);
        mal_gc_mark_value(crypto_private_key_prototype);
        mal_gc_mark_value(crypto_sign_prototype);
        mal_gc_mark_value(crypto_verify_prototype);
        mal_gc_mark_value(crypto_ecdh_prototype);
        mal_gc_mark_value(crypto_ecdh_key_symbol);
        mal_gc_mark_value(crypto_ecdh_symbol);
        mal_gc_mark_value(crypto_dh_prototype);
        mal_gc_mark_value(crypto_dh_group_prototype);
        mal_gc_mark_value(crypto_dh_symbol);
    }
    if (crypto_x509_ready) {
        mal_gc_mark_value(crypto_x509_symbol);
        mal_gc_mark_value(crypto_x509_info_symbol);
    }
    for (MalNodeCryptoAsync *state = crypto_async_states; state != nullptr;
        state = state->next) {
        if (state->vm != vm) continue;
        mal_gc_mark_value(state->callback);
        mal_gc_mark_value(state->value);
        mal_gc_mark_value(
            mal_async_internal_value((MalHeapHeader *) state->async_context));
    }
}

static MalNodeCryptoAsync *crypto_async_new(MalVm *vm, CryptoAsyncKind kind, MalValue callback) {
    MalNodeCryptoAsync *state = calloc(1, sizeof(MalNodeCryptoAsync));
    if (state == nullptr) return nullptr;
    state->vm = vm;
    state->kind = kind;
    state->callback = callback;
    state->value = mal_value_new_undefined();
    state->async_context = mal_async_context_capture(vm);
#if MAL_REALMS
    state->realm = vm->current_realm;
#endif
    return state;
}

static void crypto_async_link(MalNodeCryptoAsync *state, MalHostHandle operation) {
    state->operation = operation;
    state->next = crypto_async_states;
    crypto_async_states = state;
}

/*
 * Post an already-computed value so the callback runs as a macrotask, after the
 * microtask checkpoint — the ordering Node produces for randomBytes/randomInt.
 *
 * Returns true when a terminal task now exists for `state`, i.e. the callback
 * is guaranteed to fire exactly once (with the value, or with an error if the
 * completion had to be cancelled). It returns false only when nothing was
 * started at all, and only then does the caller still own `state` and `result`.
 *
 * The state is linked before the terminal is published, so no terminal can ever
 * reach the queue without an owner — an unowned task would sit at the head of
 * the cooperative, head-only drain and stall every later crypto callback.
 */
static bool crypto_complete_immediately(
    MalVm *vm, MalNodeCryptoAsync *state, CryptoImmediateResult *result) {
    MalHost *host = mal_host(vm);
    MalHostHandle operation = 0;
    if (host == nullptr || !mal_host_operation_start(&host->tasks, &operation)) {
        return false;
    }
    if (!mal_host_operation_activate(&host->tasks, operation)) {
        (void) mal_host_operation_abort_start(&host->tasks, operation);
        return false;
    }
    crypto_async_link(state, operation);
    if (!mal_host_operation_complete(&host->tasks, operation, MAL_HOST_TERMINAL_OK,
            result, crypto_immediate_destroy)) {
        // Ownership did not transfer, so the payload is ours to destroy; the
        // cancellation's terminal reaches the linked state as a callback error.
        crypto_immediate_destroy(result);
        (void) mal_host_operation_cancel(&host->tasks, operation);
    }
    return true;
}

/*
 * Retarget an already-allocated async state at a terminal failure, so a call
 * that has accepted a callback reports through it exactly once instead of
 * throwing out of a call that already promised to call back.
 *
 * Returns false when nothing could be queued at all (allocation or host task
 * failure), and only then does the caller still own `state` and must fall back
 * to a synchronous throw. `reason` must be a fixed literal.
 */
static bool crypto_fail_through_callback(
    MalVm *vm, MalNodeCryptoAsync *state, const char *reason) {
    CryptoImmediateResult *result = calloc(1, sizeof(CryptoImmediateResult));
    if (result == nullptr) return false;
    result->failed = true;
    result->error = reason;
    state->kind = CRYPTO_ASYNC_FAILURE;
    if (!crypto_complete_immediately(vm, state, result)) {
        crypto_immediate_destroy(result);
        return false;
    }
    return true;
}

/* Every callback form lands as a host macrotask, so an embedding without a host
 * context (the bare test262 entry, for instance) has nowhere to deliver it. */
static bool crypto_require_host(MalVm *vm) {
    if (mal_host(vm) != nullptr) return true;
    crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
        "Asynchronous crypto requires a host event loop");
    return false;
}

static const char *crypto_argon2_status_message(i32 status) {
    // Fixed literals only: a status must never carry a parameter value, a key,
    // or a derived tag into a JavaScript error message.
    if (status == MAL_ARGON2_STATUS_POLICY) {
        return "Argon2 parameters exceed the host resource policy";
    }
    return status == MAL_ARGON2_STATUS_MEMORY
        ? "Argon2 memory allocation failed"
        : "Argon2 derivation failed";
}

static bool crypto_async_arguments(
    MalVm *vm, MalNodeCryptoAsync *state, const MalHostTask *task, void *data,
    MalValue *args) {
    args[0] = mal_value_new_null();
    args[1] = mal_value_new_undefined();
    args[2] = mal_value_new_undefined();
    if (task->kind != MAL_HOST_TASK_TERMINAL || task->result == MAL_HOST_TERMINAL_CANCELLED) {
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Crypto operation cancelled");
        return false;
    }
    if (state->kind == CRYPTO_ASYNC_ARGON2) {
        MalArgon2Result *result = data;
        i32 status = mal_argon2_result_status(result);
        if (task->result != MAL_HOST_TERMINAL_OK || status != MAL_ARGON2_STATUS_OK) {
            crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                crypto_argon2_status_message(status));
            return false;
        }
        usize length = 0;
        const byte *tag = mal_argon2_result_tag(result, &length);
        byte *owned = length == 0 ? nullptr : malloc(length);
        if (length > 0 && owned == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
        if (length > 0) memcpy(owned, tag, length);
        args[1] = mal_node_buffer_from_owned_secret_bytes(vm, owned, length);
        return vm->completion.kind != MAL_COMPLETION_THROW;
    }
    if (state->kind == CRYPTO_ASYNC_KDF) {
        CryptoKdfJob *job = mal_blocking_work_result_data(data);
        if (task->result != MAL_HOST_TERMINAL_OK || job == nullptr || !job->ok) {
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Crypto operation failed",
                "ERR_CRYPTO_OPERATION_FAILED");
            return false;
        }
        byte *output = (byte *) job->output;
        job->output = nullptr;
        if (job->kind == CRYPTO_KDF_HKDF) {
            args[1] = mal_value_from_array_buffer_object(mal_array_buffer_object_adopt(&vm->heap,
                mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]),
                output, (u32) job->length, true));
        } else {
            args[1] = mal_node_buffer_from_owned_secret_bytes(vm, output, job->length);
        }
        return vm->completion.kind != MAL_COMPLETION_THROW;
    }
    if (state->kind == CRYPTO_ASYNC_KEY_PAIR) {
        CryptoKeyPairJob *job = mal_blocking_work_result_data(data);
        if (task->result != MAL_HOST_TERMINAL_OK || job == nullptr) {
            crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Key generation failed");
            return false;
        }
        return crypto_key_pair_result(vm, job, &args[1], &args[2]);
    }
    CryptoImmediateResult *result = data;
    if (result == nullptr || result->failed) {
        const char *message = "Crypto operation failed";
        if (result != nullptr) {
            message = result->error != nullptr ? result->error : CRYPTO_ENTROPY_UNAVAILABLE;
        }
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message);
        return false;
    }
    if (state->kind == CRYPTO_ASYNC_RANDOM_FILL) {
        args[1] = state->value;
        return true;
    }
    // from_owned_bytes consumes the allocation on both paths, so clear the
    // payload's pointer before the destructor can double-free it.
    byte *bytes = result->bytes;
    usize length = result->length;
    result->bytes = nullptr;
    result->length = 0;
    args[1] = mal_node_buffer_from_owned_secret_bytes(vm, bytes, length);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

bool mal_node_crypto_drain(MalVm *vm) {
    MalHost *host = mal_host(vm);
    if (host == nullptr || mal_host_tasks_pending(&host->tasks) == 0) return false;
    MalHostTask peek;
    if (!mal_host_peek_task(&host->tasks, &peek)) return false;
    // Head-only, cooperative: another module's task must be left for its own
    // drain rather than consumed or skipped here.
    MalNodeCryptoAsync **link = &crypto_async_states;
    while (*link != nullptr
        && ((*link)->vm != vm || (*link)->operation != peek.operation)) {
        link = &(*link)->next;
    }
    MalNodeCryptoAsync *state = *link;
    if (state == nullptr) return false;
    MalHostTask task;
    if (!mal_host_next_task(&host->tasks, &task)) return false;
    // A blocking-work wrapper is borrowed until release; taking it strands its reservation.
    bool blocking = state->kind == CRYPTO_ASYNC_KDF || state->kind == CRYPTO_ASYNC_KEY_PAIR;
    void *data = blocking ? task.data : mal_host_task_take_data(&host->tasks, &task);

#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_realm_switch(vm, state->realm);
#endif
    // The result is built while `state` is still linked, so a collection during
    // the Buffer allocation still reaches the callback through crypto_scan_roots.
    MalValue args[3] = {mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan argument_root;
    mal_gc_root(&argument_root, args, countof(args));
    CryptoAsyncKind kind = state->kind;
    bool ready = crypto_async_arguments(vm, state, &task, data, args);
    if (!ready) {
        // A failed completion is delivered as the callback's first argument, not
        // rethrown: the callback must run exactly once either way.
        args[0] = vm->completion.value;
        args[1] = mal_value_new_undefined();
        args[2] = mal_value_new_undefined();
        vm->completion.kind = MAL_COMPLETION_NORMAL;
    }
    // take_data moved ownership out of the task, so the payload is released here.
    if (kind == CRYPTO_ASYNC_ARGON2) {
        mal_argon2_result_release(data);
    } else if (!blocking) {
        crypto_immediate_destroy(data);
    }
    MalValue callback = state->callback;
    MalAsyncContext *async_context = state->async_context;
    *link = state->next;
    free(state);

    MalValue roots[] = {callback, args[0], args[1], args[2],
        mal_async_internal_value((MalHeapHeader *) async_context)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalAsyncContextScope scope;
    mal_async_context_scope_enter(vm, &scope, async_context);
    i32 callback_argc = kind == CRYPTO_ASYNC_KEY_PAIR ? (ready ? 3 : 1) : 2;
    mal_vm_call_value(vm, roots[0], mal_value_new_undefined(), &roots[1], callback_argc);
    mal_async_context_scope_exit(vm, &scope);
    mal_gc_unroot(&root);
    mal_gc_unroot(&argument_root);
#if MAL_REALMS
    mal_realm_switch(vm, saved_realm);
#endif

    mal_host_task_release(&host->tasks, &task);
    return true;
}

static void crypto_settle_with_completion(MalVm *vm, MalValue promise) {
    MalValue error = vm->completion.value;
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, &error, 1);
    mal_promise_reject(vm, mal_value_to_promise_object(promise), error);
    mal_gc_unroot(&root);
}

/*
 * Bulk crypto work: WebCrypto's digests, HMAC, AES and RSA-OAEP ciphers and signatures, and the
 * callback forms of sign, verify, randomBytes, randomFill, checkPrime and generatePrime. A call
 * validates its arguments on the calling thread and copies its input there, which is WebCrypto's
 * "copy of the bytes held by" step, so later writes to the caller's buffer cannot change the
 * result. The work then runs on the blocking pool, as Node runs it on libuv's, so a large input
 * or a long prime search does not stall the event loop and concurrent calls use several cores.
 */

typedef enum : u8 {
    CRYPTO_JOB_DIGEST,
    CRYPTO_JOB_HMAC,
    CRYPTO_JOB_AES,
    CRYPTO_JOB_AES_KW,
    CRYPTO_JOB_RSA_OAEP,
    CRYPTO_JOB_SIGNATURE,
    // checkPrime tests `input` and settles a boolean; generatePrime searches for `prime`.
    CRYPTO_JOB_PRIME,
    // ECDH and X25519 deriveBits and deriveKey.
    CRYPTO_JOB_AGREE,
} CryptoJobKind;

// The settle tag: what the job's first value is.
enum { CRYPTO_JOB_PROMISE, CRYPTO_JOB_CALLBACK };

typedef struct {
    byte *data;
    usize length;
} CryptoJobBytes;

typedef struct {
    u32 bits;
    bool safe;
    bool bigint;
    byte *add;
    usize add_length;
    byte *rem;
    usize rem_length;
} CryptoPrimeRequest;

static void crypto_prime_request_free(CryptoPrimeRequest *request) {
    free(request->add);
    free(request->rem);
}

static i32 crypto_prime_generate(const CryptoPrimeRequest *request, byte **out, usize *length);
static void crypto_prime_throw_status(MalVm *vm, i32 status);
static MalValue crypto_prime_value(MalVm *vm, byte *bytes, usize length, bool bigint);
static MalValue crypto_web_secret_key(MalVm *vm, u8 tag, MalNodeCryptoStateKind hash, const byte *material,
    usize length, bool extractable, MalValue usages);

typedef struct {
    CryptoJobKind kind;
    // Settle a Node (error, value) callback instead of a promise.
    bool callback;
    bool encrypt;
    // Compare against `expected` and settle with a boolean instead of the output.
    bool verify;
    // The output is key material, so its ArrayBuffer scrubs it when collected.
    bool sensitive;
    bool has_aad;
    MalNodeCryptoStateKind hash;
    // AES: the mal_cipher kind, the counter width, and where a wrapping AES-CTR counter restarts.
    u32 cipher;
    u32 counter_bits;
    usize split;
    usize tag_length;
    // AES-CTR and AES-GCM copy their input into `output` and transform it there, so a large call
    // faults in and holds one buffer instead of two.
    bool in_place;
    usize in_place_length;
    byte *cipher_storage;
    // Asymmetric work: the key handles, which the job owns, and their MAL_PKEY_* parameters. `peer` is
    // an agreement's public key.
    MalPkey *pkey;
    MalPkey *peer;
    u32 pkey_hash;
    u32 padding;
    i32 salt;
    // ECDSA signatures use the IEEE P1363 r || s encoding.
    bool p1363;
    // A failed signature's MAL_PKEY_* status and key kind, or a failed prime search's status,
    // which a callback's error reports.
    i32 status;
    u32 key_kind;
    CryptoPrimeRequest prime;
    // An agreement's requested length, which truncates the secret to whole bits, and deriveKey's
    // secret-key tag, with `hash` as its hash.
    bool has_bits;
    u32 bits;
    bool derive_key;
    bool extractable;
    u8 derived;
    // Where randomFill writes the output in its target.
    // Owned copies, scrubbed when freed. `iv` is the IV, the AES-CTR counter or the OAEP label.
    CryptoJobBytes input;
    CryptoJobBytes key;
    CryptoJobBytes iv;
    CryptoJobBytes aad;
    CryptoJobBytes expected;
    byte *output;
    usize output_capacity;
    usize output_length;
    bool verified;
    // Fixed literals, null on success: the DOMException a promise rejects with.
    const char *error;
    const char *error_name;
} CryptoJob;

/* Inputs up to this size run on the calling thread: hashing or encrypting them costs less than
 * a pool round trip. They still settle from the event loop, so the size never changes when a
 * result arrives relative to the caller's own microtasks. */
#define CRYPTO_JOB_INLINE_LIMIT ((usize) 16 * 1024)

/* checkPrime candidates up to this many bytes run on the calling thread too: testing 64 bits takes
 * a few microseconds, and the cost grows with the cube of the width. */
#define CRYPTO_JOB_PRIME_INLINE_BYTES ((usize) 8)

// The widest agreement secret: a P-521 x-coordinate.
#define CRYPTO_JOB_AGREE_SECRET ((usize) 66)

static void crypto_job_bytes_dispose(CryptoJobBytes *bytes) {
    if (bytes->data != nullptr) crypto_scrub_free(bytes->data, bytes->length);
    *bytes = (CryptoJobBytes) {0};
}

static bool crypto_job_bytes_copy(CryptoJobBytes *bytes, const void *data, usize length) {
    bytes->data = malloc(length == 0 ? 1 : length);
    if (bytes->data == nullptr) return false;
    if (length > 0) memcpy(bytes->data, data, length);
    bytes->length = length;
    return true;
}

static void crypto_job_free(void *data) {
    CryptoJob *job = data;
    if (job == nullptr) return;
    crypto_job_bytes_dispose(&job->input);
    crypto_job_bytes_dispose(&job->key);
    crypto_job_bytes_dispose(&job->iv);
    crypto_job_bytes_dispose(&job->aad);
    crypto_job_bytes_dispose(&job->expected);
    if (job->cipher_storage != nullptr) crypto_scrub_free(job->cipher_storage, mal_cipher_state_size());
    if (job->output != nullptr) crypto_scrub_free(job->output, job->output_capacity);
    mal_pkey_free(job->pkey);
    mal_pkey_free(job->peer);
    crypto_prime_request_free(&job->prime);
    free(job);
}

/* A job over a copy of `input`, if any, with room for `output_capacity` bytes of result, or null
 * with an allocation error thrown. */
static CryptoJob *crypto_job_new(MalVm *vm, CryptoJobKind kind, const MalBufferSourceSpan *input,
    usize output_capacity) {
    CryptoJob *job = calloc(1, sizeof(*job));
    if (job != nullptr) {
        job->kind = kind;
        job->output_capacity = output_capacity;
        job->output = output_capacity == 0 ? nullptr : malloc(output_capacity);
    }
    if (job != nullptr && input != nullptr) {
        job->input.data = malloc(input->length == 0 ? 1 : input->length);
        job->input.length = input->length;
    }
    if (job == nullptr || (output_capacity > 0 && job->output == nullptr)
        || (input != nullptr && job->input.data == nullptr)) {
        crypto_job_free(job);
        mal_vm_throw_allocation_error(vm);
        return nullptr;
    }
    if (input != nullptr) mal_buffer_source_span_read(input, 0, job->input.data, input->length);
    return job;
}

static void crypto_job_fail(CryptoJob *job, const char *message, const char *name) {
    job->error = message;
    job->error_name = name;
}

static i32 crypto_job_aes_update(const CryptoJob *job, MalCipher *cipher, const u8 *input, usize length, u8 *out,
    usize capacity, usize *written) {
    return job->in_place ? mal_cipher_update_in_place(cipher, out, length, written)
                         : mal_cipher_update(cipher, input, length, out, capacity, written);
}

static void crypto_job_aes(CryptoJob *job) {
    const u8 *data = (const u8 *) (job->in_place ? job->output : job->input.data);
    usize length = job->in_place ? job->in_place_length : job->input.length;
    const u8 *key = (const u8 *) job->key.data;
    const u8 *iv = (const u8 *) job->iv.data;
    usize body = job->encrypt ? length : length - job->tag_length;
    usize storage_size = mal_cipher_state_size();
    MalCipher *cipher = (MalCipher *) job->cipher_storage;
    u8 *out = (u8 *) job->output;
    usize written = 0, tail = 0;
    i32 status = mal_cipher_init((u8 *) job->cipher_storage, storage_size, job->cipher, job->encrypt, key,
        job->key.length, iv, job->iv.length);
    if (status == MAL_CIPHER_OK && job->has_aad) {
        status = mal_cipher_set_aad(cipher, (const u8 *) job->aad.data, job->aad.length);
    }
    if (status == MAL_CIPHER_OK && job->tag_length > 0 && !job->encrypt) {
        status = mal_cipher_set_tag(cipher, data + body, job->tag_length);
    }
    if (status == MAL_CIPHER_OK) status = crypto_job_aes_update(job, cipher, data, job->split, out, body + 32, &written);
    if (status == MAL_CIPHER_OK && job->split < body) {
        // The AES-CTR counter wrapped: continue from the IV with its counter bits cleared.
        u8 wrapped[16];
        memcpy(wrapped, iv, sizeof(wrapped));
        for (u32 bit = 0; bit < job->counter_bits; bit++) wrapped[15 - bit / 8] &= (u8) ~(1u << (bit % 8));
        usize more = 0;
        status = mal_cipher_init((u8 *) job->cipher_storage, storage_size, job->cipher, job->encrypt, key,
            job->key.length, wrapped, sizeof(wrapped));
        if (status == MAL_CIPHER_OK) {
            status = crypto_job_aes_update(job, cipher, data + job->split, body - job->split, out + written,
                body + 32 - written, &more);
        }
        written += more;
    }
    if (status == MAL_CIPHER_OK) status = mal_cipher_final(cipher, out + written, 16, &tail);
    if (status == MAL_CIPHER_OK && job->tag_length > 0 && job->encrypt) {
        status = mal_cipher_get_tag(cipher, out + written + tail, job->tag_length);
        tail += job->tag_length;
    }
    if (status != MAL_CIPHER_OK) {
        crypto_job_fail(job, "The operation failed for an operation-specific reason", "OperationError");
        return;
    }
    job->output_length = written + tail;
}

static void crypto_job_signature(CryptoJob *job) {
    const u8 *data = (const u8 *) job->input.data;
    if (job->verify) {
        job->status = mal_pkey_verify(job->pkey, job->pkey_hash, job->padding, job->salt, job->p1363, data,
            job->input.length, (const u8 *) job->expected.data, job->expected.length);
        job->verified = job->status == MAL_PKEY_OK;
        if (job->status == MAL_PKEY_BAD_SIGNATURE) job->status = MAL_PKEY_OK;
    } else {
        job->status = mal_pkey_sign(job->pkey, job->pkey_hash, job->padding, job->salt, job->p1363, data,
            job->input.length, (u8 *) job->output, job->output_capacity, &job->output_length);
    }
    if (job->status != MAL_PKEY_OK) crypto_job_fail(job, "Unsupported operation", "NotSupportedError");
}

static void crypto_job_run(void *data) {
    CryptoJob *job = data;
    const u8 *input = (const u8 *) job->input.data;
    switch (job->kind) {
        case CRYPTO_JOB_DIGEST: {
            MalNodeCryptoState state;
            crypto_digest_start(&state, job->hash);
            if (job->input.length > 0) mal_node_crypto_state_update(&state, input, job->input.length);
            crypto_digest_finish(&state, (u8 *) job->output);
            job->output_length = job->output_capacity;
            break;
        }
        case CRYPTO_JOB_HMAC: {
            u8 tag[64];
            CryptoHmac hmac;
            crypto_hmac_init(&hmac, job->hash, (const u8 *) job->key.data, job->key.length);
            crypto_hmac(&hmac, input, job->input.length, nullptr, 0, nullptr, 0, tag);
            usize length = crypto_digest_size(job->hash);
            if (job->verify) {
                u8 difference = (u8) (job->expected.length != length);
                for (usize i = 0; i < length && i < job->expected.length; i++) {
                    difference |= (u8) (tag[i] ^ (u8) job->expected.data[i]);
                }
                job->verified = difference == 0;
            } else {
                memcpy(job->output, tag, length);
                job->output_length = length;
            }
            mal_secure_scrub((byte *) &hmac, sizeof(hmac));
            mal_secure_scrub((byte *) tag, sizeof(tag));
            break;
        }
        case CRYPTO_JOB_AES_KW: {
            i32 status = job->encrypt
                ? mal_aes_key_wrap((const u8 *) job->key.data, job->key.length, input, job->input.length,
                    (u8 *) job->output)
                : mal_aes_key_unwrap((const u8 *) job->key.data, job->key.length, input, job->input.length,
                    (u8 *) job->output);
            if (status != MAL_CIPHER_OK) {
                crypto_job_fail(job, "The operation failed for an operation-specific reason", "OperationError");
            }
            job->output_length = job->output_capacity;
            break;
        }
        case CRYPTO_JOB_AES: crypto_job_aes(job); break;
        case CRYPTO_JOB_RSA_OAEP:
            if (mal_pkey_rsa_crypt(job->pkey, job->encrypt ? MAL_PKEY_PUBLIC_ENCRYPT : MAL_PKEY_PRIVATE_DECRYPT,
                    MAL_PKEY_PADDING_OAEP, job->pkey_hash, (const u8 *) job->iv.data, job->iv.length, input,
                    job->input.length, (u8 *) job->output, job->output_capacity, &job->output_length) != MAL_PKEY_OK) {
                crypto_job_fail(job, "The operation failed for an operation-specific reason", "OperationError");
            }
            break;
        case CRYPTO_JOB_SIGNATURE: crypto_job_signature(job); break;
        case CRYPTO_JOB_PRIME:
            if (job->verify) {
                job->verified = mal_prime_check(input, job->input.length) != 0;
                break;
            }
            job->status = crypto_prime_generate(&job->prime, &job->output, &job->output_length);
            job->output_capacity = job->output_length;
            if (job->status != MAL_DH_OK) crypto_job_fail(job, "Prime generation failed", "OperationError");
            break;
        case CRYPTO_JOB_AGREE:
            if (mal_pkey_derive(job->pkey, job->peer, (u8 *) job->output, job->output_capacity, &job->output_length)
                != MAL_PKEY_OK) {
                crypto_job_fail(job, "The operation failed for an operation-specific reason", "OperationError");
            } else if (job->has_bits && job->bits > job->output_length * 8) {
                crypto_job_fail(job, "derived bit length is too small", "OperationError");
            } else if (job->has_bits) {
                job->output_length = (job->bits + 7) / 8;
                if (job->bits % 8 != 0) job->output[job->output_length - 1] &= (byte) (0xff << (8 - job->bits % 8));
            }
            break;
    }
    // Scrub the input copy, and the partial output of a failed job, here rather than on the
    // event loop, where the payload is freed.
    crypto_job_bytes_dispose(&job->input);
    if (job->error != nullptr && job->output != nullptr) {
        crypto_scrub_free(job->output, job->output_capacity);
        job->output = nullptr;
    }
}

/* The output as an allocation of its own length, or null with an allocation error thrown. A short
 * result, such as a signature, is copied out instead of holding the capacity reserved for it. */
static byte *crypto_job_take_output(MalVm *vm, CryptoJob *job) {
    usize length = job->output_length;
    if (length > 0 && length + 64 >= job->output_capacity) {
        byte *output = job->output;
        job->output = nullptr;
        return output;
    }
    byte *output = malloc(length == 0 ? 1 : length);
    if (output == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return nullptr;
    }
    if (length > 0) memcpy(output, job->output, length);
    return output;
}

/* `job` is null when the job was cancelled. `usages` is deriveKey's usage list. */
static void crypto_job_settle_promise(MalVm *vm, CryptoJob *job, MalValue promise, MalValue usages) {
    if (job == nullptr) {
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Crypto operation cancelled");
        crypto_settle_with_completion(vm, promise);
        return;
    }
    if (job->error != nullptr) {
        mal_dom_exception_throw(vm, (const byte *) job->error, (const byte *) job->error_name);
        crypto_settle_with_completion(vm, promise);
        return;
    }
    if (job->verify) {
        mal_promise_fulfill(vm, mal_value_to_promise_object(promise), mal_value_new_boolean(job->verified));
        return;
    }
    MalValue result;
    if (job->derive_key) {
        result = crypto_web_secret_key(vm, job->derived, job->hash, job->output, job->output_length, job->extractable,
            usages);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            crypto_settle_with_completion(vm, promise);
            return;
        }
    } else {
        byte *output = crypto_job_take_output(vm, job);
        if (output == nullptr) {
            crypto_settle_with_completion(vm, promise);
            return;
        }
        result = mal_value_from_array_buffer_object(mal_array_buffer_object_adopt(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]), output,
            (u32) job->output_length, job->sensitive));
    }
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    mal_promise_fulfill(vm, mal_value_to_promise_object(promise), result);
    mal_gc_unroot(&root);
}

static void crypto_throw_signature_status(MalVm *vm, u32 kind, i32 status);

/* `job` is null when the job was cancelled. */
static void crypto_job_settle_callback(MalVm *vm, CryptoJob *job, MalValue callback) {
    // The prime functions pass `undefined` rather than `null` for no error, as Node's do.
    bool prime = job != nullptr && job->kind == CRYPTO_JOB_PRIME;
    MalValue args[] = {prime ? mal_value_new_undefined() : mal_value_new_null(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, args, countof(args));
    if (job == nullptr) {
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Crypto operation cancelled");
    } else if (job->kind == CRYPTO_JOB_SIGNATURE && job->error != nullptr) {
        crypto_throw_signature_status(vm, job->key_kind, job->status);
    } else if (prime && job->error != nullptr) {
        crypto_prime_throw_status(vm, job->status);
    } else if (job->error != nullptr) {
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, job->error);
    } else if (job->verify) {
        args[1] = mal_value_new_boolean(job->verified);
    } else if (prime) {
        byte *output = job->output;
        job->output = nullptr;
        args[1] = crypto_prime_value(vm, output, job->output_length, job->prime.bigint);
    } else {
        byte *output = crypto_job_take_output(vm, job);
        if (output != nullptr) args[1] = mal_node_buffer_from_owned_secret_bytes(vm, output, job->output_length);
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        args[0] = vm->completion.value;
        args[1] = mal_value_new_undefined();
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    }
    mal_vm_call_value(vm, callback, mal_value_new_undefined(), args, countof(args));
    mal_gc_unroot(&root);
}

static void crypto_job_settle(MalVm *vm, void *data, bool cancelled, u32 tag, MalValue values[]) {
    CryptoJob *job = cancelled ? nullptr : data;
    if (tag == CRYPTO_JOB_CALLBACK) crypto_job_settle_callback(vm, job, values[0]);
    else crypto_job_settle_promise(vm, job, values[0], values[1]);
}

/* Runs `job` and settles `completion`, a promise or a callback, with its result. `target` is
 * deriveKey's usage list, else undefined. The job is consumed either way.
 * A callback form that could not start throws instead of calling back. */
static void crypto_job_dispatch(MalVm *vm, MalValue completion, MalValue target, CryptoJob *job) {
    MalValue values[MAL_BLOCKING_JOB_VALUES] = {completion, target, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    u32 tag = job->callback ? CRYPTO_JOB_CALLBACK : CRYPTO_JOB_PROMISE;
    if (mal_host(vm) == nullptr) {
        // An embedding without an event loop settles at once, as it has nowhere to post the result.
        crypto_job_run(job);
        crypto_job_settle(vm, job, false, tag, values);
        crypto_job_free(job);
        mal_gc_unroot(&root);
        return;
    }
    MalBlockingJob blocking = {
        .run = crypto_job_run, .destroy = crypto_job_free, .settle = crypto_job_settle, .data = job,
        .footprint = sizeof(*job) + job->input.length + job->output_capacity, .tag = tag,
        .values = {completion, target, mal_value_new_undefined()},
    };
    // Asymmetric operations and prime searches cost big-number work whatever the input size.
    usize work = job->input.length > job->output_capacity ? job->input.length : job->output_capacity;
    bool big_number = job->pkey != nullptr
        || (job->kind == CRYPTO_JOB_PRIME && (!job->verify || job->input.length > CRYPTO_JOB_PRIME_INLINE_BYTES));
    bool pooled = big_number || work > CRYPTO_JOB_INLINE_LIMIT;
    MalBlockingJobStart started = MAL_BLOCKING_JOB_BUSY;
    if (pooled) {
        MalBlockingWorkReservation reservation = {0};
        started = mal_blocking_job_start(vm, &blocking, &reservation);
        if (started != MAL_BLOCKING_JOB_STARTED) mal_blocking_work_reservation_release(&reservation);
    }
    // Small work, and work larger than the pool's budget, runs here and settles the same way.
    if (started != MAL_BLOCKING_JOB_STARTED) started = mal_blocking_job_complete(vm, &blocking);
    if (started != MAL_BLOCKING_JOB_STARTED) {
        crypto_job_free(job);
        if (started == MAL_BLOCKING_JOB_NO_MEMORY) mal_vm_throw_allocation_error(vm);
        else crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Crypto operation could not be scheduled");
        if (tag == CRYPTO_JOB_PROMISE) crypto_settle_with_completion(vm, completion);
    }
    mal_gc_unroot(&root);
}

// Small synchronous draws share one platform call, whose fixed cost (a lock in
// arc4random_buf, a syscall elsewhere) exceeds the copy; 256 bytes is getentropy's
// limit. Each isolate consumes its own batch from the end, clearing issued bytes.
// A fork must refill before returning inherited bytes.
static MAL_ISOLATE_LOCAL struct {
    byte bytes[256];
    usize available;
    pid_t pid;
} crypto_random_batch;

static int crypto_sync_random_bytes(byte *out, usize length) {
    if (length == 0 || length > sizeof(crypto_random_batch.bytes) / 2) {
        return crypto_random_fill(out, length);
    }
    pid_t pid = getpid();
    if (pid != crypto_random_batch.pid || length > crypto_random_batch.available) {
        crypto_random_batch.available = 0;
        int status = mal_host_entropy(crypto_random_batch.bytes, sizeof(crypto_random_batch.bytes));
        if (status != 0) {
            mal_secure_scrub(crypto_random_batch.bytes, sizeof(crypto_random_batch.bytes));
            return status;
        }
        crypto_random_batch.pid = pid;
        crypto_random_batch.available = sizeof(crypto_random_batch.bytes);
    }
    crypto_random_batch.available -= length;
    byte *slot = crypto_random_batch.bytes + crypto_random_batch.available;
    memcpy(out, slot, length);
    mal_secure_scrub(slot, length);
    return 0;
}

static void crypto_random_batch_free(MalVm *vm) {
    (void) vm;
    mal_secure_scrub(&crypto_random_batch, sizeof(crypto_random_batch));
}

static void mal_node_crypto_free(MalVm *vm) {
    crypto_random_batch_free(vm);
    MalNodeCryptoAsync **link = &crypto_async_states;
    while (*link != nullptr) {
        MalNodeCryptoAsync *state = *link;
        if (state->vm != vm) {
            link = &state->next;
            continue;
        }
        *link = state->next;
        free(state);
    }
}

/* ---------------------------------------------------------------------------
 * randomBytes / randomInt / randomUUID.
 * --------------------------------------------------------------------------- */

/* An absent or undefined callback selects the synchronous form; anything else
 * must be callable. */
static bool crypto_check_callback(MalVm *vm, MalValue callback) {
    if (mal_value_is_undefined(callback) || mal_value_is_callable(callback)) return true;
    crypto_throw_arg_type(vm, "callback", "of type function", callback);
    return false;
}

typedef struct {
    byte *bytes;
    usize length;
    usize offset;
    f64 number;
    bool failed;
} CryptoRandomJob;

typedef enum {
    CRYPTO_RANDOM_BYTES,
    CRYPTO_RANDOM_FILL,
    CRYPTO_RANDOM_INT,
} CryptoRandomResult;

static void crypto_random_job_destroy(void *data) {
    CryptoRandomJob *job = data;
    crypto_scrub_free(job->bytes, job->length);
    free(job);
}

static void crypto_random_job_run(void *data) {
    CryptoRandomJob *job = data;
    if (job->length > 0 && crypto_random_fill(job->bytes, job->length) != 0) {
        crypto_scrub_free(job->bytes, job->length);
        job->bytes = nullptr;
        job->failed = true;
    }
}

static void crypto_random_job_settle(MalVm *vm, void *data, bool cancelled, u32 tag, MalValue values[]) {
    CryptoRandomJob *job = data;
    MalValue args[] = {
        tag == CRYPTO_RANDOM_INT ? mal_value_new_undefined() : mal_value_new_null(),
        mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, args, countof(args));
    if (cancelled) {
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Crypto operation cancelled");
    } else if (job->failed) {
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, CRYPTO_ENTROPY_UNAVAILABLE);
    } else if (tag == CRYPTO_RANDOM_INT) {
        args[1] = mal_ops_number_value(job->number);
    } else if (tag == CRYPTO_RANDOM_BYTES) {
        byte *bytes = job->bytes;
        job->bytes = nullptr;
        args[1] = mal_node_buffer_from_owned_secret_bytes(vm, bytes, job->length);
    } else {
        MalValue target = values[1];
        MalBufferSourceSpan span;
        // The target may have been resized or detached while the job was in flight.
        if (job->length > 0 && mal_buffer_source_span(target, &span) == MAL_BUFFER_SOURCE_SPAN_OK
            && job->offset <= span.length && job->length <= span.length - job->offset) {
            mal_buffer_source_span_write(&span, job->offset, job->bytes, job->length);
        }
        args[1] = target;
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        args[0] = vm->completion.value;
        args[1] = mal_value_new_undefined();
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    }
    mal_vm_call_value(vm, values[0], mal_value_new_undefined(), args, countof(args));
    mal_gc_unroot(&root);
}

static void crypto_random_job_dispatch(MalVm *vm, MalValue callback, MalValue target,
    CryptoRandomResult result, CryptoRandomJob input) {
    CryptoRandomJob *job = malloc(sizeof(*job));
    if (job == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return;
    }
    *job = input;
    if (job->length > 0) {
        job->bytes = malloc(job->length);
        if (job->bytes == nullptr) {
            free(job);
            mal_vm_throw_allocation_error(vm);
            return;
        }
    }
    MalBlockingJob blocking = {
        .run = crypto_random_job_run, .destroy = crypto_random_job_destroy,
        .settle = crypto_random_job_settle, .data = job, .tag = (u32) result,
        .footprint = sizeof(*job) + job->length,
        .values = {callback, target, mal_value_new_undefined()},
    };
    MalRootSpan root;
    mal_gc_root(&root, blocking.values, countof(blocking.values));
    MalBlockingJobStart started = MAL_BLOCKING_JOB_BUSY;
    if (job->length > CRYPTO_JOB_INLINE_LIMIT) {
        MalBlockingWorkReservation reservation = {0};
        started = mal_blocking_job_start(vm, &blocking, &reservation);
        if (started != MAL_BLOCKING_JOB_STARTED) mal_blocking_work_reservation_release(&reservation);
    }
    if (started != MAL_BLOCKING_JOB_STARTED) started = mal_blocking_job_complete(vm, &blocking);
    if (started != MAL_BLOCKING_JOB_STARTED) {
        crypto_random_job_destroy(job);
        if (started == MAL_BLOCKING_JOB_NO_MEMORY) mal_vm_throw_allocation_error(vm);
        else crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Crypto operation could not be scheduled");
    }
    mal_gc_unroot(&root);
}

static MalValue mal_node_crypto_random_bytes(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    usize length;
    // Node validates `size` before `callback` here (the reverse of randomInt).
    if (!crypto_random_size(vm, argc >= 1 ? args[0] : mal_value_new_undefined(), &length)) {
        return mal_value_new_undefined();
    }
    MalValue callback = argc >= 2 ? args[1] : mal_value_new_undefined();
    // Argument errors throw synchronously even in the callback form.
    if (!crypto_check_callback(vm, callback)) return mal_value_new_undefined();
    if (!mal_value_is_undefined(callback)) {
        // A platform failure reaches the callback rather than escaping as a synchronous throw.
        if (!crypto_require_host(vm)) return mal_value_new_undefined();
        crypto_random_job_dispatch(vm, callback, mal_value_new_undefined(), CRYPTO_RANDOM_BYTES,
            (CryptoRandomJob) {.length = length});
        return mal_value_new_undefined();
    }
    byte *bytes = length == 0 ? nullptr : malloc(length);
    if (length > 0 && bytes == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    if (crypto_sync_random_bytes(bytes, length) != 0) {
        crypto_scrub_free(bytes, length);
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, CRYPTO_ENTROPY_UNAVAILABLE);
        return mal_value_new_undefined();
    }
    return mal_node_buffer_from_owned_secret_bytes(vm, bytes, length);
}

static MalValue mal_node_crypto_random_int(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    CryptoRandomIntArguments shape = crypto_random_int_shape(args, argc);
    // Callback first, then the bounds: Node's order, and it means an invalid
    // call is refused before any entropy is drawn.
    if (!crypto_check_callback(vm, shape.callback)) return mal_value_new_undefined();
    f64 min = 0;
    f64 max = 0;
    if (!crypto_random_int_bounds(vm, &shape, &min, &max)) {
        return mal_value_new_undefined();
    }
    bool async = !mal_value_is_undefined(shape.callback);
    if (async && !crypto_require_host(vm)) return mal_value_new_undefined();
    u64 drawn = 0;
    bool ok = crypto_random_below((u64) (max - min), &drawn);
    f64 value = min + (f64) drawn;
    if (!async) {
        if (!ok) {
            crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, CRYPTO_ENTROPY_UNAVAILABLE);
            return mal_value_new_undefined();
        }
        return mal_ops_number_value(value);
    }
    crypto_random_job_dispatch(vm, shape.callback, mal_value_new_undefined(), CRYPTO_RANDOM_INT,
        (CryptoRandomJob) {.number = value, .failed = !ok});
    return mal_value_new_undefined();
}

/* RFC 4122 version 4 UUID using the engine-neutral host entropy boundary. */
static MalValue mal_node_crypto_random_uuid(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;

    bool fresh = false;
    MalValue options = argc >= 1 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_undefined(options)) {
        if (!mal_value_is_object(options)) {
            crypto_throw_arg_type(vm, "options", "of type object", options);
            return mal_value_new_undefined();
        }
        MalValue disable;
        MalKey key = mal_key_from_value(mal_value_from_string(
            mal_intrinsic_ascii(vm, (const byte *) "disableEntropyCache")));
        if (!mal_vm_get_property(vm, options, key, &disable)) {
            return mal_value_new_undefined();
        }
        if (!mal_value_is_undefined(disable)) {
            if (!mal_value_is_boolean(disable)) {
                crypto_throw_property_type(vm, "options.disableEntropyCache",
                    "of type boolean", disable);
                return mal_value_new_undefined();
            }
            fresh = mal_value_is_truthy(disable);
        }
    }

    u8 bytes[16];
    if (mal_host_entropy_uuid(bytes, fresh) != 0) {
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, CRYPTO_ENTROPY_UNAVAILABLE);
        return mal_value_new_undefined();
    }

    char uuid[36];
    usize out = 0;
    for (usize i = 0; i < countof(bytes); i++) {
        if (i == 4 || i == 6 || i == 8 || i == 10) {
            uuid[out++] = '-';
        }
        mal_hex_encode_byte_lower((byte) bytes[i], uuid + out);
        out += 2;
    }
    return mal_value_from_string(mal_string_new_ascii(&vm->heap, (const byte *) uuid, out));
}

/* ---------------------------------------------------------------------------
 * pbkdf2Sync, timingSafeEqual, hash.
 * --------------------------------------------------------------------------- */

static bool mal_node_crypto_integer(
    MalVm *vm, MalValue value, f64 minimum, f64 maximum, const char *message,
    usize *result) {
    f64 number;
    if (!mal_vm_to_number(vm, value, &number)) return false;
    if (!isfinite(number) || trunc(number) != number
        || number < minimum || number > maximum) {
        crypto_throw(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, message);
        return false;
    }
    *result = (usize) number;
    return true;
}

static bool mal_node_crypto_input_bytes(
    MalVm *vm, MalValue value, const char *message,
    MalBufferSourceSpan *span, byte **owned) {
    *owned = nullptr;
    if (mal_value_is_string(value)) {
        usize length;
        *owned = mal_string_to_utf8(mal_value_to_string(value), &length);
        if (*owned == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
        *span = (MalBufferSourceSpan) {.data = *owned, .length = length};
        return true;
    }
    if (!mal_value_is_typed_array_object(value) && !mal_value_is_data_view_object(value)) {
        crypto_throw(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message);
        return false;
    }
    return mal_node_crypto_byte_span(vm, value, span, owned);
}

static bool crypto_digest_arg(MalVm *vm, MalValue value, MalNodeCryptoStateKind *kind);

static MalValue mal_node_crypto_pbkdf2_sync(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    MalNodeCryptoStateKind digest;
    if (!crypto_digest_arg(vm, argc > 4 ? args[4] : mal_value_new_undefined(), &digest)) {
        return mal_value_new_undefined();
    }
    usize iterations;
    usize key_length;
    if (!mal_node_crypto_integer(vm, args[2], 1, UINT32_MAX,
            "crypto.pbkdf2Sync: iterations are out of range", &iterations)
        || !mal_node_crypto_integer(vm, args[3], 0, INT32_MAX,
            "crypto.pbkdf2Sync: key length is out of range", &key_length)) {
        return mal_value_new_undefined();
    }
    MalBufferSourceSpan password;
    MalBufferSourceSpan salt;
    byte *owned_password;
    byte *owned_salt;
    if (!mal_node_crypto_input_bytes(vm, args[0],
            "crypto.pbkdf2Sync: password must be a string or ArrayBufferView",
            &password, &owned_password)) {
        return mal_value_new_undefined();
    }
    if (!mal_node_crypto_input_bytes(vm, args[1],
            "crypto.pbkdf2Sync: salt must be a string or ArrayBufferView",
            &salt, &owned_salt)) {
        crypto_scrub_free(owned_password, password.length);
        return mal_value_new_undefined();
    }
    byte *output = key_length == 0 ? nullptr : malloc(key_length);
    if (key_length > 0 && output == nullptr) {
        crypto_scrub_free(owned_password, password.length);
        crypto_scrub_free(owned_salt, salt.length);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    crypto_pbkdf2(digest, (const u8 *) password.data, password.length, (const u8 *) salt.data,
        salt.length, iterations, (u8 *) output, key_length);
    // The password is materialized by us when it arrives as a string; a borrowed
    // ArrayBufferView is the caller's and is left alone (`owned_*` is null).
    crypto_scrub_free(owned_password, password.length);
    crypto_scrub_free(owned_salt, salt.length);
    return mal_node_buffer_from_owned_secret_bytes(vm, output, key_length);
}

static MalValue mal_node_crypto_timing_safe_equal(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee
) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    MalBufferSourceSpan left;
    MalBufferSourceSpan right;
    byte *owned_left;
    byte *owned_right;
    if (!crypto_byte_source_span(
            vm, argc >= 1 ? args[0] : mal_value_new_undefined(), "buf1", &left, &owned_left)) {
        return mal_value_new_undefined();
    }
    if (!crypto_byte_source_span(
            vm, argc >= 2 ? args[1] : mal_value_new_undefined(), "buf2", &right, &owned_right)) {
        crypto_scrub_free(owned_left, left.length);
        return mal_value_new_undefined();
    }
    if (left.length != right.length) {
        crypto_scrub_free(owned_left, left.length);
        crypto_scrub_free(owned_right, right.length);
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Input buffers must have the same byte length", "ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH");
        return mal_value_new_undefined();
    }
    const volatile u8 *left_bytes = (const volatile u8 *) left.data;
    const volatile u8 *right_bytes = (const volatile u8 *) right.data;
    volatile u8 difference = 0;
    for (usize i = 0; i < left.length; i++) {
        difference |= left_bytes[i] ^ right_bytes[i];
    }
    crypto_scrub_free(owned_left, left.length);
    crypto_scrub_free(owned_right, right.length);
    return mal_value_new_boolean(difference == 0);
}

static void crypto_throw_invalid_value(MalVm *vm, const char *reason, MalValue value);

/* Node's crypto.hash: validates in its order, then resolves the digest natively. */
static MalValue mal_node_crypto_hash(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;

    MalValue algorithm = argc >= 1 ? args[0] : mal_value_new_undefined();
    MalValue data = argc >= 2 ? args[1] : mal_value_new_undefined();
    MalValue options = argc >= 3 ? args[2] : mal_value_new_undefined();

    if (!mal_value_is_string(algorithm)) {
        crypto_throw_arg_type(vm, "algorithm", "of type string", algorithm);
        return mal_value_new_undefined();
    }
    bool data_is_view = mal_value_is_typed_array_object(data) || mal_value_is_data_view_object(data);
    if (!mal_value_is_string(data) && !data_is_view) {
        crypto_throw_arg_type(vm, "input", "of type string or an instance of Buffer, TypedArray, or DataView", data);
        return mal_value_new_undefined();
    }
    MalValue encoding = mal_value_new_undefined();
    MalValue length_value = mal_value_new_undefined();
    if (mal_value_is_string(options)) {
        encoding = options;
    } else if (!mal_value_is_undefined(options)) {
        if (!mal_value_is_object(options)) {
            crypto_throw_arg_type(vm, "options", "of type object", options);
            return mal_value_new_undefined();
        }
        if (!mal_vm_get_static(vm, options, (const byte *) "outputLength", &length_value)
            || !mal_vm_get_static(vm, options, (const byte *) "outputEncoding", &encoding)) {
            return mal_value_new_undefined();
        }
    }
    bool hex = mal_value_is_nil(encoding)
        || (mal_value_is_string(encoding) && mal_string_equals_ascii(mal_value_to_string(encoding), "hex"));
    bool buffer = false;
    if (!hex) {
        if (!mal_value_is_string(encoding)) {
            crypto_throw_arg_type(vm, "outputEncoding", "of type string", encoding);
            return mal_value_new_undefined();
        }
        buffer = mal_string_equals_ascii_ci(mal_value_to_string(encoding), "buffer");
        if (!buffer && !mal_node_buffer_encoding_is_known(encoding)) {
            crypto_throw_invalid_value(vm, "The argument 'outputEncoding' is invalid.", encoding);
            return mal_value_new_undefined();
        }
    }
    bool has_length;
    u32 requested;
    if (!crypto_output_length_option(vm, length_value, "outputLength", &has_length, &requested)) {
        return mal_value_new_undefined();
    }

    MalString *name = mal_value_to_string(algorithm);
    MalNodeCryptoStateKind kind;
    if (!crypto_digest_lookup(name, &kind)) {
        char text[64], message[CRYPTO_MESSAGE_CAPACITY];
        crypto_copy_string(name, text, sizeof(text));
        snprintf(message, sizeof(message), "Digest method %s is not supported", text);
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message);
        return mal_value_new_undefined();
    }
    MalNodeCryptoState state;
    crypto_digest_start(&state, kind);
    if (has_length && crypto_digest_is_xof(kind)) state.output_length = requested;
    else if (has_length && requested != state.output_length) {
        char text[64], message[CRYPTO_MESSAGE_CAPACITY];
        crypto_copy_string(name, text, sizeof(text));
        snprintf(message, sizeof(message), "Output length %u is invalid for %s, which does not support XOF",
            requested, text);
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message);
        return mal_value_new_undefined();
    }
    usize digest_length = state.output_length;

    // No VM allocation occurs while an input view is borrowed.
    if (data_is_view) {
        MalBufferSourceSpan span;
        byte *owned;
        if (!mal_node_crypto_byte_span(vm, data, &span, &owned)) {
            return mal_value_new_undefined();
        }
        if (span.length > 0) {
            mal_node_crypto_state_update(&state, (const u8 *) span.data, span.length);
        }
        crypto_scrub_free(owned, span.length);
    } else {
        MalString *data_str = mal_value_to_string(data);
        usize byte_len;
        byte *bytes = mal_string_to_utf8(data_str, &byte_len);
        if (bytes == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return mal_value_new_undefined();
        }
        mal_node_crypto_state_update(&state, (const u8 *) bytes, byte_len);
        crypto_scrub_free(bytes, byte_len);
    }

    // Only an XOF outgrows the stack buffers.
    u8 inline_digest[64];
    char inline_hex[128];
    bool large = digest_length > sizeof(inline_digest);
    u8 *digest = large ? malloc(digest_length) : inline_digest;
    char *text = hex && large ? malloc(digest_length * 2) : inline_hex;
    if (digest == nullptr || text == nullptr) {
        if (large) free(digest);
        if (large && hex) free(text);
        mal_secure_scrub((byte *) &state, sizeof(state));
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    crypto_digest_finish_plain(&state, digest);
    mal_secure_scrub((byte *) &state, sizeof(state));

    MalValue result;
    if (hex) {
        mal_hex_encode_lower((const byte *) digest, digest_length, text);
        result = mal_value_from_string(mal_string_new_ascii(&vm->heap, (const byte *) text, digest_length * 2));
        mal_secure_scrub((byte *) text, digest_length * 2);
    } else if (buffer) {
        result = mal_node_buffer_encode_secret_bytes(
            vm, (const byte *) digest, digest_length, mal_value_new_undefined(), false);
    } else {
        result = mal_node_buffer_encode_bytes(vm, (const byte *) digest, digest_length, encoding, true);
    }
    mal_secure_scrub(digest, digest_length);
    if (large) free(digest);
    if (large && hex) free(text);
    return result;
}

/* ---------------------------------------------------------------------------
 * Argon2.
 * --------------------------------------------------------------------------- */

typedef struct {
    u32 variant;
    u32 parallelism;
    u32 passes;
    u32 memory_kib;
    u32 tag_length;
    MalBufferSourceSpan message;
    MalBufferSourceSpan nonce;
    MalBufferSourceSpan secret;
    MalBufferSourceSpan associated_data;
    byte *owned_message;
    byte *owned_nonce;
    byte *owned_secret;
    byte *owned_associated_data;
} CryptoArgon2Args;

/* The owned buffers are this layer's own UTF-8 materializations of a passcode,
 * pepper, or nonce, so they are scrubbed rather than merely freed. A span whose
 * `owned` pointer is null borrows the caller's byte source and is left alone —
 * those bytes are still the user's. */
static void crypto_argon2_args_free(CryptoArgon2Args *parsed) {
    if (parsed->owned_message != nullptr) {
        crypto_scrub_free(parsed->owned_message, parsed->message.length);
    }
    if (parsed->owned_nonce != nullptr) {
        crypto_scrub_free(parsed->owned_nonce, parsed->nonce.length);
    }
    if (parsed->owned_secret != nullptr) {
        crypto_scrub_free(parsed->owned_secret, parsed->secret.length);
    }
    if (parsed->owned_associated_data != nullptr) {
        crypto_scrub_free(
            parsed->owned_associated_data, parsed->associated_data.length);
    }
    memset(parsed, 0, sizeof(*parsed));
}

static bool crypto_argon2_variant(MalVm *vm, MalValue algorithm, u32 *out) {
    if (!mal_value_is_string(algorithm)) {
        crypto_throw_arg_type(vm, "algorithm", "of type string", algorithm);
        return false;
    }
    MalString *name = mal_value_to_string(algorithm);
    if (mal_node_crypto_str_is(name, "argon2d", 7)) {
        *out = MAL_ARGON2_VARIANT_D;
        return true;
    }
    if (mal_node_crypto_str_is(name, "argon2i", 7)) {
        *out = MAL_ARGON2_VARIANT_I;
        return true;
    }
    if (mal_node_crypto_str_is(name, "argon2id", 8)) {
        *out = MAL_ARGON2_VARIANT_ID;
        return true;
    }
    char received[64];
    crypto_copy_string(name, received, sizeof(received));
    char message[CRYPTO_MESSAGE_CAPACITY];
    snprintf(message, sizeof(message),
        "The argument 'algorithm' must be one of: 'argon2d', 'argon2i', "
        "'argon2id'. Received '%s'", received);
    crypto_throw(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message);
    return false;
}

/* Materialize one byte input. Strings are measured and hashed as UTF-8; every
 * byte-source form (ArrayBuffer, Buffer, TypedArray, DataView) is accepted. */
static bool crypto_argon2_bytes(
    MalVm *vm, MalValue value, const char *name, MalBufferSourceSpan *span, byte **owned) {
    if (mal_value_is_string(value)) {
        usize length = 0;
        *owned = mal_string_to_utf8(mal_value_to_string(value), &length);
        if (*owned == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
        *span = (MalBufferSourceSpan) {.data = *owned, .length = length};
        return true;
    }
    if (!crypto_is_byte_source(value)
        || mal_buffer_source_span(value, span) != MAL_BUFFER_SOURCE_SPAN_OK) {
        crypto_throw_property_type(vm, name, CRYPTO_BYTE_SOURCE_TEXT, value);
        return false;
    }
    return crypto_private_span(vm, span, owned);
}

/* Preserve Node's distinct primitive-number, integer and range errors. */
static bool crypto_parameter_number(
    MalVm *vm, MalValue value, const char *name, f64 minimum, f64 maximum, u32 *out) {
    if (!mal_ops_is_number(value)) {
        crypto_throw_property_type(vm, name, "of type number", value);
        return false;
    }
    f64 number = mal_ops_number_as_f64(value);
    if (!isfinite(number) || trunc(number) != number) {
        crypto_throw_out_of_range(vm, name, "an integer", value);
        return false;
    }
    if (number < minimum || number > maximum) {
        char range[96];
        snprintf(range, sizeof(range), ">= %.0f && <= %.0f", minimum, maximum);
        crypto_throw_out_of_range(vm, name, range, value);
        return false;
    }
    *out = (u32) number;
    return true;
}

/* Reads every property once, in Node's measured order, before validating any of
 * them, so a getter cannot observe a different sequence. */
static bool crypto_argon2_parse(
    MalVm *vm, MalValue algorithm, MalValue parameters, CryptoArgon2Args *parsed) {
    memset(parsed, 0, sizeof(*parsed));
    if (!crypto_argon2_variant(vm, algorithm, &parsed->variant)) return false;
    if (!mal_value_is_object(parameters)) {
        crypto_throw_arg_type(vm, "parameters", "of type object", parameters);
        return false;
    }

    static const char *names[] = {
        "parallelism", "tagLength", "memory", "passes",
        "message", "nonce", "secret", "associatedData",
    };
    MalValue values[countof(names)];
    for (usize i = 0; i < countof(names); i++) values[i] = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    for (usize i = 0; i < countof(names); i++) {
        MalKey key = mal_key_from_value(
            mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) names[i])));
        if (!mal_vm_get_property(vm, parameters, key, &values[i])) {
            mal_gc_unroot(&root);
            return false;
        }
    }

    bool ok = false;
    do {
        if (!mal_value_is_string(values[4]) && !crypto_is_byte_source(values[4])) {
            crypto_throw_property_type(
                vm, "parameters.message", CRYPTO_BYTE_SOURCE_TEXT, values[4]);
            break;
        }
        if (!mal_value_is_string(values[5]) && !crypto_is_byte_source(values[5])) {
            crypto_throw_property_type(
                vm, "parameters.nonce", CRYPTO_BYTE_SOURCE_TEXT, values[5]);
            break;
        }
        if (!crypto_argon2_bytes(
                vm, values[5], "parameters.nonce", &parsed->nonce, &parsed->owned_nonce)) {
            break;
        }
        if (parsed->nonce.length < 8 || parsed->nonce.length > 4294967295u) {
            crypto_throw_out_of_range(vm, "parameters.nonce.byteLength",
                ">= 8 && <= 4294967295", mal_ops_number_value((f64) parsed->nonce.length));
            break;
        }
        if (!crypto_parameter_number(vm, values[0], "parameters.parallelism",
                1, 16777215, &parsed->parallelism)
            || !crypto_parameter_number(vm, values[1], "parameters.tagLength",
                4, 4294967295.0, &parsed->tag_length)) {
            break;
        }
        // The lower memory bound is max(8, 8 * parallelism), and Node embeds the
        // computed value in the message.
        f64 memory_floor = parsed->parallelism > 1 ? 8.0 * parsed->parallelism : 8.0;
        if (!crypto_parameter_number(vm, values[2], "parameters.memory",
                memory_floor, 4294967295.0, &parsed->memory_kib)
            || !crypto_parameter_number(vm, values[3], "parameters.passes",
                1, 4294967295.0, &parsed->passes)) {
            break;
        }
        // Node 24.14.1 raises ERR_INTERNAL_ASSERTION here for a wrongly typed
        // optional input; a proper TypeError is a deliberate divergence.
        if (!mal_value_is_undefined(values[6])
            && !crypto_argon2_bytes(vm, values[6], "parameters.secret",
                &parsed->secret, &parsed->owned_secret)) {
            break;
        }
        if (!mal_value_is_undefined(values[7])
            && !crypto_argon2_bytes(vm, values[7], "parameters.associatedData",
                &parsed->associated_data, &parsed->owned_associated_data)) {
            break;
        }
        if (!crypto_argon2_bytes(vm, values[4], "parameters.message",
                &parsed->message, &parsed->owned_message)) {
            break;
        }
        ok = true;
    } while (false);
    mal_gc_unroot(&root);
    if (!ok) crypto_argon2_args_free(parsed);
    return ok;
}

static MalArgon2Params crypto_argon2_params(const CryptoArgon2Args *parsed) {
    return (MalArgon2Params) {
        .variant = parsed->variant,
        .parallelism = parsed->parallelism,
        .passes = parsed->passes,
        .memory_kib = parsed->memory_kib,
        .tag_length = parsed->tag_length,
        .message = parsed->message.data,
        .message_len = parsed->message.length,
        .nonce = parsed->nonce.data,
        .nonce_len = parsed->nonce.length,
        .secret = parsed->secret.data,
        .secret_len = parsed->secret.length,
        .associated_data = parsed->associated_data.data,
        .associated_data_len = parsed->associated_data.length,
    };
}

static MalValue mal_node_crypto_argon2_sync(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    CryptoArgon2Args parsed;
    if (!crypto_argon2_parse(vm, argc >= 1 ? args[0] : mal_value_new_undefined(),
            argc >= 2 ? args[1] : mal_value_new_undefined(), &parsed)) {
        return mal_value_new_undefined();
    }
    MalArgon2Params params = crypto_argon2_params(&parsed);
    MalHost *host = mal_host(vm);
    MalArgon2 *argon2 = host == nullptr ? nullptr : &host->argon2;
    // The host resource policy is checked before the tag buffer exists, so a
    // `tagLength` Node accepts but this host refuses costs no allocation.
    i32 status = mal_argon2_check_policy(argon2, &params);
    if (status != MAL_ARGON2_STATUS_OK) {
        crypto_argon2_args_free(&parsed);
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            crypto_argon2_status_message(status));
        return mal_value_new_undefined();
    }
    byte *tag = malloc(parsed.tag_length);
    if (tag == nullptr) {
        crypto_argon2_args_free(&parsed);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    status = mal_argon2_derive_sync(argon2, &params, tag, parsed.tag_length);
    usize tag_length = parsed.tag_length;
    crypto_argon2_args_free(&parsed);
    if (status != MAL_ARGON2_STATUS_OK) {
        // A failed derivation can still have written partial key-derived state.
        crypto_scrub_free(tag, tag_length);
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            crypto_argon2_status_message(status));
        return mal_value_new_undefined();
    }
    return mal_node_buffer_from_owned_secret_bytes(vm, tag, tag_length);
}

static MalValue mal_node_crypto_argon2(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target,
    MalValue callee) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    MalValue algorithm = argc >= 1 ? args[0] : mal_value_new_undefined();
    MalValue parameters = argc >= 2 ? args[1] : mal_value_new_undefined();
    MalValue callback = argc >= 3 ? args[2] : mal_value_new_undefined();
    // algorithm, then parameters, then the callback — all synchronous throws,
    // never delivered to the callback.
    u32 variant;
    if (!crypto_argon2_variant(vm, algorithm, &variant)) return mal_value_new_undefined();
    if (!mal_value_is_object(parameters)) {
        crypto_throw_arg_type(vm, "parameters", "of type object", parameters);
        return mal_value_new_undefined();
    }
    if (!mal_value_is_callable(callback)) {
        crypto_throw_arg_type(vm, "callback", "of type function", callback);
        return mal_value_new_undefined();
    }
    if (!crypto_require_host(vm)) return mal_value_new_undefined();
    CryptoArgon2Args parsed;
    if (!crypto_argon2_parse(vm, algorithm, parameters, &parsed)) {
        return mal_value_new_undefined();
    }

    // Ownership order matters here. The state is allocated *before* the job is
    // started, because a state allocation that failed afterwards would leave a
    // queued operation whose terminal task has no entry in crypto_async_states
    // — and the drain is head-only, so that task would sit at the head forever
    // and stall every later crypto callback. crypto_async_new only callocs and
    // reads vm->async_context / vm->current_realm, so it cannot allocate on the
    // JS heap and cannot invalidate the raw spans `parsed` still holds.
    MalNodeCryptoAsync *state = crypto_async_new(vm, CRYPTO_ASYNC_ARGON2, callback);
    if (state == nullptr) {
        crypto_argon2_args_free(&parsed);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    MalArgon2Params params = crypto_argon2_params(&parsed);
    MalArgon2StartResult started = mal_argon2_start(mal_host(vm), &params, &state->operation);
    crypto_argon2_args_free(&parsed);
    if (started != MAL_ARGON2_START_OK) {
        // No argon2 operation exists on any failure path, so nothing is linked
        // yet and the state is still this function's to place or drop.
        const char *reason = "Argon2 job could not be started";
        if (started == MAL_ARGON2_START_SATURATED) reason = "Argon2 queue is full";
        if (started == MAL_ARGON2_START_SHUTDOWN) reason = "Argon2 is shutting down";
        if (started == MAL_ARGON2_START_SYSTEM_ERROR) reason = "Argon2 worker unavailable";
        if (started == MAL_ARGON2_START_POLICY) {
            reason = crypto_argon2_status_message(MAL_ARGON2_STATUS_POLICY);
        }
        // A full queue and an unavailable worker are transient host conditions,
        // not bad arguments and not a refused policy: the caller has already
        // handed over a callback and cannot also be expected to wrap the call in
        // a try/catch, so they are reported through the callback. Argument and
        // policy errors above stay synchronous, as they were before the call
        // ever reached the pool. The synchronous throw remains the last resort
        // for when even a terminal task cannot be queued.
        if ((started == MAL_ARGON2_START_SATURATED
                || started == MAL_ARGON2_START_SYSTEM_ERROR)
            && crypto_fail_through_callback(vm, state, reason)) {
            return mal_value_new_undefined();
        }
        free(state);
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, reason);
        return mal_value_new_undefined();
    }
    crypto_async_link(state, state->operation);
    return mal_value_new_undefined();
}

/* ---------------------------------------------------------------------------
 * Installation.
 * --------------------------------------------------------------------------- */

static MalNativeFunctionObject *mal_node_crypto_function_with_slots(
    MalVm *vm, const char *name, i32 length, MalNativeFunctionCallback callback,
    const MalValue *slots, i32 slot_count
) {
    return mal_native_function_object_new_with_slots_arity(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) name), length, callback, slots, slot_count);
}

/* Copies one string or buffer-source input; the worker must not touch GC memory. */
static bool crypto_kdf_copy(MalVm *vm, MalValue value, const char *name, u8 **result, usize *length) {
    byte **out = (byte **) result;
    MalBufferSourceSpan span;
    byte *owned = nullptr;
    const byte *key_data;
    if (crypto_secret_key_bytes(value, &key_data, length)) {
        *out = malloc(*length > 0 ? *length : 1);
        if (*out == nullptr) { mal_vm_throw_allocation_error(vm); return false; }
        if (*length > 0) memcpy(*out, key_data, *length);
        return true;
    }
    if (mal_value_is_string(value)) {
        *out = mal_string_to_utf8(mal_value_to_string(value), length);
        if (*out == nullptr) { mal_vm_throw_allocation_error(vm); return false; }
        return true;
    }
    if (!crypto_is_byte_source(value)) {
        crypto_throw_arg_type(vm, name, "of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView", value);
        return false;
    }
    if (!crypto_byte_source_span(vm, value, name, &span, &owned)) return false;
    if (owned != nullptr) {
        *out = owned;
    } else {
        *out = malloc(span.length > 0 ? span.length : 1);
        if (*out == nullptr) { mal_vm_throw_allocation_error(vm); return false; }
        if (span.length > 0) memcpy(*out, span.data, span.length);
    }
    *length = span.length;
    return true;
}

static bool crypto_int32_arg(MalVm *vm, MalValue value, const char *name, f64 minimum, i64 *out) {
    if (!mal_ops_is_number(value)) {
        crypto_throw_arg_type(vm, name, "of type number", value);
        return false;
    }
    f64 number = mal_ops_number_as_f64(value);
    if (trunc(number) != number) {
        char message[CRYPTO_MESSAGE_CAPACITY];
        char received[64];
        crypto_number_text(vm, value, received, sizeof(received));
        snprintf(message, sizeof(message),
            "The value of \"%s\" is out of range. It must be an integer. Received %s", name, received);
        mal_node_throw_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, message, "ERR_OUT_OF_RANGE");
        return false;
    }
    if (number < minimum || number > 2147483647.0) {
        char range[64];
        snprintf(range, sizeof(range), ">= %.0f && <= 2147483647", minimum);
        crypto_throw_out_of_range(vm, name, range, value);
        return false;
    }
    *out = (i64) number;
    return true;
}

/* Finishes a sync derivation or queues the job; the job is consumed either way. */
static MalValue crypto_kdf_finish(MalVm *vm, CryptoKdfJob *job, MalValue callback) {
    if (job->length > 0 && job->output == nullptr) {
        job->output = malloc(job->length);
        if (job->output == nullptr) {
            crypto_kdf_job_free(job);
            mal_vm_throw_allocation_error(vm);
            return mal_value_new_undefined();
        }
    }
    if (mal_value_is_undefined(callback)) {
        crypto_kdf_run(job);
        if (!job->ok) {
            crypto_kdf_job_free(job);
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Crypto operation failed",
                "ERR_CRYPTO_OPERATION_FAILED");
            return mal_value_new_undefined();
        }
        byte *output = (byte *) job->output;
        usize length = job->length;
        bool array_buffer = job->kind == CRYPTO_KDF_HKDF;
        job->output = nullptr;
        crypto_kdf_job_free(job);
        if (array_buffer) {
            return mal_value_from_array_buffer_object(mal_array_buffer_object_adopt(&vm->heap,
                mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]),
                output, (u32) length, true));
        }
        return mal_node_buffer_from_owned_secret_bytes(vm, output, length);
    }
    if (!crypto_require_host(vm)) { crypto_kdf_job_free(job); return mal_value_new_undefined(); }
    MalNodeCryptoAsync *state = crypto_async_new(vm, CRYPTO_ASYNC_KDF, callback);
    MalBlockingWorkReservation reservation = {0};
    MalHostHandle operation = 0;
    if (state == nullptr
        || !mal_blocking_work_reserve(mal_host(vm), sizeof(*job) + job->length, &reservation)
        || !mal_blocking_work_start(mal_host(vm), crypto_kdf_run, job, crypto_kdf_job_free,
            &reservation, &operation, false)) {
        mal_blocking_work_reservation_release(&reservation);
        crypto_kdf_job_free(job);
        free(state);
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "crypto work could not be scheduled", "EAGAIN");
        return mal_value_new_undefined();
    }
    crypto_async_link(state, operation);
    return mal_value_new_undefined();
}

static MalValue crypto_kdf_callback_arg(MalVm *vm, const MalValue *args, i32 argc, i32 index, bool *ok) {
    MalValue callback = argc > index ? args[index] : mal_value_new_undefined();
    *ok = mal_value_is_callable(callback);
    if (!*ok) crypto_throw_arg_type(vm, "callback", "of type function", callback);
    return callback;
}

static bool crypto_digest_arg(MalVm *vm, MalValue value, MalNodeCryptoStateKind *kind) {
    if (!mal_value_is_string(value)) {
        crypto_throw_arg_type(vm, "digest", "of type string", value);
        return false;
    }
    if (crypto_digest_kind(mal_value_to_string(value), kind)) return true;
    char name[64];
    crypto_copy_string(mal_value_to_string(value), name, sizeof(name));
    char message[CRYPTO_MESSAGE_CAPACITY];
    snprintf(message, sizeof(message), "Invalid digest: %s", name);
    mal_node_throw_plain_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_CRYPTO_INVALID_DIGEST");
    return false;
}

static MalValue mal_node_crypto_pbkdf2(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    bool ok;
    MalValue callback = crypto_kdf_callback_arg(vm, args, argc, 5, &ok);
    if (!ok) return mal_value_new_undefined();
    CryptoKdfJob *job = calloc(1, sizeof(*job));
    if (job == nullptr) { mal_vm_throw_allocation_error(vm); return mal_value_new_undefined(); }
    job->kind = CRYPTO_KDF_PBKDF2;
    i64 iterations = 0;
    i64 length = 0;
    MalValue undefined = mal_value_new_undefined();
    if (!crypto_kdf_copy(vm, argc > 0 ? args[0] : undefined, "password", &job->password, &job->password_length)
        || !crypto_kdf_copy(vm, argc > 1 ? args[1] : undefined, "salt", &job->salt, &job->salt_length)
        || !crypto_int32_arg(vm, argc > 2 ? args[2] : undefined, "iterations", 1, &iterations)
        || !crypto_int32_arg(vm, argc > 3 ? args[3] : undefined, "keylen", 0, &length)
        || !crypto_digest_arg(vm, argc > 4 ? args[4] : undefined, &job->digest)) {
        crypto_kdf_job_free(job);
        return mal_value_new_undefined();
    }
    job->iterations = (u64) iterations;
    job->length = (usize) length;
    return crypto_kdf_finish(vm, job, callback);
}

static MalValue crypto_scrypt_entry(MalVm *vm, const MalValue *args, i32 argc, bool async) {
    MalValue undefined = mal_value_new_undefined();
    MalValue callback = undefined;
    MalValue options = argc > 3 ? args[3] : undefined;
    if (async) {
        i32 index = argc > 3 && mal_value_is_callable(args[3]) ? 3 : 4;
        if (index == 3) options = undefined;
        bool ok;
        callback = crypto_kdf_callback_arg(vm, args, argc, index, &ok);
        if (!ok) return undefined;
    }
    CryptoKdfJob *job = calloc(1, sizeof(*job));
    if (job == nullptr) { mal_vm_throw_allocation_error(vm); return undefined; }
    job->kind = CRYPTO_KDF_SCRYPT;
    job->n = 16384;
    job->r = 8;
    job->p = 1;
    u64 maxmem = 32ull << 20;
    i64 length = 0;
    if (!crypto_kdf_copy(vm, argc > 0 ? args[0] : undefined, "password", &job->password, &job->password_length)
        || !crypto_kdf_copy(vm, argc > 1 ? args[1] : undefined, "salt", &job->salt, &job->salt_length)
        || !crypto_int32_arg(vm, argc > 2 ? args[2] : undefined, "keylen", 0, &length)) {
        crypto_kdf_job_free(job);
        return undefined;
    }
    if (mal_value_is_object(options)) {
        static const struct { const char *name; const char *alias; int slot; } names[] = {
            {"N", "cost", 0}, {"r", "blockSize", 1}, {"p", "parallelization", 2}, {"maxmem", nullptr, 3}};
        u64 *slots[] = {&job->n, &job->r, &job->p, &maxmem};
        for (usize i = 0; i < countof(names); i++) {
            for (int pass = 0; pass < 2; pass++) {
                const char *name = pass == 0 ? names[i].name : names[i].alias;
                if (name == nullptr) continue;
                MalValue value;
                if (!mal_vm_get_property(vm, options, mal_key_from_value(mal_value_from_string(
                        mal_intrinsic_ascii(vm, (const byte *) name))), &value)) {
                    crypto_kdf_job_free(job);
                    return undefined;
                }
                if (mal_value_is_undefined(value)) continue;
                if (!mal_ops_is_number(value) || mal_ops_number_as_f64(value) < 0
                    || trunc(mal_ops_number_as_f64(value)) != mal_ops_number_as_f64(value)) {
                    crypto_kdf_job_free(job);
                    mal_node_throw_plain_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                        "Invalid scrypt params: invalid parameter", "ERR_CRYPTO_INVALID_SCRYPT_PARAMS");
                    return undefined;
                }
                *slots[names[i].slot] = (u64) mal_ops_number_as_f64(value);
            }
        }
    }
    bool valid = job->n > 1 && (job->n & (job->n - 1)) == 0 && job->r > 0 && job->p > 0
        && job->r * job->p < (1u << 30) && job->n < (1ull << 32) && job->r < (1u << 24);
    if (!valid) {
        crypto_kdf_job_free(job);
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Invalid scrypt params",
            "ERR_CRYPTO_INVALID_SCRYPT_PARAMS");
        return undefined;
    }
    if (128 * job->n * job->r + 128 * job->r * job->p > maxmem) {
        crypto_kdf_job_free(job);
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Invalid scrypt params: error:030000AC:digital envelope routines::memory limit exceeded",
            "ERR_CRYPTO_INVALID_SCRYPT_PARAMS");
        return undefined;
    }
    job->length = (usize) length;
    return crypto_kdf_finish(vm, job, callback);
}

static MalValue mal_node_crypto_scrypt_sync(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    return crypto_scrypt_entry(vm, args, argc, false);
}

static MalValue mal_node_crypto_scrypt(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    return crypto_scrypt_entry(vm, args, argc, true);
}

static MalValue crypto_hkdf_entry(MalVm *vm, const MalValue *args, i32 argc, bool async) {
    MalValue undefined = mal_value_new_undefined();
    MalValue callback = undefined;
    if (async) {
        bool ok;
        callback = crypto_kdf_callback_arg(vm, args, argc, 5, &ok);
        if (!ok) return undefined;
    }
    CryptoKdfJob *job = calloc(1, sizeof(*job));
    if (job == nullptr) { mal_vm_throw_allocation_error(vm); return undefined; }
    job->kind = CRYPTO_KDF_HKDF;
    i64 length = 0;
    if (!crypto_digest_arg(vm, argc > 0 ? args[0] : undefined, &job->digest)
        || !crypto_kdf_copy(vm, argc > 1 ? args[1] : undefined, "ikm", &job->password, &job->password_length)
        || !crypto_kdf_copy(vm, argc > 2 ? args[2] : undefined, "salt", &job->salt, &job->salt_length)
        || !crypto_kdf_copy(vm, argc > 3 ? args[3] : undefined, "info", &job->info, &job->info_length)
        || !crypto_int32_arg(vm, argc > 4 ? args[4] : undefined, "length", 0, &length)) {
        crypto_kdf_job_free(job);
        return undefined;
    }
    if (job->info_length > 1024) {
        crypto_kdf_job_free(job);
        char message[CRYPTO_MESSAGE_CAPACITY];
        snprintf(message, sizeof(message),
            "The value of \"info\" is out of range. It must be <= 1024. Received %zu", job->info_length);
        mal_node_throw_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, message, "ERR_OUT_OF_RANGE");
        return undefined;
    }
    if ((usize) length > 255 * crypto_digest_size(job->digest)) {
        crypto_kdf_job_free(job);
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid key length",
            "ERR_CRYPTO_INVALID_KEYLEN");
        return undefined;
    }
    job->length = (usize) length;
    return crypto_kdf_finish(vm, job, callback);
}

static MalValue mal_node_crypto_hkdf_sync(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    return crypto_hkdf_entry(vm, args, argc, false);
}

static MalValue mal_node_crypto_hkdf(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    return crypto_hkdf_entry(vm, args, argc, true);
}

/* The writable byte window of an ArrayBuffer or view, in elements of the view. */
static bool crypto_fill_target(MalVm *vm, MalValue buffer, byte **data, usize *length, usize *element) {
    *element = 1;
    if (mal_value_is_array_buffer_object(buffer)) {
        MalArrayBufferObject *array_buffer = mal_value_to_array_buffer_object(buffer);
        *data = array_buffer->data;
        *length = array_buffer->byte_length;
        return true;
    }
    if (mal_value_is_typed_array_object(buffer) || mal_value_is_data_view_object(buffer)) {
        MalBufferSourceSpan span;
        if (mal_buffer_source_span(buffer, &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
            crypto_throw(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot fill a detached buffer");
            return false;
        }
        *data = (byte *) span.data;
        *length = span.length;
        if (mal_value_is_typed_array_object(buffer)) {
            *element = mal_typed_array_element_size(mal_value_to_typed_array_object(buffer)->kind);
        }
        return true;
    }
    crypto_throw_arg_type(vm, "buf", "an instance of ArrayBuffer or ArrayBufferView", buffer);
    return false;
}

/* Node's randomFill offset/size checks, in elements of the target view. */
static bool crypto_fill_window(MalVm *vm, MalValue offset_value, MalValue size_value, usize length,
    usize element, usize *start, usize *count) {
    usize elements = length / element;
    f64 offset = 0;
    if (!mal_value_is_undefined(offset_value)) {
        if (!crypto_require_number(vm, offset_value, "offset", &offset)) return false;
        if (!(offset >= 0 && offset <= (f64) elements) || trunc(offset) != offset) {
            char range[64];
            snprintf(range, sizeof(range), ">= 0 && <= %zu", elements);
            crypto_throw_out_of_range(vm, "offset", range, offset_value);
            return false;
        }
    }
    f64 count_value = (f64) elements - offset;
    if (!mal_value_is_undefined(size_value)) {
        if (!crypto_require_number(vm, size_value, "size", &count_value)) return false;
        if (!(count_value >= 0 && count_value <= 2147483647.0) || trunc(count_value) != count_value) {
            crypto_throw_out_of_range(vm, "size", ">= 0 && <= 2147483647", size_value);
            return false;
        }
        if (count_value + offset > (f64) elements) {
            char range[64];
            snprintf(range, sizeof(range), "<= %zu", elements);
            crypto_throw_out_of_range(vm, "size + offset", range, mal_ops_number_value(count_value + offset));
            return false;
        }
    }
    *start = (usize) offset * element;
    *count = (usize) count_value * element;
    return true;
}

static MalValue mal_node_crypto_random_fill_sync(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue undefined = mal_value_new_undefined();
    MalValue buffer = argc > 0 ? args[0] : undefined;
    byte *data;
    usize length, element, start, count;
    if (!crypto_fill_target(vm, buffer, &data, &length, &element)
        || !crypto_fill_window(vm, argc > 1 ? args[1] : undefined, argc > 2 ? args[2] : undefined,
            length, element, &start, &count)) {
        return undefined;
    }
    if (count > 0 && crypto_random_fill(data + start, count) != 0) {
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, CRYPTO_ENTROPY_UNAVAILABLE);
        return undefined;
    }
    return buffer;
}

/* Draws the window's bytes in a job and writes them into `buf` when it settles. */
static MalValue mal_node_crypto_random_fill(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue undefined = mal_value_new_undefined();
    MalValue buffer = argc > 0 ? args[0] : undefined;
    MalValue callback = argc > 1 ? args[argc - 1] : undefined;
    byte *data;
    usize length, element, start, count;
    if (!crypto_fill_target(vm, buffer, &data, &length, &element)) return undefined;
    if (!mal_value_is_callable(callback)) {
        crypto_throw_arg_type(vm, "callback", "of type function", callback);
        return undefined;
    }
    MalValue offset = argc > 2 ? args[1] : undefined;
    MalValue requested = argc > 3 ? args[2] : undefined;
    if (!crypto_fill_window(vm, offset, requested, length, element, &start, &count)) return undefined;
    if (!crypto_require_host(vm)) return undefined;
    crypto_random_job_dispatch(vm, callback, buffer, CRYPTO_RANDOM_FILL,
        (CryptoRandomJob) {.length = count, .offset = start});
    return undefined;
}

static MalValue mal_node_crypto_get_random_values(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    if (argc < 1) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Failed to execute 'getRandomValues' on 'Crypto': 1 argument required, but only 0 present.",
            "ERR_MISSING_ARGS");
        return mal_value_new_undefined();
    }
    MalValue array = args[0];
    if (!mal_value_is_typed_array_object(array) && !mal_value_is_data_view_object(array)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Failed to execute 'getRandomValues' on 'Crypto': 1st argument is not an ArrayBufferView.",
            "ERR_INVALID_ARG_TYPE");
        return mal_value_new_undefined();
    }
    bool integer = false;
    if (mal_value_is_typed_array_object(array)) {
        MalTypedArrayKind kind = mal_value_to_typed_array_object(array)->kind;
        integer = !mal_typed_array_is_float(kind);
    }
    if (!integer) {
        mal_dom_exception_throw(vm, (const byte *) "The data argument must be an integer-type TypedArray",
            (const byte *) "TypeMismatchError");
        return mal_value_new_undefined();
    }
    MalBufferSourceSpan span;
    if (mal_buffer_source_span(array, &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
        crypto_throw(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot fill a detached buffer");
        return mal_value_new_undefined();
    }
    if (span.length > 65536) {
        mal_dom_exception_throw(vm, (const byte *) "The requested length exceeds 65,536 bytes",
            (const byte *) "QuotaExceededError");
        return mal_value_new_undefined();
    }
    if (span.length > 0 && crypto_random_fill((byte *) span.data, span.length) != 0) {
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, CRYPTO_ENTROPY_UNAVAILABLE);
        return mal_value_new_undefined();
    }
    return array;
}

/* RFC 9562 version 7: 48-bit Unix milliseconds, then random bits. */
static MalValue mal_node_crypto_random_uuid_v7(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target; (void) callee;
    u8 bytes[16];
    if (mal_host_entropy(bytes + 6, 10) != 0) {
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, CRYPTO_ENTROPY_UNAVAILABLE);
        return mal_value_new_undefined();
    }
    struct timespec now;
    clock_gettime(CLOCK_REALTIME, &now);
    u64 ms = (u64) now.tv_sec * 1000u + (u64) now.tv_nsec / 1000000u;
    for (int i = 0; i < 6; i++) bytes[i] = (u8) (ms >> (40 - 8 * i));
    bytes[6] = (u8) (0x70 | (bytes[6] & 0x0f));
    bytes[8] = (u8) (0x80 | (bytes[8] & 0x3f));
    char uuid[36];
    usize out = 0;
    for (usize i = 0; i < countof(bytes); i++) {
        if (i == 4 || i == 6 || i == 8 || i == 10) uuid[out++] = '-';
        mal_hex_encode_byte_lower((byte) bytes[i], uuid + out);
        out += 2;
    }
    return mal_value_from_string(mal_string_new_ascii(&vm->heap, (const byte *) uuid, out));
}

static MalValue crypto_name_list(MalVm *vm, const char *const *names, usize count) {
    MalValue *values = calloc(count > 0 ? count : 1, sizeof(MalValue));
    if (values == nullptr) { mal_vm_throw_allocation_error(vm); return mal_value_new_undefined(); }
    MalRootSpan root;
    mal_gc_root(&root, values, (i32) count);
    for (usize i = 0; i < count; i++) {
        values[i] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) names[i]));
    }
    MalValue array = mal_value_from_array_object(mal_array_object_new_from_values(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), values, (u32) count));
    mal_gc_unroot(&root);
    free(values);
    return array;
}

/* OpenSSL lists names in strcmp order, uppercase before lowercase. */
static int crypto_compare_names(const void *left, const void *right) {
    return strcmp(*(const char *const *) left, *(const char *const *) right);
}

static MalValue mal_node_crypto_get_hashes(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target; (void) callee;
    const char *names[countof(CRYPTO_DIGEST_NAMES)];
    for (usize i = 0; i < countof(names); i++) names[i] = CRYPTO_DIGEST_NAMES[i].name;
    qsort(names, countof(names), sizeof(names[0]), crypto_compare_names);
    return crypto_name_list(vm, names, countof(names));
}

/* The EC curves this host implements, in the order Node's getCurves() lists OpenSSL's. `web` is
 * the WebCrypto and JWK name; WebCrypto itself only takes the NIST curves. */
typedef struct { const char *name; const char *web; u32 kind; usize size; } CryptoCurve;
static const CryptoCurve CRYPTO_CURVES[] = {
    {"prime256v1", "P-256", MAL_PKEY_EC_P256, 32},
    {"secp256k1", "secp256k1", MAL_PKEY_EC_SECP256K1, 32},
    {"secp384r1", "P-384", MAL_PKEY_EC_P384, 48},
    {"secp521r1", "P-521", MAL_PKEY_EC_P521, 66},
};

static const CryptoCurve *crypto_curve_of_kind(u32 kind) {
    for (usize i = 0; i < countof(CRYPTO_CURVES); i++)
        if (CRYPTO_CURVES[i].kind == kind) return &CRYPTO_CURVES[i];
    return nullptr;
}

static bool crypto_string_is(MalValue value, const char *ascii);

/* An EC kind from its Node (OpenSSL short) name, or 0. */
static u32 crypto_curve_kind(MalValue name) {
    for (usize i = 0; i < countof(CRYPTO_CURVES); i++)
        if (crypto_string_is(name, CRYPTO_CURVES[i].name)) return CRYPTO_CURVES[i].kind;
    return 0;
}

/* Ed25519 and X25519 keys, which JWK calls octet key pairs. */
static bool crypto_pkey_is_okp(u32 kind) {
    return kind == MAL_PKEY_ED25519 || kind == MAL_PKEY_X25519;
}

static MalValue mal_node_crypto_get_curves(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target; (void) callee;
    const char *names[countof(CRYPTO_CURVES)];
    for (usize i = 0; i < countof(CRYPTO_CURVES); i++) names[i] = CRYPTO_CURVES[i].name;
    return crypto_name_list(vm, names, countof(names));
}

/* OpenSSL-derived values Node 26 publishes; the TLS layer here is rustls, so they are informational. */
static const struct { const char *name; f64 value; } CRYPTO_NUMERIC_CONSTANTS[] = {
    {"OPENSSL_VERSION_NUMBER", 810549376},
    {"SSL_OP_ALL", 2147485776},
    {"SSL_OP_ALLOW_NO_DHE_KEX", 1024},
    {"SSL_OP_ALLOW_UNSAFE_LEGACY_RENEGOTIATION", 262144},
    {"SSL_OP_CIPHER_SERVER_PREFERENCE", 4194304},
    {"SSL_OP_CISCO_ANYCONNECT", 32768},
    {"SSL_OP_COOKIE_EXCHANGE", 8192},
    {"SSL_OP_CRYPTOPRO_TLSEXT_BUG", 2147483648},
    {"SSL_OP_DONT_INSERT_EMPTY_FRAGMENTS", 2048},
    {"SSL_OP_LEGACY_SERVER_CONNECT", 4},
    {"SSL_OP_NO_COMPRESSION", 131072},
    {"SSL_OP_NO_ENCRYPT_THEN_MAC", 524288},
    {"SSL_OP_NO_QUERY_MTU", 4096},
    {"SSL_OP_NO_RENEGOTIATION", 1073741824},
    {"SSL_OP_NO_SESSION_RESUMPTION_ON_RENEGOTIATION", 65536},
    {"SSL_OP_NO_SSLv2", 0},
    {"SSL_OP_NO_SSLv3", 33554432},
    {"SSL_OP_NO_TICKET", 16384},
    {"SSL_OP_NO_TLSv1", 67108864},
    {"SSL_OP_NO_TLSv1_1", 268435456},
    {"SSL_OP_NO_TLSv1_2", 134217728},
    {"SSL_OP_NO_TLSv1_3", 536870912},
    {"SSL_OP_PRIORITIZE_CHACHA", 2097152},
    {"SSL_OP_TLS_ROLLBACK_BUG", 8388608},
    {"ENGINE_METHOD_RSA", 1},
    {"ENGINE_METHOD_DSA", 2},
    {"ENGINE_METHOD_DH", 4},
    {"ENGINE_METHOD_RAND", 8},
    {"ENGINE_METHOD_EC", 2048},
    {"ENGINE_METHOD_CIPHERS", 64},
    {"ENGINE_METHOD_DIGESTS", 128},
    {"ENGINE_METHOD_PKEY_METHS", 512},
    {"ENGINE_METHOD_PKEY_ASN1_METHS", 1024},
    {"ENGINE_METHOD_ALL", 65535},
    {"ENGINE_METHOD_NONE", 0},
    {"DH_CHECK_P_NOT_SAFE_PRIME", 2},
    {"DH_CHECK_P_NOT_PRIME", 1},
    {"DH_UNABLE_TO_CHECK_GENERATOR", 4},
    {"DH_NOT_SUITABLE_GENERATOR", 8},
    {"RSA_PKCS1_PADDING", 1},
    {"RSA_SSLV23_PADDING", 2},
    {"RSA_NO_PADDING", 3},
    {"RSA_PKCS1_OAEP_PADDING", 4},
    {"RSA_X931_PADDING", 5},
    {"RSA_PKCS1_PSS_PADDING", 6},
    {"RSA_PSS_SALTLEN_DIGEST", -1},
    {"RSA_PSS_SALTLEN_MAX_SIGN", -2},
    {"RSA_PSS_SALTLEN_AUTO", -2},
    {"TLS1_VERSION", 769},
    {"TLS1_1_VERSION", 770},
    {"TLS1_2_VERSION", 771},
    {"TLS1_3_VERSION", 772},
    {"POINT_CONVERSION_COMPRESSED", 2},
    {"POINT_CONVERSION_UNCOMPRESSED", 4},
    {"POINT_CONVERSION_HYBRID", 6},
};
static const char CRYPTO_DEFAULT_CIPHER_LIST[] = "TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-SHA256:DHE-RSA-AES128-SHA256:ECDHE-RSA-AES256-SHA384:DHE-RSA-AES256-SHA384:ECDHE-RSA-AES256-SHA256:DHE-RSA-AES256-SHA256:HIGH:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!MD5:!PSK:!SRP:!CAMELLIA";
/* Insertion order matches Node so Object.keys(constants) agrees. */
static const char *const CRYPTO_CONSTANT_ORDER[] = {"OPENSSL_VERSION_NUMBER", "SSL_OP_ALL", "SSL_OP_ALLOW_NO_DHE_KEX", "SSL_OP_ALLOW_UNSAFE_LEGACY_RENEGOTIATION", "SSL_OP_CIPHER_SERVER_PREFERENCE", "SSL_OP_CISCO_ANYCONNECT", "SSL_OP_COOKIE_EXCHANGE", "SSL_OP_CRYPTOPRO_TLSEXT_BUG", "SSL_OP_DONT_INSERT_EMPTY_FRAGMENTS", "SSL_OP_LEGACY_SERVER_CONNECT", "SSL_OP_NO_COMPRESSION", "SSL_OP_NO_ENCRYPT_THEN_MAC", "SSL_OP_NO_QUERY_MTU", "SSL_OP_NO_RENEGOTIATION", "SSL_OP_NO_SESSION_RESUMPTION_ON_RENEGOTIATION", "SSL_OP_NO_SSLv2", "SSL_OP_NO_SSLv3", "SSL_OP_NO_TICKET", "SSL_OP_NO_TLSv1", "SSL_OP_NO_TLSv1_1", "SSL_OP_NO_TLSv1_2", "SSL_OP_NO_TLSv1_3", "SSL_OP_PRIORITIZE_CHACHA", "SSL_OP_TLS_ROLLBACK_BUG", "ENGINE_METHOD_RSA", "ENGINE_METHOD_DSA", "ENGINE_METHOD_DH", "ENGINE_METHOD_RAND", "ENGINE_METHOD_EC", "ENGINE_METHOD_CIPHERS", "ENGINE_METHOD_DIGESTS", "ENGINE_METHOD_PKEY_METHS", "ENGINE_METHOD_PKEY_ASN1_METHS", "ENGINE_METHOD_ALL", "ENGINE_METHOD_NONE", "DH_CHECK_P_NOT_SAFE_PRIME", "DH_CHECK_P_NOT_PRIME", "DH_UNABLE_TO_CHECK_GENERATOR", "DH_NOT_SUITABLE_GENERATOR", "RSA_PKCS1_PADDING", "RSA_SSLV23_PADDING", "RSA_NO_PADDING", "RSA_PKCS1_OAEP_PADDING", "RSA_X931_PADDING", "RSA_PKCS1_PSS_PADDING", "RSA_PSS_SALTLEN_DIGEST", "RSA_PSS_SALTLEN_MAX_SIGN", "RSA_PSS_SALTLEN_AUTO", "defaultCoreCipherList", "TLS1_VERSION", "TLS1_1_VERSION", "TLS1_2_VERSION", "TLS1_3_VERSION", "POINT_CONVERSION_COMPRESSED", "POINT_CONVERSION_UNCOMPRESSED", "POINT_CONVERSION_HYBRID", "defaultCipherList"};

static MalValue crypto_constants_object(MalVm *vm) {
    MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalPropertyFlags flags = MAL_PROPERTY_ENUMERABLE;
    for (usize i = 0; i < countof(CRYPTO_CONSTANT_ORDER); i++) {
        const char *name = CRYPTO_CONSTANT_ORDER[i];
        roots[1] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) CRYPTO_DEFAULT_CIPHER_LIST));
        for (usize j = 0; j < countof(CRYPTO_NUMERIC_CONSTANTS); j++) {
            if (strcmp(CRYPTO_NUMERIC_CONSTANTS[j].name, name) == 0) {
                roots[1] = mal_ops_number_value(CRYPTO_NUMERIC_CONSTANTS[j].value);
                break;
            }
        }
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) name, roots[1], flags);
    }
    mal_gc_unroot(&root);
    return roots[0];
}


static MalValue crypto_new_secret_key(MalVm *vm, byte *bytes, usize length) {
    MalValue roots[] = {mal_value_from_object(mal_object_new(&vm->heap,
        mal_value_to_object(crypto_secret_key_prototype))), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_array_buffer_object(mal_array_buffer_object_adopt(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]), bytes, (u32) length, true));
    mal_object_set(mal_value_to_object(roots[0]),
        (MalKey) {.kind = MAL_KEY_SYMBOL, .value = crypto_key_symbol}, roots[1]);
    mal_gc_unroot(&root);
    return roots[0];
}

static MalValue mal_node_crypto_create_secret_key(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue key = argc > 0 ? args[0] : mal_value_new_undefined();
    byte *bytes = nullptr;
    usize length = 0;
    if (mal_value_is_string(key)) {
        bytes = mal_node_buffer_decode_string(vm, key, argc > 1 ? args[1] : mal_value_new_undefined(), &length);
        if (bytes == nullptr) { mal_vm_throw_allocation_error(vm); return mal_value_new_undefined(); }
    } else if (crypto_is_byte_source(key)) {
        MalBufferSourceSpan span;
        byte *owned = nullptr;
        if (!crypto_byte_source_span(vm, key, "key", &span, &owned)) return mal_value_new_undefined();
        length = span.length;
        bytes = owned;
        if (bytes == nullptr) {
            bytes = malloc(length > 0 ? length : 1);
            if (bytes == nullptr) { mal_vm_throw_allocation_error(vm); return mal_value_new_undefined(); }
            if (length > 0) memcpy(bytes, span.data, length);
        }
    } else {
        crypto_throw_arg_type(vm, "key",
            "of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView", key);
        return mal_value_new_undefined();
    }
    return crypto_new_secret_key(vm, bytes, length);
}

static bool crypto_receiver_key(MalVm *vm, MalValue receiver, const byte **data, usize *length) {
    if (crypto_secret_key_bytes(receiver, data, length)) return true;
    crypto_throw(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Illegal invocation");
    return false;
}

static bool crypto_pkey_der(MalValue value, const byte **data, usize *length);
static MalArrayBufferObject *crypto_web_stored(MalValue key);
static bool crypto_key_material(MalValue value, const byte **data, usize *length);

static bool crypto_is_private_pkey(MalValue value) {
    return mal_object_prototype(mal_value_to_object(value)) == mal_value_to_object(crypto_private_key_prototype);
}

static MalValue mal_node_crypto_key_type(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    const byte *data;
    usize length;
    if (crypto_pkey_der(receiver, &data, &length)) {
        return mal_value_from_string(mal_intrinsic_ascii(vm,
            (const byte *) (crypto_is_private_pkey(receiver) ? "private" : "public")));
    }
    if (!crypto_receiver_key(vm, receiver, &data, &length)) return mal_value_new_undefined();
    return mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "secret"));
}

static MalValue mal_node_crypto_key_size(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    const byte *data;
    usize length;
    if (!crypto_receiver_key(vm, receiver, &data, &length)) return mal_value_new_undefined();
    return mal_ops_number_value((f64) length);
}

static MalValue mal_node_crypto_key_export(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    const byte *data;
    usize length;
    if (!crypto_receiver_key(vm, receiver, &data, &length)) return mal_value_new_undefined();
    MalValue options = argc > 0 ? args[0] : mal_value_new_undefined();
    MalValue format = mal_value_new_undefined();
    if (!mal_value_is_undefined(options) && !mal_value_is_object(options)) {
        crypto_throw_arg_type(vm, "options", "of type object", options);
        return mal_value_new_undefined();
    }
    if (mal_value_is_object(options) && !mal_vm_get_property(vm, options, mal_key_from_value(
            mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "format"))), &format)) {
        return mal_value_new_undefined();
    }
    if (mal_value_is_string(format) && mal_string_equals_ascii(mal_value_to_string(format), "jwk")) {
        MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined()};
        MalRootSpan root;
        mal_gc_root(&root, roots, countof(roots));
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "kty",
            mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "oct")),
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
        roots[1] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "base64url"));
        if (!crypto_secret_key_bytes(receiver, &data, &length)) { mal_gc_unroot(&root); return mal_value_new_undefined(); }
        roots[1] = mal_node_buffer_encode_bytes(vm, data, length, roots[1], false);
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "k", roots[1],
                MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
        }
        mal_gc_unroot(&root);
        return roots[0];
    }
    if (!mal_value_is_undefined(format) && !(mal_value_is_string(format)
            && mal_string_equals_ascii(mal_value_to_string(format), "buffer"))) {
        crypto_throw_invalid_value(vm, "The property 'options.format' must be one of: undefined, 'buffer', 'jwk'.", format);
        return mal_value_new_undefined();
    }
    byte *copy = malloc(length > 0 ? length : 1);
    if (copy == nullptr) { mal_vm_throw_allocation_error(vm); return mal_value_new_undefined(); }
    if (length > 0) memcpy(copy, data, length);
    return mal_node_buffer_from_owned_secret_bytes(vm, copy, length);
}

static MalValue mal_node_crypto_key_equals(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    const byte *data;
    usize length;
    const byte *other;
    usize other_length;
    if (crypto_pkey_der(receiver, &data, &length)) {
        if (argc < 1 || (!crypto_pkey_der(args[0], &other, &other_length)
                && !crypto_secret_key_bytes(args[0], &other, &other_length))) {
            crypto_throw_arg_type(vm, "otherKeyObject", "an instance of KeyObject",
                argc > 0 ? args[0] : mal_value_new_undefined());
            return mal_value_new_undefined();
        }
        // Canonical DER makes byte equality key equality.
        return mal_value_new_boolean(crypto_pkey_der(args[0], &other, &other_length)
            && crypto_is_private_pkey(receiver) == crypto_is_private_pkey(args[0]) && length == other_length
            && memcmp(data, other, length) == 0);
    }
    if (!crypto_receiver_key(vm, receiver, &data, &length)) return mal_value_new_undefined();
    if (argc > 0 && crypto_pkey_der(args[0], &other, &other_length)) return mal_value_new_boolean(false);
    if (argc < 1 || !crypto_secret_key_bytes(args[0], &other, &other_length)) {
        crypto_throw_arg_type(vm, "otherKeyObject", "an instance of KeyObject",
            argc > 0 ? args[0] : mal_value_new_undefined());
        return mal_value_new_undefined();
    }
    u8 difference = (u8) (length != other_length);
    for (usize i = 0; i < length && i < other_length; i++) difference |= (u8) (data[i] ^ other[i]);
    return mal_value_new_boolean(difference == 0);
}

static MalValue mal_node_crypto_key_object_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue type = argc > 0 ? args[0] : mal_value_new_undefined();
    char received[CRYPTO_MESSAGE_CAPACITY / 2];
    if (!crypto_received(vm, type, received, sizeof(received))) return mal_value_new_undefined();
    char message[CRYPTO_MESSAGE_CAPACITY];
    snprintf(message, sizeof(message), "The argument 'type' is invalid. Received %s", received);
    // Only createSecretKey mints keys: Node's constructor needs an internal handle.
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_VALUE");
    return mal_value_new_undefined();
}

static void crypto_define_getter(MalVm *vm, MalObject *object, const char *name, MalNativeFunctionCallback getter) {
    char getter_name[64];
    snprintf(getter_name, sizeof(getter_name), "get %s", name);
    mal_intrinsic_define_accessor_n(vm, object, mal_intrinsic_string_key(vm, (const byte *) name),
        (const byte *) getter_name, 0, getter, nullptr, 0, nullptr, MAL_PROPERTY_CONFIGURABLE);
}

/* KeyObject and its secret subclass; prototypes stay rooted through crypto_scan_roots. */
static void crypto_install_key_objects(MalVm *vm, MalObject *module) {
    MalValue roots[] = {mal_value_from_symbol(mal_symbol_new_private(&vm->heap)), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalPropertyFlags hidden = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE;
    roots[1] = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "KeyObject"), 2, mal_node_crypto_key_object_constructor);
    mal_native_function_object_set_constructor(constructor);
    roots[2] = mal_value_from_native_function_object(constructor);
    mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) "prototype", roots[1], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[1]), (const byte *) "constructor", roots[2], hidden);
    MalObject *key_prototype = mal_value_to_object(roots[1]);
    crypto_define_getter(vm, key_prototype, "type", mal_node_crypto_key_type);
    mal_intrinsic_define_method_n(vm, key_prototype, (const byte *) "equals", 1, mal_node_crypto_key_equals);
    MalValue tag_key = vm->intrinsics[MAL_INTRINSIC_SYMBOL_TO_STRING_TAG];
    if (mal_value_is_symbol(tag_key)) {
        MalPropertyDesc tag = {
            .value = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "KeyObject")),
            .flags = MAL_PROPERTY_CONFIGURABLE};
        mal_object_define_own(key_prototype, mal_key_from_value(tag_key), &tag);
    }
    roots[3] = mal_value_from_object(mal_object_new(&vm->heap, key_prototype));
    MalNativeFunctionObject *secret = mal_native_function_object_new_arity(&vm->heap,
        mal_value_to_object(roots[2]), mal_intrinsic_ascii(vm, (const byte *) "SecretKeyObject"), 1,
        mal_node_crypto_key_object_constructor);
    mal_native_function_object_set_constructor(secret);
    roots[4] = mal_value_from_native_function_object(secret);
    mal_intrinsic_define_data(vm, (MalObject *) secret, (const byte *) "prototype", roots[3], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[3]), (const byte *) "constructor", roots[4], hidden);
    MalObject *secret_prototype = mal_value_to_object(roots[3]);
    crypto_define_getter(vm, secret_prototype, "symmetricKeySize", mal_node_crypto_key_size);
    mal_intrinsic_define_method_n(vm, secret_prototype, (const byte *) "export", 1, mal_node_crypto_key_export);
    crypto_key_symbol = roots[0];
    crypto_key_object_constructor = roots[2];
    crypto_secret_key_prototype = roots[3];
    crypto_crypto_key_symbol = mal_value_new_undefined();
    crypto_crypto_key_prototype = mal_value_new_undefined();
    crypto_cipher_symbol = mal_value_new_undefined();
    crypto_cipheriv_prototype = mal_value_new_undefined();
    crypto_decipheriv_prototype = mal_value_new_undefined();
    crypto_pkey_symbol = mal_value_new_undefined();
    crypto_pkey_handle_symbol = mal_value_new_undefined();
    crypto_signer_meta_symbol = mal_value_new_undefined();
    crypto_asymmetric_key_prototype = mal_value_new_undefined();
    crypto_public_key_prototype = mal_value_new_undefined();
    crypto_private_key_prototype = mal_value_new_undefined();
    crypto_sign_prototype = mal_value_new_undefined();
    crypto_verify_prototype = mal_value_new_undefined();
    crypto_keys_ready = true;
    vm->crypto_key_material = crypto_key_material;
    mal_intrinsic_define_data(vm, module, (const byte *) "KeyObject", roots[2],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_gc_unroot(&root);
}


/* WebCrypto digest: validated on the calling thread, hashed by a job. */
static MalValue mal_node_crypto_subtle_digest(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue roots[] = {mal_value_from_promise_object(mal_promise_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE]))),
        argc > 0 ? args[0] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_value_is_object(roots[1]) && !mal_vm_get_property(vm, roots[1], mal_key_from_value(
            mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "name"))), &roots[1])) {
        crypto_settle_with_completion(vm, roots[0]);
        goto done;
    }
    MalNodeCryptoStateKind kind = MAL_NODE_CRYPTO_MD5;
    static const struct { const char *name; MalNodeCryptoStateKind kind; } names[] = {
        {"SHA-1", MAL_NODE_CRYPTO_SHA1}, {"SHA-256", MAL_NODE_CRYPTO_SHA256},
        {"SHA-384", MAL_NODE_CRYPTO_SHA384}, {"SHA-512", MAL_NODE_CRYPTO_SHA512}};
    for (usize i = 0; mal_value_is_string(roots[1]) && i < countof(names); i++) {
        if (mal_string_equals_ascii_ci(mal_value_to_string(roots[1]), names[i].name)) kind = names[i].kind;
    }
    if (kind == MAL_NODE_CRYPTO_MD5) {
        mal_dom_exception_throw(vm, (const byte *) "Unrecognized algorithm name", (const byte *) "NotSupportedError");
        crypto_settle_with_completion(vm, roots[0]);
        goto done;
    }
    MalValue data = argc > 1 ? args[1] : mal_value_new_undefined();
    MalBufferSourceSpan span;
    if (!crypto_is_byte_source(data) || mal_buffer_source_span(data, &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Failed to execute 'digest' on 'SubtleCrypto': 2nd argument is not instance of ArrayBuffer, Buffer, TypedArray, or DataView.",
            "ERR_INVALID_ARG_TYPE");
        crypto_settle_with_completion(vm, roots[0]);
        goto done;
    }
    CryptoJob *job = crypto_job_new(vm, CRYPTO_JOB_DIGEST, &span, crypto_digest_size(kind));
    if (job == nullptr) {
        crypto_settle_with_completion(vm, roots[0]);
        goto done;
    }
    job->hash = kind;
    crypto_job_dispatch(vm, roots[0], mal_value_new_undefined(), job);
done:
    mal_gc_unroot(&root);
    return roots[0];
}



static MalValue crypto_get(MalVm *vm, MalValue object, const char *name, bool *ok) {
    MalValue value = mal_value_new_undefined();
    *ok = !mal_value_is_object(object) || mal_vm_get_property(vm, object, mal_key_from_value(
        mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) name))), &value);
    return value;
}

static void crypto_set(MalVm *vm, MalValue object, const char *name, MalValue value) {
    mal_intrinsic_define_data(vm, mal_value_to_object(object), (const byte *) name, value,
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
}

/* The WebCrypto hash names, matched case-insensitively. */
static bool crypto_web_hash(MalValue name, MalNodeCryptoStateKind *kind) {
    static const struct { const char *name; MalNodeCryptoStateKind kind; } names[] = {
        {"SHA-1", MAL_NODE_CRYPTO_SHA1}, {"SHA-256", MAL_NODE_CRYPTO_SHA256},
        {"SHA-384", MAL_NODE_CRYPTO_SHA384}, {"SHA-512", MAL_NODE_CRYPTO_SHA512}};
    for (usize i = 0; mal_value_is_string(name) && i < countof(names); i++) {
        if (mal_string_equals_ascii_ci(mal_value_to_string(name), names[i].name)) {
            *kind = names[i].kind;
            return true;
        }
    }
    return false;
}

static const char *crypto_web_hash_name(MalNodeCryptoStateKind kind) {
    switch (kind) {
        case MAL_NODE_CRYPTO_SHA1: return "SHA-1";
        case MAL_NODE_CRYPTO_SHA384: return "SHA-384";
        case MAL_NODE_CRYPTO_SHA512: return "SHA-512";
        default: return "SHA-256";
    }
}

/* `algorithm` as a string or `{name}`; true when it names HMAC. */
static bool crypto_web_is_hmac(MalVm *vm, MalValue algorithm, bool *ok) {
    MalValue name = mal_value_is_object(algorithm) ? crypto_get(vm, algorithm, "name", ok) : algorithm;
    if (!mal_value_is_object(algorithm)) *ok = true;
    return *ok && mal_value_is_string(name) && mal_string_equals_ascii_ci(mal_value_to_string(name), "HMAC");
}

static MalValue crypto_web_reject_dom(MalVm *vm, MalValue promise, const char *message, const char *name) {
    mal_dom_exception_throw(vm, (const byte *) message, (const byte *) name);
    crypto_settle_with_completion(vm, promise);
    return promise;
}

static MalValue crypto_new_promise(MalVm *vm) {
    return mal_value_from_promise_object(mal_promise_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE])));
}


/* Public CryptoKey metadata can be shadowed, so capability checks use private bytes. */
#define CRYPTO_WEB_KEY_HEADER 3

/* Asymmetric key payloads use canonical PKCS#8 or SPKI DER. Key-agreement keys have their own
 * tags because their usages differ, as do RSA-OAEP keys. */
#define CRYPTO_WEB_PRIVATE 0x90
#define CRYPTO_WEB_PUBLIC 0x91
#define CRYPTO_WEB_AGREE_PRIVATE 0x92
#define CRYPTO_WEB_AGREE_PUBLIC 0x93
#define CRYPTO_WEB_CRYPT_PRIVATE 0x94
#define CRYPTO_WEB_CRYPT_PUBLIC 0x95

enum {
    CRYPTO_WEB_ENCRYPT = 1,
    CRYPTO_WEB_DECRYPT = 2,
    CRYPTO_WEB_SIGN = 4,
    CRYPTO_WEB_VERIFY = 8,
    CRYPTO_WEB_DERIVE_KEY = 16,
    CRYPTO_WEB_DERIVE_BITS = 32,
    CRYPTO_WEB_WRAP_KEY = 64,
    CRYPTO_WEB_UNWRAP_KEY = 128,
};

static MalArrayBufferObject *crypto_web_stored(MalValue key);

/* Converts a usage sequence to a mask and to the list a CryptoKey reports: each usage once, in
 * the specification's order, as Node lists them. For a JWK `key_ops` member, `jwk_ops` skips
 * operations WebCrypto does not define and rejects duplicates, which RFC 7517 forbids. */
static bool crypto_web_usage_list(MalVm *vm, MalValue input, MalValue *list, u8 *mask, bool jwk_ops) {
    static const char *const names[] = {"encrypt", "decrypt", "sign", "verify", "deriveKey", "deriveBits",
        "wrapKey", "unwrapKey"};
    MalValue roots[] = {input, mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0)),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    *mask = 0;
    MalIteratorRecord iterator;
    if (!mal_vm_get_iterator(vm, roots[0], &iterator)) { mal_gc_unroot(&root); return false; }
    MalRootSpan iterator_root;
    mal_gc_root(&iterator_root, &iterator.iterator, 2);
    bool ok = false;
    while (true) {
        bool done;
        if (!mal_vm_iterator_step(vm, &iterator, &roots[2], &done)) break;
        if (done) { ok = true; break; }
        MalString *text;
        if (!mal_vm_to_string(vm, roots[2], &text)) break;
        u8 bit = 0;
        for (usize i = 0; i < countof(names); i++)
            if (mal_string_equals_ascii(text, names[i])) bit = (u8) (1u << i);
        if (bit == 0 && !jwk_ops) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid CryptoKey usage");
            break;
        }
        if (jwk_ops && (*mask & bit) != 0) {
            mal_dom_exception_throw(vm, (const byte *) "Duplicate JWK key_ops entry", (const byte *) "DataError");
            break;
        }
        *mask |= bit;
    }
    if (!ok) mal_vm_iterator_close(vm, &iterator);
    for (usize i = 0; ok && i < countof(names); i++) {
        if ((*mask & (1u << i)) == 0) continue;
        roots[2] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) names[i]));
        MalArrayObject *array = mal_value_to_array_object(roots[1]);
        mal_array_object_store(array, mal_key_index(mal_array_object_length(array)), roots[2]);
    }
    if (ok) *list = roots[1];
    mal_gc_unroot(&iterator_root);
    mal_gc_unroot(&root);
    return ok;
}

static bool crypto_web_key_has_usage(MalValue key, u8 usage) {
    MalArrayBufferObject *stored = crypto_web_stored(key);
    return stored != nullptr && ((u8) stored->data[1] & usage) != 0;
}

static bool crypto_web_key_extractable(MalValue key) {
    MalArrayBufferObject *stored = crypto_web_stored(key);
    return stored != nullptr && stored->data[2] != 0;
}


/* Secret-key tags. An HMAC key stores its hash kind, below this range, so CRYPTO_WEB_HMAC
 * only names HMAC while an algorithm is being identified. */
#define CRYPTO_WEB_AES_GCM 0x80
#define CRYPTO_WEB_PBKDF2 0x81
#define CRYPTO_WEB_AES_CBC 0x82
#define CRYPTO_WEB_AES_CTR 0x83
#define CRYPTO_WEB_AES_KW 0x84
#define CRYPTO_WEB_HKDF 0x85
#define CRYPTO_WEB_HMAC 0x7f

static const struct { const char *name; u8 tag; } CRYPTO_WEB_SECRET_ALGORITHMS[] = {
    {"AES-GCM", CRYPTO_WEB_AES_GCM}, {"AES-CBC", CRYPTO_WEB_AES_CBC}, {"AES-CTR", CRYPTO_WEB_AES_CTR},
    {"AES-KW", CRYPTO_WEB_AES_KW}, {"HMAC", CRYPTO_WEB_HMAC}, {"PBKDF2", CRYPTO_WEB_PBKDF2},
    {"HKDF", CRYPTO_WEB_HKDF},
};

/* The secret-key algorithm a name or `{name}` identifies, or 0. */
static u8 crypto_web_secret_tag(MalVm *vm, MalValue algorithm, bool *ok) {
    MalValue name = mal_value_is_object(algorithm) ? crypto_get(vm, algorithm, "name", ok) : algorithm;
    if (!mal_value_is_object(algorithm)) *ok = true;
    if (!*ok || !mal_value_is_string(name)) return 0;
    for (usize i = 0; i < countof(CRYPTO_WEB_SECRET_ALGORITHMS); i++) {
        if (mal_string_equals_ascii_ci(mal_value_to_string(name), CRYPTO_WEB_SECRET_ALGORITHMS[i].name))
            return CRYPTO_WEB_SECRET_ALGORITHMS[i].tag;
    }
    return 0;
}

static const char *crypto_web_secret_name(u8 tag) {
    if (tag < CRYPTO_WEB_AES_GCM) return "HMAC";
    for (usize i = 0; i < countof(CRYPTO_WEB_SECRET_ALGORITHMS); i++)
        if (CRYPTO_WEB_SECRET_ALGORITHMS[i].tag == tag) return CRYPTO_WEB_SECRET_ALGORITHMS[i].name;
    return "";
}

static bool crypto_web_is_aes(u8 tag) {
    return tag == CRYPTO_WEB_AES_GCM || tag == CRYPTO_WEB_AES_CBC || tag == CRYPTO_WEB_AES_CTR
        || tag == CRYPTO_WEB_AES_KW;
}

/* Usages a secret key with `tag` may carry. */
static u8 crypto_web_secret_usages(u8 tag) {
    if (tag < CRYPTO_WEB_AES_GCM) return CRYPTO_WEB_SIGN | CRYPTO_WEB_VERIFY;
    if (tag == CRYPTO_WEB_PBKDF2 || tag == CRYPTO_WEB_HKDF) return CRYPTO_WEB_DERIVE_KEY | CRYPTO_WEB_DERIVE_BITS;
    if (tag == CRYPTO_WEB_AES_KW) return CRYPTO_WEB_WRAP_KEY | CRYPTO_WEB_UNWRAP_KEY;
    return CRYPTO_WEB_ENCRYPT | CRYPTO_WEB_DECRYPT | CRYPTO_WEB_WRAP_KEY | CRYPTO_WEB_UNWRAP_KEY;
}

static MalValue crypto_web_new_key(MalVm *vm, byte *stored, usize stored_length, MalValue algorithm,
    bool extractable, MalValue usages) {
    MalValue roots[] = {mal_value_from_object(mal_object_new(&vm->heap, mal_value_to_object(crypto_crypto_key_prototype))),
        algorithm, usages, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[3] = mal_value_from_array_buffer_object(mal_array_buffer_object_adopt(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]), stored, (u32) stored_length, true));
    mal_object_set(mal_value_to_object(roots[0]), (MalKey) {.kind = MAL_KEY_SYMBOL, .value = crypto_crypto_key_symbol}, roots[3]);
    u8 mask = 0;
    if (!crypto_web_usage_list(vm, roots[2], &roots[4], &mask, false)) goto failed;
    u8 tag = (u8) stored[0];
    u8 allowed = tag < CRYPTO_WEB_PRIVATE ? crypto_web_secret_usages(tag) : tag == CRYPTO_WEB_PRIVATE ? CRYPTO_WEB_SIGN
        : tag == CRYPTO_WEB_PUBLIC ? CRYPTO_WEB_VERIFY
        : tag == CRYPTO_WEB_AGREE_PRIVATE ? CRYPTO_WEB_DERIVE_KEY | CRYPTO_WEB_DERIVE_BITS
        : tag == CRYPTO_WEB_CRYPT_PRIVATE ? CRYPTO_WEB_DECRYPT | CRYPTO_WEB_UNWRAP_KEY
        : tag == CRYPTO_WEB_CRYPT_PUBLIC ? CRYPTO_WEB_ENCRYPT | CRYPTO_WEB_WRAP_KEY : 0;
    if ((mask & ~allowed) != 0 || (tag < CRYPTO_WEB_PRIVATE && mask == 0)) {
        mal_dom_exception_throw(vm, (const byte *) "Unsupported key usages", (const byte *) "SyntaxError");
        goto failed;
    }
    stored[1] = (byte) mask;
    stored[2] = (byte) extractable;
    crypto_set(vm, roots[0], "type", mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "secret")));
    crypto_set(vm, roots[0], "extractable", mal_value_new_boolean(extractable));
    crypto_set(vm, roots[0], "algorithm", roots[1]);
    crypto_set(vm, roots[0], "usages", roots[4]);
    mal_gc_unroot(&root);
    return roots[0];
failed:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static bool crypto_web_buffer_span(MalVm *vm, MalValue value, MalBufferSourceSpan *span) {
    if (!crypto_is_byte_source(value) || mal_buffer_source_span(value, span) != MAL_BUFFER_SOURCE_SPAN_OK
        || span->shared) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "WebCrypto requires a non-shared BufferSource");
        return false;
    }
    return true;
}

static bool crypto_web_uint32(MalVm *vm, MalValue value, u32 *out) {
    f64 number;
    if (!mal_vm_to_number(vm, value, &number)) return false;
    if (!isfinite(number) || trunc(number) < 0 || trunc(number) > UINT32_MAX) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Value is outside the unsigned long range");
        return false;
    }
    *out = (u32) trunc(number);
    return true;
}

static bool crypto_input_bytes(MalVm *vm, MalValue value, MalValue encoding, const char *name, byte **out,
    usize *length);
static void crypto_define_ascii(MalVm *vm, MalObject *object, const char *name, const char *value);
static void crypto_web_jwk_header(MalVm *vm, MalObject *jwk, MalValue web_key);

static usize crypto_web_hmac_block(MalNodeCryptoStateKind hash) {
    return hash == MAL_NODE_CRYPTO_SHA384 || hash == MAL_NODE_CRYPTO_SHA512 ? 128 : 64;
}

/* The JWA `alg` of a secret key; `tag` may be a stored HMAC hash kind. */
static void crypto_web_secret_alg(u8 tag, MalNodeCryptoStateKind hash, usize length, char *out, usize capacity) {
    if (tag <= CRYPTO_WEB_HMAC) {
        snprintf(out, capacity, "HS%s", hash == MAL_NODE_CRYPTO_SHA1 ? "1" : hash == MAL_NODE_CRYPTO_SHA384 ? "384"
            : hash == MAL_NODE_CRYPTO_SHA512 ? "512" : "256");
        return;
    }
    const char *mode = tag == CRYPTO_WEB_AES_GCM ? "GCM" : tag == CRYPTO_WEB_AES_CBC ? "CBC"
        : tag == CRYPTO_WEB_AES_CTR ? "CTR" : "KW";
    snprintf(out, capacity, "A%u%s", (unsigned) (length * 8), mode);
}

/* Reads a secret algorithm's members in Web IDL order: HMAC's `hash`, then `length` when
 * `with_length`, then the hash's name. `*has_bits` reports whether `length` was present. */
static bool crypto_web_secret_params(MalVm *vm, MalValue algorithm, u8 tag, bool with_length,
    MalNodeCryptoStateKind *hash, u32 *bits, bool *has_bits) {
    MalValue roots[] = {algorithm, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = true;
    *bits = 0;
    *has_bits = false;
    if (tag == CRYPTO_WEB_HMAC) roots[1] = crypto_get(vm, roots[0], "hash", &ok);
    if (ok && with_length) roots[2] = crypto_get(vm, roots[0], "length", &ok);
    if (ok && !mal_value_is_undefined(roots[2])) {
        ok = crypto_web_uint32(vm, roots[2], bits);
        *has_bits = ok;
    }
    if (ok && tag == CRYPTO_WEB_HMAC) {
        if (mal_value_is_object(roots[1])) roots[1] = crypto_get(vm, roots[1], "name", &ok);
        if (ok && !crypto_web_hash(roots[1], hash)) {
            mal_dom_exception_throw(vm, (const byte *) "Unrecognized hash", (const byte *) "NotSupportedError");
            ok = false;
        }
    }
    mal_gc_unroot(&root);
    return ok;
}

/* A secret CryptoKey over a copy of `material`, or undefined with a pending exception. */
static MalValue crypto_web_secret_key(MalVm *vm, u8 tag, MalNodeCryptoStateKind hash, const byte *material,
    usize length, bool extractable, MalValue usages) {
    if (length > UINT32_MAX - CRYPTO_WEB_KEY_HEADER) {
        mal_dom_exception_throw(vm, (const byte *) "Key data is too large", (const byte *) "DataError");
        return mal_value_new_undefined();
    }
    byte *stored = malloc(length + CRYPTO_WEB_KEY_HEADER);
    if (stored == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    stored[0] = (byte) (tag == CRYPTO_WEB_HMAC ? (u8) hash : tag);
    if (length > 0) memcpy(stored + CRYPTO_WEB_KEY_HEADER, material, length);
    MalValue roots[] = {usages, mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    crypto_define_ascii(vm, mal_value_to_object(roots[1]), "name", crypto_web_secret_name(tag));
    if (tag == CRYPTO_WEB_HMAC || crypto_web_is_aes(tag)) {
        crypto_set(vm, roots[1], "length", mal_ops_number_value((f64) length * 8));
    }
    if (tag == CRYPTO_WEB_HMAC) {
        roots[2] = mal_value_from_object(mal_intrinsic_new_object(vm));
        crypto_define_ascii(vm, mal_value_to_object(roots[2]), "name", crypto_web_hash_name(hash));
        crypto_set(vm, roots[1], "hash", roots[2]);
    }
    roots[2] = crypto_web_new_key(vm, stored, length + CRYPTO_WEB_KEY_HEADER, roots[1], extractable, roots[0]);
    mal_gc_unroot(&root);
    return roots[2];
}

/* importKey for secret keys: raw for every algorithm, jwk for AES and HMAC. */
static void crypto_web_import_secret(MalVm *vm, MalValue promise, u8 tag, const MalValue *args, i32 argc) {
    enum { PROMISE, DATA, USAGES, ALG, EXT, K, KEY_OPS, KTY, USE, OPS_LIST, KEY, ROOT_COUNT };
    MalValue roots[ROOT_COUNT];
    for (usize i = 0; i < ROOT_COUNT; i++) roots[i] = mal_value_new_undefined();
    roots[PROMISE] = promise;
    if (argc > 1) roots[DATA] = args[1];
    if (argc > 4) roots[USAGES] = args[4];
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    const char *name = crypto_web_secret_name(tag);
    MalValue format = argc > 0 ? args[0] : mal_value_new_undefined();
    bool extractable = argc > 3 && mal_value_is_truthy(args[3]);
    bool derive = tag == CRYPTO_WEB_PBKDF2 || tag == CRYPTO_WEB_HKDF;
    bool jwk = !derive && crypto_string_is(format, "jwk");
    byte *decoded = nullptr;
    usize decoded_length = 0;
    MalNodeCryptoStateKind hash = MAL_NODE_CRYPTO_SHA256;
    u32 bits;
    bool has_bits;
    u8 ops = 0;
    char message[96];
    const byte *material;
    usize length;
    if (argc < 5) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "importKey requires 5 arguments");
        goto settle;
    }
    if (!crypto_web_secret_params(vm, args[2], tag, tag == CRYPTO_WEB_HMAC, &hash, &bits, &has_bits)) goto settle;
    if (!jwk && !crypto_string_is(format, "raw")) {
        snprintf(message, sizeof(message), "Unable to import %s key with format", name);
        crypto_web_reject_dom(vm, promise, message, "NotSupportedError");
        goto done;
    }
    if (derive && extractable) {
        snprintf(message, sizeof(message), "%s keys are not extractable", name);
        crypto_web_reject_dom(vm, promise, message, "SyntaxError");
        goto done;
    }
    if (jwk) {
        if (!mal_value_is_object(roots[DATA])) {
            mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "The \"keyData\" argument must be of type object.", "ERR_INVALID_ARG_TYPE");
            goto settle;
        }
        // JsonWebKey members convert in lexicographic order.
        bool ok = true;
        roots[ALG] = crypto_get(vm, roots[DATA], "alg", &ok);
        if (ok) roots[EXT] = crypto_get(vm, roots[DATA], "ext", &ok);
        if (ok) roots[K] = crypto_get(vm, roots[DATA], "k", &ok);
        if (ok) roots[KEY_OPS] = crypto_get(vm, roots[DATA], "key_ops", &ok);
        if (ok) roots[KTY] = crypto_get(vm, roots[DATA], "kty", &ok);
        if (ok) roots[USE] = crypto_get(vm, roots[DATA], "use", &ok);
        if (ok && !mal_value_is_undefined(roots[KEY_OPS])) {
            ok = crypto_web_usage_list(vm, roots[KEY_OPS], &roots[OPS_LIST], &ops, true);
        }
        if (!ok) goto settle;
        const char *problem = nullptr;
        if (!crypto_string_is(roots[KTY], "oct")) {
            problem = "Invalid JWK \"kty\" Parameter";
        } else if (!mal_value_is_string(roots[K])) {
            problem = "Invalid JWK secret key";
        } else if (!mal_value_is_undefined(roots[USE])
            && !crypto_string_is(roots[USE], tag == CRYPTO_WEB_HMAC ? "sig" : "enc")) {
            problem = "Invalid JWK \"use\" Parameter";
        } else if (extractable && !mal_value_is_undefined(roots[EXT]) && !mal_value_is_truthy(roots[EXT])) {
            problem = "JWK \"ext\" Parameter and extractable mismatch";
        }
        if (problem != nullptr) {
            crypto_web_reject_dom(vm, promise, problem, "DataError");
            goto done;
        }
        roots[KEY] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "base64url"));
        if (!crypto_input_bytes(vm, roots[K], roots[KEY], "k", &decoded, &decoded_length)) goto settle;
        material = decoded;
        length = decoded_length;
    } else {
        MalBufferSourceSpan span;
        if (!crypto_web_buffer_span(vm, roots[DATA], &span)) goto settle;
        material = span.data;
        length = span.length;
    }
    if (crypto_web_is_aes(tag) && length != 16 && length != 24 && length != 32) {
        crypto_web_reject_dom(vm, promise, "Invalid key length", "DataError");
        goto done;
    }
    if (tag == CRYPTO_WEB_HMAC && length == 0) {
        crypto_web_reject_dom(vm, promise, "Zero-length key is not supported", "DataError");
        goto done;
    }
    if (tag == CRYPTO_WEB_HMAC && has_bits && (bits > (u64) length * 8 || bits <= (u64) (length - 1) * 8)) {
        crypto_web_reject_dom(vm, promise, "Invalid key length", "DataError");
        goto done;
    }
    if (jwk && !mal_value_is_undefined(roots[ALG])) {
        char expected[16];
        crypto_web_secret_alg(tag, hash, length, expected, sizeof(expected));
        if (!crypto_string_is(roots[ALG], expected)) {
            crypto_web_reject_dom(vm, promise, "Invalid JWK \"alg\" Parameter", "DataError");
            goto done;
        }
    }
    roots[KEY] = crypto_web_secret_key(vm, tag, hash, material, length, extractable, roots[USAGES]);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto settle;
    if (!mal_value_is_undefined(roots[KEY_OPS]) && ((u8) crypto_web_stored(roots[KEY])->data[1] & ~ops) != 0) {
        crypto_web_reject_dom(vm, promise, "Key operations and usage mismatch", "DataError");
        goto done;
    }
    mal_promise_fulfill(vm, mal_value_to_promise_object(promise), roots[KEY]);
    goto done;
settle:
    crypto_settle_with_completion(vm, promise);
done:
    if (decoded != nullptr) crypto_scrub_free(decoded, decoded_length);
    mal_gc_unroot(&root);
}

/* An extractable AES or HMAC key as a JWK, in Node's member order. */
static MalValue crypto_web_secret_jwk(MalVm *vm, MalValue web_key) {
    MalValue roots[] = {web_key, mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *jwk = mal_value_to_object(roots[1]);
    crypto_web_jwk_header(vm, jwk, roots[0]);
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        MalArrayBufferObject *stored = crypto_web_stored(roots[0]);
        u8 tag = (u8) stored->data[0];
        usize length = stored->byte_length - CRYPTO_WEB_KEY_HEADER;
        char alg[16];
        crypto_web_secret_alg(tag, (MalNodeCryptoStateKind) tag, length, alg, sizeof(alg));
        crypto_define_ascii(vm, jwk, "alg", alg);
        crypto_define_ascii(vm, jwk, "kty", "oct");
        roots[2] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "base64url"));
        roots[2] = mal_node_buffer_encode_bytes(vm, stored->data + CRYPTO_WEB_KEY_HEADER, length, roots[2], false);
        if (vm->completion.kind != MAL_COMPLETION_THROW) crypto_set(vm, roots[1], "k", roots[2]);
    }
    mal_gc_unroot(&root);
    return roots[1];
}

static void crypto_web_generate_secret(MalVm *vm, MalValue promise, u8 tag, MalValue parameters, bool extractable,
    MalValue usages) {
    MalValue roots[] = {promise, parameters, usages, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalNodeCryptoStateKind hash = MAL_NODE_CRYPTO_SHA256;
    u32 bits;
    bool has_bits;
    if (tag == CRYPTO_WEB_PBKDF2 || tag == CRYPTO_WEB_HKDF) {
        crypto_web_reject_dom(vm, promise, "Unrecognized algorithm name", "NotSupportedError");
    } else if (!crypto_web_secret_params(vm, roots[1], tag, true, &hash, &bits, &has_bits)) {
        crypto_settle_with_completion(vm, promise);
    } else if (crypto_web_is_aes(tag) && !has_bits) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "AES key generation requires a length");
        crypto_settle_with_completion(vm, promise);
    } else {
        if (!has_bits) bits = (u32) crypto_web_hmac_block(hash) * 8;
        bool valid = crypto_web_is_aes(tag) ? bits == 128 || bits == 192 || bits == 256 : bits > 0 && bits % 8 == 0;
        usize length = bits / 8;
        byte *material = valid ? malloc(length) : nullptr;
        if (!valid) {
            crypto_web_reject_dom(vm, promise, "Invalid key length", "OperationError");
        } else if (material == nullptr) {
            mal_vm_throw_allocation_error(vm);
            crypto_settle_with_completion(vm, promise);
        } else if (mal_host_entropy(material, length) != 0) {
            crypto_web_reject_dom(vm, promise, "Key generation failed", "OperationError");
        } else {
            roots[3] = crypto_web_secret_key(vm, tag, hash, material, length, extractable, roots[2]);
            if (vm->completion.kind == MAL_COMPLETION_THROW) crypto_settle_with_completion(vm, promise);
            else mal_promise_fulfill(vm, mal_value_to_promise_object(promise), roots[3]);
        }
        if (material != nullptr) crypto_scrub_free(material, length);
    }
    mal_gc_unroot(&root);
}

/* Settles deriveBits, or imports the bits as deriveKey's key. Slots: the promise, the derived
 * key's usage list (undefined for deriveBits), and its tag | hash << 8 | extractable << 16. */
static MalValue crypto_web_derive_done(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) receiver; (void) nt;
    MalNativeFunctionObject *self = mal_value_to_native_function_object(callee);
    MalValue roots[] = {mal_native_function_object_get_slot(self, 0), argc > 1 ? args[1] : mal_value_new_undefined(),
        mal_native_function_object_get_slot(self, 1), mal_value_new_undefined()};
    u32 packed = (u32) mal_value_to_i32(mal_native_function_object_get_slot(self, 2));
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalBufferSourceSpan span;
    if ((argc > 0 && !mal_value_is_nil(args[0]))
        || mal_buffer_source_span(roots[1], &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
        crypto_web_reject_dom(vm, roots[0], "Key derivation failed", "OperationError");
    } else if (mal_value_is_undefined(roots[2])) {
        byte *copy = malloc(span.length == 0 ? 1 : span.length);
        if (copy == nullptr) {
            mal_vm_throw_allocation_error(vm);
            crypto_settle_with_completion(vm, roots[0]);
        } else {
            if (span.length > 0) memcpy(copy, span.data, span.length);
            roots[3] = mal_value_from_array_buffer_object(mal_array_buffer_object_adopt(&vm->heap,
                mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]), copy, (u32) span.length, true));
            mal_promise_fulfill(vm, mal_value_to_promise_object(roots[0]), roots[3]);
        }
    } else {
        roots[3] = crypto_web_secret_key(vm, (u8) packed, (MalNodeCryptoStateKind) ((packed >> 8) & 0xff),
            span.data, span.length, ((packed >> 16) & 1) != 0, roots[2]);
        if (vm->completion.kind == MAL_COMPLETION_THROW) crypto_settle_with_completion(vm, roots[0]);
        else mal_promise_fulfill(vm, mal_value_to_promise_object(roots[0]), roots[3]);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

typedef enum {
    CRYPTO_WEB_NONE, CRYPTO_WEB_RSASSA, CRYPTO_WEB_RSA_PSS, CRYPTO_WEB_ECDSA, CRYPTO_WEB_ED25519, CRYPTO_WEB_ECDH,
    CRYPTO_WEB_X25519, CRYPTO_WEB_RSA_OAEP,
} CryptoWebAsym;

static CryptoWebAsym crypto_web_asym(MalVm *vm, MalValue algorithm, bool *ok);

/* deriveKey's derivedKeyType: a secret-key tag, its hash and its length in bits. PBKDF2 and HKDF
 * have no length, so only a derivation that can produce its whole output (`whole_output`) takes
 * them, and reports a zero length. False with the promise rejected, or with an exception pending
 * for the caller to settle. */
static bool crypto_web_derived_type(MalVm *vm, MalValue promise, MalValue derived_type, bool whole_output,
    u8 *derived, MalNodeCryptoStateKind *hash, u32 *bits) {
    MalValue roots[] = {promise, derived_type, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = true, has_bits = false, result = false;
    roots[2] = mal_value_is_object(roots[1]) ? crypto_get(vm, roots[1], "name", &ok) : roots[1];
    if (!ok) goto done;
    *derived = crypto_web_secret_tag(vm, roots[2], &ok);
    if (!ok) goto done;
    if (*derived == 0) {
        crypto_web_reject_dom(vm, promise, "Unrecognized algorithm name", "NotSupportedError");
        goto done;
    }
    if (*derived == CRYPTO_WEB_PBKDF2 || *derived == CRYPTO_WEB_HKDF) {
        if (whole_output) {
            *bits = 0;
            result = true;
        } else {
            crypto_web_reject_dom(vm, promise, "The derived key algorithm has no key length", "OperationError");
        }
        goto done;
    }
    if (!crypto_web_secret_params(vm, roots[1], *derived, true, hash, bits, &has_bits)) goto done;
    if (crypto_web_is_aes(*derived) && !has_bits) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "AES key derivation requires a length");
        goto done;
    }
    if (crypto_web_is_aes(*derived) && *bits != 128 && *bits != 192 && *bits != 256) {
        crypto_web_reject_dom(vm, promise, "Invalid key length", "OperationError");
        goto done;
    }
    if (!has_bits) *bits = (u32) crypto_web_hmac_block(*hash) * 8;
    result = true;
done:
    mal_gc_unroot(&root);
    return result;
}

static bool crypto_web_is_agreement(CryptoWebAsym kind);
static MalPkey *crypto_web_pkey(MalValue key);
static bool crypto_web_is_asym_key(MalValue key);
static bool crypto_web_is_private_key(MalValue key);
static bool crypto_web_is_agreement_key(MalValue key);
static bool crypto_web_kind_matches(u32 kind, CryptoWebAsym algorithm);

/* ECDH or X25519 deriveBits/deriveKey. `bits` is the requested length; without one deriveBits
 * returns the whole secret. A length beyond the secret is an OperationError and other lengths
 * truncate to whole bits. Like Node, the key checks reject at once and the agreement, with its
 * length check, runs as a job. */
static void crypto_web_agree(MalVm *vm, MalValue promise, CryptoWebAsym algorithm, MalValue base, MalValue peer,
    bool derive_key, bool has_bits, u32 bits, u8 derived, MalNodeCryptoStateKind derived_hash, bool extractable,
    MalValue usages) {
    MalValue roots[] = {promise, base, peer, usages};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalPkey *private_key = crypto_web_pkey(roots[1]);
    MalPkey *public_key = crypto_web_pkey(roots[2]);
    CryptoJob *job;
    if (private_key == nullptr || !crypto_web_kind_matches(mal_pkey_kind(private_key), algorithm)
        || !crypto_web_is_agreement_key(roots[1])) {
        crypto_web_reject_dom(vm, promise, "Key algorithm mismatch", "InvalidAccessError");
    } else if (public_key == nullptr || !crypto_web_kind_matches(mal_pkey_kind(public_key), algorithm)
        || !crypto_web_is_agreement_key(roots[2])) {
        crypto_web_reject_dom(vm, promise, "key algorithm mismatch", "InvalidAccessError");
    } else if (crypto_web_is_private_key(roots[2])) {
        crypto_web_reject_dom(vm, promise, "algorithm.public must be a public key", "InvalidAccessError");
    } else if (!crypto_web_is_private_key(roots[1])
        || !crypto_web_key_has_usage(roots[1], derive_key ? CRYPTO_WEB_DERIVE_KEY : CRYPTO_WEB_DERIVE_BITS)) {
        crypto_web_reject_dom(vm, promise, derive_key ? "baseKey does not have deriveKey usage"
            : "baseKey does not have deriveBits usage", "InvalidAccessError");
    } else if (mal_pkey_kind(private_key) != mal_pkey_kind(public_key)) {
        crypto_web_reject_dom(vm, promise, "Named curve mismatch", "InvalidAccessError");
    } else if ((job = crypto_job_new(vm, CRYPTO_JOB_AGREE, nullptr, CRYPTO_JOB_AGREE_SECRET)) == nullptr) {
        crypto_settle_with_completion(vm, promise);
    } else {
        job->pkey = private_key;
        job->peer = public_key;
        private_key = public_key = nullptr;
        job->sensitive = true;
        job->has_bits = has_bits;
        job->bits = bits;
        job->derive_key = derive_key;
        job->derived = derived;
        job->hash = derived_hash;
        job->extractable = extractable;
        crypto_job_dispatch(vm, promise, derive_key ? roots[3] : mal_value_new_undefined(), job);
    }
    mal_pkey_free(private_key);
    mal_pkey_free(public_key);
    mal_gc_unroot(&root);
}

/* deriveBits(algorithm, baseKey, length) and deriveKey(algorithm, baseKey, derivedKeyType,
 * extractable, keyUsages) over PBKDF2, HKDF, ECDH and X25519. */
static MalValue crypto_web_derive(MalVm *vm, const MalValue *args, i32 argc, bool derive_key) {
    enum { PROMISE, ALGORITHM, KEY, LENGTH, NAME, HASH, ITERATIONS, INFO, SALT, DERIVED, USAGES, CALLBACK, ROOT_COUNT };
    MalValue roots[ROOT_COUNT];
    for (usize i = 0; i < ROOT_COUNT; i++) roots[i] = mal_value_new_undefined();
    roots[PROMISE] = crypto_new_promise(vm);
    if (argc > 0) roots[ALGORITHM] = args[0];
    if (argc > 1) roots[KEY] = args[1];
    if (argc > 2) roots[derive_key ? DERIVED : LENGTH] = args[2];
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    u32 bits = 0, iterations = 0;
    u8 derived = 0, usages = 0;
    MalNodeCryptoStateKind hash = MAL_NODE_CRYPTO_SHA256, derived_hash = MAL_NODE_CRYPTO_SHA256;
    bool extractable = derive_key && argc > 3 && mal_value_is_truthy(args[3]);
    bool ok = true;
    char message[64];
    MalBufferSourceSpan salt, info;
    if (crypto_web_stored(roots[KEY]) == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "The key must be a CryptoKey");
        goto settle;
    }
    // Web IDL converts the arguments before the algorithms normalize.
    if (!derive_key && !mal_value_is_nil(roots[LENGTH]) && !crypto_web_uint32(vm, roots[LENGTH], &bits)) goto settle;
    if (derive_key && !crypto_web_usage_list(vm, argc > 4 ? args[4] : mal_value_new_undefined(), &roots[USAGES],
            &usages, false)) {
        goto settle;
    }
    roots[NAME] = mal_value_is_object(roots[ALGORITHM]) ? crypto_get(vm, roots[ALGORITHM], "name", &ok) : roots[ALGORITHM];
    if (!ok) goto settle;
    CryptoWebAsym agreement = mal_value_is_string(roots[NAME]) ? crypto_web_asym(vm, roots[NAME], &ok) : CRYPTO_WEB_NONE;
    if (crypto_web_is_agreement(agreement)) {
        // EcdhKeyDeriveParams: `public` converts first, then the derived key type normalizes.
        roots[SALT] = crypto_get(vm, roots[ALGORITHM], "public", &ok);
        if (!ok) goto settle;
        if (!crypto_web_is_asym_key(roots[SALT])) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "algorithm.public must be a CryptoKey");
            goto settle;
        }
        if (derive_key
            && !crypto_web_derived_type(vm, roots[PROMISE], roots[DERIVED], true, &derived, &derived_hash, &bits)) {
            if (vm->completion.kind == MAL_COMPLETION_THROW) goto settle;
            goto done;
        }
        bool has_bits = derive_key ? derived != CRYPTO_WEB_PBKDF2 && derived != CRYPTO_WEB_HKDF
            : !mal_value_is_nil(roots[LENGTH]);
        crypto_web_agree(vm, roots[PROMISE], agreement, roots[KEY], roots[SALT], derive_key, has_bits, bits, derived,
            derived_hash, extractable, roots[USAGES]);
        goto done;
    }
    u8 tag = crypto_web_secret_tag(vm, roots[NAME], &ok);
    if (tag != CRYPTO_WEB_PBKDF2 && tag != CRYPTO_WEB_HKDF) {
        crypto_web_reject_dom(vm, roots[PROMISE], "Unrecognized algorithm name", "NotSupportedError");
        goto done;
    }
    const char *name = crypto_web_secret_name(tag);
    // Pbkdf2Params and HkdfParams members convert in lexicographic order; the hash normalizes after.
    roots[HASH] = crypto_get(vm, roots[ALGORITHM], "hash", &ok);
    if (ok && mal_value_is_undefined(roots[HASH])) {
        snprintf(message, sizeof(message), "%s requires a hash", name);
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message);
        ok = false;
    }
    if (ok && tag == CRYPTO_WEB_HKDF) roots[INFO] = crypto_get(vm, roots[ALGORITHM], "info", &ok);
    if (ok && tag == CRYPTO_WEB_HKDF) ok = crypto_web_buffer_span(vm, roots[INFO], &info);
    if (ok && tag == CRYPTO_WEB_PBKDF2) roots[ITERATIONS] = crypto_get(vm, roots[ALGORITHM], "iterations", &ok);
    if (ok && tag == CRYPTO_WEB_PBKDF2) ok = crypto_web_uint32(vm, roots[ITERATIONS], &iterations);
    if (ok) roots[SALT] = crypto_get(vm, roots[ALGORITHM], "salt", &ok);
    if (ok) ok = crypto_web_buffer_span(vm, roots[SALT], &salt);
    if (ok && mal_value_is_object(roots[HASH])) roots[HASH] = crypto_get(vm, roots[HASH], "name", &ok);
    if (!ok) goto settle;
    if (!crypto_web_hash(roots[HASH], &hash)) {
        crypto_web_reject_dom(vm, roots[PROMISE], "Unrecognized hash", "NotSupportedError");
        goto done;
    }
    if (derive_key
        && !crypto_web_derived_type(vm, roots[PROMISE], roots[DERIVED], false, &derived, &derived_hash, &bits)) {
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto settle;
        goto done;
    }
    // Normalization runs user getters, which may detach the views read before them.
    if (!crypto_web_buffer_span(vm, roots[SALT], &salt)
        || (tag == CRYPTO_WEB_HKDF && !crypto_web_buffer_span(vm, roots[INFO], &info))) {
        goto settle;
    }
    MalArrayBufferObject *stored = crypto_web_stored(roots[KEY]);
    if ((u8) stored->data[0] != tag
        || !crypto_web_key_has_usage(roots[KEY], derive_key ? CRYPTO_WEB_DERIVE_KEY : CRYPTO_WEB_DERIVE_BITS)) {
        crypto_web_reject_dom(vm, roots[PROMISE], "Key algorithm or usage mismatch", "InvalidAccessError");
        goto done;
    }
    if (!derive_key && mal_value_is_nil(roots[LENGTH])) {
        snprintf(message, sizeof(message), "%s requires a bit length", name);
        crypto_web_reject_dom(vm, roots[PROMISE], message, "OperationError");
        goto done;
    }
    if (bits % 8 != 0 || (derive_key && bits == 0)
        || (tag == CRYPTO_WEB_PBKDF2 && (iterations == 0 || (bits > 0 && iterations > INT32_MAX)))
        || (tag == CRYPTO_WEB_HKDF && bits / 8 > 255 * crypto_digest_size(hash))) {
        snprintf(message, sizeof(message), "Invalid %s parameters", name);
        crypto_web_reject_dom(vm, roots[PROMISE], message, "OperationError");
        goto done;
    }
    if (bits == 0) {
        roots[CALLBACK] = mal_value_from_array_buffer_object(mal_array_buffer_object_new(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]), 0, 0, false, false));
        mal_promise_fulfill(vm, mal_value_to_promise_object(roots[PROMISE]), roots[CALLBACK]);
        goto done;
    }
    CryptoKdfJob *job = calloc(1, sizeof(*job));
    if (job == nullptr) {
        mal_vm_throw_allocation_error(vm);
        goto settle;
    }
    job->kind = tag == CRYPTO_WEB_HKDF ? CRYPTO_KDF_HKDF : CRYPTO_KDF_PBKDF2;
    job->digest = hash;
    job->iterations = iterations;
    job->length = bits / 8;
    usize password_length = stored->byte_length - CRYPTO_WEB_KEY_HEADER;
    job->password = malloc(password_length == 0 ? 1 : password_length);
    if (job->password != nullptr) {
        job->password_length = password_length;
        if (password_length > 0) memcpy(job->password, stored->data + CRYPTO_WEB_KEY_HEADER, password_length);
    }
    if (job->password == nullptr || !crypto_kdf_copy(vm, roots[SALT], "salt", &job->salt, &job->salt_length)
        || (tag == CRYPTO_WEB_HKDF && !crypto_kdf_copy(vm, roots[INFO], "info", &job->info, &job->info_length))) {
        crypto_kdf_job_free(job);
        if (vm->completion.kind != MAL_COMPLETION_THROW) mal_vm_throw_allocation_error(vm);
        goto settle;
    }
    MalValue slots[] = {roots[PROMISE], roots[USAGES],
        mal_value_from_i32((i32) ((u32) derived | (u32) derived_hash << 8 | (u32) extractable << 16))};
    roots[CALLBACK] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) (derive_key ? "deriveKey" : "deriveBits")), 2, crypto_web_derive_done,
        slots, countof(slots)));
    (void) crypto_kdf_finish(vm, job, roots[CALLBACK]);
    if (vm->completion.kind != MAL_COMPLETION_THROW) goto done;
settle:
    crypto_settle_with_completion(vm, roots[PROMISE]);
done:
    mal_gc_unroot(&root);
    return roots[PROMISE];
}

static MalValue mal_node_crypto_subtle_derive_bits(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) receiver; (void) nt; (void) callee;
    return crypto_web_derive(vm, args, argc, false);
}

static MalValue mal_node_crypto_subtle_derive_key(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) receiver; (void) nt; (void) callee;
    return crypto_web_derive(vm, args, argc, true);
}

/* An optional BufferSource dictionary member, resolved after every getter has run. */
static bool crypto_job_bytes_member(MalVm *vm, MalValue value, const char *name, MalBufferSourceSpan *span,
    bool *present) {
    *present = false;
    if (mal_value_is_undefined(value)) return true;
    if (!crypto_web_buffer_span(vm, value, span)) {
        char message[128];
        snprintf(message, sizeof(message), "The \"algorithm.%s\" property must be an instance of ArrayBuffer, Buffer, TypedArray, or DataView.", name);
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_TYPE");
        return false;
    }
    *present = true;
    return true;
}

/* WebCrypto's AES-CTR counts only in the low `counter_bits` of the counter block and wraps them
 * without carrying into the nonce, while the cipher increments all 128 bits. Sets `*split` to
 * the bytes processed before that wrap (all of `length` when none happens); false when the
 * data needs more blocks than the counter space holds. */
static bool crypto_web_ctr_split(const u8 counter[16], u32 counter_bits, usize length, usize *split) {
    u64 blocks = ((u64) length + 15) / 16;
    u64 low = 0;
    for (usize i = 8; i < 16; i++) low = low << 8 | counter[i];
    // Blocks left before the wrap, saturated; the data never needs anywhere near 2^64.
    u64 remaining;
    if (counter_bits < 64) {
        u64 space = (u64) 1 << counter_bits;
        if (blocks > space) return false;
        remaining = space - (low & (space - 1));
    } else {
        bool high_full = true;
        for (u32 bit = 64; bit < counter_bits; bit++) {
            if ((counter[15 - bit / 8] >> (bit % 8) & 1) == 0) high_full = false;
        }
        remaining = high_full && low != 0 ? (u64) 0 - low : UINT64_MAX;
    }
    *split = blocks > remaining ? (usize) remaining * 16 : length;
    return true;
}

/* Runs the AES algorithm `tag` that args[0] names over args {algorithm, key, data} and settles
 * `promise`. `wrapping` is the cipher step of wrapKey and unwrapKey: it also takes AES-KW and
 * requires the wrapKey or unwrapKey usage instead of encrypt or decrypt. */
static void crypto_web_aes_run(MalVm *vm, MalValue promise, u8 tag, const MalValue *args, i32 argc, bool encrypt,
    bool wrapping) {
    MalValue roots[] = {promise, argc > 0 ? args[0] : mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    CryptoJob *job = nullptr;
    // Unwrapped bytes are key material.
    bool sensitive = wrapping && !encrypt;
    bool ok = true;
    bool gcm = tag == CRYPTO_WEB_AES_GCM;
    bool ctr = tag == CRYPTO_WEB_AES_CTR;
    MalValue key = argc > 1 ? args[1] : mal_value_new_undefined();
    MalPropertyLookup lookup = {0};
    if (mal_value_is_object(key)) {
        lookup = mal_object_get_own(mal_value_to_object(key),
            (MalKey) {.kind = MAL_KEY_SYMBOL, .value = crypto_crypto_key_symbol});
    }
    if (!lookup.present || !mal_value_is_array_buffer_object(lookup.desc.value)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"key\" argument must be an instance of CryptoKey.", "ERR_INVALID_ARG_TYPE");
        crypto_settle_with_completion(vm, roots[0]);
        goto done;
    }
    MalArrayBufferObject *stored = mal_value_to_array_buffer_object(lookup.desc.value);
    u8 usage = wrapping ? (encrypt ? CRYPTO_WEB_WRAP_KEY : CRYPTO_WEB_UNWRAP_KEY)
        : encrypt ? CRYPTO_WEB_ENCRYPT : CRYPTO_WEB_DECRYPT;
    if ((u8) stored->data[0] != tag || !crypto_web_key_has_usage(key, usage)) {
        crypto_web_reject_dom(vm, roots[0], "Key algorithm mismatch", "InvalidAccessError");
        goto done;
    }
    if (tag == CRYPTO_WEB_AES_KW) {
        MalBufferSourceSpan data;
        roots[2] = argc > 2 ? args[2] : mal_value_new_undefined();
        if (!crypto_web_buffer_span(vm, roots[2], &data)) {
            crypto_settle_with_completion(vm, roots[0]);
            goto done;
        }
        // RFC 3394 works on 64-bit blocks and wraps at least two of them.
        if (data.length % 8 != 0 || data.length < (encrypt ? 16u : 24u) || data.length > UINT32_MAX - 8) {
            crypto_web_reject_dom(vm, roots[0], "The operation failed for an operation-specific reason", "OperationError");
            goto done;
        }
        job = crypto_job_new(vm, CRYPTO_JOB_AES_KW, &data, encrypt ? data.length + 8 : data.length - 8);
        if (job == nullptr || !crypto_job_bytes_copy(&job->key, stored->data + CRYPTO_WEB_KEY_HEADER,
                stored->byte_length - CRYPTO_WEB_KEY_HEADER)) {
            if (job != nullptr) mal_vm_throw_allocation_error(vm);
            crypto_settle_with_completion(vm, roots[0]);
            goto done;
        }
        job->encrypt = encrypt;
        job->sensitive = sensitive;
        crypto_job_dispatch(vm, roots[0], mal_value_new_undefined(), job);
        job = nullptr;
        goto done;
    }
    if (gcm) roots[4] = crypto_get(vm, roots[1], "additionalData", &ok);
    if (ok) roots[3] = crypto_get(vm, roots[1], ctr ? "counter" : "iv", &ok);
    if (ok && (gcm || ctr)) roots[5] = crypto_get(vm, roots[1], ctr ? "length" : "tagLength", &ok);
    if (!ok) { crypto_settle_with_completion(vm, roots[0]); goto done; }
    u32 tag_bits = 128, counter_bits = 0;
    if ((gcm && !mal_value_is_undefined(roots[5]) && !crypto_web_uint32(vm, roots[5], &tag_bits))
        || (ctr && !crypto_web_uint32(vm, roots[5], &counter_bits))) {
        crypto_settle_with_completion(vm, roots[0]);
        goto done;
    }
    if (tag_bits > 255 || counter_bits > 255) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Value is outside the octet range");
        crypto_settle_with_completion(vm, roots[0]);
        goto done;
    }
    if (gcm && !(tag_bits == 32 || tag_bits == 64 || tag_bits == 96 || tag_bits == 104 || tag_bits == 112
            || tag_bits == 120 || tag_bits == 128)) {
        char message[64];
        snprintf(message, sizeof(message), "%u is not a valid AES-GCM tag length", (unsigned) tag_bits);
        crypto_web_reject_dom(vm, roots[0], message, "OperationError");
        goto done;
    }
    if (ctr && (counter_bits == 0 || counter_bits > 128)) {
        crypto_web_reject_dom(vm, roots[0], "AES-CTR counter length must be between 1 and 128 bits", "OperationError");
        goto done;
    }
    usize tag_length = gcm ? tag_bits / 8 : 0;
    MalBufferSourceSpan iv, aad, data;
    bool has_iv, has_aad;
    if (!crypto_job_bytes_member(vm, roots[3], ctr ? "counter" : "iv", &iv, &has_iv)
        || !crypto_job_bytes_member(vm, roots[4], "additionalData", &aad, &has_aad)) {
        crypto_settle_with_completion(vm, roots[0]);
        goto done;
    }
    if (!has_iv) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, ctr ? "AES-CTR requires a counter" : "AES requires an IV");
        crypto_settle_with_completion(vm, roots[0]);
        goto done;
    }
    roots[2] = argc > 2 ? args[2] : mal_value_new_undefined();
    if (!crypto_web_buffer_span(vm, roots[2], &data)) {
        crypto_settle_with_completion(vm, roots[0]);
        goto done;
    }
    if ((!gcm && iv.length != 16) || (!encrypt && data.length < tag_length)) {
        crypto_web_reject_dom(vm, roots[0], "The operation failed for an operation-specific reason", "OperationError");
        goto done;
    }
    // All member getters have run, so the spans are copied as they stand now.
    usize key_length = stored->byte_length - CRYPTO_WEB_KEY_HEADER;
    usize body = encrypt ? data.length : data.length - tag_length;
    usize split = body;
    if (ctr && !crypto_web_ctr_split((const u8 *) iv.data, counter_bits, body, &split)) {
        crypto_web_reject_dom(vm, roots[0], "The AES-CTR counter would repeat", "OperationError");
        goto done;
    }
    // The result ArrayBuffer has a u32 length; a longer output would silently lose its tag.
    bool in_place = gcm || ctr;
    job = body <= UINT32_MAX - 32
        ? crypto_job_new(vm, CRYPTO_JOB_AES, in_place ? nullptr : &data, (in_place ? data.length : body) + 32)
        : nullptr;
    if (body > UINT32_MAX - 32) mal_vm_throw_allocation_error(vm);
    if (job == nullptr) {
        crypto_settle_with_completion(vm, roots[0]);
        goto done;
    }
    if (in_place) {
        mal_buffer_source_span_read(&data, 0, job->output, data.length);
        job->in_place = true;
        job->in_place_length = data.length;
    }
    job->cipher_storage = crypto_cipher_storage(mal_cipher_state_size());
    if (job->cipher_storage == nullptr
        || !crypto_job_bytes_copy(&job->key, stored->data + CRYPTO_WEB_KEY_HEADER, key_length)
        || !crypto_job_bytes_copy(&job->iv, iv.data, iv.length)
        || (has_aad && !crypto_job_bytes_copy(&job->aad, aad.data, aad.length))) {
        mal_vm_throw_allocation_error(vm);
        crypto_settle_with_completion(vm, roots[0]);
        goto done;
    }
    job->cipher = (gcm ? 7 : ctr ? 4 : 1) + (key_length == 16 ? 0 : key_length == 24 ? 1 : 2);
    job->encrypt = encrypt;
    job->sensitive = sensitive;
    job->has_aad = has_aad;
    job->tag_length = tag_length;
    job->counter_bits = counter_bits;
    job->split = split;
    crypto_job_dispatch(vm, roots[0], mal_value_new_undefined(), job);
    job = nullptr;
done:
    crypto_job_free(job);
    mal_gc_unroot(&root);
}

static MalPkey *crypto_web_pkey(MalValue key);
static bool crypto_web_param_hash(MalVm *vm, MalValue parameters, MalNodeCryptoStateKind *kind);
static u32 crypto_web_pkey_hash(MalNodeCryptoStateKind kind);
static CryptoWebAsym crypto_web_asym(MalVm *vm, MalValue algorithm, bool *ok);

/* RSA-OAEP over args {algorithm, key, data}, settling `promise`; `wrapping` is the cipher step of
 * wrapKey and unwrapKey and requires their usages instead of encrypt or decrypt. */
static void crypto_web_rsa_oaep_run(MalVm *vm, MalValue promise, const MalValue *args, i32 argc, bool encrypt,
    bool wrapping) {
    enum { PROMISE, ALGORITHM, KEY, DATA, LABEL, KEY_ALGORITHM, ROOT_COUNT };
    MalValue roots[ROOT_COUNT];
    for (usize i = 0; i < ROOT_COUNT; i++) roots[i] = mal_value_new_undefined();
    roots[PROMISE] = promise;
    for (i32 i = 0; i < 3 && i < argc; i++) roots[ALGORITHM + i] = args[i];
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalPkey *key = nullptr;
    CryptoJob *job = nullptr;
    bool ok = true;
    if (mal_value_is_object(roots[ALGORITHM])) roots[LABEL] = crypto_get(vm, roots[ALGORITHM], "label", &ok);
    if (!ok) goto settle;
    if (!mal_value_is_undefined(roots[LABEL]) && !crypto_is_byte_source(roots[LABEL])) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Failed to normalize algorithm: label in passed algorithm is not instance of ArrayBuffer, Buffer, "
            "TypedArray, or DataView.", "ERR_INVALID_ARG_TYPE");
        goto settle;
    }
    MalArrayBufferObject *stored = crypto_web_stored(roots[KEY]);
    if (stored == nullptr) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"key\" argument must be an instance of CryptoKey.", "ERR_INVALID_ARG_TYPE");
        goto settle;
    }
    u8 tag = (u8) stored->data[0];
    if (tag != CRYPTO_WEB_CRYPT_PRIVATE && tag != CRYPTO_WEB_CRYPT_PUBLIC) {
        crypto_web_reject_dom(vm, roots[PROMISE], "Key algorithm mismatch", "InvalidAccessError");
        goto done;
    }
    u8 usage = wrapping ? (encrypt ? CRYPTO_WEB_WRAP_KEY : CRYPTO_WEB_UNWRAP_KEY)
        : encrypt ? CRYPTO_WEB_ENCRYPT : CRYPTO_WEB_DECRYPT;
    if (tag != (encrypt ? CRYPTO_WEB_CRYPT_PUBLIC : CRYPTO_WEB_CRYPT_PRIVATE) || !crypto_web_key_has_usage(roots[KEY], usage)) {
        char message[48];
        snprintf(message, sizeof(message), "Unable to use this key to %s",
            wrapping ? (encrypt ? "wrapKey" : "unwrapKey") : encrypt ? "encrypt" : "decrypt");
        crypto_web_reject_dom(vm, roots[PROMISE], message, "InvalidAccessError");
        goto done;
    }
    MalNodeCryptoStateKind hash = MAL_NODE_CRYPTO_SHA256;
    roots[KEY_ALGORITHM] = crypto_get(vm, roots[KEY], "algorithm", &ok);
    if (!ok) goto settle;
    (void) crypto_web_param_hash(vm, roots[KEY_ALGORITHM], &hash);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto settle;
    // Spans are taken last: the getters above may run user code that detaches a buffer.
    MalBufferSourceSpan data, label = {0};
    if (!crypto_web_buffer_span(vm, roots[DATA], &data)) goto settle;
    if (!mal_value_is_undefined(roots[LABEL]) && mal_buffer_source_span(roots[LABEL], &label) != MAL_BUFFER_SOURCE_SPAN_OK) {
        label = (MalBufferSourceSpan) {0};
    }
    key = crypto_web_pkey(roots[KEY]);
    if (key == nullptr) {
        crypto_web_reject_dom(vm, roots[PROMISE], "The operation failed for an operation-specific reason", "OperationError");
        goto done;
    }
    job = crypto_job_new(vm, CRYPTO_JOB_RSA_OAEP, &data, (mal_pkey_modulus_bits(key) + 7) / 8);
    if (job == nullptr) goto settle;
    if (!crypto_job_bytes_copy(&job->iv, label.data, label.length)) {
        mal_vm_throw_allocation_error(vm);
        goto settle;
    }
    job->pkey = key;
    key = nullptr;
    job->pkey_hash = crypto_web_pkey_hash(hash);
    job->encrypt = encrypt;
    job->sensitive = !encrypt;
    crypto_job_dispatch(vm, roots[PROMISE], mal_value_new_undefined(), job);
    job = nullptr;
    goto done;
settle:
    crypto_settle_with_completion(vm, roots[PROMISE]);
done:
    crypto_job_free(job);
    mal_pkey_free(key);
    mal_gc_unroot(&root);
}

/* encrypt and decrypt, or unwrapKey's cipher step when `wrapping`. */
static MalValue crypto_web_cipher(MalVm *vm, const MalValue *args, i32 argc, bool encrypt, bool wrapping) {
    MalValue promise = crypto_new_promise(vm);
    MalRootSpan root;
    mal_gc_root(&root, &promise, 1);
    bool ok = true;
    MalValue algorithm = argc > 0 ? args[0] : mal_value_new_undefined();
    u8 tag = crypto_web_secret_tag(vm, algorithm, &ok);
    if (ok && tag == 0 && crypto_web_asym(vm, algorithm, &ok) == CRYPTO_WEB_RSA_OAEP) {
        crypto_web_rsa_oaep_run(vm, promise, args, argc, encrypt, wrapping);
    } else if (!ok) {
        crypto_settle_with_completion(vm, promise);
    } else if (!crypto_web_is_aes(tag) || (tag == CRYPTO_WEB_AES_KW && !wrapping)) {
        crypto_web_reject_dom(vm, promise, "Unrecognized algorithm name", "NotSupportedError");
    } else {
        crypto_web_aes_run(vm, promise, tag, args, argc, encrypt, wrapping);
    }
    mal_gc_unroot(&root);
    return promise;
}

static MalValue mal_node_crypto_subtle_encrypt(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    return crypto_web_cipher(vm, args, argc, true, false);
}

static MalValue mal_node_crypto_subtle_decrypt(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    return crypto_web_cipher(vm, args, argc, false, false);
}

static void crypto_web_import_asym(MalVm *vm, MalValue promise, CryptoWebAsym algorithm, const MalValue *args,
    i32 argc);
static void crypto_web_sign_asym(MalVm *vm, MalValue promise, CryptoWebAsym algorithm, MalValue parameters,
    MalValue key_value, MalValue data, MalValue signature);
static bool crypto_web_is_asym_key(MalValue key);

static MalValue mal_node_crypto_subtle_import_key(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue roots[] = {crypto_new_promise(vm), argc > 2 ? args[2] : mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = true;
    roots[2] = mal_value_is_object(roots[1]) ? crypto_get(vm, roots[1], "name", &ok) : roots[1];
    CryptoWebAsym asymmetric = ok ? crypto_web_asym(vm, roots[2], &ok) : CRYPTO_WEB_NONE;
    u8 secret = ok && asymmetric == CRYPTO_WEB_NONE ? crypto_web_secret_tag(vm, roots[2], &ok) : 0;
    if (!ok) {
        crypto_settle_with_completion(vm, roots[0]);
    } else if (asymmetric != CRYPTO_WEB_NONE) {
        crypto_web_import_asym(vm, roots[0], asymmetric, args, argc);
    } else if (secret != 0) {
        crypto_web_import_secret(vm, roots[0], secret, args, argc);
    } else {
        crypto_web_reject_dom(vm, roots[0], "Unrecognized algorithm name", "NotSupportedError");
    }
    mal_gc_unroot(&root);
    return roots[0];
}

/* The HMAC job for sign/verify, or null with the promise already rejected. */
static CryptoJob *crypto_web_hmac(MalVm *vm, MalValue promise, const MalValue *args, i32 argc, i32 data_index) {
    bool ok = true;
    if (!crypto_web_is_hmac(vm, argc > 0 ? args[0] : mal_value_new_undefined(), &ok)) {
        if (!ok) crypto_settle_with_completion(vm, promise);
        else crypto_web_reject_dom(vm, promise, "Unrecognized algorithm name", "NotSupportedError");
        return nullptr;
    }
    MalValue key = argc > 1 ? args[1] : mal_value_new_undefined();
    MalPropertyLookup lookup = {0};
    if (mal_value_is_object(key)) {
        lookup = mal_object_get_own(mal_value_to_object(key),
            (MalKey) {.kind = MAL_KEY_SYMBOL, .value = crypto_crypto_key_symbol});
    }
    if (!lookup.present || !mal_value_is_array_buffer_object(lookup.desc.value)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"key\" argument must be an instance of CryptoKey.", "ERR_INVALID_ARG_TYPE");
        crypto_settle_with_completion(vm, promise);
        return nullptr;
    }
    MalValue data = argc > data_index ? args[data_index] : mal_value_new_undefined();
    MalBufferSourceSpan span;
    if (!crypto_is_byte_source(data) || mal_buffer_source_span(data, &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"data\" argument must be an instance of ArrayBuffer, Buffer, TypedArray, or DataView.",
            "ERR_INVALID_ARG_TYPE");
        crypto_settle_with_completion(vm, promise);
        return nullptr;
    }
    MalArrayBufferObject *stored = mal_value_to_array_buffer_object(lookup.desc.value);
    bool verify = data_index == 3;
    if ((u8) stored->data[0] >= CRYPTO_WEB_AES_GCM
        || !crypto_web_key_has_usage(key, verify ? CRYPTO_WEB_VERIFY : CRYPTO_WEB_SIGN)) {
        crypto_web_reject_dom(vm, promise, "Key algorithm mismatch", "InvalidAccessError");
        return nullptr;
    }
    MalNodeCryptoStateKind kind = (MalNodeCryptoStateKind) (u8) stored->data[0];
    CryptoJob *job = crypto_job_new(vm, CRYPTO_JOB_HMAC, &span, verify ? 0 : crypto_digest_size(kind));
    if (job != nullptr && !crypto_job_bytes_copy(&job->key, stored->data + CRYPTO_WEB_KEY_HEADER,
            stored->byte_length - CRYPTO_WEB_KEY_HEADER)) {
        crypto_job_free(job);
        job = nullptr;
        mal_vm_throw_allocation_error(vm);
    }
    if (job == nullptr) {
        crypto_settle_with_completion(vm, promise);
        return nullptr;
    }
    job->hash = kind;
    job->verify = verify;
    return job;
}

static MalValue mal_node_crypto_subtle_sign(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue roots[] = {crypto_new_promise(vm)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = true;
    CryptoWebAsym asymmetric = crypto_web_asym(vm, argc > 0 ? args[0] : mal_value_new_undefined(), &ok);
    if (asymmetric != CRYPTO_WEB_NONE && argc > 1 && crypto_web_is_asym_key(args[1])) {
        crypto_web_sign_asym(vm, roots[0], asymmetric, args[0], args[1], argc > 2 ? args[2] : mal_value_new_undefined(),
            mal_value_new_undefined());
        mal_gc_unroot(&root);
        return roots[0];
    }
    CryptoJob *job = crypto_web_hmac(vm, roots[0], args, argc, 2);
    if (job != nullptr) crypto_job_dispatch(vm, roots[0], mal_value_new_undefined(), job);
    mal_gc_unroot(&root);
    return roots[0];
}

static MalValue mal_node_crypto_subtle_verify(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue roots[] = {crypto_new_promise(vm)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = true;
    CryptoWebAsym asymmetric = crypto_web_asym(vm, argc > 0 ? args[0] : mal_value_new_undefined(), &ok);
    if (asymmetric != CRYPTO_WEB_NONE && argc > 1 && crypto_web_is_asym_key(args[1])) {
        crypto_web_sign_asym(vm, roots[0], asymmetric, args[0], args[1], argc > 3 ? args[3] : mal_value_new_undefined(),
            argc > 2 ? args[2] : mal_value_new_null());
        mal_gc_unroot(&root);
        return roots[0];
    }
    MalValue signature = argc > 2 ? args[2] : mal_value_new_undefined();
    MalBufferSourceSpan expected;
    CryptoJobBytes copy = {0};
    if (!crypto_is_byte_source(signature) || mal_buffer_source_span(signature, &expected) != MAL_BUFFER_SOURCE_SPAN_OK) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"signature\" argument must be an instance of ArrayBuffer, Buffer, TypedArray, or DataView.",
            "ERR_INVALID_ARG_TYPE");
        crypto_settle_with_completion(vm, roots[0]);
    } else if (!crypto_job_bytes_copy(&copy, expected.data, expected.length)) {
        // Copied before the algorithm's getters run, which could detach the signature's buffer.
        mal_vm_throw_allocation_error(vm);
        crypto_settle_with_completion(vm, roots[0]);
    } else {
        CryptoJob *job = crypto_web_hmac(vm, roots[0], args, argc, 3);
        if (job != nullptr) {
            job->expected = copy;
            copy = (CryptoJobBytes) {0};
            crypto_job_dispatch(vm, roots[0], mal_value_new_undefined(), job);
        }
    }
    crypto_job_bytes_dispose(&copy);
    mal_gc_unroot(&root);
    return roots[0];
}

/* OpenSSL errors carry the library and reason next to the code. */
/* An error raised by OpenSSL inside Node's C++ layer: a plain Error with library, reason and code, in that order. */
static MalValue crypto_openssl_error(MalVm *vm, const char *message, const char *code, const char *library,
    const char *reason) {
    MalValue roots[] = {mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) message)),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_builtin_new_error(
        vm, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ERROR_PROTOTYPE]), roots[0]);
    if (mal_value_is_object(roots[1])) {
        crypto_define_ascii(vm, mal_value_to_object(roots[1]), "library", library);
        crypto_define_ascii(vm, mal_value_to_object(roots[1]), "reason", reason);
        crypto_define_ascii(vm, mal_value_to_object(roots[1]), "code", code);
    }
    mal_gc_unroot(&root);
    return roots[1];
}

static void crypto_throw_openssl(MalVm *vm, const char *message, const char *code, const char *library,
    const char *reason) {
    MalValue error = crypto_openssl_error(vm, message, code, library, reason);
    if (mal_value_is_object(error)) vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = error};
}

/* ---------------------------------------------------------------------------
 * Cipheriv / Decipheriv over the streaming Rust ciphers.
 * --------------------------------------------------------------------------- */

typedef struct {
    const char *name;
    const char *info_name;
    const char *mode;
    u32 kind;
    u8 key_length;
    u8 iv_length;
    u8 block_size;
    i32 nid;
} CryptoCipherSpec;

/* Sorted as Node's getCiphers() lists them, aliases included; an alias names its cipher in
 * info_name. An iv_length of 0 takes no IV. */
static const CryptoCipherSpec CRYPTO_CIPHERS[] = {
    {"aes-128-cbc", "aes-128-cbc", "cbc", 1, 16, 16, 16, 419},
    {"aes-128-ccm", "id-aes128-ccm", "ccm", 14, 16, 12, 1, 896},
    {"aes-128-cfb", "aes-128-cfb", "cfb", 17, 16, 16, 1, 421},
    {"aes-128-cfb1", "aes-128-cfb1", "cfb", 23, 16, 16, 1, 650},
    {"aes-128-cfb8", "aes-128-cfb8", "cfb", 20, 16, 16, 1, 653},
    {"aes-128-ctr", "aes-128-ctr", "ctr", 4, 16, 16, 1, 904},
    {"aes-128-ecb", "aes-128-ecb", "ecb", 11, 16, 0, 16, 418},
    {"aes-128-gcm", "id-aes128-gcm", "gcm", 7, 16, 12, 1, 895},
    {"aes-128-ofb", "aes-128-ofb", "ofb", 26, 16, 16, 1, 420},
    {"aes-192-cbc", "aes-192-cbc", "cbc", 2, 24, 16, 16, 423},
    {"aes-192-ccm", "id-aes192-ccm", "ccm", 15, 24, 12, 1, 899},
    {"aes-192-cfb", "aes-192-cfb", "cfb", 18, 24, 16, 1, 425},
    {"aes-192-cfb1", "aes-192-cfb1", "cfb", 24, 24, 16, 1, 651},
    {"aes-192-cfb8", "aes-192-cfb8", "cfb", 21, 24, 16, 1, 654},
    {"aes-192-ctr", "aes-192-ctr", "ctr", 5, 24, 16, 1, 905},
    {"aes-192-ecb", "aes-192-ecb", "ecb", 12, 24, 0, 16, 422},
    {"aes-192-gcm", "id-aes192-gcm", "gcm", 8, 24, 12, 1, 898},
    {"aes-192-ofb", "aes-192-ofb", "ofb", 27, 24, 16, 1, 424},
    {"aes-256-cbc", "aes-256-cbc", "cbc", 3, 32, 16, 16, 427},
    {"aes-256-ccm", "id-aes256-ccm", "ccm", 16, 32, 12, 1, 902},
    {"aes-256-cfb", "aes-256-cfb", "cfb", 19, 32, 16, 1, 429},
    {"aes-256-cfb1", "aes-256-cfb1", "cfb", 25, 32, 16, 1, 652},
    {"aes-256-cfb8", "aes-256-cfb8", "cfb", 22, 32, 16, 1, 655},
    {"aes-256-ctr", "aes-256-ctr", "ctr", 6, 32, 16, 1, 906},
    {"aes-256-ecb", "aes-256-ecb", "ecb", 13, 32, 0, 16, 426},
    {"aes-256-gcm", "id-aes256-gcm", "gcm", 9, 32, 12, 1, 901},
    {"aes-256-ofb", "aes-256-ofb", "ofb", 28, 32, 16, 1, 428},
    {"aes128", "aes-128-cbc", "cbc", 1, 16, 16, 16, 419},
    {"aes192", "aes-192-cbc", "cbc", 2, 24, 16, 16, 423},
    {"aes256", "aes-256-cbc", "cbc", 3, 32, 16, 16, 427},
    {"chacha20-poly1305", "chacha20-poly1305", "stream", 10, 32, 12, 0, 1018},
    {"des-ede", "des-ede", "ecb", 36, 16, 0, 8, 32},
    {"des-ede-cbc", "des-ede-cbc", "cbc", 35, 16, 8, 8, 43},
    {"des-ede-cfb", "des-ede-cfb", "cfb", 37, 16, 8, 1, 60},
    {"des-ede-ecb", "des-ede", "ecb", 36, 16, 0, 8, 32},
    {"des-ede-ofb", "des-ede-ofb", "ofb", 38, 16, 8, 1, 62},
    {"des-ede3", "des-ede3", "ecb", 30, 24, 0, 8, 33},
    {"des-ede3-cbc", "des-ede3-cbc", "cbc", 29, 24, 8, 8, 44},
    {"des-ede3-cfb", "des-ede3-cfb", "cfb", 31, 24, 8, 1, 61},
    {"des-ede3-cfb1", "des-ede3-cfb1", "cfb", 34, 24, 8, 1, 658},
    {"des-ede3-cfb8", "des-ede3-cfb8", "cfb", 33, 24, 8, 1, 659},
    {"des-ede3-ecb", "des-ede3", "ecb", 30, 24, 0, 8, 33},
    {"des-ede3-ofb", "des-ede3-ofb", "ofb", 32, 24, 8, 1, 63},
    {"des3", "des-ede3-cbc", "cbc", 29, 24, 8, 8, 44},
    {"id-aes128-ccm", "id-aes128-ccm", "ccm", 14, 16, 12, 1, 896},
    {"id-aes128-gcm", "id-aes128-gcm", "gcm", 7, 16, 12, 1, 895},
    {"id-aes192-ccm", "id-aes192-ccm", "ccm", 15, 24, 12, 1, 899},
    {"id-aes192-gcm", "id-aes192-gcm", "gcm", 8, 24, 12, 1, 898},
    {"id-aes256-ccm", "id-aes256-ccm", "ccm", 16, 32, 12, 1, 902},
    {"id-aes256-gcm", "id-aes256-gcm", "gcm", 9, 32, 12, 1, 901},
};

/*
 * OpenSSL 3 still knows these ciphers but keeps them in the legacy provider, which Node doesn't load: Node checks
 * their IV length before initialisation fails as unsupported.
 */
typedef struct {
    const char *name;
    u8 iv_length;
} CryptoLegacyCipher;

static const CryptoLegacyCipher CRYPTO_LEGACY_CIPHERS[] = {{"bf", 8}, {"bf-cbc", 8}, {"bf-cfb", 8}, {"bf-ecb", 0}, {"bf-ofb", 8}, {"blowfish", 8}, {"cast", 8}, {"cast-cbc", 8}, {"cast5-cbc", 8}, {"cast5-cfb", 8}, {"cast5-ecb", 0}, {"cast5-ofb", 8}, {"des", 8}, {"des-cbc", 8}, {"des-cfb", 8}, {"des-cfb1", 8}, {"des-cfb8", 8}, {"des-ecb", 0}, {"des-ofb", 8}, {"desx", 8}, {"desx-cbc", 8}, {"idea", 8}, {"idea-cbc", 8}, {"idea-cfb", 8}, {"idea-ecb", 0}, {"idea-ofb", 8}, {"rc2", 8}, {"rc2-128", 8}, {"rc2-40-cbc", 8}, {"rc2-64-cbc", 8}, {"rc2-cbc", 8}, {"rc2-cfb", 8}, {"rc2-ecb", 0}, {"rc2-ofb", 8}, {"rc4", 0}, {"rc4-40", 0}, {"rc4-hmac-md5", 0}, {"seed", 16}, {"seed-cbc", 16}, {"seed-cfb", 16}, {"seed-ecb", 0}, {"seed-ofb", 16}};

static const CryptoCipherSpec *crypto_cipher_spec(MalValue name) {
    if (!mal_value_is_string(name)) return nullptr;
    for (usize i = 0; i < countof(CRYPTO_CIPHERS); i++) {
        if (mal_string_equals_ascii_ci(mal_value_to_string(name), CRYPTO_CIPHERS[i].name)
            || mal_string_equals_ascii_ci(mal_value_to_string(name), CRYPTO_CIPHERS[i].info_name)) {
            return &CRYPTO_CIPHERS[i];
        }
    }
    return nullptr;
}

static bool crypto_cipher_is_ccm(const CryptoCipherSpec *spec) {
    return spec->kind >= 14 && spec->kind <= 16;
}

static bool crypto_cipher_is_aead(const CryptoCipherSpec *spec) {
    return (spec->kind >= 7 && spec->kind <= 10) || crypto_cipher_is_ccm(spec);
}

/* Precedes the Rust state inside one sensitive ArrayBuffer; 64 keeps it aligned. */
typedef struct {
    const CryptoCipherSpec *spec;
    bool encrypt;
    bool finalized;
    bool tag_ready;
    bool tag_set;
    u8 tag_length;
    u8 tag[16];
    /* Output bytes held back so string encodings concatenate like Node's StringDecoder. */
    u8 carry[4];
    u8 carry_length;
} CryptoCipherHeader;

#define CRYPTO_CIPHER_HEADER_BYTES 64
static_assert(sizeof(CryptoCipherHeader) <= CRYPTO_CIPHER_HEADER_BYTES, "cipher header outgrew its slot");

static CryptoCipherHeader *crypto_cipher_header(MalVm *vm, MalValue receiver) {
    if (crypto_keys_ready && mal_value_is_object(receiver)) {
        MalPropertyLookup lookup = mal_object_get_own(mal_value_to_object(receiver),
            (MalKey) {.kind = MAL_KEY_SYMBOL, .value = crypto_cipher_symbol});
        if (lookup.present && mal_value_is_array_buffer_object(lookup.desc.value)) {
            return (CryptoCipherHeader *) mal_value_to_array_buffer_object(lookup.desc.value)->data;
        }
    }
    crypto_throw(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Illegal invocation");
    return nullptr;
}

static MalCipher *crypto_cipher_state(CryptoCipherHeader *header) {
    return (MalCipher *) ((byte *) header + CRYPTO_CIPHER_HEADER_BYTES);
}

static void crypto_cipher_throw_status(MalVm *vm, i32 status) {
    switch (status) {
        case MAL_CIPHER_INVALID_KEY:
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid key length", "ERR_CRYPTO_INVALID_KEYLEN");
            break;
        case MAL_CIPHER_INVALID_IV:
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid initialization vector", "ERR_CRYPTO_INVALID_IV");
            break;
        case MAL_CIPHER_BAD_DECRYPT:
            crypto_throw_openssl(vm, "error:1C800064:Provider routines::bad decrypt", "ERR_OSSL_BAD_DECRYPT",
                "Provider routines", "bad decrypt");
            break;
        case MAL_CIPHER_WRONG_FINAL_BLOCK_LENGTH:
            crypto_throw_openssl(vm, "error:1C80006B:Provider routines::wrong final block length",
                "ERR_OSSL_WRONG_FINAL_BLOCK_LENGTH", "Provider routines", "wrong final block length");
            break;
        case MAL_CIPHER_AUTH_FAILED:
            crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Unsupported state or unable to authenticate data");
            break;
        case MAL_CIPHER_INVALID_MESSAGE_LENGTH:
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid message length",
                "ERR_CRYPTO_INVALID_MESSAGELEN");
            break;
        default:
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Invalid state", "ERR_CRYPTO_INVALID_STATE");
            break;
    }
}

/* Key, IV and data share Node's accepted shapes: strings, buffer sources, secret KeyObjects. */
static bool crypto_cipher_bytes(MalVm *vm, MalValue value, MalValue encoding, const char *name,
    MalBufferSourceSpan *span, byte **owned) {
    *owned = nullptr;
    const byte *key_data;
    usize key_length;
    if (crypto_secret_key_bytes(value, &key_data, &key_length)) {
        *span = (MalBufferSourceSpan) {.data = (byte *) key_data, .length = key_length};
        return true;
    }
    if (mal_value_is_string(value)) {
        usize length;
        *owned = mal_node_buffer_decode_string(vm, value, encoding, &length);
        if (*owned == nullptr) { mal_vm_throw_allocation_error(vm); return false; }
        *span = (MalBufferSourceSpan) {.data = *owned, .length = length};
        return true;
    }
    if (!crypto_is_byte_source(value)) {
        crypto_throw_arg_type(vm, name,
            "of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView", value);
        return false;
    }
    return crypto_byte_source_span(vm, value, name, span, owned);
}

static bool crypto_gcm_tag_length_valid(u32 length) {
    return length == 4 || length == 8 || (length >= 12 && length <= 16);
}

static bool crypto_ccm_tag_length_valid(u32 length) {
    return length >= 4 && length <= 16 && length % 2 == 0;
}

static MalValue crypto_cipher_create(MalVm *vm, const MalValue *args, i32 argc, bool encrypt) {
    MalValue undefined = mal_value_new_undefined();
    const CryptoCipherSpec *spec = crypto_cipher_spec(argc > 0 ? args[0] : undefined);
    if (spec == nullptr) {
        if (argc < 1 || !mal_value_is_string(args[0])) {
            crypto_throw_arg_type(vm, "cipher", "of type string", argc > 0 ? args[0] : undefined);
            return undefined;
        }
        for (usize i = 0; i < countof(CRYPTO_LEGACY_CIPHERS); i++) {
            if (!mal_string_equals_ascii_ci(mal_value_to_string(args[0]), CRYPTO_LEGACY_CIPHERS[i].name)) continue;
            MalValue iv_value = argc > 2 ? args[2] : undefined;
            usize iv_length = 0;
            if (!mal_value_is_null(iv_value)) {
                MalBufferSourceSpan iv;
                byte *owned_iv = nullptr;
                if (!crypto_cipher_bytes(vm, iv_value, undefined, "iv", &iv, &owned_iv)) return undefined;
                iv_length = iv.length;
                crypto_scrub_free(owned_iv, iv.length);
            }
            if (iv_length != CRYPTO_LEGACY_CIPHERS[i].iv_length) {
                mal_node_throw_plain_code(
                    vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid initialization vector", "ERR_CRYPTO_INVALID_IV");
                return undefined;
            }
            crypto_throw_openssl(vm, "error:0308010C:digital envelope routines::unsupported", "ERR_OSSL_EVP_UNSUPPORTED",
                "digital envelope routines", "unsupported");
            return undefined;
        }
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Unknown cipher", "ERR_CRYPTO_UNKNOWN_CIPHER");
        return undefined;
    }
    u32 tag_length = 16;
    bool tag_length_given = false;
    MalValue options = argc > 3 ? args[3] : undefined;
    if (mal_value_is_object(options)) {
        bool ok;
        MalValue requested = crypto_get(vm, options, "authTagLength", &ok);
        if (!ok) return undefined;
        if (!mal_value_is_undefined(requested) && crypto_cipher_is_aead(spec)) {
            f64 number = mal_ops_is_number(requested) ? mal_ops_number_as_f64(requested) : -1;
            bool valid = number >= 1 && number <= 16 && trunc(number) == number
                && (spec->kind == 10
                    || (crypto_cipher_is_ccm(spec) ? crypto_ccm_tag_length_valid((u32) number)
                                                   : crypto_gcm_tag_length_valid((u32) number)));
            if (!valid) {
                char text[64];
                if (!crypto_number_text(vm, requested, text, sizeof(text))) return undefined;
                char message[CRYPTO_MESSAGE_CAPACITY];
                snprintf(message, sizeof(message), "Invalid authentication tag length: %s", text);
                mal_node_throw_plain_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_CRYPTO_INVALID_AUTH_TAG");
                return undefined;
            }
            tag_length = (u32) number;
            tag_length_given = true;
        }
    }
    if (crypto_cipher_is_ccm(spec) && !tag_length_given) {
        char message[CRYPTO_MESSAGE_CAPACITY];
        char name[64] = "";
        crypto_copy_string(mal_value_to_string(args[0]), name, sizeof(name));
        snprintf(message, sizeof(message), "authTagLength required for %s", name);
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_CRYPTO_INVALID_AUTH_TAG");
        return undefined;
    }
    MalBufferSourceSpan key;
    MalBufferSourceSpan iv;
    byte *owned_key = nullptr;
    byte *owned_iv = nullptr;
    if (!crypto_cipher_bytes(vm, argc > 1 ? args[1] : undefined, undefined, "key", &key, &owned_key)) return undefined;
    MalValue iv_value = argc > 2 ? args[2] : undefined;
    // A cipher without an IV takes null in its place.
    bool no_iv = spec->iv_length == 0 && mal_value_is_null(iv_value);
    if (no_iv) {
        iv = (MalBufferSourceSpan) {.data = nullptr, .length = 0};
    } else if (mal_value_is_null(iv_value) || (mal_value_is_undefined(iv_value) && spec->iv_length != 0)) {
        crypto_scrub_free(owned_key, key.length);
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid initialization vector", "ERR_CRYPTO_INVALID_IV");
        return undefined;
    }
    if (!no_iv && !crypto_cipher_bytes(vm, iv_value, undefined, "iv", &iv, &owned_iv)) {
        crypto_scrub_free(owned_key, key.length);
        return undefined;
    }
    usize storage_size = CRYPTO_CIPHER_HEADER_BYTES + mal_cipher_state_size();
    byte *storage = crypto_cipher_storage(storage_size);
    if (storage == nullptr) {
        crypto_scrub_free(owned_key, key.length);
        crypto_scrub_free(owned_iv, iv.length);
        mal_vm_throw_allocation_error(vm);
        return undefined;
    }
    CryptoCipherHeader *header = (CryptoCipherHeader *) storage;
    *header = (CryptoCipherHeader) {.spec = spec, .encrypt = encrypt, .tag_length = (u8) tag_length};
    // Node checks the key before the IV; the Rust side reports whichever fails first the same way.
    i32 status = key.length != spec->key_length ? MAL_CIPHER_INVALID_KEY
        : mal_cipher_init((u8 *) storage + CRYPTO_CIPHER_HEADER_BYTES, mal_cipher_state_size(), spec->kind,
            encrypt, (const u8 *) key.data, key.length, (const u8 *) iv.data, iv.length);
    if (status == MAL_CIPHER_OK && crypto_cipher_is_ccm(spec)) {
        status = mal_cipher_set_tag_length(
            (MalCipher *) ((u8 *) storage + CRYPTO_CIPHER_HEADER_BYTES), tag_length);
    }
    crypto_scrub_free(owned_key, key.length);
    crypto_scrub_free(owned_iv, iv.length);
    if (status != MAL_CIPHER_OK) {
        crypto_scrub_free(storage, storage_size);
        crypto_cipher_throw_status(vm, status);
        return undefined;
    }
    MalValue roots[] = {mal_value_from_object(mal_object_new(&vm->heap, mal_value_to_object(
        encrypt ? crypto_cipheriv_prototype : crypto_decipheriv_prototype))), undefined};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_array_buffer_object(mal_array_buffer_object_adopt(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]), storage, (u32) storage_size, true));
    mal_object_set(mal_value_to_object(roots[0]), (MalKey) {.kind = MAL_KEY_SYMBOL, .value = crypto_cipher_symbol},
        roots[1]);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "_options",
        options, MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_gc_unroot(&root);
    return roots[0];
}

static MalValue mal_node_crypto_create_cipheriv(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    return crypto_cipher_create(vm, args, argc, true);
}

static MalValue mal_node_crypto_create_decipheriv(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    return crypto_cipher_create(vm, args, argc, false);
}

typedef enum { CRYPTO_CARRY_NONE, CRYPTO_CARRY_BASE64, CRYPTO_CARRY_UTF8 } CryptoCarryKind;

static CryptoCarryKind crypto_carry_kind(MalValue encoding) {
    if (!mal_value_is_string(encoding)) return CRYPTO_CARRY_NONE;
    MalString *name = mal_value_to_string(encoding);
    if (mal_string_equals_ascii_ci(name, "base64") || mal_string_equals_ascii_ci(name, "base64url")) {
        return CRYPTO_CARRY_BASE64;
    }
    if (mal_string_equals_ascii_ci(name, "utf8") || mal_string_equals_ascii_ci(name, "utf-8")) {
        return CRYPTO_CARRY_UTF8;
    }
    return CRYPTO_CARRY_NONE;
}

/* Bytes of an incomplete UTF-8 sequence at the end of `data`. */
static usize crypto_utf8_tail(const u8 *data, usize length) {
    for (usize back = 1; back <= 3 && back <= length; back++) {
        u8 byte_value = data[length - back];
        if ((byte_value & 0xc0) == 0x80) continue;
        usize need = byte_value >= 0xf0 ? 4 : byte_value >= 0xe0 ? 3 : byte_value >= 0xc0 ? 2 : 1;
        return need > back ? back : 0;
    }
    return 0;
}

/* Encodes `out` (which begins with any carried bytes) per Node's output encoding. */
static MalValue crypto_cipher_output(MalVm *vm, CryptoCipherHeader *header, u8 *out, usize length,
    MalValue encoding, bool last) {
    if (!mal_value_is_string(encoding) || !mal_node_buffer_encoding_is_known(encoding)
        || mal_string_equals_ascii_ci(mal_value_to_string(encoding), "buffer")) {
        return mal_node_buffer_from_owned_bytes(vm, (byte *) out, length);
    }
    usize keep = 0;
    CryptoCarryKind carry = crypto_carry_kind(encoding);
    if (!last && carry == CRYPTO_CARRY_BASE64) keep = length % 3;
    if (!last && carry == CRYPTO_CARRY_UTF8) keep = crypto_utf8_tail(out, length);
    memcpy(header->carry, out + length - keep, keep);
    header->carry_length = (u8) keep;
    MalValue result = mal_node_buffer_encode_bytes(vm, (const byte *) out, length - keep, encoding, false);
    free(out);
    return result;
}

static MalValue mal_node_crypto_cipher_update(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    CryptoCipherHeader *header = crypto_cipher_header(vm, receiver);
    if (header == nullptr) return mal_value_new_undefined();
    if (header->finalized) {
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Trying to add data in unsupported state");
        return mal_value_new_undefined();
    }
    MalValue data = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_string(data) && !crypto_is_byte_source(data)) {
        crypto_throw_arg_type(vm, "data",
            "of type string or an instance of Buffer, TypedArray, or DataView", data);
        return mal_value_new_undefined();
    }
    MalBufferSourceSpan span;
    byte *owned = nullptr;
    if (!crypto_cipher_bytes(vm, data, argc > 1 ? args[1] : mal_value_new_undefined(), "data", &span, &owned)) {
        return mal_value_new_undefined();
    }
    usize carried = header->carry_length;
    usize capacity = carried + span.length + 16;
    u8 *out = malloc(capacity);
    if (out == nullptr) {
        free(owned);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    memcpy(out, header->carry, carried);
    usize written = 0;
    i32 status = mal_cipher_update(crypto_cipher_state(header), (const u8 *) span.data, span.length,
        out + carried, capacity - carried, &written);
    free(owned);
    if (status != MAL_CIPHER_OK) {
        free(out);
        if (status == MAL_CIPHER_INVALID_STATE) {
            crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Trying to add data in unsupported state");
        } else {
            crypto_cipher_throw_status(vm, status);
        }
        return mal_value_new_undefined();
    }
    return crypto_cipher_output(vm, header, out, carried + written, argc > 2 ? args[2] : mal_value_new_undefined(),
        false);
}

static MalValue mal_node_crypto_cipher_final(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    CryptoCipherHeader *header = crypto_cipher_header(vm, receiver);
    if (header == nullptr) return mal_value_new_undefined();
    if (header->finalized) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Unsupported state", "ERR_CRYPTO_INVALID_STATE");
        return mal_value_new_undefined();
    }
    header->finalized = true;
    usize carried = header->carry_length;
    u8 *out = malloc(carried + 16);
    if (out == nullptr) { mal_vm_throw_allocation_error(vm); return mal_value_new_undefined(); }
    memcpy(out, header->carry, carried);
    header->carry_length = 0;
    usize written = 0;
    MalCipher *state = crypto_cipher_state(header);
    i32 status = crypto_cipher_is_aead(header->spec) && !header->encrypt && !header->tag_set
        ? MAL_CIPHER_AUTH_FAILED : mal_cipher_final(state, out + carried, 16, &written);
    if (status == MAL_CIPHER_OK && header->encrypt && crypto_cipher_is_aead(header->spec)) {
        status = mal_cipher_get_tag(state, header->tag, header->tag_length);
        header->tag_ready = status == MAL_CIPHER_OK;
    }
    if (status != MAL_CIPHER_OK) {
        free(out);
        crypto_cipher_throw_status(vm, status);
        return mal_value_new_undefined();
    }
    return crypto_cipher_output(vm, header, out, carried + written, argc > 0 ? args[0] : mal_value_new_undefined(),
        true);
}

static void crypto_cipher_invalid_state(MalVm *vm, const char *operation) {
    char message[96];
    snprintf(message, sizeof(message), "Invalid state for operation %s", operation);
    mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message, "ERR_CRYPTO_INVALID_STATE");
}

static MalValue mal_node_crypto_cipher_set_auto_padding(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    CryptoCipherHeader *header = crypto_cipher_header(vm, receiver);
    if (header == nullptr) return mal_value_new_undefined();
    bool padding = argc < 1 || mal_value_is_undefined(args[0]) || mal_value_is_truthy(args[0]);
    if (header->finalized || mal_cipher_set_padding(crypto_cipher_state(header), padding) != MAL_CIPHER_OK) {
        crypto_cipher_invalid_state(vm, "setAutoPadding");
        return mal_value_new_undefined();
    }
    return receiver;
}

static MalValue mal_node_crypto_cipher_set_aad(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    CryptoCipherHeader *header = crypto_cipher_header(vm, receiver);
    if (header == nullptr) return mal_value_new_undefined();
    MalValue data = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!crypto_is_byte_source(data)) {
        crypto_throw_arg_type(vm, "buffer", "an instance of ArrayBuffer, Buffer, TypedArray, or DataView", data);
        return mal_value_new_undefined();
    }
    // Node's getUIntOption: a present plaintextLength is a uint32; an absent one is -1.
    f64 plaintext_length = -1;
    MalValue options = argc > 1 ? args[1] : mal_value_new_undefined();
    if (mal_value_is_object(options)) {
        bool ok;
        MalValue value = crypto_get(vm, options, "plaintextLength", &ok);
        if (!ok) return mal_value_new_undefined();
        if (!mal_value_is_nil(value)) {
            f64 number = mal_ops_is_number(value) ? mal_ops_number_as_f64(value) : -1;
            if (!(number >= 0 && number <= 4294967295.0 && trunc(number) == number)) {
                crypto_throw_invalid_value(vm, "The property 'options.plaintextLength' is invalid.", value);
                return mal_value_new_undefined();
            }
            plaintext_length = number;
        }
    }
    MalCipher *state = crypto_cipher_state(header);
    if (crypto_cipher_is_ccm(header->spec) && !header->finalized) {
        if (plaintext_length < 0) {
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "options.plaintextLength required for CCM mode with AAD", "ERR_MISSING_ARGS");
            return mal_value_new_undefined();
        }
        i32 status = mal_cipher_set_message_length(state, (u64) plaintext_length);
        if (status == MAL_CIPHER_INVALID_MESSAGE_LENGTH) {
            crypto_cipher_throw_status(vm, status);
            return mal_value_new_undefined();
        }
        if (status != MAL_CIPHER_OK) {
            crypto_cipher_invalid_state(vm, "setAAD");
            return mal_value_new_undefined();
        }
    }
    MalBufferSourceSpan span;
    byte *owned = nullptr;
    if (!crypto_byte_source_span(vm, data, "buffer", &span, &owned)) return mal_value_new_undefined();
    i32 status = header->finalized || !crypto_cipher_is_aead(header->spec) ? MAL_CIPHER_INVALID_STATE
        : mal_cipher_set_aad(state, (const u8 *) span.data, span.length);
    free(owned);
    if (status != MAL_CIPHER_OK) {
        crypto_cipher_invalid_state(vm, "setAAD");
        return mal_value_new_undefined();
    }
    return receiver;
}

static MalValue mal_node_crypto_cipher_get_auth_tag(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    CryptoCipherHeader *header = crypto_cipher_header(vm, receiver);
    if (header == nullptr) return mal_value_new_undefined();
    if (!header->tag_ready) {
        crypto_cipher_invalid_state(vm, "getAuthTag");
        return mal_value_new_undefined();
    }
    byte *tag = malloc(header->tag_length);
    if (tag == nullptr) { mal_vm_throw_allocation_error(vm); return mal_value_new_undefined(); }
    memcpy(tag, header->tag, header->tag_length);
    return mal_node_buffer_from_owned_bytes(vm, tag, header->tag_length);
}

static MalValue mal_node_crypto_cipher_set_auth_tag(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    CryptoCipherHeader *header = crypto_cipher_header(vm, receiver);
    if (header == nullptr) return mal_value_new_undefined();
    MalValue data = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!crypto_is_byte_source(data)) {
        crypto_throw_arg_type(vm, "buffer", "an instance of Buffer, TypedArray, or DataView", data);
        return mal_value_new_undefined();
    }
    MalBufferSourceSpan span;
    byte *owned = nullptr;
    if (!crypto_byte_source_span(vm, data, "buffer", &span, &owned)) return mal_value_new_undefined();
    bool valid_length = header->spec->kind == 10 ? span.length >= 1 && span.length <= 16
        : crypto_cipher_is_ccm(header->spec) ? span.length == header->tag_length
        : crypto_gcm_tag_length_valid((u32) span.length);
    if (crypto_cipher_is_aead(header->spec) && !header->finalized && !header->tag_set && !valid_length) {
        free(owned);
        char message[96];
        snprintf(message, sizeof(message), "Invalid authentication tag length: %zu", span.length);
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_CRYPTO_INVALID_AUTH_TAG");
        return mal_value_new_undefined();
    }
    i32 status = header->finalized || header->tag_set || !crypto_cipher_is_aead(header->spec)
        ? MAL_CIPHER_INVALID_STATE
        : mal_cipher_set_tag(crypto_cipher_state(header), (const u8 *) span.data, span.length);
    free(owned);
    if (status != MAL_CIPHER_OK) {
        crypto_cipher_invalid_state(vm, "setAuthTag");
        return mal_value_new_undefined();
    }
    header->tag_set = true;
    return receiver;
}

static MalValue mal_node_crypto_get_cipher_info(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue query = argc > 0 ? args[0] : mal_value_new_undefined();
    const CryptoCipherSpec *spec = crypto_cipher_spec(query);
    for (usize i = 0; spec == nullptr && mal_ops_is_number(query) && i < countof(CRYPTO_CIPHERS); i++) {
        if (mal_ops_number_as_f64(query) == (f64) CRYPTO_CIPHERS[i].nid) spec = &CRYPTO_CIPHERS[i];
    }
    if (spec == nullptr) return mal_value_new_undefined();
    MalValue info = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalRootSpan root;
    mal_gc_root(&root, &info, 1);
    crypto_set(vm, info, "mode", mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) spec->mode)));
    crypto_set(vm, info, "name", mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) spec->info_name)));
    crypto_set(vm, info, "nid", mal_value_from_i32(spec->nid));
    crypto_set(vm, info, "keyLength", mal_value_from_i32(spec->key_length));
    if (spec->block_size > 0) crypto_set(vm, info, "blockSize", mal_value_from_i32(spec->block_size));
    if (spec->iv_length > 0) crypto_set(vm, info, "ivLength", mal_value_from_i32(spec->iv_length));
    mal_gc_unroot(&root);
    return info;
}

static MalValue crypto_cipher_class(MalVm *vm, MalObject *module, const char *name,
    MalNativeFunctionCallback construct, bool encrypt) {
    MalPropertyFlags hidden = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE;
    MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) name), 4, construct);
    mal_native_function_object_set_constructor(constructor);
    roots[1] = mal_value_from_native_function_object(constructor);
    MalObject *prototype = mal_value_to_object(roots[0]);
    mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) "prototype", roots[0], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, (const byte *) "constructor", roots[1], hidden);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "update", 3, mal_node_crypto_cipher_update);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "final", 1, mal_node_crypto_cipher_final);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "setAutoPadding", 1,
        mal_node_crypto_cipher_set_auto_padding);
    if (encrypt) {
        mal_intrinsic_define_method_n(vm, prototype, (const byte *) "getAuthTag", 0,
            mal_node_crypto_cipher_get_auth_tag);
    } else {
        mal_intrinsic_define_method_n(vm, prototype, (const byte *) "setAuthTag", 1,
            mal_node_crypto_cipher_set_auth_tag);
    }
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "setAAD", 2, mal_node_crypto_cipher_set_aad);
    mal_intrinsic_define_data(vm, module, (const byte *) name, roots[1],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_gc_unroot(&root);
    return roots[0];
}

static void crypto_install_ciphers(MalVm *vm, MalObject *module) {
    crypto_cipher_symbol = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
    crypto_cipheriv_prototype = mal_value_new_undefined();
    crypto_decipheriv_prototype = mal_value_new_undefined();
    crypto_cipheriv_prototype = crypto_cipher_class(vm, module, "Cipheriv", mal_node_crypto_create_cipheriv, true);
    crypto_decipheriv_prototype = crypto_cipher_class(vm, module, "Decipheriv", mal_node_crypto_create_decipheriv,
        false);
}

/* Node built with OpenSSL's secure heap reports it unused unless --secure-heap sizes it; min is --secure-heap-min. */
static MalValue mal_node_crypto_secure_heap_used(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target; (void) callee;
    MalValue result = mal_value_from_object(
        mal_object_new(&vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE])));
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    static const struct {
        const char *name;
        f64 value;
    } fields[] = {{"total", 0}, {"used", 0}, {"utilization", NAN}, {"min", 2}};
    for (usize i = 0; i < countof(fields); i++) {
        mal_intrinsic_define_data(vm, mal_value_to_object(result), (const byte *) fields[i].name,
            mal_ops_number_value(fields[i].value), MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE
                | MAL_PROPERTY_CONFIGURABLE);
    }
    mal_gc_unroot(&root);
    return result;
}

static MalValue mal_node_crypto_get_ciphers(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target; (void) callee;
    const char *names[countof(CRYPTO_CIPHERS)];
    for (usize i = 0; i < countof(CRYPTO_CIPHERS); i++) names[i] = CRYPTO_CIPHERS[i].name;
    return crypto_name_list(vm, names, countof(names));
}

/* Asymmetric KeyObjects hold canonical PKCS#8 (private) or SPKI (public) DER
 * behind a private symbol and re-import it per operation, so the GC owns no
 * Rust handle and no finalizer is needed. */
static bool crypto_option(MalVm *vm, MalValue object, const char *name, MalValue *out) {
    *out = mal_value_new_undefined();
    if (!mal_value_is_object(object)) return true;
    return mal_vm_get_property(vm, object, mal_key_from_value(
        mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) name))), out);
}

static bool crypto_string_is(MalValue value, const char *ascii) {
    return mal_value_is_string(value) && mal_string_equals_ascii(mal_value_to_string(value), ascii);
}

static void crypto_throw_pkey_status(MalVm *vm, i32 status) {
    switch (status) {
    case MAL_PKEY_BAD_DECRYPT:
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "error:1C800064:Provider routines::bad decrypt", "ERR_OSSL_BAD_DECRYPT");
        return;
    case MAL_PKEY_PASSPHRASE_REQUIRED:
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "error:07880109:common libcrypto routines::interrupted or cancelled", "ERR_OSSL_CRYPTO_INTERRUPTED_OR_CANCELLED");
        return;
    case MAL_PKEY_UNSUPPORTED_ENCRYPTION:
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "error:04800072:PEM routines::unsupported encryption", "ERR_OSSL_PEM_UNSUPPORTED_ENCRYPTION");
        return;
    case MAL_PKEY_PEM_NOT_ENCRYPTED:
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "error:0480006A:PEM routines::not encrypted", "ERR_OSSL_PEM_NOT_ENCRYPTED");
        return;
    case MAL_PKEY_PEM_NOT_DEK_INFO:
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "error:04800069:PEM routines::not dek info", "ERR_OSSL_PEM_NOT_DEK_INFO");
        return;
    case MAL_PKEY_UNSUPPORTED:
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Unsupported crypto operation",
            "ERR_CRYPTO_UNSUPPORTED_OPERATION");
        return;
    case MAL_PKEY_NOT_PRIVATE:
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Invalid key object type public, expected private.", "ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE");
        return;
    default:
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "error:1E08010C:DECODER routines::unsupported",
            "ERR_OSSL_UNSUPPORTED");
        return;
    }
}

static const struct { i32 status; const char *message; const char *code; } CRYPTO_RSA_ERRORS[] = {
    {MAL_PKEY_DATA_TOO_LARGE_FOR_KEY_SIZE, "error:0200006E:rsa routines::data too large for key size",
        "ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE"},
    {MAL_PKEY_DATA_TOO_SMALL_FOR_KEY_SIZE, "error:0200007A:rsa routines::data too small for key size",
        "ERR_OSSL_RSA_DATA_TOO_SMALL_FOR_KEY_SIZE"},
    {MAL_PKEY_DATA_TOO_LARGE_FOR_MODULUS, "error:02000084:rsa routines::data too large for modulus",
        "ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_MODULUS"},
    {MAL_PKEY_DATA_GREATER_THAN_MOD_LEN, "error:0200006C:rsa routines::data greater than mod len",
        "ERR_OSSL_RSA_DATA_GREATER_THAN_MOD_LEN"},
    {MAL_PKEY_DATA_TOO_SMALL, "error:0200006F:rsa routines::data too small", "ERR_OSSL_RSA_DATA_TOO_SMALL"},
    {MAL_PKEY_OAEP_DECODING_ERROR, "error:02000079:rsa routines::oaep decoding error",
        "ERR_OSSL_RSA_OAEP_DECODING_ERROR"},
    {MAL_PKEY_INVALID_PADDING, "error:0200008A:rsa routines::invalid padding", "ERR_OSSL_RSA_INVALID_PADDING"},
    {MAL_PKEY_BLOCK_TYPE_IS_NOT_01, "error:0200006A:rsa routines::block type is not 01",
        "ERR_OSSL_RSA_BLOCK_TYPE_IS_NOT_01"},
    {MAL_PKEY_BAD_FIXED_HEADER_DECRYPT, "error:02000066:rsa routines::bad fixed header decrypt",
        "ERR_OSSL_RSA_BAD_FIXED_HEADER_DECRYPT"},
    {MAL_PKEY_NULL_BEFORE_BLOCK_MISSING, "error:02000071:rsa routines::null before block missing",
        "ERR_OSSL_RSA_NULL_BEFORE_BLOCK_MISSING"},
    {MAL_PKEY_BAD_PAD_BYTE_COUNT, "error:02000067:rsa routines::bad pad byte count",
        "ERR_OSSL_RSA_BAD_PAD_BYTE_COUNT"},
    {MAL_PKEY_DIGEST_TOO_BIG_FOR_RSA_KEY, "error:02000070:rsa routines::digest too big for rsa key",
        "ERR_OSSL_RSA_DIGEST_TOO_BIG_FOR_RSA_KEY"},
    {MAL_PKEY_KEY_SIZE_TOO_SMALL, "error:1C8000AB:Provider routines::key size too small",
        "ERR_OSSL_KEY_SIZE_TOO_SMALL"},
    {MAL_PKEY_ILLEGAL_PADDING_MODE, "error:1C8000A5:Provider routines::illegal or unsupported padding mode",
        "ERR_OSSL_ILLEGAL_OR_UNSUPPORTED_PADDING_MODE"},
    {MAL_PKEY_DIGEST_NOT_ALLOWED, "error:1C8000AE:Provider routines::digest not allowed",
        "ERR_OSSL_DIGEST_NOT_ALLOWED"},
    {MAL_PKEY_PSS_SALT_TOO_SMALL, "error:1C8000AC:Provider routines::pss saltlen too small",
        "ERR_OSSL_PSS_SALTLEN_TOO_SMALL"},
    {MAL_PKEY_KEY_TYPE_NOT_SUPPORTED, "error:1C8000B2:Provider routines::operation not supported for this keytype",
        "ERR_OSSL_OPERATION_NOT_SUPPORTED_FOR_THIS_KEYTYPE"},
    {MAL_PKEY_INVALID_SALT_LENGTH, "error:1C800070:Provider routines::invalid salt length",
        "ERR_OSSL_INVALID_SALT_LENGTH"},
};

static void crypto_throw_pkcs1_only_rsa(MalVm *vm) {
    mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
        "The selected key encoding pkcs1 can only be used for RSA keys.", "ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS");
}

/*
 * Node's parseKeyEncoding: an unknown type for the key's visibility is an invalid value; pkcs1 and sec1 then need
 * an RSA or EC key.
 */
static bool crypto_key_encoding_type(
    MalVm *vm, MalValue type, bool private_key, u32 kind, const char *property, u32 *out) {
    if (crypto_string_is(type, "pkcs1")) *out = MAL_PKEY_TYPE_PKCS1;
    else if (crypto_string_is(type, "pkcs8") && private_key) *out = MAL_PKEY_TYPE_PKCS8;
    else if (crypto_string_is(type, "spki") && !private_key) *out = MAL_PKEY_TYPE_SPKI;
    else if (crypto_string_is(type, "sec1") && private_key) *out = MAL_PKEY_TYPE_SEC1;
    else {
        char reason[CRYPTO_MESSAGE_CAPACITY];
        snprintf(reason, sizeof(reason), "The property '%s' is invalid.", property);
        crypto_throw_invalid_value(vm, reason, type);
        return false;
    }
    if (*out == MAL_PKEY_TYPE_PKCS1 && kind != MAL_PKEY_RSA) {
        crypto_throw_pkcs1_only_rsa(vm);
        return false;
    }
    if (*out == MAL_PKEY_TYPE_SEC1 && crypto_curve_of_kind(kind) == nullptr) {
        mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "The selected key encoding sec1 can only be used for EC keys.", "ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS");
        return false;
    }
    return true;
}

static void crypto_throw_unencryptable(MalVm *vm, const char *encoding) {
    char message[CRYPTO_MESSAGE_CAPACITY];
    snprintf(message, sizeof(message), "The selected key encoding %s does not support encryption.", encoding);
    mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message, "ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS");
}

/* ERR_INVALID_ARG_VALUE: `reason` is the sentence before " Received <inspected value>". */
static void crypto_throw_invalid_value(MalVm *vm, const char *reason, MalValue value) {
    MalTextBuffer text = {0};
    mal_text_buffer_append_ascii(&text, (const byte *) reason);
    mal_text_buffer_append_ascii(&text, (const byte *) " Received ");
    MalNodeInspectOptions options = {.options = mal_value_new_undefined()};
    if (!mal_node_util_inspect_into(vm, &text, value, &options)) {
        mal_text_buffer_dispose(&text);
        return;
    }
    mal_node_throw_code_string(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        mal_text_buffer_finish(&vm->heap, &text), "ERR_INVALID_ARG_VALUE");
}

/* The ciphers OpenSSL encrypts private keys with that this host implements; OpenSSL resolves
 * the names case-insensitively, aliases included. */
static u32 crypto_key_cipher(MalValue name) {
    static const struct { const char *name; u32 cipher; } ciphers[] = {
        {"aes-128-cbc", MAL_PKEY_CIPHER_AES_128_CBC}, {"aes128", MAL_PKEY_CIPHER_AES_128_CBC},
        {"aes-192-cbc", MAL_PKEY_CIPHER_AES_192_CBC}, {"aes192", MAL_PKEY_CIPHER_AES_192_CBC},
        {"aes-256-cbc", MAL_PKEY_CIPHER_AES_256_CBC}, {"aes256", MAL_PKEY_CIPHER_AES_256_CBC},
        {"des-ede3-cbc", MAL_PKEY_CIPHER_DES_EDE3_CBC}, {"des3", MAL_PKEY_CIPHER_DES_EDE3_CBC},
    };
    for (usize i = 0; i < countof(ciphers); i++) {
        if (mal_string_equals_ascii_ci(mal_value_to_string(name), ciphers[i].name)) return ciphers[i].cipher;
    }
    return 0;
}

/* The encryption half of Node's parseKeyEncoding for a private-key output encoding, in its
 * order: the cipher's type and the encodings that cannot carry one, a passphrase without a
 * cipher, the passphrase's type, its bytes under `encoding`, then the cipher name. `path` is
 * the option bag's name in messages. Leaves `out->cipher` 0 for an unencrypted encoding. */
static bool crypto_key_cipher_options(MalVm *vm, MalValue options, const char *path, u32 format, u32 type,
    CryptoKeyCipher *out) {
    *out = (CryptoKeyCipher) {0};
    MalValue roots[] = {options, mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = false;
    char reason[CRYPTO_MESSAGE_CAPACITY];
    if (!crypto_option(vm, roots[0], "cipher", &roots[1]) || !crypto_option(vm, roots[0], "passphrase", &roots[2])
        || !crypto_option(vm, roots[0], "encoding", &roots[3])) goto done;
    bool encrypted = !mal_value_is_nil(roots[1]);
    if (encrypted && !mal_value_is_string(roots[1])) {
        snprintf(reason, sizeof(reason), "The property '%s.cipher' is invalid.", path);
        crypto_throw_invalid_value(vm, reason, roots[1]);
        goto done;
    }
    if (encrypted && format == MAL_PKEY_FORMAT_DER && (type == MAL_PKEY_TYPE_PKCS1 || type == MAL_PKEY_TYPE_SEC1)) {
        crypto_throw_unencryptable(vm, type == MAL_PKEY_TYPE_PKCS1 ? "pkcs1" : "sec1");
        goto done;
    }
    if (!encrypted && !mal_value_is_undefined(roots[2])) {
        snprintf(reason, sizeof(reason), "The property '%s.cipher' is required when a passphrase is specified.", path);
        crypto_throw_invalid_value(vm, reason, roots[1]);
        goto done;
    }
    if (!encrypted) {
        ok = true;
        goto done;
    }
    if (!mal_value_is_string(roots[2]) && !crypto_is_byte_source(roots[2])) {
        snprintf(reason, sizeof(reason), "The property '%s.passphrase' is invalid.", path);
        crypto_throw_invalid_value(vm, reason, roots[2]);
        goto done;
    }
    if (!crypto_input_bytes(vm, roots[2], roots[3], "key.passphrase", &out->password, &out->password_length)) goto done;
    out->cipher = crypto_key_cipher(roots[1]);
    if (out->cipher == 0 && crypto_cipher_spec(roots[1]) != nullptr) {
        mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "This cipher is not supported for key encryption by this host", "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM");
    } else if (out->cipher == 0) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Unknown cipher", "ERR_CRYPTO_UNKNOWN_CIPHER");
    } else {
        ok = true;
    }
done:
    if (!ok) crypto_key_cipher_dispose(out);
    mal_gc_unroot(&root);
    return ok;
}

static void crypto_throw_rsa_status(MalVm *vm, i32 status) {
    for (usize i = 0; i < countof(CRYPTO_RSA_ERRORS); i++) {
        if (CRYPTO_RSA_ERRORS[i].status == status) {
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, CRYPTO_RSA_ERRORS[i].message,
                CRYPTO_RSA_ERRORS[i].code);
            return;
        }
    }
    crypto_throw_pkey_status(vm, status);
}

/* A malloc'd copy of a string (decoded with `encoding`) or byte source. */
static bool crypto_input_bytes(MalVm *vm, MalValue value, MalValue encoding, const char *name, byte **out,
    usize *length) {
    *out = nullptr;
    *length = 0;
    if (mal_value_is_string(value)) {
        *out = mal_node_buffer_decode_string(vm, value, encoding, length);
        if (*out == nullptr) { mal_vm_throw_allocation_error(vm); return false; }
        return true;
    }
    if (!crypto_is_byte_source(value)) {
        crypto_throw_arg_type(vm, name,
            "of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView", value);
        return false;
    }
    MalBufferSourceSpan span;
    byte *owned;
    if (!mal_node_crypto_byte_span(vm, value, &span, &owned)) return false;
    if (owned == nullptr) {
        owned = malloc(span.length > 0 ? span.length : 1);
        if (owned == nullptr) { mal_vm_throw_allocation_error(vm); return false; }
        if (span.length > 0) memcpy(owned, span.data, span.length);
    }
    *out = owned;
    *length = span.length;
    return true;
}

static bool crypto_pkey_der(MalValue value, const byte **data, usize *length) {
    if (!crypto_keys_ready || !mal_value_is_object(value)) return false;
    MalPropertyLookup lookup = mal_object_get_own(mal_value_to_object(value),
        (MalKey) {.kind = MAL_KEY_SYMBOL, .value = crypto_pkey_symbol});
    if (!lookup.present || !mal_value_is_array_buffer_object(lookup.desc.value)) return false;
    MalArrayBufferObject *buffer = mal_value_to_array_buffer_object(lookup.desc.value);
    *data = buffer->data;
    *length = buffer->byte_length;
    return true;
}

/* The decoded key in `value`'s cell behind `symbol`, with one more owner for the caller to
 * free, or null when there is none. */
static MalPkey *crypto_pkey_behind(MalValue value, MalValue symbol) {
    if (!mal_value_is_object(value) || !mal_value_is_symbol(symbol)) return nullptr;
    MalPropertyLookup lookup = mal_object_get_own(mal_value_to_object(value),
        (MalKey) {.kind = MAL_KEY_SYMBOL, .value = symbol});
    if (!lookup.present || !mal_value_is_heap_type(lookup.desc.value, MAL_HEAP_NODE_CRYPTO_KEY_OBJECT)) return nullptr;
    return mal_pkey_retain(((CryptoPkeyCell *) mal_value_to_heap(lookup.desc.value))->key);
}

/* The decoded key of a KeyObject or an asymmetric CryptoKey, with one more owner for the
 * caller to free, or null for any other value. */
static MalPkey *crypto_pkey_from_object(MalValue value) {
    return crypto_pkey_behind(value, crypto_pkey_handle_symbol);
}

/* What deep equality compares besides a key's properties: the bytes behind a KeyObject or a
 * CryptoKey, borrowed until the next allocation. */
static bool crypto_key_material(MalValue value, const byte **data, usize *length) {
    if (crypto_secret_key_bytes(value, data, length) || crypto_pkey_der(value, data, length)) return true;
    const MalArrayBufferObject *stored = crypto_web_stored(value);
    if (stored == nullptr) return false;
    *data = stored->data;
    *length = stored->byte_length;
    return true;
}

/* Gives the rooted `object` the decoded key `key` (consumed) behind `symbol`, replacing any
 * earlier one, which every later operation on the object shares instead of decoding again. */
static void crypto_attach_pkey_behind(MalVm *vm, MalValue object, MalValue symbol, MalPkey *key) {
    MalValue cell_value = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &cell_value, 1);
    CryptoPkeyCell *cell = mal_heap_alloc(&vm->heap, sizeof(*cell), MAL_HEAP_NODE_CRYPTO_KEY_OBJECT);
    mal_object_init(&vm->heap, &cell->object, MAL_HEAP_NODE_CRYPTO_KEY_OBJECT, nullptr);
    cell->key = key;
    cell_value = mal_value_from_object(&cell->object);
    mal_object_set(mal_value_to_object(object), (MalKey) {.kind = MAL_KEY_SYMBOL, .value = symbol}, cell_value);
    mal_gc_unroot(&root);
}

static void crypto_attach_pkey(MalVm *vm, MalValue object, MalPkey *key) {
    crypto_attach_pkey_behind(vm, object, crypto_pkey_handle_symbol, key);
}

static bool crypto_pkey_export_bytes(MalVm *vm, const MalPkey *key, u32 format, u32 type, bool private_key,
    byte **out, usize *length) {
    usize needed = 0;
    i32 status = mal_pkey_export(key, format, type, private_key, nullptr, 0, &needed);
    if (status != MAL_PKEY_BUFFER_TOO_SMALL) { crypto_throw_pkey_status(vm, status); return false; }
    *out = malloc(needed > 0 ? needed : 1);
    if (*out == nullptr) { mal_vm_throw_allocation_error(vm); return false; }
    status = mal_pkey_export(key, format, type, private_key, (u8 *) *out, needed, length);
    if (status != MAL_PKEY_OK) { crypto_scrub_free(*out, needed); crypto_throw_pkey_status(vm, status); return false; }
    return true;
}

static bool crypto_pkey_export_encrypted_bytes(MalVm *vm, const MalPkey *key, u32 format, u32 type,
    const CryptoKeyCipher *cipher, byte **out, usize *length) {
    usize needed = 0;
    i32 status = mal_pkey_export_encrypted(key, format, type, cipher->cipher, (const u8 *) cipher->password,
        cipher->password_length, nullptr, 0, &needed);
    if (status != MAL_PKEY_BUFFER_TOO_SMALL) { crypto_throw_pkey_status(vm, status); return false; }
    *out = malloc(needed > 0 ? needed : 1);
    if (*out == nullptr) { mal_vm_throw_allocation_error(vm); return false; }
    status = mal_pkey_export_encrypted(key, format, type, cipher->cipher, (const u8 *) cipher->password,
        cipher->password_length, (u8 *) *out, needed, length);
    if (status != MAL_PKEY_OK) { free(*out); crypto_throw_pkey_status(vm, status); return false; }
    return true;
}

/* Consumes `key`. */
static MalValue crypto_new_pkey_object(MalVm *vm, MalPkey *key) {
    bool private_key = mal_pkey_is_private(key);
    byte *der;
    usize length;
    if (!crypto_pkey_export_bytes(vm, key, MAL_PKEY_FORMAT_DER,
            private_key ? MAL_PKEY_TYPE_PKCS8 : MAL_PKEY_TYPE_SPKI, private_key, &der, &length)) {
        mal_pkey_free(key);
        return mal_value_new_undefined();
    }
    MalValue roots[] = {mal_value_from_object(mal_object_new(&vm->heap, mal_value_to_object(
        private_key ? crypto_private_key_prototype : crypto_public_key_prototype))), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_array_buffer_object(mal_array_buffer_object_adopt(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]), der, (u32) length, true));
    mal_object_set(mal_value_to_object(roots[0]),
        (MalKey) {.kind = MAL_KEY_SYMBOL, .value = crypto_pkey_symbol}, roots[1]);
    crypto_attach_pkey(vm, roots[0], key);
    mal_gc_unroot(&root);
    return roots[0];
}

static bool crypto_jwk_part(MalVm *vm, MalValue jwk, const char *name, byte **out, usize *length) {
    MalValue value;
    *out = nullptr;
    *length = 0;
    if (!crypto_option(vm, jwk, name, &value)) return false;
    if (mal_value_is_undefined(value)) return true;
    if (!mal_value_is_string(value)) {
        char property[32];
        snprintf(property, sizeof(property), "key.%s", name);
        crypto_throw_property_type(vm, property, "of type string", value);
        return false;
    }
    MalValue roots[] = {value, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "base64url"));
    bool ok = crypto_input_bytes(vm, roots[0], roots[1], name, out, length);
    mal_gc_unroot(&root);
    return ok;
}

static u32 crypto_jwk_curve_kind(MalValue crv) {
    for (usize i = 0; i < countof(CRYPTO_CURVES); i++)
        if (crypto_string_is(crv, CRYPTO_CURVES[i].web)) return CRYPTO_CURVES[i].kind;
    return 0;
}

/* `web` reports invalid key material as WebCrypto's DataError instead of node:crypto's TypeError. */
static MalPkey *crypto_pkey_from_jwk(MalVm *vm, MalValue jwk, bool private_key, bool web) {
    static const char *const RSA_FIELDS[] = {"n", "e", "d", "p", "q", "dp", "dq", "qi"};
    static const char *const EC_FIELDS[] = {"x", "y", "d"};
    MalValue kty, crv;
    if (!crypto_option(vm, jwk, "kty", &kty) || !crypto_option(vm, jwk, "crv", &crv)) return nullptr;
    u32 kind;
    const char *const *fields;
    usize field_count;
    if (crypto_string_is(kty, "RSA")) {
        kind = MAL_PKEY_RSA; fields = RSA_FIELDS; field_count = countof(RSA_FIELDS);
    } else if (crypto_string_is(kty, "EC") && (kind = crypto_jwk_curve_kind(crv)) != 0) {
        fields = EC_FIELDS; field_count = countof(EC_FIELDS);
    } else if (crypto_string_is(kty, "OKP") && (crypto_string_is(crv, "Ed25519") || crypto_string_is(crv, "X25519"))) {
        kind = crypto_string_is(crv, "X25519") ? MAL_PKEY_X25519 : MAL_PKEY_ED25519;
        fields = EC_FIELDS; field_count = countof(EC_FIELDS);
    } else {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"key.kty\" property must be one of: 'RSA', 'EC', 'OKP'.", "ERR_INVALID_ARG_VALUE");
        return nullptr;
    }
    byte *parts[8] = {0};
    usize lengths[8] = {0};
    bool ok = true;
    for (usize i = 0; i < field_count && ok; i++) {
        if (crypto_pkey_is_okp(kind) && i == 1) continue;
        if (!private_key && strcmp(fields[i], "d") == 0) continue;
        if (!private_key && kind == MAL_PKEY_RSA && i >= 2) break;
        ok = crypto_jwk_part(vm, jwk, fields[i], &parts[i], &lengths[i]);
    }
    MalPkey *key = nullptr;
    if (ok) {
        i32 status = mal_pkey_import_jwk(kind, (const u8 *const *) parts, lengths, 8, private_key, &key);
        if (status != MAL_PKEY_OK && web) {
            mal_dom_exception_throw(vm, (const byte *) "Invalid keyData", (const byte *) "DataError");
            key = nullptr;
        } else if (status != MAL_PKEY_OK) {
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid JWK data", "ERR_CRYPTO_INVALID_JWK");
            key = nullptr;
        }
    }
    for (usize i = 0; i < 8; i++) if (parts[i] != nullptr) crypto_scrub_free(parts[i], lengths[i]);
    return key;
}

#define CRYPTO_PRIVATE_KEY_INPUT_TYPES "of type string or an instance of ArrayBuffer, Buffer, TypedArray, DataView, or URL"

/*
 * Node's prepareAsymmetricKey: KeyObjects, PEM text/bytes and `{ key, format, type }`. `key_types` is the expected
 * types for createPublicKey's or createPrivateKey's ERR_INVALID_ARG_TYPE; null leaves other callers to the generic
 * byte-input error.
 */
static MalPkey *crypto_pkey_from_input(MalVm *vm, MalValue input, bool private_key, const char *key_types) {
    MalValue roots[] = {input, input, mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalPkey *handle = nullptr;
    byte *bytes = nullptr, *password = nullptr;
    usize length = 0, password_length = 0;
    bool wrapped = mal_value_is_object(roots[0]) && !crypto_is_byte_source(roots[0])
        && !crypto_pkey_der(roots[0], &(const byte *) {0}, &(usize) {0});
    if (wrapped) {
        if (!crypto_option(vm, roots[0], "key", &roots[1]) || !crypto_option(vm, roots[0], "format", &roots[2])
            || !crypto_option(vm, roots[0], "type", &roots[3]) || !crypto_option(vm, roots[0], "passphrase", &roots[4])) goto done;
    }
    const byte *der;
    usize der_length;
    if (crypto_pkey_der(roots[1], &der, &der_length)) {
        bool stored_private = crypto_is_private_pkey(roots[1]);
        if (private_key && !stored_private) { crypto_throw_pkey_status(vm, MAL_PKEY_NOT_PRIVATE); goto done; }
        handle = crypto_pkey_from_object(roots[1]);
        if (handle == nullptr) { crypto_throw_pkey_status(vm, MAL_PKEY_INVALID_KEY); goto done; }
        if (!private_key && stored_private) {
            MalPkey *public_key = nullptr;
            i32 status = mal_pkey_public(handle, &public_key);
            mal_pkey_free(handle);
            handle = public_key;
            if (status != MAL_PKEY_OK) crypto_throw_pkey_status(vm, status);
        }
        goto done;
    }
    if (crypto_string_is(roots[2], "jwk")) {
        if (!mal_value_is_object(roots[1])) crypto_throw_property_type(vm, "key.key", "of type object", roots[1]);
        else handle = crypto_pkey_from_jwk(vm, roots[1], private_key, false);
        goto done;
    }
    if (key_types != nullptr && !mal_value_is_string(roots[1]) && !crypto_is_byte_source(roots[1])) {
        if (wrapped) {
            crypto_throw_property_type(vm, "key.key", key_types, roots[1]);
        } else {
            crypto_throw_arg_type(vm, "key", key_types, roots[1]);
        }
        goto done;
    }
    u32 format_code = MAL_PKEY_FORMAT_PEM, type_code = 0;
    if (crypto_string_is(roots[2], "der")) {
        format_code = MAL_PKEY_FORMAT_DER;
        if (crypto_string_is(roots[3], "pkcs1")) type_code = MAL_PKEY_TYPE_PKCS1;
        else if (crypto_string_is(roots[3], "pkcs8")) type_code = MAL_PKEY_TYPE_PKCS8;
        else if (crypto_string_is(roots[3], "spki")) type_code = MAL_PKEY_TYPE_SPKI;
        else if (crypto_string_is(roots[3], "sec1")) type_code = MAL_PKEY_TYPE_SEC1;
        else { crypto_throw_invalid_value(vm, "The property 'key.type' is invalid.", roots[3]); goto done; }
    } else if (!mal_value_is_undefined(roots[2]) && !crypto_string_is(roots[2], "pem")) {
        crypto_throw_invalid_value(vm, "The property 'key.format' is invalid.", roots[2]);
        goto done;
    }
    if (!crypto_input_bytes(vm, roots[1], mal_value_new_undefined(), "key", &bytes, &length)) goto done;
    if (!mal_value_is_undefined(roots[4])) {
        if (!mal_value_is_string(roots[4]) && !crypto_is_byte_source(roots[4])) {
            mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "The property 'key.passphrase' is invalid", "ERR_INVALID_ARG_VALUE");
            goto done;
        }
        if (!crypto_input_bytes(vm, roots[4], mal_value_new_undefined(), "passphrase", &password, &password_length)) goto done;
    }
    i32 status = mal_pkey_import((const u8 *) bytes, length, format_code, type_code, private_key,
        (const u8 *) password, password_length, &handle);
    if (status != MAL_PKEY_OK) crypto_throw_pkey_status(vm, status);
done:
    if (bytes != nullptr) crypto_scrub_free(bytes, length);
    if (password != nullptr) crypto_scrub_free(password, password_length);
    mal_gc_unroot(&root);
    return handle;
}

MalValue mal_node_crypto_private_key_pem(MalVm *vm, MalValue key, MalValue passphrase) {
    MalValue roots[] = {key, passphrase, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[2] = mal_value_from_object(mal_intrinsic_new_object(vm));
    crypto_set(vm, roots[2], "key", roots[0]);
    crypto_set(vm, roots[2], "passphrase", roots[1]);
    MalPkey *handle = crypto_pkey_from_input(vm, roots[2], true, nullptr);
    if (handle != nullptr) {
        byte *pem = nullptr;
        usize length = 0;
        if (crypto_pkey_export_bytes(vm, handle, MAL_PKEY_FORMAT_PEM, MAL_PKEY_TYPE_PKCS8, true, &pem, &length)) {
            roots[3] = mal_value_from_string(mal_string_new_ascii(&vm->heap, pem, length));
            crypto_scrub_free(pem, length);
        }
        mal_pkey_free(handle);
    }
    mal_gc_unroot(&root);
    return roots[3];
}

static MalValue mal_node_crypto_create_private_key(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue input = argc > 0 ? args[0] : mal_value_new_undefined();
    const byte *der;
    usize length;
    if (crypto_pkey_der(input, &der, &length)) {
        crypto_throw_arg_type(vm, "key", CRYPTO_PRIVATE_KEY_INPUT_TYPES, input);
        return mal_value_new_undefined();
    }
    MalPkey *key = crypto_pkey_from_input(vm, input, true, CRYPTO_PRIVATE_KEY_INPUT_TYPES);
    return key == nullptr ? mal_value_new_undefined() : crypto_new_pkey_object(vm, key);
}

static MalValue mal_node_crypto_create_public_key(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalPkey *key = crypto_pkey_from_input(vm, argc > 0 ? args[0] : mal_value_new_undefined(), false,
        "of type string or an instance of ArrayBuffer, Buffer, TypedArray, DataView, KeyObject, or CryptoKey");
    return key == nullptr ? mal_value_new_undefined() : crypto_new_pkey_object(vm, key);
}

/* A KeyObject's asymmetricKeyType. */
static const char *crypto_pkey_type_name(u32 kind) {
    return kind == MAL_PKEY_RSA ? "rsa" : kind == MAL_PKEY_RSA_PSS ? "rsa-pss" : kind == MAL_PKEY_ED25519 ? "ed25519"
        : kind == MAL_PKEY_X25519 ? "x25519" : "ec";
}

static MalPkey *crypto_receiver_pkey(MalVm *vm, MalValue receiver) {
    MalPkey *key = crypto_pkey_from_object(receiver);
    if (key == nullptr) crypto_throw(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Illegal invocation");
    return key;
}

static MalValue mal_node_crypto_pkey_type(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    MalPkey *key = crypto_receiver_pkey(vm, receiver);
    if (key == nullptr) return mal_value_new_undefined();
    u32 kind = mal_pkey_kind(key);
    mal_pkey_free(key);
    return mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) crypto_pkey_type_name(kind)));
}

static usize crypto_pkey_hash_length(u32 hash) {
    switch (hash) {
    case MAL_PKEY_HASH_SHA1: return 20;
    case MAL_PKEY_HASH_SHA224: return 28;
    case MAL_PKEY_HASH_SHA384: return 48;
    case MAL_PKEY_HASH_SHA512: return 64;
    default: return 32;
    }
}

/* Node's name for a MAL_PKEY_HASH_* value. */
static const char *crypto_pkey_hash_name(u32 hash) {
    switch (hash) {
    case MAL_PKEY_HASH_SHA1: return "sha1";
    case MAL_PKEY_HASH_SHA224: return "sha224";
    case MAL_PKEY_HASH_SHA384: return "sha384";
    case MAL_PKEY_HASH_SHA512: return "sha512";
    default: return "sha256";
    }
}

static MalValue mal_node_crypto_pkey_details(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    MalPkey *key = crypto_receiver_pkey(vm, receiver);
    if (key == nullptr) return mal_value_new_undefined();
    MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalPropertyFlags flags = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
    u32 kind = mal_pkey_kind(key);
    if (kind == MAL_PKEY_RSA || kind == MAL_PKEY_RSA_PSS) {
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "modulusLength",
            mal_ops_number_value((f64) mal_pkey_modulus_bits(key)), flags);
        u8 exponent[16];
        usize length = 0;
        if (mal_pkey_jwk_field(key, 1, exponent, sizeof(exponent), &length) == MAL_PKEY_OK) {
            u64 value = 0;
            for (usize i = 0; i < length; i++) value = (value << 8) | exponent[i];
            roots[1] = mal_value_from_bigint(mal_bigint_new(&vm->heap, (i128) value));
            if (vm->completion.kind != MAL_COMPLETION_THROW) {
                mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "publicExponent", roots[1],
                    flags);
            }
        }
        u32 hash, mgf1_hash, salt;
        if (vm->completion.kind != MAL_COMPLETION_THROW && mal_pkey_pss_restriction(key, &hash, &mgf1_hash, &salt)) {
            MalObject *details = mal_value_to_object(roots[0]);
            crypto_define_ascii(vm, details, "hashAlgorithm", crypto_pkey_hash_name(hash));
            crypto_define_ascii(vm, details, "mgf1HashAlgorithm", crypto_pkey_hash_name(mgf1_hash));
            mal_intrinsic_define_data(vm, details, (const byte *) "saltLength", mal_ops_number_value((f64) salt),
                flags);
        }
    } else if (crypto_curve_of_kind(kind) != nullptr) {
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "namedCurve",
            mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) crypto_curve_of_kind(kind)->name)), flags);
    }
    mal_pkey_free(key);
    mal_gc_unroot(&root);
    return roots[0];
}

static void crypto_define_ascii(MalVm *vm, MalObject *object, const char *name, const char *value) {
    mal_intrinsic_define_data(vm, object, (const byte *) name,
        mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) value)),
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
}

static void crypto_web_jwk_header(MalVm *vm, MalObject *jwk, MalValue web_key);

/* A WebCrypto export passes its CryptoKey as `web_key`, which leads the JWK with Node's
 * key_ops, ext and alg members; KeyObject exports pass undefined. */
static MalValue crypto_pkey_jwk(MalVm *vm, const MalPkey *key, MalValue web_key) {
    static const char *const RSA_FIELDS[] = {"n", "e", "d", "p", "q", "dp", "dq", "qi"};
    static const char *const EC_FIELDS[] = {"x", "y", "d"};
    u32 kind = mal_pkey_kind(key);
    if (kind == MAL_PKEY_RSA_PSS) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Unsupported JWK Key Type.",
            "ERR_CRYPTO_JWK_UNSUPPORTED_KEY_TYPE");
        return mal_value_new_undefined();
    }
    bool private_key = mal_pkey_is_private(key);
    MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[2] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "base64url"));
    MalPropertyFlags flags = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
    MalObject *jwk = mal_value_to_object(roots[0]);
    bool okp = crypto_pkey_is_okp(kind);
    const char *kty = kind == MAL_PKEY_RSA ? "RSA" : okp ? "OKP" : "EC";
    const char *crv = kind == MAL_PKEY_ED25519 ? "Ed25519" : kind == MAL_PKEY_X25519 ? "X25519"
        : crypto_curve_of_kind(kind) != nullptr ? crypto_curve_of_kind(kind)->web : "";
    const char *const *fields = kind == MAL_PKEY_RSA ? RSA_FIELDS : EC_FIELDS;
    usize count = kind == MAL_PKEY_RSA ? (private_key ? 8 : 2) : (private_key ? 3 : 2);
    // Node orders EC members x, y, crv, d and OKP members crv, x, d.
    usize crv_before = kind == MAL_PKEY_RSA ? SIZE_MAX : okp ? 0 : 2;
    if (mal_value_is_object(web_key)) {
        crypto_web_jwk_header(vm, jwk, web_key);
        if (vm->completion.kind == MAL_COMPLETION_THROW) { mal_gc_unroot(&root); return roots[0]; }
    }
    crypto_define_ascii(vm, jwk, "kty", kty);
    for (usize i = 0; i <= count; i++) {
        if (i == crv_before) crypto_define_ascii(vm, jwk, "crv", crv);
        if (i == count || (okp && i == 1)) continue;
        u8 buffer[1024];
        usize length = 0;
        if (mal_pkey_jwk_field(key, (u32) i, buffer, sizeof(buffer), &length) != MAL_PKEY_OK) continue;
        roots[1] = mal_node_buffer_encode_bytes(vm, (const byte *) buffer, length, roots[2], false);
        mal_secure_scrub((byte *) buffer, sizeof(buffer));
        if (vm->completion.kind == MAL_COMPLETION_THROW) break;
        mal_intrinsic_define_data(vm, jwk, (const byte *) fields[i], roots[1], flags);
    }
    mal_gc_unroot(&root);
    return roots[0];
}

static MalValue mal_node_crypto_pkey_export(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    MalValue options = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_object(options)) {
        crypto_throw_arg_type(vm, "options", "of type object", options);
        return mal_value_new_undefined();
    }
    MalValue format, type;
    if (!crypto_option(vm, options, "format", &format) || !crypto_option(vm, options, "type", &type))
        return mal_value_new_undefined();
    MalPkey *key = crypto_receiver_pkey(vm, receiver);
    if (key == nullptr) return mal_value_new_undefined();
    bool private_key = mal_pkey_is_private(key);
    if (crypto_string_is(format, "jwk")) {
        MalValue passphrase = mal_value_new_undefined();
        MalValue result = mal_value_new_undefined();
        if (private_key && !crypto_option(vm, options, "passphrase", &passphrase)) {
            // The getter threw.
        } else if (!mal_value_is_undefined(passphrase)) {
            crypto_throw_unencryptable(vm, "jwk");
        } else {
            result = crypto_pkey_jwk(vm, key, mal_value_new_undefined());
        }
        mal_pkey_free(key);
        return result;
    }
    u32 format_code;
    if (crypto_string_is(format, "pem")) format_code = MAL_PKEY_FORMAT_PEM;
    else if (crypto_string_is(format, "der")) format_code = MAL_PKEY_FORMAT_DER;
    else {
        mal_pkey_free(key);
        crypto_throw_invalid_value(vm, "The property 'options.format' is invalid.", format);
        return mal_value_new_undefined();
    }
    u32 type_code;
    if (!crypto_key_encoding_type(vm, type, private_key, mal_pkey_kind(key), "options.type", &type_code)) {
        mal_pkey_free(key);
        return mal_value_new_undefined();
    }
    CryptoKeyCipher cipher = {0};
    if (private_key && !crypto_key_cipher_options(vm, options, "options", format_code, type_code, &cipher)) {
        mal_pkey_free(key);
        return mal_value_new_undefined();
    }
    byte *bytes;
    usize length;
    bool exported = cipher.cipher != 0
        ? crypto_pkey_export_encrypted_bytes(vm, key, format_code, type_code, &cipher, &bytes, &length)
        : crypto_pkey_export_bytes(vm, key, format_code, type_code, private_key, &bytes, &length);
    crypto_key_cipher_dispose(&cipher);
    mal_pkey_free(key);
    if (!exported) return mal_value_new_undefined();
    if (format_code == MAL_PKEY_FORMAT_DER) {
        return private_key ? mal_node_buffer_from_owned_secret_bytes(vm, bytes, length)
                           : mal_node_buffer_from_owned_bytes(vm, bytes, length);
    }
    MalValue text = mal_value_from_string(mal_string_new_ascii(&vm->heap, bytes, length));
    crypto_scrub_free(bytes, length);
    return text;
}

/* The RSA hash a digest kind names, or MAL_PKEY_HASH_NONE. */
static u32 crypto_pkey_hash_of(MalNodeCryptoStateKind kind) {
    switch (kind) {
    case MAL_NODE_CRYPTO_SHA1: return MAL_PKEY_HASH_SHA1;
    case MAL_NODE_CRYPTO_SHA224: return MAL_PKEY_HASH_SHA224;
    case MAL_NODE_CRYPTO_SHA256: return MAL_PKEY_HASH_SHA256;
    case MAL_NODE_CRYPTO_SHA384: return MAL_PKEY_HASH_SHA384;
    case MAL_NODE_CRYPTO_SHA512: return MAL_PKEY_HASH_SHA512;
    default: return MAL_PKEY_HASH_NONE;
    }
}

static bool crypto_sign_hash(MalVm *vm, MalValue algorithm, u32 *hash) {
    MalNodeCryptoStateKind kind;
    if (!mal_value_is_string(algorithm) || !crypto_digest_kind(mal_value_to_string(algorithm), &kind)) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid digest", "ERR_CRYPTO_INVALID_DIGEST");
        return false;
    }
    *hash = crypto_pkey_hash_of(kind);
    if (*hash != MAL_PKEY_HASH_NONE) return true;
    mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
        "This digest is not supported for signatures by this host", "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM");
    return false;
}

typedef struct {
    u32 padding;
    i32 salt;
    bool p1363;
} CryptoSignOptions;

/* Node's defaults: PKCS#1 v1.5 for RSA keys, and RSA_PSS_SALTLEN_MAX_SIGN, which verification
 * reads as RSA_PSS_SALTLEN_AUTO. An rsa-pss key uses PSS and, like OpenSSL, its restricted salt
 * length for both directions, or else signs with the digest length. */
static bool crypto_sign_options(MalVm *vm, const MalPkey *key, MalValue input, bool signing,
    CryptoSignOptions *options) {
    bool pss_key = mal_pkey_kind(key) == MAL_PKEY_RSA_PSS;
    u32 hash, mgf1_hash, restricted_salt;
    options->padding = pss_key ? MAL_PKEY_PADDING_PSS : MAL_PKEY_PADDING_PKCS1;
    options->salt = -2;
    if (pss_key && mal_pkey_pss_restriction(key, &hash, &mgf1_hash, &restricted_salt))
        options->salt = (i32) restricted_salt;
    else if (pss_key && signing)
        options->salt = -1;
    options->p1363 = false;
    if (!mal_value_is_object(input) || crypto_is_byte_source(input)) return true;
    MalValue padding, salt, encoding;
    if (!crypto_option(vm, input, "padding", &padding) || !crypto_option(vm, input, "saltLength", &salt)
        || !crypto_option(vm, input, "dsaEncoding", &encoding)) return false;
    if (mal_ops_is_number(padding)) options->padding = (u32) mal_ops_number_as_f64(padding);
    if (mal_ops_is_number(salt)) options->salt = (i32) mal_ops_number_as_f64(salt);
    if (crypto_string_is(encoding, "ieee-p1363")) options->p1363 = true;
    else if (!mal_value_is_undefined(encoding) && !crypto_string_is(encoding, "der")) {
        crypto_throw_property_type(vm, "options.dsaEncoding", "one of: 'der', 'ieee-p1363'", encoding);
        return false;
    }
    return true;
}

/* A null algorithm means a restricted rsa-pss key's hash, and otherwise SHA-256 for RSA and
 * ECDSA keys, as OpenSSL's default digest. */
static u32 crypto_default_hash(const MalPkey *key, u32 hash) {
    if (hash != MAL_PKEY_HASH_NONE || mal_pkey_kind(key) == MAL_PKEY_ED25519) return hash;
    u32 restricted, mgf1_hash, salt;
    return mal_pkey_pss_restriction(key, &restricted, &mgf1_hash, &salt) ? restricted : MAL_PKEY_HASH_SHA256;
}

/* Like crypto_throw_pkey_status, with OpenSSL's error for a key-agreement key passed to sign or verify. */
static void crypto_throw_signature_status(MalVm *vm, u32 kind, i32 status) {
    if (status == MAL_PKEY_UNSUPPORTED && kind == MAL_PKEY_X25519) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "error:03000096:digital envelope routines::operation not supported for this keytype",
            "ERR_OSSL_EVP_OPERATION_NOT_SUPPORTED_FOR_THIS_KEYTYPE");
        return;
    }
    crypto_throw_rsa_status(vm, status);
}

/* The callback form of sign (`signature` null) or verify. Like Node, key and option errors have
 * already thrown; from here on a failure reaches the callback. Takes `key`. */
static MalValue crypto_signature_job(MalVm *vm, MalPkey *key, u32 hash, const CryptoSignOptions *options,
    const byte *message, usize length, const byte *signature, usize signature_length, MalValue callback) {
    MalBufferSourceSpan span = {.data = (byte *) message, .length = length};
    bool verify = signature != nullptr;
    // Room for the largest signature: RSA at 8192 bits.
    CryptoJob *job = crypto_require_host(vm) ? crypto_job_new(vm, CRYPTO_JOB_SIGNATURE, &span, verify ? 0 : 1024)
        : nullptr;
    if (job != nullptr && verify && !crypto_job_bytes_copy(&job->expected, signature, signature_length)) {
        crypto_job_free(job);
        job = nullptr;
        mal_vm_throw_allocation_error(vm);
    }
    if (job == nullptr) {
        mal_pkey_free(key);
        return mal_value_new_undefined();
    }
    job->pkey = key;
    job->key_kind = mal_pkey_kind(key);
    job->pkey_hash = hash;
    job->padding = options->padding;
    job->salt = options->salt;
    job->p1363 = options->p1363;
    job->verify = verify;
    job->callback = true;
    crypto_job_dispatch(vm, callback, mal_value_new_undefined(), job);
    return mal_value_new_undefined();
}

/* Signs `message`, or starts a job that calls back with the signature when `callback` is set. */
static MalValue crypto_sign_with(MalVm *vm, u32 hash, const byte *message, usize length, MalValue key_input,
    MalValue encoding, MalValue callback) {
    MalPkey *key = crypto_pkey_from_input(vm, key_input, true, nullptr);
    if (key == nullptr) return mal_value_new_undefined();
    hash = crypto_default_hash(key, hash);
    CryptoSignOptions options;
    if (!crypto_sign_options(vm, key, key_input, true, &options)) {
        mal_pkey_free(key);
        return mal_value_new_undefined();
    }
    if (!mal_value_is_undefined(callback)) {
        return crypto_signature_job(vm, key, hash, &options, message, length, nullptr, 0, callback);
    }
    u8 signature[1024];
    usize written = 0;
    i32 status = mal_pkey_sign(key, hash, options.padding, options.salt, options.p1363, (const u8 *) message, length,
        signature, sizeof(signature), &written);
    u32 kind = mal_pkey_kind(key);
    mal_pkey_free(key);
    if (status != MAL_PKEY_OK) { crypto_throw_signature_status(vm, kind, status); return mal_value_new_undefined(); }
    return mal_node_buffer_encode_bytes(vm, (const byte *) signature, written, encoding, false);
}

/* Verifies `signature`, or starts a job that calls back with the result when `callback` is set. */
static MalValue crypto_verify_with(MalVm *vm, u32 hash, const byte *message, usize length, MalValue key_input,
    MalValue signature, MalValue encoding, MalValue callback) {
    byte *sig;
    usize sig_length;
    if (!crypto_input_bytes(vm, signature, encoding, "signature", &sig, &sig_length)) return mal_value_new_undefined();
    MalPkey *key = crypto_pkey_from_input(vm, key_input, false, nullptr);
    if (key == nullptr) { free(sig); return mal_value_new_undefined(); }
    hash = crypto_default_hash(key, hash);
    CryptoSignOptions options;
    if (!crypto_sign_options(vm, key, key_input, false, &options)) {
        mal_pkey_free(key);
        free(sig);
        return mal_value_new_undefined();
    }
    if (!mal_value_is_undefined(callback)) {
        MalValue result = crypto_signature_job(vm, key, hash, &options, message, length, sig, sig_length, callback);
        free(sig);
        return result;
    }
    i32 status = mal_pkey_verify(key, hash, options.padding, options.salt, options.p1363, (const u8 *) message, length,
        (const u8 *) sig, sig_length);
    u32 kind = mal_pkey_kind(key);
    mal_pkey_free(key);
    free(sig);
    if (status == MAL_PKEY_OK || status == MAL_PKEY_BAD_SIGNATURE) return mal_value_new_boolean(status == MAL_PKEY_OK);
    crypto_throw_signature_status(vm, kind, status);
    return mal_value_new_undefined();
}

/* Sign/Verify buffer the message in an ArrayBuffer (ring signs whole messages)
 * whose capacity grows geometrically; the used length and digest sit in a meta
 * number as used * 8 + hash. */
static bool crypto_signer_state(MalVm *vm, MalValue receiver, MalArrayBufferObject **buffer, usize *used,
    u32 *hash) {
    if (!crypto_keys_ready || !mal_value_is_object(receiver)) goto illegal;
    MalPropertyLookup data = mal_object_get_own(mal_value_to_object(receiver),
        (MalKey) {.kind = MAL_KEY_SYMBOL, .value = crypto_pkey_symbol});
    MalPropertyLookup meta = mal_object_get_own(mal_value_to_object(receiver),
        (MalKey) {.kind = MAL_KEY_SYMBOL, .value = crypto_signer_meta_symbol});
    if (!data.present || !meta.present || !mal_value_is_array_buffer_object(data.desc.value)
        || !mal_ops_is_number(meta.desc.value)) goto illegal;
    *buffer = mal_value_to_array_buffer_object(data.desc.value);
    f64 packed = mal_ops_number_as_f64(meta.desc.value);
    if (packed < 0) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Not initialised", "ERR_CRYPTO_INVALID_STATE");
        return false;
    }
    *used = (usize) (packed / 8);
    *hash = (u32) (packed - (f64) *used * 8);
    return true;
illegal:
    crypto_throw(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Illegal invocation");
    return false;
}

static void crypto_signer_set(MalVm *vm, MalValue receiver, MalValue symbol, MalValue value) {
    (void) vm;
    mal_object_set(mal_value_to_object(receiver), (MalKey) {.kind = MAL_KEY_SYMBOL, .value = symbol}, value);
}

static MalValue mal_node_crypto_signer_update(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee);

/* Sign and Verify are node:stream Writables whose _write feeds update(), as in Node. */
static MalValue crypto_new_signer(MalVm *vm, MalValue prototype, MalValue algorithm, MalValue options) {
    u32 hash;
    if (!crypto_sign_hash(vm, algorithm, &hash)) return mal_value_new_undefined();
    MalValue roots[] = {options, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalCompletion stream = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_NODE_WRITABLE_CONSTRUCTOR],
        &roots[0], mal_value_is_undefined(options) ? 0 : 1);
    if (stream.kind == MAL_COMPLETION_THROW) {
        vm->completion = stream;
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    roots[1] = stream.value;
    mal_object_set_prototype(mal_value_to_object(roots[1]), mal_value_to_object(prototype));
    byte *storage = malloc(64);
    if (storage == nullptr) {
        mal_gc_unroot(&root);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    roots[2] = mal_value_from_array_buffer_object(mal_array_buffer_object_adopt(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]), storage, 64, false));
    crypto_signer_set(vm, roots[1], crypto_pkey_symbol, roots[2]);
    crypto_signer_set(vm, roots[1], crypto_signer_meta_symbol, mal_ops_number_value((f64) hash));
    mal_gc_unroot(&root);
    return roots[1];
}

static MalValue mal_node_crypto_create_sign(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    return crypto_new_signer(vm, crypto_sign_prototype, argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined());
}

static MalValue mal_node_crypto_create_verify(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    return crypto_new_signer(vm, crypto_verify_prototype, argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined());
}

static MalValue mal_node_crypto_signer_write(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    MalValue callback = argc > 2 ? args[2] : mal_value_new_undefined();
    MalValue update_args[] = {argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined()};
    mal_node_crypto_signer_update(vm, receiver, update_args, 2, new_target, callee);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        if (!mal_value_is_callable(callback)) return mal_value_new_undefined();
        MalValue error = vm->completion.value;
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        MalRootSpan root;
        mal_gc_root(&root, &error, 1);
        MalCompletion called = mal_vm_call_value(vm, callback, mal_value_new_undefined(), &error, 1);
        mal_gc_unroot(&root);
        if (called.kind == MAL_COMPLETION_THROW) vm->completion = called;
        return mal_value_new_undefined();
    }
    if (mal_value_is_callable(callback)) {
        MalCompletion called = mal_vm_call_value(vm, callback, mal_value_new_undefined(), nullptr, 0);
        if (called.kind == MAL_COMPLETION_THROW) vm->completion = called;
    }
    return mal_value_new_undefined();
}

static MalValue mal_node_crypto_signer_update(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    MalArrayBufferObject *buffer;
    usize used;
    u32 hash;
    if (!crypto_signer_state(vm, receiver, &buffer, &used, &hash)) return mal_value_new_undefined();
    byte *bytes;
    usize length;
    if (!crypto_input_bytes(vm, argc > 0 ? args[0] : mal_value_new_undefined(),
            argc > 1 ? args[1] : mal_value_new_undefined(), "data", &bytes, &length)) return mal_value_new_undefined();
    if (used + length > buffer->byte_length) {
        usize capacity = buffer->byte_length;
        while (capacity < used + length) capacity *= 2;
        if (capacity > UINT32_MAX) { free(bytes); mal_vm_throw_allocation_error(vm); return mal_value_new_undefined(); }
        byte *grown = malloc(capacity);
        if (grown == nullptr) { free(bytes); mal_vm_throw_allocation_error(vm); return mal_value_new_undefined(); }
        memcpy(grown, buffer->data, used);
        MalValue replacement = mal_value_from_array_buffer_object(mal_array_buffer_object_adopt(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]), grown, (u32) capacity, false));
        crypto_signer_set(vm, receiver, crypto_pkey_symbol, replacement);
        buffer = mal_value_to_array_buffer_object(replacement);
    }
    if (length > 0) memcpy(buffer->data + used, bytes, length);
    free(bytes);
    crypto_signer_set(vm, receiver, crypto_signer_meta_symbol, mal_ops_number_value((f64) (used + length) * 8 + hash));
    return receiver;
}

static MalValue mal_node_crypto_signer_sign(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    MalArrayBufferObject *buffer;
    usize used;
    u32 hash;
    if (!crypto_signer_state(vm, receiver, &buffer, &used, &hash)) return mal_value_new_undefined();
    MalValue result = crypto_sign_with(vm, hash, buffer->data, used, argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(), mal_value_new_undefined());
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        crypto_signer_set(vm, receiver, crypto_signer_meta_symbol, mal_ops_number_value(-1));
    }
    return result;
}

static MalValue mal_node_crypto_signer_verify(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    MalArrayBufferObject *buffer;
    usize used;
    u32 hash;
    if (!crypto_signer_state(vm, receiver, &buffer, &used, &hash)) return mal_value_new_undefined();
    MalValue result = crypto_verify_with(vm, hash, buffer->data, used, argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(), argc > 2 ? args[2] : mal_value_new_undefined(),
        mal_value_new_undefined());
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        crypto_signer_set(vm, receiver, crypto_signer_meta_symbol, mal_ops_number_value(-1));
    }
    return result;
}

/* Node checks the optional callback right after the algorithm. */
static bool crypto_one_shot_callback(MalVm *vm, MalValue callback) {
    if (mal_value_is_undefined(callback) || mal_value_is_callable(callback)) return true;
    crypto_throw_arg_type(vm, "callback", "of type function", callback);
    return false;
}

static bool crypto_one_shot_hash(MalVm *vm, MalValue algorithm, u32 *hash) {
    if (mal_value_is_undefined(algorithm) || mal_value_is_null(algorithm)) {
        *hash = MAL_PKEY_HASH_NONE;
        return true;
    }
    return crypto_sign_hash(vm, algorithm, hash);
}

static MalValue mal_node_crypto_sign_one_shot(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    u32 hash;
    if (!crypto_one_shot_hash(vm, argc > 0 ? args[0] : mal_value_new_undefined(), &hash)
        || !crypto_one_shot_callback(vm, argc > 3 ? args[3] : mal_value_new_undefined())) {
        return mal_value_new_undefined();
    }
    MalValue data = argc > 1 ? args[1] : mal_value_new_undefined();
    if (!crypto_is_byte_source(data)) {
        crypto_throw_arg_type(vm, "data", "an instance of Buffer, TypedArray, or DataView", data);
        return mal_value_new_undefined();
    }
    byte *bytes;
    usize length;
    if (!crypto_input_bytes(vm, data, mal_value_new_undefined(), "data", &bytes, &length)) {
        return mal_value_new_undefined();
    }
    MalValue result = crypto_sign_with(vm, hash, bytes, length, argc > 2 ? args[2] : mal_value_new_undefined(),
        mal_value_new_undefined(), argc > 3 ? args[3] : mal_value_new_undefined());
    free(bytes);
    return result;
}

static MalValue mal_node_crypto_verify_one_shot(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    u32 hash;
    if (!crypto_one_shot_hash(vm, argc > 0 ? args[0] : mal_value_new_undefined(), &hash)
        || !crypto_one_shot_callback(vm, argc > 4 ? args[4] : mal_value_new_undefined())) {
        return mal_value_new_undefined();
    }
    MalValue data = argc > 1 ? args[1] : mal_value_new_undefined();
    MalValue signature = argc > 3 ? args[3] : mal_value_new_undefined();
    if (!crypto_is_byte_source(data)) {
        crypto_throw_arg_type(vm, "data", "an instance of ArrayBuffer, Buffer, TypedArray, or DataView", data);
        return mal_value_new_undefined();
    }
    if (!crypto_is_byte_source(signature)) {
        crypto_throw_arg_type(vm, "signature", "an instance of ArrayBuffer, Buffer, TypedArray, or DataView",
            signature);
        return mal_value_new_undefined();
    }
    byte *bytes;
    usize length;
    if (!crypto_input_bytes(vm, data, mal_value_new_undefined(), "data", &bytes, &length)) {
        return mal_value_new_undefined();
    }
    MalValue result = crypto_verify_with(vm, hash, bytes, length, argc > 2 ? args[2] : mal_value_new_undefined(),
        signature, mal_value_new_undefined(), argc > 4 ? args[4] : mal_value_new_undefined());
    free(bytes);
    return result;
}

static bool crypto_key_encoding(
    MalVm *vm, MalValue encoding, bool private_key, u32 kind,
    CryptoKeyEncoding *out) {
    if (mal_value_is_nil(encoding)) return true;
    if (!mal_value_is_object(encoding)) {
        crypto_throw_property_type(vm, private_key ? "options.privateKeyEncoding"
            : "options.publicKeyEncoding", "of type object", encoding);
        return false;
    }
    MalValue roots[] = {encoding, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = false;
    if (!crypto_option(vm, roots[0], "format", &roots[1])
        || !crypto_option(vm, roots[0], "type", &roots[2])) goto done;
    out->encoded = true;
    if (crypto_string_is(roots[1], "jwk")) {
        out->jwk = true;
        ok = true;
        goto done;
    }
    if (crypto_string_is(roots[1], "pem")) out->format = MAL_PKEY_FORMAT_PEM;
    else if (crypto_string_is(roots[1], "der")) out->format = MAL_PKEY_FORMAT_DER;
    else {
        crypto_throw_invalid_value(vm, private_key ? "The property 'options.privateKeyEncoding.format' is invalid."
            : "The property 'options.publicKeyEncoding.format' is invalid.", roots[1]);
        goto done;
    }
    if (!crypto_key_encoding_type(vm, roots[2], private_key, kind,
            private_key ? "options.privateKeyEncoding.type" : "options.publicKeyEncoding.type", &out->type)) {
        goto done;
    }
    ok = !private_key || crypto_key_cipher_options(vm, roots[0], "options.privateKeyEncoding", out->format,
        out->type, &out->cipher);
done:
    mal_gc_unroot(&root);
    return ok;
}

/* An rsa-pss digest option: a hash the key can sign with, or Node's error for the name. */
static bool crypto_pss_digest(MalVm *vm, MalValue name, const char *prefix, u32 *hash) {
    MalNodeCryptoStateKind kind;
    if (!crypto_digest_kind(mal_value_to_string(name), &kind)) {
        char text[64];
        crypto_copy_string(mal_value_to_string(name), text, sizeof(text));
        char message[CRYPTO_MESSAGE_CAPACITY];
        snprintf(message, sizeof(message), "Invalid %sdigest: %s", prefix, text);
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_CRYPTO_INVALID_DIGEST");
        return false;
    }
    *hash = crypto_pkey_hash_of(kind);
    if (*hash != MAL_PKEY_HASH_NONE) return true;
    mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
        "This digest is not supported for signatures by this host", "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM");
    return false;
}

/* generateKeyPair('rsa-pss') restricts the key once any PSS parameter is named. Like
 * OpenSSL, an omitted MGF1 hash follows the hash and an omitted salt length is the hash's
 * length. Validation follows Node: the salt length, both names' types, then the digests. */
static bool crypto_pss_generate_options(MalVm *vm, MalValue options, CryptoKeyPairJob *job) {
    MalValue roots[] = {mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = false;
    if (!crypto_option(vm, options, "hashAlgorithm", &roots[0])
        || !crypto_option(vm, options, "mgf1HashAlgorithm", &roots[1])
        || !crypto_option(vm, options, "saltLength", &roots[2])) goto done;
    job->pss_restricted = !mal_value_is_undefined(roots[0]) || !mal_value_is_undefined(roots[1])
        || !mal_value_is_undefined(roots[2]);
    if (!mal_value_is_undefined(roots[2])
        && !crypto_parameter_number(vm, roots[2], "options.saltLength", 0, INT32_MAX, &job->pss_salt)) goto done;
    if (!mal_value_is_undefined(roots[0]) && !mal_value_is_string(roots[0])) {
        crypto_throw_property_type(vm, "options.hashAlgorithm", "of type string", roots[0]);
        goto done;
    }
    if (!mal_value_is_undefined(roots[1]) && !mal_value_is_string(roots[1])) {
        crypto_throw_property_type(vm, "options.mgf1HashAlgorithm", "of type string", roots[1]);
        goto done;
    }
    job->pss_hash = MAL_PKEY_HASH_SHA1;
    if (!mal_value_is_undefined(roots[0]) && !crypto_pss_digest(vm, roots[0], "", &job->pss_hash)) goto done;
    job->pss_mgf1_hash = job->pss_hash;
    if (!mal_value_is_undefined(roots[1]) && !crypto_pss_digest(vm, roots[1], "MGF1 ", &job->pss_mgf1_hash))
        goto done;
    if (mal_value_is_undefined(roots[2])) job->pss_salt = (u32) crypto_pkey_hash_length(job->pss_hash);
    ok = true;
done:
    mal_gc_unroot(&root);
    return ok;
}

static bool crypto_key_pair_plan(
    MalVm *vm, MalValue type, MalValue options, CryptoKeyPairJob *job) {
    if (!mal_value_is_string(type)) {
        crypto_throw_arg_type(vm, "type", "of type string", type);
        return false;
    }
    MalValue roots[] = {type, options, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = false;
    if (crypto_string_is(roots[0], "ed25519")) {
        job->kind = MAL_PKEY_ED25519;
    } else if (crypto_string_is(roots[0], "x25519")) {
        job->kind = MAL_PKEY_X25519;
    } else if (crypto_string_is(roots[0], "ec")) {
        if (!crypto_option(vm, roots[1], "namedCurve", &roots[2])) goto done;
        if (!mal_value_is_string(roots[2])) {
            crypto_throw_property_type(vm, "options.namedCurve", "of type string", roots[2]);
            goto done;
        }
        // Like OpenSSL, generateKeyPair also takes the NIST names; createECDH does not.
        job->kind = crypto_jwk_curve_kind(roots[2]);
        if (job->kind == 0) job->kind = crypto_curve_kind(roots[2]);
        if (job->kind == 0) {
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "Invalid EC curve name", "ERR_CRYPTO_INVALID_CURVE");
            goto done;
        }
    } else if (crypto_string_is(roots[0], "rsa") || crypto_string_is(roots[0], "rsa-pss")) {
        if (!mal_value_is_object(roots[1])) {
            crypto_throw_arg_type(vm, "options", "of type object", roots[1]);
            goto done;
        }
        job->kind = crypto_string_is(roots[0], "rsa") ? MAL_PKEY_RSA : MAL_PKEY_RSA_PSS;
        if (!crypto_option(vm, roots[1], "modulusLength", &roots[2])
            || !crypto_parameter_number(vm, roots[2], "options.modulusLength", 0, UINT32_MAX,
                &job->modulus_bits)) goto done;
        if (!crypto_option(vm, roots[1], "publicExponent", &roots[2])) goto done;
        job->public_exponent = 65537;
        if (!mal_value_is_nil(roots[2])
            && !crypto_parameter_number(vm, roots[2], "options.publicExponent", 0, UINT32_MAX,
                &job->public_exponent)) goto done;
        if (job->kind == MAL_PKEY_RSA_PSS && !crypto_pss_generate_options(vm, roots[1], job)) goto done;
    } else {
        char name[64];
        crypto_copy_string(mal_value_to_string(roots[0]), name, sizeof(name));
        char message[CRYPTO_MESSAGE_CAPACITY];
        snprintf(message, sizeof(message),
            "The argument 'type' must be a supported key type. Received '%s'", name);
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_VALUE");
        goto done;
    }
    if (!crypto_option(vm, roots[1], "publicKeyEncoding", &roots[2])
        || !crypto_key_encoding(vm, roots[2], false, job->kind, &job->public_encoding)
        || !crypto_option(vm, roots[1], "privateKeyEncoding", &roots[2])
        || !crypto_key_encoding(vm, roots[2], true, job->kind, &job->private_encoding)) goto done;
    ok = true;
done:
    mal_gc_unroot(&root);
    return ok;
}

/* Consumes the handle, including failures while encoding its output. */
static MalValue crypto_generated_key(MalVm *vm, MalPkey *key, const CryptoKeyEncoding *encoding) {
    if (!encoding->encoded) return crypto_new_pkey_object(vm, key);
    if (encoding->jwk) {
        MalValue value = crypto_pkey_jwk(vm, key, mal_value_new_undefined());
        mal_pkey_free(key);
        return value;
    }
    bool private_key = mal_pkey_is_private(key);
    byte *bytes;
    usize length;
    bool exported = encoding->cipher.cipher != 0
        ? crypto_pkey_export_encrypted_bytes(vm, key, encoding->format, encoding->type, &encoding->cipher,
            &bytes, &length)
        : crypto_pkey_export_bytes(vm, key, encoding->format, encoding->type, private_key, &bytes, &length);
    mal_pkey_free(key);
    if (!exported) return mal_value_new_undefined();
    if (encoding->format == MAL_PKEY_FORMAT_DER)
        return private_key && encoding->cipher.cipher == 0 ? mal_node_buffer_from_owned_secret_bytes(vm, bytes, length)
                           : mal_node_buffer_from_owned_bytes(vm, bytes, length);
    MalValue value = mal_value_from_string(mal_string_new_ascii(&vm->heap, bytes, length));
    crypto_scrub_free(bytes, length);
    return value;
}

static bool crypto_key_pair_result(
    MalVm *vm, CryptoKeyPairJob *job, MalValue *public_key, MalValue *private_key) {
    if (job->status != MAL_PKEY_OK) {
        crypto_throw_rsa_status(vm, job->status);
        return false;
    }
    MalPkey *key = job->public_key;
    job->public_key = nullptr;
    *public_key = crypto_generated_key(vm, key, &job->public_encoding);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    key = job->private_key;
    job->private_key = nullptr;
    *private_key = crypto_generated_key(vm, key, &job->private_encoding);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

static MalValue mal_node_crypto_generate_key_pair_sync(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    CryptoKeyPairJob job = {0};
    if (!crypto_key_pair_plan(vm, argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(), &job)) {
        crypto_key_pair_dispose(&job);
        return mal_value_new_undefined();
    }
    crypto_key_pair_run(&job);
    MalValue roots[] = {mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (crypto_key_pair_result(vm, &job, &roots[0], &roots[1])) {
        roots[2] = mal_value_from_object(mal_intrinsic_new_object(vm));
        crypto_set(vm, roots[2], "publicKey", roots[0]);
        crypto_set(vm, roots[2], "privateKey", roots[1]);
    }
    crypto_key_pair_dispose(&job);
    mal_gc_unroot(&root);
    return roots[2];
}

static MalValue mal_node_crypto_generate_key_pair(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue options = argc > 1 ? args[1] : mal_value_new_undefined();
    MalValue callback = argc > 2 ? args[2] : mal_value_new_undefined();
    if (mal_value_is_callable(options) && argc < 3) {
        callback = options;
        options = mal_value_new_undefined();
    }
    if (!mal_value_is_callable(callback)) {
        crypto_throw_arg_type(vm, "callback", "of type function", callback);
        return mal_value_new_undefined();
    }
    if (!crypto_require_host(vm)) return mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &callback, 1);
    CryptoKeyPairJob *job = calloc(1, sizeof(*job));
    if (job == nullptr) {
        mal_gc_unroot(&root);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    if (!crypto_key_pair_plan(vm, argc > 0 ? args[0] : mal_value_new_undefined(), options, job)) {
        crypto_key_pair_free(job);
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    MalNodeCryptoAsync *state = crypto_async_new(vm, CRYPTO_ASYNC_KEY_PAIR, callback);
    MalBlockingWorkReservation reservation = {0};
    MalHostHandle operation = 0;
    if (state == nullptr
        || !mal_blocking_work_reserve(mal_host(vm), sizeof(*job), &reservation)
        || !mal_blocking_work_start(mal_host(vm), crypto_key_pair_run, job, crypto_key_pair_free,
            &reservation, &operation, false)) {
        mal_blocking_work_reservation_release(&reservation);
        crypto_key_pair_free(job);
        free(state);
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "crypto work could not be scheduled", "EAGAIN");
    } else {
        crypto_async_link(state, operation);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}


static bool crypto_web_is_agreement(CryptoWebAsym kind) {
    return kind == CRYPTO_WEB_ECDH || kind == CRYPTO_WEB_X25519;
}

static CryptoWebAsym crypto_web_asym(MalVm *vm, MalValue algorithm, bool *ok) {
    *ok = true;
    MalValue name = mal_value_is_object(algorithm) ? crypto_get(vm, algorithm, "name", ok) : algorithm;
    if (!*ok || !mal_value_is_string(name)) return CRYPTO_WEB_NONE;
    static const struct { const char *name; CryptoWebAsym kind; } names[] = {
        {"RSASSA-PKCS1-v1_5", CRYPTO_WEB_RSASSA}, {"RSA-PSS", CRYPTO_WEB_RSA_PSS},
        {"ECDSA", CRYPTO_WEB_ECDSA}, {"Ed25519", CRYPTO_WEB_ED25519}, {"ECDH", CRYPTO_WEB_ECDH},
        {"X25519", CRYPTO_WEB_X25519}, {"RSA-OAEP", CRYPTO_WEB_RSA_OAEP}};
    for (usize i = 0; i < countof(names); i++) {
        if (mal_string_equals_ascii_ci(mal_value_to_string(name), names[i].name)) return names[i].kind;
    }
    return CRYPTO_WEB_NONE;
}

static const char *crypto_web_asym_name(CryptoWebAsym kind) {
    switch (kind) {
        case CRYPTO_WEB_RSASSA: return "RSASSA-PKCS1-v1_5";
        case CRYPTO_WEB_RSA_PSS: return "RSA-PSS";
        case CRYPTO_WEB_ECDSA: return "ECDSA";
        case CRYPTO_WEB_ECDH: return "ECDH";
        case CRYPTO_WEB_X25519: return "X25519";
        case CRYPTO_WEB_RSA_OAEP: return "RSA-OAEP";
        default: return "Ed25519";
    }
}

/* `hash` as a string or `{name}` inside `parameters`. */
static bool crypto_web_param_hash(MalVm *vm, MalValue parameters, MalNodeCryptoStateKind *kind) {
    bool ok = true;
    MalValue hash = crypto_get(vm, parameters, "hash", &ok);
    if (!ok) return false;
    if (mal_value_is_object(hash)) hash = crypto_get(vm, hash, "name", &ok);
    return ok && crypto_web_hash(hash, kind);
}

static u32 crypto_web_pkey_hash(MalNodeCryptoStateKind kind) {
    return kind == MAL_NODE_CRYPTO_SHA1 ? MAL_PKEY_HASH_SHA1 : kind == MAL_NODE_CRYPTO_SHA384 ? MAL_PKEY_HASH_SHA384
        : kind == MAL_NODE_CRYPTO_SHA512 ? MAL_PKEY_HASH_SHA512 : MAL_PKEY_HASH_SHA256;
}

static bool crypto_web_is_rsa(CryptoWebAsym kind) {
    return kind == CRYPTO_WEB_RSASSA || kind == CRYPTO_WEB_RSA_PSS || kind == CRYPTO_WEB_RSA_OAEP;
}

/* Consumes `key`; `hash` matters for the RSA algorithms only. */
static MalValue crypto_web_asym_key(MalVm *vm, MalPkey *key, CryptoWebAsym algorithm, MalNodeCryptoStateKind hash,
    bool extractable, MalValue usages) {
    bool private_key = mal_pkey_is_private(key);
    u32 kind = mal_pkey_kind(key);
    u32 bits = mal_pkey_modulus_bits(key);
    u8 exponent[16];
    usize exponent_length = 0;
    if (kind == MAL_PKEY_RSA) (void) mal_pkey_jwk_field(key, 1, exponent, sizeof(exponent), &exponent_length);
    byte *der;
    usize length;
    if (!crypto_pkey_export_bytes(vm, key, MAL_PKEY_FORMAT_DER,
            private_key ? MAL_PKEY_TYPE_PKCS8 : MAL_PKEY_TYPE_SPKI, private_key, &der, &length)) {
        mal_pkey_free(key);
        return mal_value_new_undefined();
    }
    byte *stored = malloc(length + CRYPTO_WEB_KEY_HEADER);
    if (stored == nullptr) {
        crypto_scrub_free(der, length);
        mal_pkey_free(key);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    bool agreement = crypto_web_is_agreement(algorithm);
    bool encryption = algorithm == CRYPTO_WEB_RSA_OAEP;
    stored[0] = (byte) (private_key
        ? (agreement ? CRYPTO_WEB_AGREE_PRIVATE : encryption ? CRYPTO_WEB_CRYPT_PRIVATE : CRYPTO_WEB_PRIVATE)
        : (agreement ? CRYPTO_WEB_AGREE_PUBLIC : encryption ? CRYPTO_WEB_CRYPT_PUBLIC : CRYPTO_WEB_PUBLIC));
    memcpy(stored + CRYPTO_WEB_KEY_HEADER, der, length);
    crypto_scrub_free(der, length);
    MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm)), usages, mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    crypto_set(vm, roots[0], "name", mal_value_from_string(mal_intrinsic_ascii(vm,
        (const byte *) crypto_web_asym_name(algorithm))));
    if (kind == MAL_PKEY_RSA) {
        crypto_set(vm, roots[0], "modulusLength", mal_ops_number_value((f64) bits));
        byte *copy = malloc(exponent_length > 0 ? exponent_length : 1);
        if (copy != nullptr) {
            memcpy(copy, exponent, exponent_length);
            roots[2] = mal_node_buffer_from_owned_bytes(vm, copy, exponent_length);
            crypto_set(vm, roots[0], "publicExponent", roots[2]);
        }
        roots[2] = mal_value_from_object(mal_intrinsic_new_object(vm));
        crypto_set(vm, roots[2], "name", mal_value_from_string(mal_intrinsic_ascii(vm,
            (const byte *) crypto_web_hash_name(hash))));
        crypto_set(vm, roots[0], "hash", roots[2]);
    } else if (crypto_curve_of_kind(kind) != nullptr) {
        crypto_set(vm, roots[0], "namedCurve", mal_value_from_string(mal_intrinsic_ascii(vm,
            (const byte *) crypto_curve_of_kind(kind)->web)));
    }
    roots[3] = crypto_web_new_key(vm, stored, length + CRYPTO_WEB_KEY_HEADER, roots[0], extractable, roots[1]);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_pkey_free(key);
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    crypto_attach_pkey(vm, roots[3], key);
    crypto_set(vm, roots[3], "type", mal_value_from_string(mal_intrinsic_ascii(vm,
        (const byte *) (private_key ? "private" : "public"))));
    mal_gc_unroot(&root);
    return roots[3];
}

static MalArrayBufferObject *crypto_web_stored(MalValue key) {
    if (!mal_value_is_object(key) || !mal_value_is_symbol(crypto_crypto_key_symbol)) return nullptr;
    MalPropertyLookup lookup = mal_object_get_own(mal_value_to_object(key),
        (MalKey) {.kind = MAL_KEY_SYMBOL, .value = crypto_crypto_key_symbol});
    if (!lookup.present || !mal_value_is_array_buffer_object(lookup.desc.value)) return nullptr;
    MalArrayBufferObject *stored = mal_value_to_array_buffer_object(lookup.desc.value);
    return stored->byte_length >= CRYPTO_WEB_KEY_HEADER ? stored : nullptr;
}

static bool crypto_web_is_asym_key(MalValue key) {
    MalArrayBufferObject *stored = crypto_web_stored(key);
    return stored != nullptr && (u8) stored->data[0] >= CRYPTO_WEB_PRIVATE
        && (u8) stored->data[0] <= CRYPTO_WEB_CRYPT_PUBLIC;
}

static bool crypto_web_is_private_key(MalValue key) {
    MalArrayBufferObject *stored = crypto_web_stored(key);
    return stored != nullptr && ((u8) stored->data[0] == CRYPTO_WEB_PRIVATE
        || (u8) stored->data[0] == CRYPTO_WEB_AGREE_PRIVATE || (u8) stored->data[0] == CRYPTO_WEB_CRYPT_PRIVATE);
}

static bool crypto_web_is_agreement_key(MalValue key) {
    MalArrayBufferObject *stored = crypto_web_stored(key);
    return stored != nullptr
        && ((u8) stored->data[0] == CRYPTO_WEB_AGREE_PRIVATE || (u8) stored->data[0] == CRYPTO_WEB_AGREE_PUBLIC);
}

static MalPkey *crypto_web_pkey(MalValue key) {
    return crypto_web_is_asym_key(key) ? crypto_pkey_from_object(key) : nullptr;
}

/* A WebCrypto namedCurve: the NIST curves only. */
static u32 crypto_web_curve_kind(MalValue curve) {
    u32 kind = crypto_jwk_curve_kind(curve);
    return kind == MAL_PKEY_EC_SECP256K1 ? 0 : kind;
}

static MalPkey *crypto_web_import_material(MalVm *vm, MalValue format, MalValue data, CryptoWebAsym algorithm,
    MalValue parameters) {
    if (crypto_string_is(format, "jwk")) {
        MalValue d;
        if (!crypto_option(vm, data, "d", &d)) return nullptr;
        return crypto_pkey_from_jwk(vm, data, !mal_value_is_undefined(d), true);
    }
    MalBufferSourceSpan span;
    if (!crypto_is_byte_source(data) || mal_buffer_source_span(data, &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"keyData\" argument must be an instance of ArrayBuffer, Buffer, TypedArray, or DataView.",
            "ERR_INVALID_ARG_TYPE");
        return nullptr;
    }
    MalPkey *key = nullptr;
    i32 status = MAL_PKEY_INVALID_ARGUMENT;
    if (crypto_string_is(format, "spki")) {
        status = mal_pkey_import((const u8 *) span.data, span.length, MAL_PKEY_FORMAT_DER, MAL_PKEY_TYPE_SPKI, false, nullptr, 0, &key);
    } else if (crypto_string_is(format, "pkcs8")) {
        status = mal_pkey_import((const u8 *) span.data, span.length, MAL_PKEY_FORMAT_DER, MAL_PKEY_TYPE_PKCS8, true, nullptr, 0, &key);
    } else if (crypto_string_is(format, "raw") && !crypto_web_is_rsa(algorithm)) {
        u32 kind = algorithm == CRYPTO_WEB_ED25519 ? MAL_PKEY_ED25519 : MAL_PKEY_X25519;
        if (algorithm == CRYPTO_WEB_ECDSA || algorithm == CRYPTO_WEB_ECDH) {
            MalValue curve;
            if (!crypto_option(vm, parameters, "namedCurve", &curve)) return nullptr;
            kind = crypto_web_curve_kind(curve);
            if (kind == 0) {
                mal_dom_exception_throw(vm, (const byte *) "Unrecognized namedCurve", (const byte *) "NotSupportedError");
                return nullptr;
            }
        }
        status = mal_pkey_import_raw(kind, (const u8 *) span.data, span.length, false, &key);
    } else {
        mal_dom_exception_throw(vm, (const byte *) "Unsupported key format", (const byte *) "NotSupportedError");
        return nullptr;
    }
    if (status != MAL_PKEY_OK) {
        mal_dom_exception_throw(vm, (const byte *) "Invalid keyData", (const byte *) "DataError");
        return nullptr;
    }
    return key;
}

static bool crypto_web_kind_matches(u32 kind, CryptoWebAsym algorithm) {
    switch (algorithm) {
        case CRYPTO_WEB_RSASSA: case CRYPTO_WEB_RSA_PSS: case CRYPTO_WEB_RSA_OAEP: return kind == MAL_PKEY_RSA;
        case CRYPTO_WEB_ECDSA: case CRYPTO_WEB_ECDH: return kind == MAL_PKEY_EC_P256 || kind == MAL_PKEY_EC_P384
            || kind == MAL_PKEY_EC_P521;
        case CRYPTO_WEB_ED25519: return kind == MAL_PKEY_ED25519;
        case CRYPTO_WEB_X25519: return kind == MAL_PKEY_X25519;
        default: return false;
    }
}

/* Settles `promise` with a CryptoKey made from `key` (consumed), or rejects. */
static void crypto_web_settle_key(MalVm *vm, MalValue promise, MalPkey *key, CryptoWebAsym algorithm,
    MalValue parameters, bool extractable, MalValue usages) {
    MalNodeCryptoStateKind hash = MAL_NODE_CRYPTO_SHA256;
    if (crypto_web_is_rsa(algorithm)) {
        if (!crypto_web_param_hash(vm, parameters, &hash)) {
            mal_pkey_free(key);
            if (vm->completion.kind != MAL_COMPLETION_THROW) {
                mal_dom_exception_throw(vm, (const byte *) "Unrecognized hash", (const byte *) "NotSupportedError");
            }
            crypto_settle_with_completion(vm, promise);
            return;
        }
    }
    if (!crypto_web_kind_matches(mal_pkey_kind(key), algorithm)) {
        mal_pkey_free(key);
        crypto_web_reject_dom(vm, promise, "Invalid key type", "DataError");
        return;
    }
    if (algorithm == CRYPTO_WEB_ECDSA || algorithm == CRYPTO_WEB_ECDH) {
        MalValue curve;
        if (!crypto_option(vm, parameters, "namedCurve", &curve)) {
            mal_pkey_free(key);
            crypto_settle_with_completion(vm, promise);
            return;
        }
        u32 kind = crypto_web_curve_kind(curve);
        if (kind != mal_pkey_kind(key)) {
            mal_pkey_free(key);
            if (kind == 0) crypto_web_reject_dom(vm, promise, "Unrecognized namedCurve", "NotSupportedError");
            else crypto_web_reject_dom(vm, promise, "Named curve mismatch", "DataError");
            return;
        }
    }
    bool private_key = mal_pkey_is_private(key);
    MalValue value = crypto_web_asym_key(vm, key, algorithm, hash, extractable, usages);
    if (vm->completion.kind != MAL_COMPLETION_THROW && private_key
        && (crypto_web_is_agreement(algorithm) || algorithm == CRYPTO_WEB_RSA_OAEP)
        && crypto_web_stored(value)->data[1] == 0) {
        mal_dom_exception_throw(vm, (const byte *) "Usages cannot be empty when importing a private key.",
            (const byte *) "SyntaxError");
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) { crypto_settle_with_completion(vm, promise); return; }
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    mal_promise_fulfill(vm, mal_value_to_promise_object(promise), value);
    mal_gc_unroot(&root);
}

static const char *crypto_web_jwk_alg(MalVm *vm, MalValue algorithm, bool *ok);

/* Node's checks of an RSA JWK's use, key_ops, ext and alg members against the import; false once
 * `promise` is settled. */
static bool crypto_web_check_rsa_jwk(MalVm *vm, MalValue promise, CryptoWebAsym algorithm, MalValue jwk,
    MalValue parameters, bool extractable, MalValue usages) {
    enum { JWK, PARAMETERS, USAGES, ALG, EXT, KEY_OPS, USE, LIST, ROOT_COUNT };
    MalValue roots[ROOT_COUNT] = {jwk, parameters, usages};
    for (usize i = ALG; i < ROOT_COUNT; i++) roots[i] = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = crypto_option(vm, roots[JWK], "alg", &roots[ALG]) && crypto_option(vm, roots[JWK], "ext", &roots[EXT])
        && crypto_option(vm, roots[JWK], "key_ops", &roots[KEY_OPS]) && crypto_option(vm, roots[JWK], "use", &roots[USE]);
    u8 requested = 0, operations = 0xff;
    if (ok) ok = crypto_web_usage_list(vm, roots[USAGES], &roots[LIST], &requested, false);
    if (ok && !mal_value_is_undefined(roots[KEY_OPS])) {
        ok = crypto_web_usage_list(vm, roots[KEY_OPS], &roots[LIST], &operations, true);
    }
    MalNodeCryptoStateKind hash = MAL_NODE_CRYPTO_SHA256;
    if (ok && !mal_value_is_undefined(roots[ALG]) && !crypto_web_param_hash(vm, roots[PARAMETERS], &hash)) {
        // An unrecognized hash is reported once the key is imported.
        ok = vm->completion.kind != MAL_COMPLETION_THROW;
        roots[ALG] = mal_value_new_undefined();
    }
    if (!ok) {
        crypto_settle_with_completion(vm, promise);
        mal_gc_unroot(&root);
        return false;
    }
    const char *problem = nullptr;
    const char *use = algorithm == CRYPTO_WEB_RSA_OAEP ? "enc" : "sig";
    if (requested != 0 && !mal_value_is_undefined(roots[USE]) && !crypto_string_is(roots[USE], use)) {
        problem = "Invalid JWK \"use\" Parameter";
    } else if ((requested & ~operations) != 0) {
        problem = "Key operations and usage mismatch";
    } else if (extractable && mal_value_is_boolean(roots[EXT]) && !mal_value_to_boolean(roots[EXT])) {
        problem = "JWK \"ext\" Parameter and extractable mismatch";
    } else if (!mal_value_is_undefined(roots[ALG])) {
        MalValue algorithm_object = mal_value_from_object(mal_intrinsic_new_object(vm));
        roots[LIST] = algorithm_object;
        crypto_set(vm, algorithm_object, "name", mal_value_from_string(mal_intrinsic_ascii(vm,
            (const byte *) crypto_web_asym_name(algorithm))));
        crypto_set(vm, algorithm_object, "hash", mal_value_from_string(mal_intrinsic_ascii(vm,
            (const byte *) crypto_web_hash_name(hash))));
        bool named = true;
        const char *expected = crypto_web_jwk_alg(vm, algorithm_object, &named);
        if (expected == nullptr || !crypto_string_is(roots[ALG], expected)) {
            problem = "JWK \"alg\" does not match the requested algorithm";
        }
    }
    mal_gc_unroot(&root);
    if (problem == nullptr) return true;
    crypto_web_reject_dom(vm, promise, problem, "DataError");
    return false;
}

static void crypto_web_import_asym(MalVm *vm, MalValue promise, CryptoWebAsym algorithm, const MalValue *args,
    i32 argc) {
    MalValue format = argc > 0 ? args[0] : mal_value_new_undefined();
    MalValue parameters = argc > 2 ? args[2] : mal_value_new_undefined();
    if (crypto_string_is(format, "jwk") && crypto_web_is_rsa(algorithm) && argc > 1 && mal_value_is_object(args[1])
        && !crypto_web_check_rsa_jwk(vm, promise, algorithm, args[1], parameters, argc > 3 && mal_value_is_truthy(args[3]),
            argc > 4 ? args[4] : mal_value_new_undefined())) {
        return;
    }
    MalPkey *key = crypto_web_import_material(vm, format, argc > 1 ? args[1] : mal_value_new_undefined(), algorithm,
        parameters);
    if (key == nullptr) { crypto_settle_with_completion(vm, promise); return; }
    crypto_web_settle_key(vm, promise, key, algorithm, parameters,
        argc > 3 && mal_value_is_truthy(args[3]), argc > 4 ? args[4] : mal_value_new_undefined());
}

/* subtle.sign/verify for asymmetric keys; `signature` is undefined when signing. */
static void crypto_web_sign_asym(MalVm *vm, MalValue promise, CryptoWebAsym algorithm, MalValue parameters,
    MalValue key_value, MalValue data, MalValue signature) {
    MalPkey *key = crypto_web_pkey(key_value);
    if (key == nullptr) { crypto_web_reject_dom(vm, promise, "Invalid key", "InvalidAccessError"); return; }
    if (!crypto_web_key_has_usage(key_value, mal_value_is_undefined(signature) ? CRYPTO_WEB_SIGN : CRYPTO_WEB_VERIFY)) {
        mal_pkey_free(key);
        crypto_web_reject_dom(vm, promise, "Key usage mismatch", "InvalidAccessError");
        return;
    }
    bool ok = true;
    MalValue key_algorithm = crypto_get(vm, key_value, "algorithm", &ok);
    if (!ok || crypto_web_asym(vm, key_algorithm, &ok) != algorithm) {
        mal_pkey_free(key);
        if (!ok) crypto_settle_with_completion(vm, promise);
        else crypto_web_reject_dom(vm, promise, "Key algorithm mismatch", "InvalidAccessError");
        return;
    }
    MalNodeCryptoStateKind hash_kind = MAL_NODE_CRYPTO_SHA256;
    u32 hash = MAL_PKEY_HASH_NONE;
    u32 padding = algorithm == CRYPTO_WEB_RSA_PSS ? MAL_PKEY_PADDING_PSS : MAL_PKEY_PADDING_PKCS1;
    i32 salt = -1;
    if (algorithm == CRYPTO_WEB_ECDSA) {
        if (!crypto_web_param_hash(vm, parameters, &hash_kind)) {
            mal_pkey_free(key);
            if (vm->completion.kind != MAL_COMPLETION_THROW) {
                mal_dom_exception_throw(vm, (const byte *) "Unrecognized hash", (const byte *) "NotSupportedError");
            }
            crypto_settle_with_completion(vm, promise);
            return;
        }
        hash = crypto_web_pkey_hash(hash_kind);
    } else if (algorithm != CRYPTO_WEB_ED25519) {
        (void) crypto_web_param_hash(vm, key_algorithm, &hash_kind);
        hash = crypto_web_pkey_hash(hash_kind);
        if (algorithm == CRYPTO_WEB_RSA_PSS) {
            MalValue salt_value = crypto_get(vm, parameters, "saltLength", &ok);
            if (mal_ops_is_number(salt_value)) salt = (i32) mal_ops_number_as_f64(salt_value);
        }
    }
    MalBufferSourceSpan span;
    if (!crypto_is_byte_source(data) || mal_buffer_source_span(data, &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
        mal_pkey_free(key);
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"data\" argument must be an instance of ArrayBuffer, Buffer, TypedArray, or DataView.",
            "ERR_INVALID_ARG_TYPE");
        crypto_settle_with_completion(vm, promise);
        return;
    }
    bool verify = !mal_value_is_undefined(signature);
    MalBufferSourceSpan sig = {0};
    if (verify
        && (!crypto_is_byte_source(signature) || mal_buffer_source_span(signature, &sig) != MAL_BUFFER_SOURCE_SPAN_OK)) {
        mal_pkey_free(key);
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"signature\" argument must be an instance of ArrayBuffer, Buffer, TypedArray, or DataView.",
            "ERR_INVALID_ARG_TYPE");
        crypto_settle_with_completion(vm, promise);
        return;
    }
    if (!verify && !mal_pkey_is_private(key)) {
        mal_pkey_free(key);
        crypto_web_reject_dom(vm, promise, "Unable to use this key to sign", "InvalidAccessError");
        return;
    }
    // Room for the largest signature: RSA at 8192 bits.
    CryptoJob *job = crypto_job_new(vm, CRYPTO_JOB_SIGNATURE, &span, verify ? 0 : 1024);
    if (job != nullptr && verify && !crypto_job_bytes_copy(&job->expected, sig.data, sig.length)) {
        crypto_job_free(job);
        job = nullptr;
        mal_vm_throw_allocation_error(vm);
    }
    if (job == nullptr) {
        mal_pkey_free(key);
        crypto_settle_with_completion(vm, promise);
        return;
    }
    job->pkey = key;
    job->pkey_hash = hash;
    job->padding = padding;
    job->salt = salt;
    job->p1363 = algorithm == CRYPTO_WEB_ECDSA;
    job->verify = verify;
    crypto_job_dispatch(vm, promise, mal_value_new_undefined(), job);
}

/* The JWK `alg` registered for a CryptoKey's algorithm, or null when JWA names none. */
static const char *crypto_web_jwk_alg(MalVm *vm, MalValue algorithm, bool *ok) {
    CryptoWebAsym kind = crypto_web_asym(vm, algorithm, ok);
    if (!*ok) return nullptr;
    if (kind == CRYPTO_WEB_ED25519) return "Ed25519";
    if (!crypto_web_is_rsa(kind)) return nullptr;
    MalNodeCryptoStateKind hash;
    if (!crypto_web_param_hash(vm, algorithm, &hash)) {
        *ok = vm->completion.kind != MAL_COMPLETION_THROW;
        return nullptr;
    }
    static const char *const RS[] = {"RS1", "RS256", "RS384", "RS512"};
    static const char *const PS[] = {"PS1", "PS256", "PS384", "PS512"};
    static const char *const OAEP[] = {"RSA-OAEP", "RSA-OAEP-256", "RSA-OAEP-384", "RSA-OAEP-512"};
    usize index = hash == MAL_NODE_CRYPTO_SHA1 ? 0 : hash == MAL_NODE_CRYPTO_SHA256 ? 1
        : hash == MAL_NODE_CRYPTO_SHA384 ? 2 : 3;
    return kind == CRYPTO_WEB_RSASSA ? RS[index] : kind == CRYPTO_WEB_RSA_PSS ? PS[index] : OAEP[index];
}

static void crypto_web_jwk_header(MalVm *vm, MalObject *jwk, MalValue web_key) {
    MalValue roots[] = {web_key, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = true;
    roots[1] = crypto_get(vm, web_key, "usages", &ok);
    if (ok && mal_value_is_array_object(roots[1])) {
        MalArrayObject *source = mal_value_to_array_object(roots[1]);
        roots[2] = mal_value_from_array_object(mal_array_object_new_from_values(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), source->elements,
            source->elements == nullptr ? 0 : source->dense_count));
        crypto_set(vm, mal_value_from_object(jwk), "key_ops", roots[2]);
    }
    if (ok) crypto_set(vm, mal_value_from_object(jwk), "ext", mal_value_new_boolean(true));
    if (ok) roots[1] = crypto_get(vm, web_key, "algorithm", &ok);
    const char *alg = ok ? crypto_web_jwk_alg(vm, roots[1], &ok) : nullptr;
    if (alg != nullptr) crypto_define_ascii(vm, jwk, "alg", alg);
    mal_gc_unroot(&root);
}

static MalValue mal_node_crypto_subtle_export_key(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue roots[] = {crypto_new_promise(vm), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue format = argc > 0 ? args[0] : mal_value_new_undefined();
    MalValue key_value = argc > 1 ? args[1] : mal_value_new_undefined();
    MalPkey *key = crypto_web_is_asym_key(key_value) ? crypto_web_pkey(key_value) : nullptr;
    bool ok = true;
    MalValue extractable = key == nullptr ? mal_value_new_undefined() : mal_value_new_boolean(crypto_web_key_extractable(key_value));
    MalArrayBufferObject *secret = key == nullptr ? crypto_web_stored(key_value) : nullptr;
    u8 secret_tag = secret == nullptr ? 0 : (u8) secret->data[0];
    if (secret_tag == CRYPTO_WEB_PBKDF2 || secret_tag == CRYPTO_WEB_HKDF) {
        char message[48];
        snprintf(message, sizeof(message), "%s key export is not supported", crypto_web_secret_name(secret_tag));
        crypto_web_reject_dom(vm, roots[0], message, "NotSupportedError");
    } else if (secret != nullptr && (crypto_string_is(format, "raw") || crypto_string_is(format, "jwk"))) {
        if (!crypto_web_key_extractable(key_value)) {
            crypto_web_reject_dom(vm, roots[0], "key is not extractable", "InvalidAccessError");
        } else if (crypto_string_is(format, "jwk")) {
            roots[1] = crypto_web_secret_jwk(vm, key_value);
            if (vm->completion.kind == MAL_COMPLETION_THROW) crypto_settle_with_completion(vm, roots[0]);
            else mal_promise_fulfill(vm, mal_value_to_promise_object(roots[0]), roots[1]);
        } else {
            secret = crypto_web_stored(key_value);
            usize length = secret == nullptr ? 0 : secret->byte_length - CRYPTO_WEB_KEY_HEADER;
            byte *copy = malloc(length > 0 ? length : 1);
            if (copy == nullptr) {
                mal_vm_throw_allocation_error(vm);
                crypto_settle_with_completion(vm, roots[0]);
            } else {
                if (length > 0) memcpy(copy, secret->data + CRYPTO_WEB_KEY_HEADER, length);
                roots[1] = mal_value_from_array_buffer_object(mal_array_buffer_object_adopt(&vm->heap,
                    mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]), copy, (u32) length,
                    true));
                mal_promise_fulfill(vm, mal_value_to_promise_object(roots[0]), roots[1]);
            }
        }
    } else if (key == nullptr) {
        crypto_web_reject_dom(vm, roots[0], "Unsupported key for export", "NotSupportedError");
    } else if (!ok || !mal_value_is_truthy(extractable)) {
        mal_pkey_free(key);
        if (!ok) crypto_settle_with_completion(vm, roots[0]);
        else crypto_web_reject_dom(vm, roots[0], "key is not extractable", "InvalidAccessError");
    } else if (crypto_string_is(format, "jwk")) {
        roots[1] = crypto_pkey_jwk(vm, key, key_value);
        mal_pkey_free(key);
        if (vm->completion.kind == MAL_COMPLETION_THROW) crypto_settle_with_completion(vm, roots[0]);
        else mal_promise_fulfill(vm, mal_value_to_promise_object(roots[0]), roots[1]);
    } else if (crypto_string_is(format, "raw") && !mal_pkey_is_private(key) && mal_pkey_kind(key) != MAL_PKEY_RSA) {
        u8 point[133];
        usize length = 0;
        usize x_length = 0;
        usize y_length = 0;
        bool okp = crypto_pkey_is_okp(mal_pkey_kind(key));
        if (!okp) point[length++] = 4;
        (void) mal_pkey_jwk_field(key, 0, point + length, sizeof(point) - length, &x_length);
        length += x_length;
        if (!okp) {
            (void) mal_pkey_jwk_field(key, 1, point + length, sizeof(point) - length, &y_length);
            length += y_length;
        }
        mal_pkey_free(key);
        byte *copy = malloc(length);
        if (copy == nullptr) {
            mal_vm_throw_allocation_error(vm);
            crypto_settle_with_completion(vm, roots[0]);
        } else {
            memcpy(copy, point, length);
            roots[1] = mal_value_from_array_buffer_object(mal_array_buffer_object_adopt(&vm->heap,
                mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]), copy, (u32) length, false));
            mal_promise_fulfill(vm, mal_value_to_promise_object(roots[0]), roots[1]);
        }
    } else {
        bool private_key = mal_pkey_is_private(key);
        bool spki = crypto_string_is(format, "spki");
        if ((spki && private_key) || (!spki && (!crypto_string_is(format, "pkcs8") || !private_key))) {
            mal_pkey_free(key);
            crypto_web_reject_dom(vm, roots[0], "Unsupported export format for this key", "InvalidAccessError");
        } else {
            byte *der;
            usize length;
            bool exported = crypto_pkey_export_bytes(vm, key, MAL_PKEY_FORMAT_DER,
                spki ? MAL_PKEY_TYPE_SPKI : MAL_PKEY_TYPE_PKCS8, private_key, &der, &length);
            mal_pkey_free(key);
            if (!exported) {
                crypto_settle_with_completion(vm, roots[0]);
            } else {
                roots[1] = mal_value_from_array_buffer_object(mal_array_buffer_object_adopt(&vm->heap,
                    mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]), der, (u32) length,
                    private_key));
                mal_promise_fulfill(vm, mal_value_to_promise_object(roots[0]), roots[1]);
            }
        }
    }
    mal_gc_unroot(&root);
    return roots[0];
}

static bool crypto_web_arguments(MalVm *vm, const char *operation, i32 argc, i32 required) {
    if (argc >= required) return true;
    char message[128];
    snprintf(message, sizeof(message), "Failed to execute '%s' on 'SubtleCrypto': %d arguments required, but only %d present.",
        operation, (int) required, (int) argc);
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_MISSING_ARGS");
    return false;
}

/* Web IDL's KeyFormat conversion, which stringifies before matching. */
static bool crypto_web_key_format(MalVm *vm, MalValue value, const char *operation, MalValue *format) {
    MalString *text;
    if (!mal_vm_to_string(vm, value, &text)) return false;
    static const char *const formats[] = {"raw", "spki", "pkcs8", "jwk"};
    for (usize i = 0; i < countof(formats); i++) {
        if (mal_string_equals_ascii(text, formats[i])) {
            *format = mal_value_from_string(text);
            return true;
        }
    }
    char message[128];
    snprintf(message, sizeof(message),
        "Failed to execute '%s' on 'SubtleCrypto': 1st argument is not a valid enum value of type KeyFormat.", operation);
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_VALUE");
    return false;
}

static bool crypto_web_crypto_key_argument(MalVm *vm, MalValue value, const char *operation, const char *ordinal) {
    if (crypto_web_stored(value) != nullptr) return true;
    char message[128];
    snprintf(message, sizeof(message), "Failed to execute '%s' on 'SubtleCrypto': %s argument is not of type CryptoKey.",
        operation, ordinal);
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_TYPE");
    return false;
}

/* wrapKey's cipher step once exportKey fulfils. Slots: the wrap algorithm, the wrapping key, and
 * the algorithm's tag | jwk << 8. */
static MalValue crypto_web_wrap_exported(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt,
    MalValue callee) {
    (void) receiver; (void) nt;
    MalNativeFunctionObject *self = mal_value_to_native_function_object(callee);
    u32 packed = (u32) mal_value_to_i32(mal_native_function_object_get_slot(self, 2));
    u8 tag = (u8) packed;
    MalValue roots[] = {mal_native_function_object_get_slot(self, 0), mal_native_function_object_get_slot(self, 1),
        argc > 0 ? args[0] : mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if ((packed >> 8 & 1) != 0) {
        roots[2] = mal_builtin_json_stringify_intrinsic(vm, roots[2]);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        if (!mal_value_is_string(roots[2])) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "The exported JWK did not serialize to JSON");
            goto done;
        }
        usize length = 0;
        byte *text = mal_string_to_utf8(mal_value_to_string(roots[2]), &length);
        // AES-KW takes whole 64-bit blocks, so like Node, pad the JSON with spaces as the
        // WebCrypto spec's note on wrapKey suggests.
        usize padded = tag == CRYPTO_WEB_AES_KW ? (length + 7) / 8 * 8 : length;
        byte *bytes = text != nullptr && padded <= UINT32_MAX ? malloc(padded == 0 ? 1 : padded) : nullptr;
        if (bytes != nullptr) {
            memcpy(bytes, text, length);
            memset(bytes + length, ' ', padded - length);
        }
        if (text != nullptr) crypto_scrub_free(text, length);
        if (bytes == nullptr) {
            mal_vm_throw_allocation_error(vm);
            goto done;
        }
        roots[2] = mal_value_from_array_buffer_object(mal_array_buffer_object_adopt(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]), bytes, (u32) padded, true));
    }
    roots[3] = crypto_new_promise(vm);
    if (tag == CRYPTO_WEB_CRYPT_PUBLIC) crypto_web_rsa_oaep_run(vm, roots[3], roots, 3, true, true);
    else crypto_web_aes_run(vm, roots[3], tag, roots, 3, true, true);
done:
    mal_gc_unroot(&root);
    return roots[3];
}

/* wrapKey(format, key, wrappingKey, wrapAlgorithm) over the AES algorithms: exportKey, then
 * encrypt the exported bytes, or a JWK's JSON text. */
static MalValue mal_node_crypto_subtle_wrap_key(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    // FORMAT and KEY are exportKey's arguments.
    enum { PROMISE, FORMAT, KEY, NAME, EXPORTED, STEP, RESOLVE, REJECT, ROOT_COUNT };
    MalValue roots[ROOT_COUNT];
    for (usize i = 0; i < ROOT_COUNT; i++) roots[i] = mal_value_new_undefined();
    roots[PROMISE] = crypto_new_promise(vm);
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = true;
    if (!crypto_web_arguments(vm, "wrapKey", argc, 4) || !crypto_web_key_format(vm, args[0], "wrapKey", &roots[FORMAT])
        || !crypto_web_crypto_key_argument(vm, args[1], "wrapKey", "2nd")
        || !crypto_web_crypto_key_argument(vm, args[2], "wrapKey", "3rd")) {
        goto settle;
    }
    roots[KEY] = args[1];
    // The step reuses this tag, so the algorithm's name is read once.
    roots[NAME] = mal_value_is_object(args[3]) ? crypto_get(vm, args[3], "name", &ok) : args[3];
    u8 tag = ok ? crypto_web_secret_tag(vm, roots[NAME], &ok) : 0;
    // RSA-OAEP wraps with the public key, whose tag stands in for the algorithm's.
    if (ok && tag == 0 && crypto_web_asym(vm, roots[NAME], &ok) == CRYPTO_WEB_RSA_OAEP) tag = CRYPTO_WEB_CRYPT_PUBLIC;
    if (!ok) goto settle;
    if (!crypto_web_is_aes(tag) && tag != CRYPTO_WEB_CRYPT_PUBLIC) {
        crypto_web_reject_dom(vm, roots[PROMISE], "Unrecognized algorithm name", "NotSupportedError");
        goto done;
    }
    // The spec checks the wrapping key before exporting; the cipher step checks it again.
    if ((u8) crypto_web_stored(args[2])->data[0] != tag || !crypto_web_key_has_usage(args[2], CRYPTO_WEB_WRAP_KEY)) {
        crypto_web_reject_dom(vm, roots[PROMISE], "Key algorithm mismatch", "InvalidAccessError");
        goto done;
    }
    roots[EXPORTED] = mal_node_crypto_subtle_export_key(vm, mal_value_new_undefined(), &roots[FORMAT], 2,
        mal_value_new_undefined(), mal_value_new_undefined());
    MalValue slots[] = {args[3], args[2],
        mal_value_from_i32((i32) ((u32) tag | (u32) crypto_string_is(roots[FORMAT], "jwk") << 8))};
    roots[STEP] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "wrapKey"), 1, crypto_web_wrap_exported, slots, countof(slots)));
    mal_promise_create_resolving(vm, roots[PROMISE], &roots[RESOLVE], &roots[REJECT]);
    mal_promise_perform_then(vm, roots[EXPORTED], roots[STEP], mal_value_new_undefined(), roots[RESOLVE],
        roots[REJECT]);
    goto done;
settle:
    crypto_settle_with_completion(vm, roots[PROMISE]);
done:
    mal_gc_unroot(&root);
    return roots[PROMISE];
}

/* unwrapKey's import step once the cipher fulfils. Slots: the format, the unwrapped key's
 * algorithm, extractable and usage list, which surround the key data in importKey's arguments. */
static MalValue crypto_web_unwrap_decrypted(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) receiver; (void) nt;
    MalNativeFunctionObject *self = mal_value_to_native_function_object(callee);
    MalValue roots[] = {mal_native_function_object_get_slot(self, 0), argc > 0 ? args[0] : mal_value_new_undefined(),
        mal_native_function_object_get_slot(self, 1), mal_native_function_object_get_slot(self, 2),
        mal_native_function_object_get_slot(self, 3), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (crypto_string_is(roots[0], "jwk")) {
        // Node decodes with a fatal TextDecoder, which drops a byte order mark, and reports any
        // decoding or parsing failure as a DataError.
        MalBufferSourceSpan span = {0};
        bool valid = mal_buffer_source_span(roots[1], &span) == MAL_BUFFER_SOURCE_SPAN_OK;
        const byte *text = span.data;
        usize length = valid ? span.length : 0;
        if (length >= 3 && memcmp(text, "\xEF\xBB\xBF", 3) == 0) {
            text += 3;
            length -= 3;
        }
        valid = valid && mal_utf8_is_valid(text, length);
        MalString *string = valid ? mal_string_from_utf8(&vm->heap, text, length) : nullptr;
        if (valid && string == nullptr) {
            mal_vm_throw_allocation_error(vm);
            goto done;
        }
        if (valid) {
            roots[5] = mal_value_from_string(string);
            roots[1] = mal_builtin_json_parse_intrinsic(vm, roots[5]);
            valid = vm->completion.kind != MAL_COMPLETION_THROW;
        }
        if (!valid) {
            vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
            mal_dom_exception_throw(vm, (const byte *) "Invalid wrapped JWK key", (const byte *) "DataError");
            goto done;
        }
    }
    roots[5] = mal_node_crypto_subtle_import_key(vm, mal_value_new_undefined(), roots, 5, mal_value_new_undefined(),
        mal_value_new_undefined());
done:
    mal_gc_unroot(&root);
    return roots[5];
}

/* unwrapKey(format, wrappedKey, unwrappingKey, unwrapAlgorithm, unwrappedKeyAlgorithm, extractable,
 * keyUsages) over the AES algorithms: decrypt, then importKey the bytes, or the JWK they hold. */
static MalValue mal_node_crypto_subtle_unwrap_key(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    // ALGORITHM, KEY and DATA are the cipher's arguments.
    enum { PROMISE, FORMAT, USAGES, ALGORITHM, KEY, DATA, DECRYPTED, STEP, RESOLVE, REJECT, ROOT_COUNT };
    MalValue roots[ROOT_COUNT];
    for (usize i = 0; i < ROOT_COUNT; i++) roots[i] = mal_value_new_undefined();
    roots[PROMISE] = crypto_new_promise(vm);
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalBufferSourceSpan span;
    u8 mask;
    // Web IDL converts every argument, the usages included, before the algorithm normalizes.
    if (!crypto_web_arguments(vm, "unwrapKey", argc, 7)
        || !crypto_web_key_format(vm, args[0], "unwrapKey", &roots[FORMAT]) || !crypto_web_buffer_span(vm, args[1], &span)
        || !crypto_web_crypto_key_argument(vm, args[2], "unwrapKey", "3rd")
        || !crypto_web_usage_list(vm, args[6], &roots[USAGES], &mask, false)) {
        crypto_settle_with_completion(vm, roots[PROMISE]);
        goto done;
    }
    roots[ALGORITHM] = args[3];
    roots[KEY] = args[2];
    roots[DATA] = args[1];
    roots[DECRYPTED] = crypto_web_cipher(vm, &roots[ALGORITHM], 3, false, true);
    MalValue slots[] = {roots[FORMAT], args[4], mal_value_new_boolean(mal_value_is_truthy(args[5])), roots[USAGES]};
    roots[STEP] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "unwrapKey"), 1, crypto_web_unwrap_decrypted, slots, countof(slots)));
    mal_promise_create_resolving(vm, roots[PROMISE], &roots[RESOLVE], &roots[REJECT]);
    mal_promise_perform_then(vm, roots[DECRYPTED], roots[STEP], mal_value_new_undefined(), roots[RESOLVE],
        roots[REJECT]);
done:
    mal_gc_unroot(&root);
    return roots[PROMISE];
}

static bool crypto_web_usage_has(MalValue usages, const char *name) {
    if (!mal_value_is_array_object(usages)) return false;
    MalArrayObject *array = mal_value_to_array_object(usages);
    for (u32 i = 0; i < mal_array_object_length(array); i++) {
        MalValue entry;
        if (mal_array_object_dense_get(array, i, &entry) && crypto_string_is(entry, name)) return true;
    }
    return false;
}

/* Whether every entry of `usages` is one of the four names. */
static bool crypto_web_usages_within4(MalValue usages, const char *first, const char *second, const char *third,
    const char *fourth) {
    if (!mal_value_is_array_object(usages)) return true;
    MalArrayObject *array = mal_value_to_array_object(usages);
    for (u32 i = 0; i < mal_array_object_length(array); i++) {
        MalValue entry;
        if (!mal_array_object_dense_get(array, i, &entry)) return false;
        if (!crypto_string_is(entry, first) && !crypto_string_is(entry, second) && !crypto_string_is(entry, third)
            && !crypto_string_is(entry, fourth)) return false;
    }
    return true;
}

/* Whether every entry of `usages` is `first` or `second`. */
static bool crypto_web_usages_within(MalValue usages, const char *first, const char *second) {
    return crypto_web_usages_within4(usages, first, second, first, second);
}

static MalValue crypto_web_empty_array(MalVm *vm) {
    return mal_value_from_array_object(mal_array_object_new_from_values(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), nullptr, 0));
}

static void crypto_web_split_usages(MalVm *vm, MalValue public_key, MalValue private_key, MalValue usages) {
    MalValue roots[] = {public_key, private_key, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *array_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]);
    MalArrayBufferObject *public_stored = crypto_web_stored(roots[0]);
    if ((u8) public_stored->data[0] == CRYPTO_WEB_AGREE_PUBLIC) {
        // Key agreement: no usages on the public key, the derive usages in canonical order on the private one.
        roots[3] = crypto_web_empty_array(vm);
        crypto_set(vm, roots[0], "usages", roots[3]);
        u8 mask = 0;
        u32 count = 0;
        if (crypto_web_usage_has(usages, "deriveKey")) {
            roots[2 + count++] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "deriveKey"));
            mask |= CRYPTO_WEB_DERIVE_KEY;
        }
        if (crypto_web_usage_has(usages, "deriveBits")) {
            roots[2 + count++] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "deriveBits"));
            mask |= CRYPTO_WEB_DERIVE_BITS;
        }
        roots[4] = mal_value_from_array_object(mal_array_object_new_from_values(&vm->heap, array_prototype, &roots[2],
            count));
        crypto_set(vm, roots[1], "usages", roots[4]);
        crypto_web_stored(roots[1])->data[1] = (byte) mask;
        mal_gc_unroot(&root);
        return;
    }
    if ((u8) public_stored->data[0] == CRYPTO_WEB_CRYPT_PUBLIC) {
        // RSA-OAEP: encrypt and wrapKey on the public key, decrypt and unwrapKey on the private one.
        static const struct { const char *name; u8 bit; bool private_key; } SPLIT[] = {
            {"encrypt", CRYPTO_WEB_ENCRYPT, false}, {"wrapKey", CRYPTO_WEB_WRAP_KEY, false},
            {"decrypt", CRYPTO_WEB_DECRYPT, true}, {"unwrapKey", CRYPTO_WEB_UNWRAP_KEY, true},
        };
        for (usize half = 0; half < 2; half++) {
            u8 mask = 0;
            u32 count = 0;
            for (usize i = half * 2; i < half * 2 + 2; i++) {
                if (!crypto_web_usage_has(usages, SPLIT[i].name)) continue;
                roots[2 + count++] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) SPLIT[i].name));
                mask |= SPLIT[i].bit;
            }
            roots[4] = mal_value_from_array_object(mal_array_object_new_from_values(&vm->heap, array_prototype,
                &roots[2], count));
            crypto_set(vm, roots[half], "usages", roots[4]);
            crypto_web_stored(roots[half])->data[1] = (byte) mask;
        }
        mal_gc_unroot(&root);
        return;
    }
    roots[2] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "verify"));
    roots[3] = mal_value_from_array_object(mal_array_object_new_from_values(&vm->heap, array_prototype, &roots[2],
        crypto_web_usage_has(usages, "verify") ? 1 : 0));
    crypto_set(vm, roots[0], "usages", roots[3]);
    public_stored->data[1] = (byte) (crypto_web_usage_has(usages, "verify") ? CRYPTO_WEB_VERIFY : 0);
    roots[2] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "sign"));
    roots[3] = mal_value_from_array_object(mal_array_object_new_from_values(&vm->heap, array_prototype, &roots[2],
        crypto_web_usage_has(usages, "sign") ? 1 : 0));
    crypto_set(vm, roots[1], "usages", roots[3]);
    MalArrayBufferObject *private_stored = crypto_web_stored(roots[1]);
    private_stored->data[1] = (byte) (crypto_web_usage_has(usages, "sign") ? CRYPTO_WEB_SIGN : 0);
    mal_gc_unroot(&root);
}

/* Fulfills `promise` with a CryptoKeyPair made from both handles (consumed), or rejects. */
static void crypto_web_settle_pair(MalVm *vm, MalValue promise, MalPkey *public_key, MalPkey *private_key,
    CryptoWebAsym algorithm, MalNodeCryptoStateKind hash, bool extractable, MalValue usages) {
    MalValue roots[] = {promise, usages, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    // Node splits the requested usages between the keys, as crypto_web_split_usages does.
    roots[2] = crypto_web_asym_key(vm, public_key, algorithm, hash, true, crypto_web_empty_array(vm));
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        roots[3] = crypto_web_asym_key(vm, private_key, algorithm, hash, extractable, crypto_web_empty_array(vm));
    } else {
        mal_pkey_free(private_key);
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        crypto_settle_with_completion(vm, roots[0]);
    } else {
        crypto_web_split_usages(vm, roots[2], roots[3], roots[1]);
        roots[4] = mal_value_from_object(mal_intrinsic_new_object(vm));
        crypto_set(vm, roots[4], "publicKey", roots[2]);
        crypto_set(vm, roots[4], "privateKey", roots[3]);
        mal_promise_fulfill(vm, mal_value_to_promise_object(roots[0]), roots[4]);
    }
    mal_gc_unroot(&root);
}

/* The generateKeyPair worker callback: slot 0 holds the promise, slot 1 the usages and
 * slot 2 the packed algorithm, hash and extractable flag. */
static MalValue crypto_web_rsa_generated(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) receiver; (void) nt;
    const MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    MalValue roots[] = {mal_native_function_object_get_slot(function, 0),
        mal_native_function_object_get_slot(function, 1)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    u32 packed = (u32) mal_ops_number_as_f64(mal_native_function_object_get_slot(function, 2));
    MalPkey *public_key = argc > 2 && mal_value_is_nil(args[0]) ? crypto_pkey_from_object(args[1]) : nullptr;
    MalPkey *private_key = public_key != nullptr ? crypto_pkey_from_object(args[2]) : nullptr;
    if (private_key == nullptr) {
        mal_pkey_free(public_key);
        crypto_web_reject_dom(vm, roots[0], "Key generation failed", "OperationError");
    } else {
        crypto_web_settle_pair(vm, roots[0], public_key, private_key, (CryptoWebAsym) (packed & 0xff),
            (MalNodeCryptoStateKind) ((packed >> 8) & 0xff), (packed >> 16) != 0, roots[1]);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

/* RSA generation takes long enough to run on the blocking-work pool, as generateKeyPair does. */
static void crypto_web_generate_rsa(MalVm *vm, MalValue promise, MalValue parameters, CryptoWebAsym algorithm,
    bool extractable, MalValue usages) {
    MalValue roots[] = {promise, usages, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = true;
    u32 modulus_bits = 0;
    MalNodeCryptoStateKind hash = MAL_NODE_CRYPTO_SHA256;
    MalBufferSourceSpan exponent = {0};
    roots[2] = crypto_get(vm, parameters, "modulusLength", &ok);
    if (ok) ok = crypto_web_uint32(vm, roots[2], &modulus_bits);
    if (ok) roots[3] = crypto_get(vm, parameters, "publicExponent", &ok);
    if (ok && !mal_value_is_typed_array_object(roots[3])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The \"publicExponent\" member must be a Uint8Array");
        ok = false;
    }
    if (!ok) { crypto_settle_with_completion(vm, roots[0]); goto done; }
    if (!crypto_web_param_hash(vm, parameters, &hash)) {
        if (vm->completion.kind == MAL_COMPLETION_THROW) crypto_settle_with_completion(vm, roots[0]);
        else crypto_web_reject_dom(vm, roots[0], "Unrecognized hash", "NotSupportedError");
        goto done;
    }
    bool encryption = algorithm == CRYPTO_WEB_RSA_OAEP;
    if (encryption ? !crypto_web_usages_within4(roots[1], "encrypt", "decrypt", "wrapKey", "unwrapKey")
                   : !crypto_web_usages_within(roots[1], "sign", "verify")) {
        crypto_web_reject_dom(vm, roots[0], "Unsupported key usage for an RSA key", "SyntaxError");
        goto done;
    }
    if (encryption ? !crypto_web_usage_has(roots[1], "decrypt") && !crypto_web_usage_has(roots[1], "unwrapKey")
                   : !crypto_web_usage_has(roots[1], "sign")) {
        crypto_web_reject_dom(vm, roots[0], "Usages cannot be empty when creating a key.", "SyntaxError");
        goto done;
    }
    // Hash normalization may run user getters that detach the exponent's buffer.
    u64 public_exponent = 0;
    if (mal_buffer_source_span(roots[3], &exponent) != MAL_BUFFER_SOURCE_SPAN_OK) exponent.length = 0;
    for (usize i = 0; i < exponent.length && public_exponent <= UINT32_MAX; i++) {
        public_exponent = (public_exponent << 8) | (u8) exponent.data[i];
    }
    if (public_exponent < 3 || public_exponent > UINT32_MAX || public_exponent % 2 == 0) {
        crypto_web_reject_dom(vm, roots[0], "Bad public exponent", "OperationError");
        goto done;
    }
    if (modulus_bits < 512) {
        crypto_web_reject_dom(vm, roots[0], "algorithm.modulusLength must be at least 512", "OperationError");
        goto done;
    }
    if (modulus_bits > 8192) {
        crypto_web_reject_dom(vm, roots[0], "Unsupported modulus length", "OperationError");
        goto done;
    }
    if (!crypto_require_host(vm)) { crypto_settle_with_completion(vm, roots[0]); goto done; }
    CryptoKeyPairJob *job = calloc(1, sizeof(*job));
    if (job == nullptr) { mal_vm_throw_allocation_error(vm); crypto_settle_with_completion(vm, roots[0]); goto done; }
    job->kind = MAL_PKEY_RSA;
    job->modulus_bits = modulus_bits;
    job->public_exponent = (u32) public_exponent;
    MalValue slots[] = {roots[0], roots[1],
        mal_ops_number_value((f64) ((u32) algorithm | ((u32) hash << 8) | ((u32) extractable << 16)))};
    roots[2] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "generateKey"), 3, crypto_web_rsa_generated, slots, countof(slots)));
    MalNodeCryptoAsync *state = crypto_async_new(vm, CRYPTO_ASYNC_KEY_PAIR, roots[2]);
    MalBlockingWorkReservation reservation = {0};
    MalHostHandle operation = 0;
    if (state == nullptr
        || !mal_blocking_work_reserve(mal_host(vm), sizeof(*job), &reservation)
        || !mal_blocking_work_start(mal_host(vm), crypto_key_pair_run, job, crypto_key_pair_free,
            &reservation, &operation, false)) {
        mal_blocking_work_reservation_release(&reservation);
        crypto_key_pair_free(job);
        free(state);
        crypto_web_reject_dom(vm, roots[0], "Key generation could not be scheduled", "OperationError");
    } else {
        crypto_async_link(state, operation);
    }
done:
    mal_gc_unroot(&root);
}

static MalValue mal_node_crypto_subtle_generate_key(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue parameters = argc > 0 ? args[0] : mal_value_new_undefined();
    MalValue roots[] = {crypto_new_promise(vm), argc > 2 ? args[2] : mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = true;
    bool extractable = argc > 1 && mal_value_is_truthy(args[1]);
    roots[2] = mal_value_is_object(parameters) ? crypto_get(vm, parameters, "name", &ok) : parameters;
    u8 secret = ok ? crypto_web_secret_tag(vm, roots[2], &ok) : 0;
    if (secret != 0) {
        crypto_web_generate_secret(vm, roots[0], secret, parameters, extractable, roots[1]);
        mal_gc_unroot(&root);
        return roots[0];
    }
    CryptoWebAsym algorithm = ok ? crypto_web_asym(vm, roots[2], &ok) : CRYPTO_WEB_NONE;
    u32 kind = algorithm == CRYPTO_WEB_X25519 ? MAL_PKEY_X25519 : MAL_PKEY_ED25519;
    if (ok && (algorithm == CRYPTO_WEB_ECDSA || algorithm == CRYPTO_WEB_ECDH)) {
        MalValue curve = crypto_get(vm, parameters, "namedCurve", &ok);
        kind = crypto_web_curve_kind(curve);
    }
    MalPkey *private_key = nullptr;
    MalPkey *public_key = nullptr;
    if (!ok) {
        crypto_settle_with_completion(vm, roots[0]);
    } else if (crypto_web_is_rsa(algorithm)) {
        crypto_web_generate_rsa(vm, roots[0], parameters, algorithm, extractable, roots[1]);
    } else if (algorithm == CRYPTO_WEB_NONE) {
        crypto_web_reject_dom(vm, roots[0], "Unrecognized algorithm name", "NotSupportedError");
    } else if (kind == 0) {
        crypto_web_reject_dom(vm, roots[0], "Unrecognized namedCurve", "NotSupportedError");
    } else if (crypto_web_is_agreement(algorithm) && !crypto_web_usages_within(roots[1], "deriveKey", "deriveBits")) {
        crypto_web_reject_dom(vm, roots[0], "Unsupported key usage for a key-agreement key", "SyntaxError");
    } else if (crypto_web_is_agreement(algorithm) && !crypto_web_usage_has(roots[1], "deriveKey")
        && !crypto_web_usage_has(roots[1], "deriveBits")) {
        crypto_web_reject_dom(vm, roots[0], "Usages cannot be empty when creating a key.", "SyntaxError");
    } else if (mal_pkey_generate(kind, 0, 0, &private_key) != MAL_PKEY_OK
        || mal_pkey_public(private_key, &public_key) != MAL_PKEY_OK) {
        mal_pkey_free(private_key);
        crypto_web_reject_dom(vm, roots[0], "Key generation failed", "OperationError");
    } else {
        crypto_web_settle_pair(vm, roots[0], public_key, private_key, algorithm, MAL_NODE_CRYPTO_SHA256,
            extractable, roots[1]);
    }
    mal_gc_unroot(&root);
    return roots[0];
}

static MalValue mal_node_crypto_pkey_to_crypto_key(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    MalPkey *key = crypto_receiver_pkey(vm, receiver);
    if (key == nullptr) return mal_value_new_undefined();
    MalValue parameters = argc > 0 ? args[0] : mal_value_new_undefined();
    bool ok = true;
    CryptoWebAsym algorithm = crypto_web_asym(vm, parameters, &ok);
    MalNodeCryptoStateKind hash = MAL_NODE_CRYPTO_SHA256;
    bool rsa = crypto_web_is_rsa(algorithm);
    if (!ok || algorithm == CRYPTO_WEB_NONE || !crypto_web_kind_matches(mal_pkey_kind(key), algorithm)
        || (rsa && !crypto_web_param_hash(vm, parameters, &hash))) {
        mal_pkey_free(key);
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            mal_dom_exception_throw(vm, (const byte *) "Unrecognized algorithm name", (const byte *) "NotSupportedError");
        }
        return mal_value_new_undefined();
    }
    return crypto_web_asym_key(vm, key, algorithm, hash, argc > 1 && mal_value_is_truthy(args[1]),
        argc > 2 ? args[2] : mal_value_new_undefined());
}

static MalValue mal_node_crypto_illegal_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target; (void) callee;
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Illegal constructor", "ERR_ILLEGAL_CONSTRUCTOR");
    return mal_value_new_undefined();
}

/* A WebCrypto interface object whose prototype is `prototype`, published on globalThis. */
static void crypto_web_interface(MalVm *vm, const char *name, MalValue prototype) {
    MalValue roots[] = {prototype, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) name), 0, mal_node_crypto_illegal_constructor);
    mal_native_function_object_set_constructor(constructor);
    roots[1] = mal_value_from_native_function_object(constructor);
    mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) "prototype", roots[0], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "constructor", roots[1],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    MalPropertyDesc tag = {.value = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) name)), .flags = MAL_PROPERTY_CONFIGURABLE};
    mal_object_define_own(mal_value_to_object(roots[0]), mal_key_from_value(vm->intrinsics[MAL_INTRINSIC_SYMBOL_TO_STRING_TAG]), &tag);
    MalValue global = vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS];
    if (mal_value_is_object(global)) {
        mal_intrinsic_define_data(vm, mal_value_to_object(global), (const byte *) name, roots[1],
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    }
    mal_gc_unroot(&root);
}

typedef struct {
    const char *name;
    i32 arity;
    MalNativeFunctionCallback callback;
} CryptoWebMethod;

static const CryptoWebMethod SUBTLE_OPERATIONS[] = {
    {"encrypt", 3, mal_node_crypto_subtle_encrypt},
    {"decrypt", 3, mal_node_crypto_subtle_decrypt},
    {"sign", 3, mal_node_crypto_subtle_sign},
    {"verify", 4, mal_node_crypto_subtle_verify},
    {"digest", 2, mal_node_crypto_subtle_digest},
    {"generateKey", 3, mal_node_crypto_subtle_generate_key},
    {"deriveKey", 5, mal_node_crypto_subtle_derive_key},
    {"deriveBits", 2, mal_node_crypto_subtle_derive_bits},
    {"importKey", 5, mal_node_crypto_subtle_import_key},
    {"exportKey", 2, mal_node_crypto_subtle_export_key},
    {"wrapKey", 4, mal_node_crypto_subtle_wrap_key},
    {"unwrapKey", 7, mal_node_crypto_subtle_unwrap_key},
};

static bool crypto_web_slot(MalValue self, MalValue callee, MalValue *value) {
    MalValue marker = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    return mal_value_is_object(self) && mal_object_get_private(mal_value_to_object(self), mal_value_to_symbol(marker), value);
}

static MalValue crypto_subtle_operation(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    MalValue brand;
    if (crypto_web_slot(self, callee, &brand) && mal_value_is_boolean(brand)) {
        i32 index = mal_value_to_i32(mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 1));
        return SUBTLE_OPERATIONS[index].callback(vm, self, args, argc, nt, callee);
    }
    // Web IDL reports receiver conversion failures through a Promise-returning operation's rejection.
    MalValue promise = crypto_new_promise(vm);
    MalRootSpan root;
    mal_gc_root(&root, &promise, 1);
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Expected a SubtleCrypto receiver", "ERR_INVALID_THIS");
    crypto_settle_with_completion(vm, promise);
    mal_gc_unroot(&root);
    return promise;
}

static MalValue crypto_web_subtle(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt;
    MalValue subtle;
    if (crypto_web_slot(self, callee, &subtle) && mal_value_is_object(subtle)) return subtle;
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Expected a Crypto receiver", "ERR_INVALID_THIS");
    return MAL_VALUE_UNDEFINED;
}

static MalValue crypto_web_random(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    MalValue brand;
    if (!crypto_web_slot(self, callee, &brand) ||
        (!mal_value_is_object(brand) && !mal_value_is_null(brand))) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Value of \"this\" must be of type Crypto", "ERR_INVALID_THIS");
        return MAL_VALUE_UNDEFINED;
    }
    bool uuid = mal_value_is_truthy(mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 1));
    if (uuid) return mal_node_crypto_random_uuid(vm, self, nullptr, 0, nt, callee);
    return mal_node_crypto_get_random_values(vm, self, args, argc, nt, callee);
}

static void crypto_web_method(MalVm *vm, MalObject *proto, const char *name, i32 arity,
    MalNativeFunctionCallback callback, MalValue marker, MalValue operation) {
    MalValue slots[] = {marker, operation};
    MalNativeFunctionObject *fn = mal_node_crypto_function_with_slots(vm, name, arity, callback, slots, 2);
    mal_intrinsic_define_data(vm, proto, (const byte *) name, mal_value_from_native_function_object(fn),
        MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
}

static MalValue crypto_native_slot(MalValue fn) {
    return mal_native_function_object_get_slot(mal_value_to_native_function_object(fn), 0);
}

static MalValue crypto_export_getter(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm; (void) self; (void) args; (void) argc; (void) nt;
    return crypto_native_slot(callee);
}

static void crypto_define_export_getter(MalVm *vm, MalObject *object, const char *name,
    const char *getter, MalValue value, MalPropertyFlags flags) {
    MalValue fn = mal_value_from_native_function_object(mal_node_crypto_function_with_slots(
        vm, getter, 0, crypto_export_getter, &value, 1));
    MalRootSpan root;
    mal_gc_root(&root, &fn, 1);
    MalPropertyDesc desc = mal_intrinsic_accessor_desc(fn, MAL_VALUE_UNDEFINED, flags);
    mal_object_define_own(object, mal_intrinsic_string_key(vm, name), &desc);
    mal_gc_unroot(&root);
}

static MalValue crypto_node_get_random_values(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    // Node's module wrapper forwards to the method on its own Crypto singleton.
    MalValue crypto = crypto_native_slot(callee);
    MalValue method;
    if (!mal_vm_get_static(vm, crypto, (const byte *) "getRandomValues", &method)) return MAL_VALUE_UNDEFINED;
    MalValue array = argc > 0 ? args[0] : mal_value_new_undefined();
    return mal_vm_call_value(vm, method, crypto, &array, 1).value;
}

static MalValue crypto_install_web_random(MalVm *vm, MalObject *module, MalValue marker, MalValue subtle) {
    enum { PROTO, CRYPTO_OBJECT, GETTER, WRAPPER, ROOT_COUNT };
    MalValue roots[ROOT_COUNT];
    for (usize i = 0; i < ROOT_COUNT; i++) roots[i] = MAL_VALUE_UNDEFINED;
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *proto = mal_intrinsic_new_object(vm);
    roots[PROTO] = mal_value_from_object(proto);
    roots[CRYPTO_OBJECT] = mal_value_from_object(mal_object_new(&vm->heap, proto));
    mal_object_add_private(mal_value_to_object(roots[CRYPTO_OBJECT]), mal_key_from_value(marker), subtle);
    if (!mal_value_is_null(subtle)) {
        roots[GETTER] = mal_value_from_native_function_object(mal_node_crypto_function_with_slots(
            vm, "get subtle", 0, crypto_web_subtle, &marker, 1));
        MalPropertyDesc desc = mal_intrinsic_accessor_desc(roots[GETTER], MAL_VALUE_UNDEFINED,
            MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
        mal_object_define_own(proto, mal_intrinsic_string_key(vm, "subtle"), &desc);
    }
    crypto_web_method(vm, proto, "getRandomValues", 1, crypto_web_random, marker, mal_value_new_boolean(false));
    crypto_web_method(vm, proto, "randomUUID", 0, crypto_web_random, marker, mal_value_new_boolean(true));
    crypto_web_interface(vm, "Crypto", roots[PROTO]);
    crypto_define_export_getter(vm, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]),
        "crypto", "get crypto", roots[CRYPTO_OBJECT], MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    roots[WRAPPER] = mal_value_from_native_function_object(mal_node_crypto_function_with_slots(
        vm, "getRandomValues", 1, crypto_node_get_random_values, &roots[CRYPTO_OBJECT], 1));
    crypto_define_export_getter(vm, module, "getRandomValues", "get", roots[WRAPPER], MAL_PROPERTY_ENUMERABLE);
    mal_gc_unroot(&root);
    return roots[CRYPTO_OBJECT];
}

static void crypto_install_webcrypto(MalVm *vm, MalObject *module) {
    enum { SUBTLE_PROTO, CRYPTO_OBJECT, SUBTLE_OBJECT, KEY_PROTO, MARKER, ROOT_COUNT };
    MalValue roots[ROOT_COUNT];
    for (usize i = 0; i < ROOT_COUNT; i++) roots[i] = MAL_VALUE_UNDEFINED;
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[SUBTLE_PROTO] = mal_value_from_object(mal_intrinsic_new_object(vm));
    roots[SUBTLE_OBJECT] = mal_value_from_object(mal_object_new(&vm->heap, mal_value_to_object(roots[SUBTLE_PROTO])));
    roots[KEY_PROTO] = crypto_crypto_key_prototype = mal_value_from_object(mal_intrinsic_new_object(vm));
    crypto_crypto_key_symbol = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
    roots[MARKER] = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
    MalKey marker = mal_key_from_value(roots[MARKER]);
    mal_object_add_private(mal_value_to_object(roots[SUBTLE_OBJECT]), marker, mal_value_new_boolean(true));
    roots[CRYPTO_OBJECT] = crypto_install_web_random(vm, module, roots[MARKER], roots[SUBTLE_OBJECT]);
    for (usize i = 0; i < countof(SUBTLE_OPERATIONS); i++) {
        const CryptoWebMethod *op = &SUBTLE_OPERATIONS[i];
        crypto_web_method(vm, mal_value_to_object(roots[SUBTLE_PROTO]), op->name, op->arity, crypto_subtle_operation, roots[MARKER], mal_value_from_i32((i32) i));
    }
    crypto_web_interface(vm, "SubtleCrypto", roots[SUBTLE_PROTO]);
    crypto_web_interface(vm, "CryptoKey", roots[KEY_PROTO]);
    crypto_define_export_getter(vm, module, "webcrypto", "get", roots[CRYPTO_OBJECT], MAL_PROPERTY_ENUMERABLE);
    crypto_define_export_getter(vm, module, "subtle", "get", roots[SUBTLE_OBJECT], MAL_PROPERTY_ENUMERABLE);
    mal_gc_unroot(&root);
}

static bool crypto_crypto_key_brand(MalValue value);


static MalValue mal_node_crypto_key_object_from(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue key = argc > 0 ? args[0] : mal_value_new_undefined();
    MalPropertyLookup lookup = {0};
    if (crypto_crypto_key_brand(key)) {
        lookup = mal_object_get_own(mal_value_to_object(key),
            (MalKey) {.kind = MAL_KEY_SYMBOL, .value = crypto_crypto_key_symbol});
    }
    if (!lookup.present || !mal_value_is_array_buffer_object(lookup.desc.value)
        || mal_value_to_array_buffer_object(lookup.desc.value)->byte_length < CRYPTO_WEB_KEY_HEADER) {
        crypto_throw_arg_type(vm, "key", "an instance of CryptoKey", key);
        return mal_value_new_undefined();
    }
    if (crypto_web_is_asym_key(key)) {
        MalPkey *handle = crypto_web_pkey(key);
        if (handle == nullptr) { crypto_throw_pkey_status(vm, MAL_PKEY_INVALID_KEY); return mal_value_new_undefined(); }
        return crypto_new_pkey_object(vm, handle);
    }
    MalArrayBufferObject *stored = mal_value_to_array_buffer_object(lookup.desc.value);
    usize length = stored->byte_length - CRYPTO_WEB_KEY_HEADER;
    byte *copy = malloc(length > 0 ? length : 1);
    if (copy == nullptr) { mal_vm_throw_allocation_error(vm); return mal_value_new_undefined(); }
    if (length > 0) memcpy(copy, stored->data + CRYPTO_WEB_KEY_HEADER, length);
    return crypto_new_secret_key(vm, copy, length);
}

static MalValue crypto_key_subclass(MalVm *vm, MalValue parent_constructor, MalValue parent_prototype,
    const char *name) {
    MalValue roots[] = {mal_value_from_object(mal_object_new(&vm->heap, mal_value_to_object(parent_prototype))),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(&vm->heap,
        mal_value_to_object(parent_constructor), mal_intrinsic_ascii(vm, (const byte *) name), 1,
        mal_node_crypto_key_object_constructor);
    mal_native_function_object_set_constructor(constructor);
    roots[1] = mal_value_from_native_function_object(constructor);
    mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) "prototype", roots[0], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "constructor", roots[1],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_gc_unroot(&root);
    return roots[0];
}

static MalValue mal_node_crypto_sign_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    return mal_node_crypto_create_sign(vm, receiver, args, argc, new_target, callee);
}

static MalValue mal_node_crypto_verify_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    return mal_node_crypto_create_verify(vm, receiver, args, argc, new_target, callee);
}

/* crypto.diffieHellman({ privateKey, publicKey }[, callback]) over EC and X25519 keys in any form
 * createPrivateKey and createPublicKey take. The agreement is fast, so the callback form computes
 * synchronously and only delivers later. */
static MalValue mal_node_crypto_diffie_hellman(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue roots[] = {argc > 0 ? args[0] : mal_value_new_undefined(), argc > 1 ? args[1] : mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalPkey *private_key = nullptr, *public_key = nullptr;
    if (!mal_value_is_object(roots[0])) {
        crypto_throw_arg_type(vm, "options", "of type object", roots[0]);
        goto done;
    }
    if (!crypto_check_callback(vm, roots[1])) goto done;
    if (!crypto_option(vm, roots[0], "privateKey", &roots[2]) || !crypto_option(vm, roots[0], "publicKey", &roots[3]))
        goto done;
    for (usize i = 2; i <= 3; i++) {
        if (mal_value_is_nil(roots[i])) {
            mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, i == 2
                ? "The property 'options.privateKey' is invalid." : "The property 'options.publicKey' is invalid.",
                "ERR_INVALID_ARG_VALUE");
            goto done;
        }
    }
    private_key = crypto_pkey_from_input(vm, roots[2], true, nullptr);
    if (private_key == nullptr) goto done;
    public_key = crypto_pkey_from_input(vm, roots[3], false, nullptr);
    if (public_key == nullptr) goto done;
    u32 kind = mal_pkey_kind(private_key), peer = mal_pkey_kind(public_key);
    bool ec = crypto_curve_of_kind(kind) != nullptr;
    if ((!ec && kind != MAL_PKEY_X25519) || ec != (crypto_curve_of_kind(peer) != nullptr)
        || (!ec && peer != MAL_PKEY_X25519)) {
        char message[96];
        snprintf(message, sizeof(message), "Incompatible key types for Diffie-Hellman: %s and %s",
            crypto_pkey_type_name(kind), crypto_pkey_type_name(peer));
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message, "ERR_CRYPTO_INCOMPATIBLE_KEY");
        goto done;
    }
    if (kind != peer) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "error:1C8000CB:Provider routines::mismatching domain parameters", "ERR_OSSL_MISMATCHING_DOMAIN_PARAMETERS");
        goto done;
    }
    u8 secret[66];
    usize length = 0;
    if (mal_pkey_derive(private_key, public_key, secret, sizeof(secret), &length) != MAL_PKEY_OK) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "error:1C8000A4:Provider routines::failed during derivation", "ERR_OSSL_FAILED_DURING_DERIVATION");
        goto done;
    }
    byte *bytes = malloc(length);
    if (bytes == nullptr) {
        mal_secure_scrub((byte *) secret, sizeof(secret));
        mal_vm_throw_allocation_error(vm);
        goto done;
    }
    memcpy(bytes, secret, length);
    mal_secure_scrub((byte *) secret, sizeof(secret));
    if (mal_value_is_undefined(roots[1])) {
        roots[4] = mal_node_buffer_from_owned_secret_bytes(vm, bytes, length);
        goto done;
    }
    if (!crypto_require_host(vm)) { crypto_scrub_free(bytes, length); goto done; }
    // The bytes payload delivers as (null, Buffer), the shape randomBytes's callback takes too.
    CryptoImmediateResult *result = calloc(1, sizeof(CryptoImmediateResult));
    MalNodeCryptoAsync *state = crypto_async_new(vm, CRYPTO_ASYNC_RANDOM_BYTES, roots[1]);
    if (result == nullptr || state == nullptr) {
        free(result);
        free(state);
        crypto_scrub_free(bytes, length);
        mal_vm_throw_allocation_error(vm);
        goto done;
    }
    result->bytes = bytes;
    result->length = length;
    if (!crypto_complete_immediately(vm, state, result)) {
        crypto_immediate_destroy(result);
        free(state);
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Crypto operation failed");
    }
done:
    mal_pkey_free(private_key);
    mal_pkey_free(public_key);
    mal_gc_unroot(&root);
    return roots[4];
}

/* An ECDH object's state: the curve kind, which halves are set, then the private scalar and the
 * uncompressed public point, each as wide as the curve. setPublicKey can pair a private scalar
 * with another key's point, which Node lets stand until computeSecret checks the pair. The
 * decoded private key lives behind crypto_ecdh_key_symbol. */
enum { CRYPTO_ECDH_KIND, CRYPTO_ECDH_SET, CRYPTO_ECDH_SCALAR };
enum { CRYPTO_ECDH_HAS_PRIVATE = 1, CRYPTO_ECDH_HAS_PUBLIC = 2 };

static MalArrayBufferObject *crypto_ecdh_state(MalVm *vm, MalValue receiver, const CryptoCurve **curve) {
    MalPropertyLookup lookup = {0};
    if (mal_value_is_object(receiver) && mal_value_is_symbol(crypto_ecdh_symbol)) {
        lookup = mal_object_get_own(mal_value_to_object(receiver),
            (MalKey) {.kind = MAL_KEY_SYMBOL, .value = crypto_ecdh_symbol});
    }
    if (!lookup.present || !mal_value_is_array_buffer_object(lookup.desc.value)) {
        crypto_throw(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Illegal invocation");
        return nullptr;
    }
    MalArrayBufferObject *state = mal_value_to_array_buffer_object(lookup.desc.value);
    *curve = crypto_curve_of_kind((u8) state->data[CRYPTO_ECDH_KIND]);
    return state;
}

/* The curve a createECDH/convertKey argument names, or nullptr with a TypeError pending. */
static const CryptoCurve *crypto_ecdh_curve(MalVm *vm, MalValue name) {
    if (!mal_value_is_string(name)) {
        crypto_throw_arg_type(vm, "curve", "of type string", name);
        return nullptr;
    }
    const CryptoCurve *curve = crypto_curve_of_kind(crypto_curve_kind(name));
    if (curve == nullptr) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid EC curve name",
            "ERR_CRYPTO_INVALID_CURVE");
    }
    return curve;
}

/* Node's ECDH point formats, from `format` (undefined or null is uncompressed). */
static bool crypto_ecdh_format(MalVm *vm, MalValue format, u8 *prefix) {
    *prefix = 4;
    if (mal_value_is_nil(format) || crypto_string_is(format, "uncompressed")) return true;
    if (crypto_string_is(format, "compressed")) { *prefix = 2; return true; }
    if (crypto_string_is(format, "hybrid")) { *prefix = 6; return true; }
    char name[64] = "";
    if (mal_value_is_string(format)) crypto_copy_string(mal_value_to_string(format), name, sizeof(name));
    char message[96];
    snprintf(message, sizeof(message), "Invalid ECDH format: %s", name);
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_CRYPTO_ECDH_INVALID_FORMAT");
    return false;
}

static MalValue crypto_ecdh_encode(MalVm *vm, const u8 *bytes, usize length, MalValue encoding, bool secret) {
    MalValue normalized = mal_value_is_nil(encoding) ? mal_value_new_undefined() : encoding;
    return secret ? mal_node_buffer_encode_secret_bytes(vm, (const byte *) bytes, length, normalized, false)
                  : mal_node_buffer_encode_bytes(vm, (const byte *) bytes, length, normalized, false);
}

/* Encodes an uncompressed point (0x04, x, y) in `format`: compressed keeps x behind 0x02 | the parity of y,
 * hybrid keeps both coordinates behind it. */
static MalValue crypto_ecdh_point(MalVm *vm, const u8 *point, usize size, MalValue encoding, MalValue format) {
    u8 prefix;
    if (!crypto_ecdh_format(vm, format, &prefix)) return mal_value_new_undefined();
    u8 encoded[133];
    usize length = prefix == 2 ? 1 + size : 1 + 2 * size;
    memcpy(encoded, point, length);
    if (prefix != 4) encoded[0] = (u8) (prefix | (point[2 * size] & 1));
    return crypto_ecdh_encode(vm, encoded, length, encoding, false);
}

/* Stores `key` (consumed) as the rooted `receiver`'s key pair. */
static void crypto_ecdh_store(MalVm *vm, MalValue receiver, MalArrayBufferObject *state, const CryptoCurve *curve,
    MalPkey *key) {
    u8 *scalar = (u8 *) state->data + CRYPTO_ECDH_SCALAR;
    u8 *point = scalar + curve->size;
    usize written = 0;
    (void) mal_pkey_jwk_field(key, 2, scalar, curve->size, &written);
    point[0] = 4;
    (void) mal_pkey_jwk_field(key, 0, point + 1, curve->size, &written);
    (void) mal_pkey_jwk_field(key, 1, point + 1 + curve->size, curve->size, &written);
    state->data[CRYPTO_ECDH_SET] = CRYPTO_ECDH_HAS_PRIVATE | CRYPTO_ECDH_HAS_PUBLIC;
    crypto_attach_pkey_behind(vm, receiver, crypto_ecdh_key_symbol, key);
}

static MalValue crypto_ecdh_new(MalVm *vm, MalValue name) {
    const CryptoCurve *curve = crypto_ecdh_curve(vm, name);
    if (curve == nullptr) return mal_value_new_undefined();
    usize length = CRYPTO_ECDH_SCALAR + 3 * curve->size + 1;
    byte *storage = calloc(1, length);
    if (storage == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    storage[CRYPTO_ECDH_KIND] = (byte) curve->kind;
    MalValue roots[] = {mal_value_from_object(mal_object_new(&vm->heap, mal_value_to_object(crypto_ecdh_prototype))),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_array_buffer_object(mal_array_buffer_object_adopt(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]), storage, (u32) length, true));
    mal_object_set(mal_value_to_object(roots[0]), (MalKey) {.kind = MAL_KEY_SYMBOL, .value = crypto_ecdh_symbol},
        roots[1]);
    mal_gc_unroot(&root);
    return roots[0];
}

/* ECDH(curve) constructs with or without `new`, like createECDH. */
static MalValue mal_node_crypto_create_ecdh(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    return crypto_ecdh_new(vm, argc > 0 ? args[0] : mal_value_new_undefined());
}

static MalValue mal_node_crypto_ecdh_generate_keys(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    const CryptoCurve *curve;
    MalArrayBufferObject *state = crypto_ecdh_state(vm, receiver, &curve);
    if (state == nullptr) return mal_value_new_undefined();
    MalPkey *key = nullptr;
    if (mal_pkey_generate(curve->kind, 0, 0, &key) != MAL_PKEY_OK) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Failed to generate ECDH key",
            "ERR_CRYPTO_OPERATION_FAILED");
        return mal_value_new_undefined();
    }
    crypto_ecdh_store(vm, receiver, state, curve, key);
    return crypto_ecdh_point(vm, (const u8 *) state->data + CRYPTO_ECDH_SCALAR + curve->size, curve->size,
        argc > 0 ? args[0] : mal_value_new_undefined(), argc > 1 ? args[1] : mal_value_new_undefined());
}

static MalValue mal_node_crypto_ecdh_get_public_key(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    const CryptoCurve *curve;
    MalArrayBufferObject *state = crypto_ecdh_state(vm, receiver, &curve);
    if (state == nullptr) return mal_value_new_undefined();
    MalValue format = argc > 1 ? args[1] : mal_value_new_undefined();
    u8 prefix;
    if (!crypto_ecdh_format(vm, format, &prefix)) return mal_value_new_undefined();
    if ((state->data[CRYPTO_ECDH_SET] & CRYPTO_ECDH_HAS_PUBLIC) == 0) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Failed to get ECDH public key",
            "ERR_CRYPTO_OPERATION_FAILED");
        return mal_value_new_undefined();
    }
    return crypto_ecdh_point(vm, (const u8 *) state->data + CRYPTO_ECDH_SCALAR + curve->size, curve->size,
        argc > 0 ? args[0] : mal_value_new_undefined(), format);
}

static MalValue mal_node_crypto_ecdh_get_private_key(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    const CryptoCurve *curve;
    MalArrayBufferObject *state = crypto_ecdh_state(vm, receiver, &curve);
    if (state == nullptr) return mal_value_new_undefined();
    if ((state->data[CRYPTO_ECDH_SET] & CRYPTO_ECDH_HAS_PRIVATE) == 0) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Failed to get ECDH private key",
            "ERR_CRYPTO_OPERATION_FAILED");
        return mal_value_new_undefined();
    }
    // Node returns the scalar as a minimal big-endian integer, not padded to the curve.
    const u8 *scalar = (const u8 *) state->data + CRYPTO_ECDH_SCALAR;
    usize skip = 0;
    while (skip + 1 < curve->size && scalar[skip] == 0) skip++;
    return crypto_ecdh_encode(vm, scalar + skip, curve->size - skip, argc > 0 ? args[0] : mal_value_new_undefined(),
        true);
}

static MalValue mal_node_crypto_ecdh_set_private_key(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    const CryptoCurve *curve;
    MalArrayBufferObject *state = crypto_ecdh_state(vm, receiver, &curve);
    if (state == nullptr) return mal_value_new_undefined();
    byte *bytes;
    usize length;
    if (!crypto_input_bytes(vm, argc > 0 ? args[0] : mal_value_new_undefined(),
            argc > 1 ? args[1] : mal_value_new_undefined(), "key", &bytes, &length)) return mal_value_new_undefined();
    usize skip = 0;
    while (skip < length && bytes[skip] == 0) skip++;
    MalPkey *key = nullptr;
    i32 status = mal_pkey_import_raw(curve->kind, (const u8 *) bytes + skip, length - skip, true, &key);
    crypto_scrub_free(bytes, length);
    if (status != MAL_PKEY_OK) {
        mal_node_throw_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Private key is not valid for specified curve.",
            "ERR_CRYPTO_INVALID_KEYTYPE");
        return mal_value_new_undefined();
    }
    crypto_ecdh_store(vm, receiver, state, curve, key);
    return receiver;
}

/* An EC public key from bytes in any X9.62 form; nullptr when they are not a point on `curve`. */
static MalPkey *crypto_ecdh_peer(MalVm *vm, const CryptoCurve *curve, MalValue value, MalValue encoding, bool *ok) {
    byte *bytes;
    usize length;
    *ok = crypto_input_bytes(vm, value, encoding, "key", &bytes, &length);
    if (!*ok) return nullptr;
    MalPkey *key = nullptr;
    if (mal_pkey_import_raw(curve->kind, (const u8 *) bytes, length, false, &key) != MAL_PKEY_OK) key = nullptr;
    free(bytes);
    return key;
}

/* Node's deprecated setPublicKey, which replaces only the public half. */
static MalValue mal_node_crypto_ecdh_set_public_key(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    const CryptoCurve *curve;
    MalArrayBufferObject *state = crypto_ecdh_state(vm, receiver, &curve);
    if (state == nullptr) return mal_value_new_undefined();
    bool ok;
    MalPkey *key = crypto_ecdh_peer(vm, curve, argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(), &ok);
    if (!ok) return mal_value_new_undefined();
    if (key == nullptr) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Failed to convert Buffer to EC_POINT",
            "ERR_CRYPTO_OPERATION_FAILED");
        return mal_value_new_undefined();
    }
    u8 *point = (u8 *) state->data + CRYPTO_ECDH_SCALAR + curve->size;
    usize written = 0;
    point[0] = 4;
    (void) mal_pkey_jwk_field(key, 0, point + 1, curve->size, &written);
    (void) mal_pkey_jwk_field(key, 1, point + 1 + curve->size, curve->size, &written);
    mal_pkey_free(key);
    state->data[CRYPTO_ECDH_SET] |= CRYPTO_ECDH_HAS_PUBLIC;
    return receiver;
}

static MalValue mal_node_crypto_ecdh_compute_secret(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    const CryptoCurve *curve;
    MalArrayBufferObject *state = crypto_ecdh_state(vm, receiver, &curve);
    if (state == nullptr) return mal_value_new_undefined();
    const u8 *scalar = (const u8 *) state->data + CRYPTO_ECDH_SCALAR;
    MalPkey *own = (state->data[CRYPTO_ECDH_SET] & CRYPTO_ECDH_HAS_PRIVATE) != 0
        ? crypto_pkey_behind(receiver, crypto_ecdh_key_symbol) : nullptr;
    if (own != nullptr) {
        u8 point[133];
        usize written = 0;
        point[0] = 4;
        (void) mal_pkey_jwk_field(own, 0, point + 1, curve->size, &written);
        (void) mal_pkey_jwk_field(own, 1, point + 1 + curve->size, curve->size, &written);
        if (memcmp(point, scalar + curve->size, 1 + 2 * curve->size) != 0) {
            mal_pkey_free(own);
            mal_node_throw_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid key pair", "ERR_CRYPTO_INVALID_KEYPAIR");
            return mal_value_new_undefined();
        }
    }
    bool ok;
    MalPkey *peer = crypto_ecdh_peer(vm, curve, argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(), &ok);
    if (peer == nullptr) mal_pkey_free(own);
    if (!ok) return mal_value_new_undefined();
    if (peer == nullptr) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Public key is not valid for specified curve",
            "ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY");
        return mal_value_new_undefined();
    }
    u8 secret[66];
    usize length = 0;
    i32 status = own == nullptr ? MAL_PKEY_NOT_PRIVATE : mal_pkey_derive(own, peer, secret, sizeof(secret), &length);
    mal_pkey_free(own);
    mal_pkey_free(peer);
    if (status != MAL_PKEY_OK) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Failed to compute ECDH key",
            "ERR_CRYPTO_OPERATION_FAILED");
        return mal_value_new_undefined();
    }
    MalValue result = crypto_ecdh_encode(vm, secret, length, argc > 2 ? args[2] : mal_value_new_undefined(), true);
    mal_secure_scrub((byte *) secret, sizeof(secret));
    return result;
}

/* ECDH.convertKey(key, curve[, inputEncoding[, outputEncoding[, format]]]). */
static MalValue mal_node_crypto_ecdh_convert_key(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    const CryptoCurve *curve = crypto_ecdh_curve(vm, argc > 1 ? args[1] : mal_value_new_undefined());
    if (curve == nullptr) return mal_value_new_undefined();
    bool ok;
    MalPkey *key = crypto_ecdh_peer(vm, curve, argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 2 ? args[2] : mal_value_new_undefined(), &ok);
    if (!ok) return mal_value_new_undefined();
    if (key == nullptr) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Failed to convert Buffer to EC_POINT",
            "ERR_CRYPTO_OPERATION_FAILED");
        return mal_value_new_undefined();
    }
    u8 point[133];
    usize written = 0;
    point[0] = 4;
    (void) mal_pkey_jwk_field(key, 0, point + 1, curve->size, &written);
    (void) mal_pkey_jwk_field(key, 1, point + 1 + curve->size, curve->size, &written);
    mal_pkey_free(key);
    return crypto_ecdh_point(vm, point, curve->size, argc > 3 ? args[3] : mal_value_new_undefined(),
        argc > 4 ? args[4] : mal_value_new_undefined());
}

/* Exports ECDH and returns its prototype. */
static MalValue crypto_ecdh_class(MalVm *vm, MalObject *module) {
    MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *prototype = mal_value_to_object(roots[0]);
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]), mal_intrinsic_ascii(vm, (const byte *) "ECDH"),
        1, mal_node_crypto_create_ecdh);
    mal_native_function_object_set_constructor(constructor);
    roots[1] = mal_value_from_native_function_object(constructor);
    mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) "prototype", roots[0], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, (const byte *) "constructor", roots[1],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_method_n(vm, (MalObject *) constructor, (const byte *) "convertKey", 5,
        mal_node_crypto_ecdh_convert_key);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "computeSecret", 3, mal_node_crypto_ecdh_compute_secret);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "setPrivateKey", 2, mal_node_crypto_ecdh_set_private_key);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "setPublicKey", 2, mal_node_crypto_ecdh_set_public_key);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "getPrivateKey", 1, mal_node_crypto_ecdh_get_private_key);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "generateKeys", 2, mal_node_crypto_ecdh_generate_keys);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "getPublicKey", 2, mal_node_crypto_ecdh_get_public_key);
    mal_intrinsic_define_data(vm, module, (const byte *) "ECDH", roots[1],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_gc_unroot(&root);
    return roots[0];
}

/* A DiffieHellman object's state: a flags byte and the u32 lengths of the prime, generator,
 * private key and public key, then those integers as minimal big-endian bytes. Every change
 * stores a new buffer. A zero private key still counts as set, as an OpenSSL BIGNUM does. */
enum { CRYPTO_DH_PRIME, CRYPTO_DH_GENERATOR, CRYPTO_DH_PRIVATE, CRYPTO_DH_PUBLIC, CRYPTO_DH_PARTS };
enum { CRYPTO_DH_HAS_PRIVATE = 1, CRYPTO_DH_HAS_PUBLIC = 2 };
enum { CRYPTO_DH_HEADER = 1 + 4 * CRYPTO_DH_PARTS };
// OpenSSL's DH_MIN_MODULUS_BITS and OPENSSL_DH_MAX_MODULUS_BITS.
enum { CRYPTO_DH_MIN_BITS = 512, CRYPTO_DH_MAX_BITS = 10000 };

typedef struct CryptoDh {
    u8 flags;
    const u8 *part[CRYPTO_DH_PARTS];
    usize length[CRYPTO_DH_PARTS];
} CryptoDh;

static void crypto_dh_trim(const u8 **bytes, usize *length) {
    while (*length > 0 && **bytes == 0) {
        (*bytes)++;
        (*length)--;
    }
}

static usize crypto_dh_bits(const u8 *bytes, usize length) {
    crypto_dh_trim(&bytes, &length);
    if (length == 0) return 0;
    usize bits = (length - 1) * 8;
    for (u8 top = bytes[0]; top != 0; top >>= 1) bits++;
    return bits;
}

/* Compares two big-endian integers. */
static int crypto_dh_compare(const u8 *a, usize a_length, const u8 *b, usize b_length) {
    crypto_dh_trim(&a, &a_length);
    crypto_dh_trim(&b, &b_length);
    if (a_length != b_length) return a_length < b_length ? -1 : 1;
    return a_length == 0 ? 0 : memcmp(a, b, a_length);
}

static bool crypto_dh_read(MalVm *vm, MalValue receiver, CryptoDh *dh) {
    MalPropertyLookup lookup = {0};
    if (mal_value_is_object(receiver) && mal_value_is_symbol(crypto_dh_symbol)) {
        lookup = mal_object_get_own(mal_value_to_object(receiver),
            (MalKey) {.kind = MAL_KEY_SYMBOL, .value = crypto_dh_symbol});
    }
    if (!lookup.present || !mal_value_is_array_buffer_object(lookup.desc.value)) {
        crypto_throw(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Illegal invocation");
        return false;
    }
    const u8 *data = (const u8 *) mal_value_to_array_buffer_object(lookup.desc.value)->data;
    dh->flags = data[0];
    const u8 *cursor = data + CRYPTO_DH_HEADER;
    for (usize i = 0; i < CRYPTO_DH_PARTS; i++) {
        u32 length;
        memcpy(&length, data + 1 + 4 * i, sizeof(length));
        dh->part[i] = cursor;
        dh->length[i] = length;
        cursor += length;
    }
    return true;
}

/* Replaces the state of `object` with `dh`, whose parts may point into the old state. */
static bool crypto_dh_write(MalVm *vm, MalValue object, const CryptoDh *dh) {
    usize total = CRYPTO_DH_HEADER;
    for (usize i = 0; i < CRYPTO_DH_PARTS; i++) total += dh->length[i];
    if (total > UINT32_MAX) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    byte *storage = calloc(1, total);
    if (storage == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    storage[0] = dh->flags;
    byte *cursor = storage + CRYPTO_DH_HEADER;
    for (usize i = 0; i < CRYPTO_DH_PARTS; i++) {
        u32 length = (u32) dh->length[i];
        memcpy(storage + 1 + 4 * i, &length, sizeof(length));
        if (length > 0) memcpy(cursor, dh->part[i], length);
        cursor += length;
    }
    MalValue buffer = mal_value_from_array_buffer_object(mal_array_buffer_object_adopt(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]), storage, (u32) total, true));
    MalRootSpan root;
    mal_gc_root(&root, &buffer, 1);
    mal_object_set(mal_value_to_object(object), (MalKey) {.kind = MAL_KEY_SYMBOL, .value = crypto_dh_symbol}, buffer);
    mal_gc_unroot(&root);
    return true;
}

/* A new DiffieHellman (`group` false) or DiffieHellmanGroup over (prime, generator), with Node's
 * read-only verifyError. */
static MalValue crypto_dh_new(MalVm *vm, bool group, const u8 *prime, usize prime_length, const u8 *generator,
    usize generator_length) {
    crypto_dh_trim(&prime, &prime_length);
    crypto_dh_trim(&generator, &generator_length);
    i32 verify_error = mal_dh_check(prime, prime_length, generator, generator_length);
    MalValue object = mal_value_from_object(mal_object_new(&vm->heap,
        mal_value_to_object(group ? crypto_dh_group_prototype : crypto_dh_prototype)));
    MalRootSpan root;
    mal_gc_root(&root, &object, 1);
    CryptoDh dh = {.part = {prime, generator}, .length = {prime_length, generator_length}};
    bool ok = crypto_dh_write(vm, object, &dh);
    if (ok) {
        mal_intrinsic_define_data(vm, mal_value_to_object(object), (const byte *) "verifyError",
            mal_value_from_f64((f64) verify_error), MAL_PROPERTY_ENUMERABLE);
    }
    mal_gc_unroot(&root);
    return ok ? object : mal_value_new_undefined();
}

static void crypto_dh_throw_bad_generator(MalVm *vm) {
    crypto_throw_openssl(vm, "error:02800065:Diffie-Hellman routines::bad generator", "ERR_OSSL_DH_BAD_GENERATOR",
        "Diffie-Hellman routines", "bad generator");
}

static void crypto_dh_throw_modulus_too_small(MalVm *vm) {
    crypto_throw_openssl(vm, "error:0280007E:Diffie-Hellman routines::modulus too small",
        "ERR_OSSL_DH_MODULUS_TOO_SMALL", "Diffie-Hellman routines", "modulus too small");
}

static bool crypto_dh_truthy(MalValue value) {
    return mal_value_leaf_truthiness(value) != 0;
}

/* Node's toBuf: strings decode with `encoding`, where 'buffer' or none means UTF-8. */
static bool crypto_dh_to_buf(MalVm *vm, MalValue value, MalValue encoding, const char *name, byte **out,
    usize *length) {
    if (!crypto_dh_truthy(encoding) || crypto_string_is(encoding, "buffer")) encoding = mal_value_new_undefined();
    return crypto_input_bytes(vm, value, encoding, name, out, length);
}

static bool crypto_dh_is_byte_source_or_string(MalValue value) {
    return mal_value_is_string(value) || crypto_is_byte_source(value);
}

/* DiffieHellman(sizeOrKey[, keyEncoding][, generator][, generatorEncoding]), with or without `new`. */
static MalValue mal_node_crypto_create_diffie_hellman(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue size_or_key = argc > 0 ? args[0] : mal_value_new_undefined();
    MalValue key_encoding = argc > 1 ? args[1] : mal_value_new_undefined();
    MalValue generator = argc > 2 ? args[2] : mal_value_new_undefined();
    MalValue generator_encoding = argc > 3 ? args[3] : mal_value_new_undefined();
    bool sized = mal_ops_is_number(size_or_key);
    if (!sized && !crypto_dh_is_byte_source_or_string(size_or_key)) {
        crypto_throw_arg_type(vm, "sizeOrKey",
            "one of type number or string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView", size_or_key);
        return mal_value_new_undefined();
    }
    i64 unused;
    f64 requested_bits = 0;
    if (sized) {
        if (!crypto_int32_arg(vm, size_or_key, "sizeOrKey", -2147483648.0, &unused)) return mal_value_new_undefined();
        requested_bits = mal_ops_number_as_f64(size_or_key);
    }
    if (crypto_dh_truthy(key_encoding) && !mal_node_buffer_encoding_is_known(key_encoding)
        && !crypto_string_is(key_encoding, "buffer")) {
        generator_encoding = generator;
        generator = key_encoding;
        key_encoding = mal_value_new_undefined();
    }
    f64 generator_number = 2;
    bool generator_is_number = true;
    if (!crypto_dh_truthy(generator)) {
        generator_number = 2;
    } else if (mal_ops_is_number(generator)) {
        if (!crypto_int32_arg(vm, generator, "generator", -2147483648.0, &unused)) return mal_value_new_undefined();
        generator_number = mal_ops_number_as_f64(generator);
    } else if (crypto_dh_is_byte_source_or_string(generator)) {
        generator_is_number = false;
    } else {
        crypto_throw_arg_type(vm, "generator",
            "one of type number or string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView", generator);
        return mal_value_new_undefined();
    }
    if (sized) {
        if (requested_bits < 2) {
            crypto_dh_throw_modulus_too_small(vm);
            return mal_value_new_undefined();
        }
        if (!generator_is_number) {
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Second argument must be an int32",
                "ERR_INVALID_ARG_TYPE");
            return mal_value_new_undefined();
        }
        if (generator_number < 2) {
            crypto_dh_throw_modulus_too_small(vm);
            return mal_value_new_undefined();
        }
        if (requested_bits < CRYPTO_DH_MIN_BITS || requested_bits > CRYPTO_DH_MAX_BITS) {
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid DH parameters",
                "ERR_INVALID_ARG_VALUE");
            return mal_value_new_undefined();
        }
        u32 bits = (u32) requested_bits;
        u8 prime[CRYPTO_DH_MAX_BITS / 8 + 1];
        if (mal_dh_generate_prime(bits, (u32) generator_number, prime, (bits + 7) / 8) != MAL_DH_OK) {
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid DH parameters",
                "ERR_INVALID_ARG_VALUE");
            return mal_value_new_undefined();
        }
        u8 generator_bytes[4] = {(u8) ((u32) generator_number >> 24), (u8) ((u32) generator_number >> 16),
            (u8) ((u32) generator_number >> 8), (u8) generator_number};
        return crypto_dh_new(vm, false, prime, (bits + 7) / 8, generator_bytes, sizeof(generator_bytes));
    }
    byte *prime;
    usize prime_length;
    if (!crypto_dh_to_buf(vm, size_or_key, key_encoding, "sizeOrKey", &prime, &prime_length)) {
        return mal_value_new_undefined();
    }
    byte *generator_bytes = nullptr;
    usize generator_length = 0;
    u8 number_bytes[4];
    if (generator_is_number) {
        if (generator_number < 2) {
            free(prime);
            crypto_dh_throw_bad_generator(vm);
            return mal_value_new_undefined();
        }
        u32 value = (u32) generator_number;
        number_bytes[0] = (u8) (value >> 24);
        number_bytes[1] = (u8) (value >> 16);
        number_bytes[2] = (u8) (value >> 8);
        number_bytes[3] = (u8) value;
    } else if (!crypto_dh_to_buf(vm, generator, generator_encoding, "generator", &generator_bytes,
                   &generator_length)) {
        free(prime);
        return mal_value_new_undefined();
    }
    const u8 *g = generator_is_number ? number_bytes : (const u8 *) generator_bytes;
    usize g_length = generator_is_number ? sizeof(number_bytes) : generator_length;
    // OpenSSL refuses a generator of 0 or 1, and one that is not below a prime of usable size;
    // smaller primes only report it through verifyError.
    MalValue result = mal_value_new_undefined();
    if (crypto_dh_bits(g, g_length) <= 1
        || (crypto_dh_bits((const u8 *) prime, prime_length) >= CRYPTO_DH_MIN_BITS
            && crypto_dh_compare(g, g_length, (const u8 *) prime, prime_length) >= 0)) {
        crypto_dh_throw_bad_generator(vm);
    } else {
        result = crypto_dh_new(vm, false, (const u8 *) prime, prime_length, g, g_length);
    }
    free(prime);
    free(generator_bytes);
    return result;
}

static const char *const CRYPTO_DH_GROUPS[] = {"modp1", "modp2", "modp5", "modp14", "modp15", "modp16", "modp17",
    "modp18"};

/* DiffieHellmanGroup(name), with or without `new`; also getDiffieHellman and createDiffieHellmanGroup. */
static MalValue mal_node_crypto_get_diffie_hellman(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue name = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_string(name)) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Group name must be a string",
            "ERR_INVALID_ARG_TYPE");
        return mal_value_new_undefined();
    }
    char text[16] = "";
    crypto_copy_string(mal_value_to_string(name), text, sizeof(text));
    for (usize i = 0; i < countof(CRYPTO_DH_GROUPS); i++) {
        if (mal_string_length(mal_value_to_string(name)) != strlen(CRYPTO_DH_GROUPS[i])
            || strcasecmp(text, CRYPTO_DH_GROUPS[i]) != 0) continue;
        u8 prime[1024];
        usize length = 0;
        if (mal_dh_group_prime((u32) i, prime, sizeof(prime), &length) != MAL_DH_OK) break;
        static const u8 generator = 2;
        return crypto_dh_new(vm, true, prime, length, &generator, 1);
    }
    mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Unknown DH group", "ERR_CRYPTO_UNKNOWN_DH_GROUP");
    return mal_value_new_undefined();
}

static MalValue crypto_dh_encode(MalVm *vm, const u8 *bytes, usize length, const MalValue *args, i32 argc, i32 index,
    bool secret) {
    return crypto_ecdh_encode(vm, bytes, length, argc > index ? args[index] : mal_value_new_undefined(), secret);
}

static void crypto_dh_throw_operation(MalVm *vm, const char *message) {
    mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message, "ERR_CRYPTO_OPERATION_FAILED");
}

static MalValue mal_node_crypto_dh_generate_keys(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    CryptoDh dh;
    if (!crypto_dh_read(vm, receiver, &dh)) return mal_value_new_undefined();
    usize prime_length = dh.length[CRYPTO_DH_PRIME];
    usize capacity = prime_length > 0 ? prime_length : 1;
    u8 *private_key = nullptr;
    u8 *public_key = malloc(capacity);
    if (public_key == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    // OpenSSL keeps an existing private key and only refuses to draw one for an unusable prime.
    if ((dh.flags & CRYPTO_DH_HAS_PRIVATE) == 0) {
        usize bits = crypto_dh_bits(dh.part[CRYPTO_DH_PRIME], prime_length);
        usize written = 0;
        private_key = malloc(capacity);
        if (private_key == nullptr || bits < CRYPTO_DH_MIN_BITS || bits > CRYPTO_DH_MAX_BITS
            || mal_dh_generate_private(dh.part[CRYPTO_DH_PRIME], prime_length, dh.part[CRYPTO_DH_GENERATOR],
                   dh.length[CRYPTO_DH_GENERATOR], private_key, capacity, &written) != MAL_DH_OK) {
            free(private_key);
            free(public_key);
            crypto_dh_throw_operation(vm, "Key generation failed");
            return mal_value_new_undefined();
        }
        dh.part[CRYPTO_DH_PRIVATE] = private_key;
        dh.length[CRYPTO_DH_PRIVATE] = written;
        crypto_dh_trim(&dh.part[CRYPTO_DH_PRIVATE], &dh.length[CRYPTO_DH_PRIVATE]);
    }
    MalValue result = mal_value_new_undefined();
    if (mal_dh_mod_exp(dh.part[CRYPTO_DH_PRIME], prime_length, dh.part[CRYPTO_DH_GENERATOR],
            dh.length[CRYPTO_DH_GENERATOR], dh.part[CRYPTO_DH_PRIVATE], dh.length[CRYPTO_DH_PRIVATE], public_key)
        != MAL_DH_OK) {
        crypto_dh_throw_operation(vm, "Key generation failed");
    } else {
        dh.part[CRYPTO_DH_PUBLIC] = public_key;
        dh.length[CRYPTO_DH_PUBLIC] = prime_length;
        crypto_dh_trim(&dh.part[CRYPTO_DH_PUBLIC], &dh.length[CRYPTO_DH_PUBLIC]);
        dh.flags |= CRYPTO_DH_HAS_PRIVATE | CRYPTO_DH_HAS_PUBLIC;
        if (crypto_dh_write(vm, receiver, &dh)) {
            result = crypto_dh_encode(vm, dh.part[CRYPTO_DH_PUBLIC], dh.length[CRYPTO_DH_PUBLIC], args, argc, 0, false);
        }
    }
    if (private_key != nullptr) crypto_scrub_free((byte *) private_key, capacity);
    free(public_key);
    return result;
}

static MalValue mal_node_crypto_dh_compute_secret(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    CryptoDh dh;
    if (!crypto_dh_read(vm, receiver, &dh)) return mal_value_new_undefined();
    byte *key;
    usize key_length;
    if (!crypto_dh_to_buf(vm, argc > 0 ? args[0] : mal_value_new_undefined(),
            argc > 1 ? args[1] : mal_value_new_undefined(), "key", &key, &key_length)) {
        return mal_value_new_undefined();
    }
    const u8 *prime = dh.part[CRYPTO_DH_PRIME];
    usize prime_length = dh.length[CRYPTO_DH_PRIME];
    // DH_check_pub_key's range: 1 < key < p - 1.
    u8 *limit = malloc(prime_length > 0 ? prime_length : 1);
    if (limit == nullptr) {
        free(key);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    if (prime_length > 0) memcpy(limit, prime, prime_length);
    for (usize i = prime_length; i > 0 && limit[i - 1]-- == 0; i--) {}
    bool too_small = crypto_dh_bits((const u8 *) key, key_length) <= 1;
    bool too_large = !too_small && (crypto_dh_bits(prime, prime_length) == 0
        || crypto_dh_compare((const u8 *) key, key_length, limit, prime_length) >= 0);
    free(limit);
    if (too_small || too_large) {
        free(key);
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            too_small ? "Supplied key is too small" : "Supplied key is too large", "ERR_CRYPTO_INVALID_KEYLEN");
        return mal_value_new_undefined();
    }
    usize bits = crypto_dh_bits(prime, prime_length);
    u8 *secret = malloc(prime_length);
    MalValue result = mal_value_new_undefined();
    if (secret == nullptr) {
        mal_vm_throw_allocation_error(vm);
    } else if ((dh.flags & CRYPTO_DH_HAS_PRIVATE) == 0 || bits < CRYPTO_DH_MIN_BITS || bits > CRYPTO_DH_MAX_BITS
        || mal_dh_mod_exp(prime, prime_length, (const u8 *) key, key_length, dh.part[CRYPTO_DH_PRIVATE],
               dh.length[CRYPTO_DH_PRIVATE], secret) != MAL_DH_OK) {
        crypto_dh_throw_operation(vm, "Failed to compute shared secret");
    } else {
        // Node pads the secret to the prime's width.
        result = crypto_dh_encode(vm, secret, prime_length, args, argc, 2, true);
    }
    if (secret != nullptr) crypto_scrub_free((byte *) secret, prime_length);
    free(key);
    return result;
}

static MalValue crypto_dh_get(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, usize part) {
    CryptoDh dh;
    if (!crypto_dh_read(vm, receiver, &dh)) return mal_value_new_undefined();
    if (part == CRYPTO_DH_PRIVATE || part == CRYPTO_DH_PUBLIC) {
        u8 flag = part == CRYPTO_DH_PRIVATE ? CRYPTO_DH_HAS_PRIVATE : CRYPTO_DH_HAS_PUBLIC;
        // Node reads a zero key as no key: it encodes to no bytes.
        if ((dh.flags & flag) == 0 || dh.length[part] == 0) {
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                part == CRYPTO_DH_PRIVATE ? "No private key - did you forget to generate one?"
                                          : "No public key - did you forget to generate one?",
                "ERR_CRYPTO_INVALID_STATE");
            return mal_value_new_undefined();
        }
    }
    return crypto_dh_encode(vm, dh.part[part], dh.length[part], args, argc, 0, part == CRYPTO_DH_PRIVATE);
}

static MalValue mal_node_crypto_dh_get_prime(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    return crypto_dh_get(vm, receiver, args, argc, CRYPTO_DH_PRIME);
}

static MalValue mal_node_crypto_dh_get_generator(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    return crypto_dh_get(vm, receiver, args, argc, CRYPTO_DH_GENERATOR);
}

static MalValue mal_node_crypto_dh_get_public_key(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    return crypto_dh_get(vm, receiver, args, argc, CRYPTO_DH_PUBLIC);
}

static MalValue mal_node_crypto_dh_get_private_key(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    return crypto_dh_get(vm, receiver, args, argc, CRYPTO_DH_PRIVATE);
}

static MalValue crypto_dh_set(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, usize part) {
    CryptoDh dh;
    if (!crypto_dh_read(vm, receiver, &dh)) return mal_value_new_undefined();
    byte *key;
    usize length;
    if (!crypto_dh_to_buf(vm, argc > 0 ? args[0] : mal_value_new_undefined(),
            argc > 1 ? args[1] : mal_value_new_undefined(), "key", &key, &length)) {
        return mal_value_new_undefined();
    }
    dh.part[part] = (const u8 *) key;
    dh.length[part] = length;
    crypto_dh_trim(&dh.part[part], &dh.length[part]);
    dh.flags |= part == CRYPTO_DH_PRIVATE ? CRYPTO_DH_HAS_PRIVATE : CRYPTO_DH_HAS_PUBLIC;
    bool ok = crypto_dh_write(vm, receiver, &dh);
    crypto_scrub_free(key, length);
    return ok ? receiver : mal_value_new_undefined();
}

static MalValue mal_node_crypto_dh_set_public_key(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    return crypto_dh_set(vm, receiver, args, argc, CRYPTO_DH_PUBLIC);
}

static MalValue mal_node_crypto_dh_set_private_key(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    return crypto_dh_set(vm, receiver, args, argc, CRYPTO_DH_PRIVATE);
}

/* Defines `function` as an enumerable method, as Node's prototype assignments do. */
static MalValue crypto_dh_method(MalVm *vm, MalObject *prototype, const char *key, const char *name, i32 length,
    MalNativeFunctionCallback callback) {
    MalValue function = mal_value_from_native_function_object(mal_native_function_object_new_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]), mal_intrinsic_ascii(vm, (const byte *) name),
        length, callback));
    MalRootSpan root;
    mal_gc_root(&root, &function, 1);
    mal_intrinsic_define_data(vm, prototype, (const byte *) key, function,
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_gc_unroot(&root);
    return function;
}

/* A constructor exported on `module` under `export_name`, with a fresh prototype; returns the prototype. */
static MalValue crypto_dh_class(MalVm *vm, MalObject *module, const char *name, i32 length,
    MalNativeFunctionCallback callback) {
    MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]), mal_intrinsic_ascii(vm, (const byte *) name),
        length, callback);
    mal_native_function_object_set_constructor(constructor);
    roots[1] = mal_value_from_native_function_object(constructor);
    mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) "prototype", roots[0], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "constructor", roots[1],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_data(vm, module, (const byte *) name, roots[1],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_gc_unroot(&root);
    return roots[0];
}

/* Exports DiffieHellman, DiffieHellmanGroup and their factories. The group class shares the
 * methods but has no setters, as in Node. */
static void crypto_install_diffie_hellman(MalVm *vm, MalObject *module) {
    crypto_dh_prototype = mal_value_new_undefined();
    crypto_dh_group_prototype = mal_value_new_undefined();
    crypto_dh_symbol = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
    crypto_dh_prototype = crypto_dh_class(vm, module, "DiffieHellman", 4, mal_node_crypto_create_diffie_hellman);
    crypto_dh_group_prototype = crypto_dh_class(vm, module, "DiffieHellmanGroup", 1, mal_node_crypto_get_diffie_hellman);
    static const struct {
        const char *key;
        const char *name;
        i32 length;
        MalNativeFunctionCallback callback;
    } methods[] = {
        {"generateKeys", "dhGenerateKeys", 1, mal_node_crypto_dh_generate_keys},
        {"computeSecret", "dhComputeSecret", 3, mal_node_crypto_dh_compute_secret},
        {"getPrime", "dhGetPrime", 1, mal_node_crypto_dh_get_prime},
        {"getGenerator", "dhGetGenerator", 1, mal_node_crypto_dh_get_generator},
        {"getPublicKey", "dhGetPublicKey", 1, mal_node_crypto_dh_get_public_key},
        {"getPrivateKey", "dhGetPrivateKey", 1, mal_node_crypto_dh_get_private_key},
    };
    MalObject *prototype = mal_value_to_object(crypto_dh_prototype);
    MalObject *group_prototype = mal_value_to_object(crypto_dh_group_prototype);
    for (usize i = 0; i < countof(methods); i++) {
        MalValue function = crypto_dh_method(vm, prototype, methods[i].key, methods[i].name, methods[i].length,
            methods[i].callback);
        MalRootSpan root;
        mal_gc_root(&root, &function, 1);
        mal_intrinsic_define_data(vm, group_prototype, (const byte *) methods[i].key, function,
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
        mal_gc_unroot(&root);
    }
    (void) crypto_dh_method(vm, prototype, "setPublicKey", "setPublicKey", 2, mal_node_crypto_dh_set_public_key);
    (void) crypto_dh_method(vm, prototype, "setPrivateKey", "setPrivateKey", 2, mal_node_crypto_dh_set_private_key);
    // createDiffieHellmanGroup and getDiffieHellman are one function in Node.
    MalValue group_factory = mal_value_from_native_function_object(mal_native_function_object_new_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "createDiffieHellmanGroup"), 1, mal_node_crypto_get_diffie_hellman));
    MalRootSpan root;
    mal_gc_root(&root, &group_factory, 1);
    MalPropertyFlags flags = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
    mal_intrinsic_define_data(vm, module, (const byte *) "createDiffieHellmanGroup", group_factory, flags);
    mal_intrinsic_define_data(vm, module, (const byte *) "getDiffieHellman", group_factory, flags);
    mal_gc_unroot(&root);
}

/* ---------------------------------------------------------------------------
 * checkPrime and generatePrime. Node runs both on its thread pool; here the test
 * or search runs on the calling thread and only the callback is deferred.
 * --------------------------------------------------------------------------- */

#define CRYPTO_PRIME_INPUT_TYPES "of type bigint or an instance of ArrayBuffer, TypedArray, Buffer, or DataView"

static bool crypto_is_options_object(MalValue value) {
    return mal_value_is_object(value) && !mal_value_is_callable(value) && !mal_value_is_array_object(value);
}

/* A prime input as Node's unsignedBigIntToBuffer or a buffer source gives it to OpenSSL: owned big-endian bytes. */
static bool crypto_prime_input(MalVm *vm, MalValue value, const char *name, bool property, byte **out, usize *length) {
    *out = nullptr;
    *length = 0;
    if (mal_value_is_bigint(value)) {
        const MalBigInt *bigint = mal_value_to_bigint(value);
        if (bigint->sign < 0) {
            char text[CRYPTO_MESSAGE_CAPACITY / 2];
            if (!crypto_number_text(vm, value, text, sizeof(text))) return false;
            char message[CRYPTO_MESSAGE_CAPACITY];
            snprintf(message, sizeof(message), "The value of \"%s\" is out of range. It must be >= 0. Received %sn",
                name, text);
            mal_node_throw_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, message, "ERR_OUT_OF_RANGE");
            return false;
        }
        usize bytes = (usize) bigint->digit_count * 8;
        byte *buffer = malloc(bytes == 0 ? 1 : bytes);
        if (buffer == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
        const u64 *digits = mal_bigint_digits(bigint);
        for (usize i = 0; i < bytes; i++) buffer[bytes - 1 - i] = (byte) (digits[i / 8] >> (8 * (i % 8)));
        *out = buffer;
        *length = bytes;
        return true;
    }
    MalBufferSourceSpan span;
    if (!crypto_is_byte_source(value) || mal_buffer_source_span(value, &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
        if (property) {
            crypto_throw_property_type(vm, name, CRYPTO_PRIME_INPUT_TYPES, value);
        } else {
            crypto_throw_arg_type(vm, name, CRYPTO_PRIME_INPUT_TYPES, value);
        }
        return false;
    }
    byte *buffer = malloc(span.length == 0 ? 1 : span.length);
    if (buffer == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    if (span.length > 0) memcpy(buffer, span.data, span.length);
    *out = buffer;
    *length = span.length;
    return true;
}

static void crypto_prime_throw_status(MalVm *vm, i32 status) {
    if (status == MAL_PRIME_BITS_TOO_SMALL) {
        crypto_throw_openssl(vm, "error:01800076:bignum routines::bits too small", "ERR_OSSL_BN_BITS_TOO_SMALL",
            "bignum routines", "bits too small");
    } else if (status == MAL_PRIME_DIV_BY_ZERO) {
        crypto_throw_openssl(vm, "error:01800067:bignum routines::div by zero", "ERR_OSSL_BN_DIV_BY_ZERO",
            "bignum routines", "div by zero");
    } else if (status == MAL_DH_ENTROPY) {
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, CRYPTO_ENTROPY_UNAVAILABLE);
    } else {
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Prime generation failed");
    }
}

/* Consumes `bytes`: an ArrayBuffer of the prime, or a bigint when the caller asked for one. */
static MalValue crypto_prime_value(MalVm *vm, byte *bytes, usize length, bool bigint) {
    if (!bigint) {
        return mal_value_from_array_buffer_object(mal_array_buffer_object_adopt(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]), bytes, (u32) length, true));
    }
    u32 count = (u32) ((length + 7) / 8);
    u64 *digits = calloc(count == 0 ? 1 : count, sizeof(u64));
    if (digits == nullptr) {
        free(bytes);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    for (usize i = 0; i < length; i++) digits[i / 8] |= (u64) (u8) bytes[length - 1 - i] << (8 * (i % 8));
    free(bytes);
    while (count > 0 && digits[count - 1] == 0) count--;
    MalBigInt *value = mal_bigint_from_digits(&vm->heap, count == 0 ? 0 : 1, digits, count);
    free(digits);
    return value == nullptr ? mal_value_new_undefined() : mal_value_from_bigint(value);
}

/* Node's validateObject plus `checks`, which OpenSSL's Miller-Rabin rounds use; Baillie-PSW needs no count. */
static bool crypto_check_prime_options(MalVm *vm, MalValue options) {
    if (mal_value_is_undefined(options)) return true;
    if (!crypto_is_options_object(options)) {
        crypto_throw_arg_type(vm, "options", "of type object", options);
        return false;
    }
    bool ok;
    MalValue checks = crypto_get(vm, options, "checks", &ok);
    if (!ok || mal_value_is_undefined(checks)) return ok;
    if (!mal_ops_is_number(checks)) {
        crypto_throw_property_type(vm, "options.checks", "of type number", checks);
        return false;
    }
    i64 count;
    return crypto_int32_arg(vm, checks, "options.checks", 0, &count);
}

static i32 crypto_check_prime_bytes(const byte *bytes, usize length) {
    return mal_prime_check((const u8 *) bytes, length);
}

static MalValue mal_node_crypto_check_prime_sync(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue undefined = mal_value_new_undefined();
    byte *candidate;
    usize length;
    if (!crypto_prime_input(vm, argc > 0 ? args[0] : undefined, "candidate", false, &candidate, &length)) {
        return undefined;
    }
    if (!crypto_check_prime_options(vm, argc > 1 ? args[1] : undefined)) {
        free(candidate);
        return undefined;
    }
    bool prime = crypto_check_prime_bytes(candidate, length) != 0;
    free(candidate);
    return mal_value_new_boolean(prime);
}

static MalValue mal_node_crypto_check_prime(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue undefined = mal_value_new_undefined();
    byte *candidate;
    usize length;
    if (!crypto_prime_input(vm, argc > 0 ? args[0] : undefined, "candidate", false, &candidate, &length)) {
        return undefined;
    }
    MalValue options = argc > 1 ? args[1] : undefined;
    MalValue callback = argc > 2 ? args[2] : undefined;
    if (mal_value_is_callable(options)) {
        callback = options;
        options = undefined;
    }
    if (!mal_value_is_undefined(options) && !crypto_is_options_object(options)) {
        free(candidate);
        crypto_throw_arg_type(vm, "options", "of type object", options);
        return undefined;
    }
    if (!mal_value_is_callable(callback)) {
        free(candidate);
        crypto_throw_arg_type(vm, "callback", "of type function", callback);
        return undefined;
    }
    if (!crypto_check_prime_options(vm, options) || !crypto_require_host(vm)) {
        free(candidate);
        return undefined;
    }
    CryptoJob *job = crypto_job_new(vm, CRYPTO_JOB_PRIME, nullptr, 0);
    if (job == nullptr) {
        free(candidate);
        return undefined;
    }
    job->callback = true;
    job->verify = true;
    job->input = (CryptoJobBytes) {candidate, length};
    crypto_job_dispatch(vm, callback, undefined, job);
    return undefined;
}

static bool crypto_prime_flag(MalVm *vm, MalValue options, const char *key, const char *name, bool *out) {
    bool ok;
    MalValue value = crypto_get(vm, options, key, &ok);
    if (!ok) return false;
    if (mal_value_is_undefined(value)) return true;
    if (!mal_value_is_boolean(value)) {
        crypto_throw_property_type(vm, name, "of type boolean", value);
        return false;
    }
    *out = mal_value_leaf_truthiness(value) != 0;
    return true;
}

static bool crypto_prime_operand(MalVm *vm, MalValue options, const char *key, const char *name, byte **out,
    usize *length) {
    bool ok;
    MalValue value = crypto_get(vm, options, key, &ok);
    if (!ok) return false;
    if (mal_value_is_undefined(value)) return true;
    return crypto_prime_input(vm, value, name, true, out, length);
}

static usize crypto_prime_bit_length(const byte *bytes, usize length) {
    for (usize i = 0; i < length; i++) {
        if (bytes[i] != 0) return (length - i - 1) * 8 + (usize) (32 - __builtin_clz((u32) (u8) bytes[i]));
    }
    return 0;
}

static i32 crypto_prime_compare(const byte *left, usize left_length, const byte *right, usize right_length) {
    while (left_length > 0 && *left == 0) left++, left_length--;
    while (right_length > 0 && *right == 0) right++, right_length--;
    if (left_length != right_length) return left_length < right_length ? -1 : 1;
    i32 order = left_length == 0 ? 0 : memcmp(left, right, left_length);
    return order < 0 ? -1 : order > 0;
}

/* createRandomPrimeJob's validation, then the C++ job's add/rem range checks. */
static bool crypto_prime_request(MalVm *vm, MalValue size_value, MalValue options, CryptoPrimeRequest *request) {
    *request = (CryptoPrimeRequest) {0};
    i64 bits;
    if (!crypto_int32_arg(vm, size_value, "size", 1, &bits)) return false;
    request->bits = (u32) bits;
    if (mal_value_is_undefined(options)) return true;
    if (!crypto_is_options_object(options)) {
        crypto_throw_arg_type(vm, "options", "of type object", options);
        return false;
    }
    bool has_add = false;
    if (!crypto_prime_flag(vm, options, "safe", "options.safe", &request->safe)
        || !crypto_prime_flag(vm, options, "bigint", "options.bigint", &request->bigint)
        || !crypto_prime_operand(vm, options, "add", "options.add", &request->add, &request->add_length)
        || !crypto_prime_operand(vm, options, "rem", "options.rem", &request->rem, &request->rem_length)) {
        crypto_prime_request_free(request);
        return false;
    }
    has_add = request->add != nullptr;
    if (has_add && crypto_prime_bit_length(request->add, request->add_length) > request->bits) {
        crypto_prime_request_free(request);
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid options.add", "ERR_OUT_OF_RANGE");
        return false;
    }
    if (has_add && request->rem != nullptr
        && crypto_prime_compare(request->add, request->add_length, request->rem, request->rem_length) <= 0) {
        crypto_prime_request_free(request);
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "invalid options.rem", "ERR_OUT_OF_RANGE");
        return false;
    }
    return true;
}

/* Runs the search; on success `*out` owns the prime's bytes. */
static i32 crypto_prime_generate(const CryptoPrimeRequest *request, byte **out, usize *length) {
    usize capacity = request->bits / 8 + 1;
    byte *buffer = malloc(capacity);
    if (buffer == nullptr) return MAL_DH_INVALID;
    bool has_add = request->add != nullptr;
    i32 status = mal_prime_generate(request->bits, request->safe, (const u8 *) request->add, request->add_length,
        has_add, (const u8 *) request->rem, request->rem_length, has_add && request->rem != nullptr, (u8 *) buffer,
        capacity, length);
    if (status != MAL_DH_OK) {
        free(buffer);
        return status;
    }
    *out = buffer;
    return MAL_DH_OK;
}

static MalValue mal_node_crypto_generate_prime_sync(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue undefined = mal_value_new_undefined();
    CryptoPrimeRequest request;
    if (!crypto_prime_request(vm, argc > 0 ? args[0] : undefined, argc > 1 ? args[1] : undefined, &request)) {
        return undefined;
    }
    byte *prime = nullptr;
    usize length = 0;
    i32 status = crypto_prime_generate(&request, &prime, &length);
    crypto_prime_request_free(&request);
    if (status != MAL_DH_OK) {
        crypto_prime_throw_status(vm, status);
        return undefined;
    }
    return crypto_prime_value(vm, prime, length, request.bigint);
}

static MalValue mal_node_crypto_generate_prime(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    MalValue undefined = mal_value_new_undefined();
    MalValue size_value = argc > 0 ? args[0] : undefined;
    i64 bits;
    if (!crypto_int32_arg(vm, size_value, "size", 1, &bits)) return undefined;
    MalValue options = argc > 1 ? args[1] : undefined;
    MalValue callback = argc > 2 ? args[2] : undefined;
    if (mal_value_is_callable(options)) {
        callback = options;
        options = undefined;
    }
    if (!mal_value_is_callable(callback)) {
        crypto_throw_arg_type(vm, "callback", "of type function", callback);
        return undefined;
    }
    CryptoPrimeRequest request;
    if (!crypto_prime_request(vm, size_value, options, &request)) return undefined;
    if (!crypto_require_host(vm)) {
        crypto_prime_request_free(&request);
        return undefined;
    }
    CryptoJob *job = crypto_job_new(vm, CRYPTO_JOB_PRIME, nullptr, 0);
    if (job == nullptr) {
        crypto_prime_request_free(&request);
        return undefined;
    }
    job->callback = true;
    // A failed search reaches the callback as OpenSSL's error.
    job->prime = request;
    crypto_job_dispatch(vm, callback, undefined, job);
    return undefined;
}

/* Returns Sign.prototype or Verify.prototype and exports the class on `module`. */
static MalValue crypto_signer_class(MalVm *vm, MalObject *module, bool sign) {
    MalValue roots[] = {mal_value_from_object(mal_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_NODE_WRITABLE_PROTOTYPE]))), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *prototype = mal_value_to_object(roots[0]);
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_NODE_WRITABLE_CONSTRUCTOR]),
        mal_intrinsic_ascii(vm, (const byte *) (sign ? "Sign" : "Verify")), 2,
        sign ? mal_node_crypto_sign_constructor : mal_node_crypto_verify_constructor);
    mal_native_function_object_set_constructor(constructor);
    roots[1] = mal_value_from_native_function_object(constructor);
    mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) "prototype", roots[0], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, (const byte *) "constructor", roots[1],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "_write", 3, mal_node_crypto_signer_write);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "update", 2, mal_node_crypto_signer_update);
    if (sign) {
        mal_intrinsic_define_method_n(vm, prototype, (const byte *) "sign", 2, mal_node_crypto_signer_sign);
    } else {
        mal_intrinsic_define_method_n(vm, prototype, (const byte *) "verify", 3, mal_node_crypto_signer_verify);
    }
    mal_intrinsic_define_data(vm, module, (const byte *) (sign ? "Sign" : "Verify"), roots[1],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_gc_unroot(&root);
    return roots[0];
}

/* Runs after crypto_install_key_objects; the prototypes stay rooted through crypto_scan_roots. */
static void crypto_install_asymmetric(MalVm *vm, MalObject *module) {
    crypto_asymmetric_key_prototype = mal_value_new_undefined();
    crypto_public_key_prototype = mal_value_new_undefined();
    crypto_private_key_prototype = mal_value_new_undefined();
    crypto_sign_prototype = mal_value_new_undefined();
    crypto_verify_prototype = mal_value_new_undefined();
    crypto_ecdh_prototype = mal_value_new_undefined();
    crypto_ecdh_symbol = mal_value_new_undefined();
    crypto_ecdh_key_symbol = mal_value_new_undefined();
    crypto_signer_meta_symbol = mal_value_new_undefined();
    crypto_pkey_symbol = mal_value_new_undefined();
    crypto_pkey_handle_symbol = mal_value_new_undefined();
    crypto_pkey_symbol = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
    crypto_pkey_handle_symbol = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
    mal_gc_register_finalizer(MAL_HEAP_NODE_CRYPTO_KEY_OBJECT, crypto_pkey_cell_finalize);
    crypto_signer_meta_symbol = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
    crypto_ecdh_symbol = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
    crypto_ecdh_key_symbol = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
    MalValue key_prototype = mal_value_new_undefined();
    if (!crypto_option(vm, crypto_key_object_constructor, "prototype", &key_prototype)) return;
    crypto_asymmetric_key_prototype = crypto_key_subclass(vm, crypto_key_object_constructor, key_prototype,
        "AsymmetricKeyObject");
    MalObject *asymmetric = mal_value_to_object(crypto_asymmetric_key_prototype);
    crypto_define_getter(vm, asymmetric, "asymmetricKeyType", mal_node_crypto_pkey_type);
    crypto_define_getter(vm, asymmetric, "asymmetricKeyDetails", mal_node_crypto_pkey_details);
    MalValue asymmetric_constructor;
    if (!crypto_option(vm, crypto_asymmetric_key_prototype, "constructor", &asymmetric_constructor)) return;
    crypto_public_key_prototype = crypto_key_subclass(vm, asymmetric_constructor, crypto_asymmetric_key_prototype,
        "PublicKeyObject");
    crypto_private_key_prototype = crypto_key_subclass(vm, asymmetric_constructor, crypto_asymmetric_key_prototype,
        "PrivateKeyObject");
    mal_intrinsic_define_method_n(vm, mal_value_to_object(crypto_public_key_prototype), (const byte *) "export", 1,
        mal_node_crypto_pkey_export);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(crypto_private_key_prototype), (const byte *) "export", 1,
        mal_node_crypto_pkey_export);
    mal_intrinsic_define_method_n(vm, asymmetric, (const byte *) "toCryptoKey", 3, mal_node_crypto_pkey_to_crypto_key);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(crypto_key_object_constructor), (const byte *) "from", 1,
        mal_node_crypto_key_object_from);
    crypto_sign_prototype = crypto_signer_class(vm, module, true);
    crypto_verify_prototype = crypto_signer_class(vm, module, false);
    crypto_ecdh_prototype = crypto_ecdh_class(vm, module);
}

static bool crypto_key_object_brand(MalValue value) {
    const byte *data;
    usize length;
    return crypto_pkey_der(value, &data, &length) || crypto_secret_key_bytes(value, &data, &length);
}

static bool crypto_crypto_key_brand(MalValue value) {
    if (!crypto_keys_ready || !mal_value_is_object(value) || !mal_value_is_symbol(crypto_crypto_key_symbol)) {
        return false;
    }
    return mal_object_get_own(mal_value_to_object(value),
        (MalKey) {.kind = MAL_KEY_SYMBOL, .value = crypto_crypto_key_symbol}).present;
}

typedef struct {
    const char *name;
    i32 length;
    MalNativeFunctionCallback callback;
} CryptoExport;

/* OpenSSL's refusal of a padding mode, which differs by operation as its RSA provider checks
 * them; false when `padding` is one the operation takes. */
static bool crypto_rsa_refuse_padding(MalVm *vm, u32 operation, u32 padding) {
    if (padding == MAL_PKEY_PADDING_PKCS1 || padding == MAL_PKEY_PADDING_NONE) return false;
    bool encryption = operation == MAL_PKEY_PUBLIC_ENCRYPT || operation == MAL_PKEY_PRIVATE_DECRYPT;
    if (encryption && padding == MAL_PKEY_PADDING_OAEP) return false;
    if (encryption && padding == MAL_PKEY_PADDING_PSS) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "error:00000000:lib(0)::reason(0)");
    } else if (encryption) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "error:02000076:rsa routines::unknown padding type",
            "ERR_OSSL_RSA_UNKNOWN_PADDING_TYPE");
    } else if (padding == 5) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "error:1C8000AA:Provider routines::invalid x931 digest",
            "ERR_OSSL_INVALID_X931_DIGEST");
    } else if (padding == MAL_PKEY_PADDING_PSS && operation == MAL_PKEY_PRIVATE_ENCRYPT) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "error:1C8000A6:Provider routines::invalid digest length", "ERR_OSSL_INVALID_DIGEST_LENGTH");
    } else {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "error:1C8000A5:Provider routines::illegal or unsupported padding mode",
            "ERR_OSSL_ILLEGAL_OR_UNSUPPORTED_PADDING_MODE");
    }
    return true;
}

/* Node's rsaFunctionFor: `args[0]` is a key input whose object form may add padding, oaepHash,
 * oaepLabel and encoding; the public operations also take private keys. */
static MalValue crypto_rsa_crypt(MalVm *vm, const MalValue *args, i32 argc, u32 operation, u32 default_padding) {
    enum { OPTIONS, BUFFER, PADDING, HASH, LABEL, ENCODING, RESULT, ROOT_COUNT };
    MalValue roots[ROOT_COUNT];
    for (usize i = 0; i < ROOT_COUNT; i++) roots[i] = mal_value_new_undefined();
    if (argc > 0) roots[OPTIONS] = args[0];
    if (argc > 1) roots[BUFFER] = args[1];
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool private_operation = operation == MAL_PKEY_PRIVATE_DECRYPT || operation == MAL_PKEY_PRIVATE_ENCRYPT;
    MalPkey *key = nullptr;
    byte *label = nullptr, *input = nullptr, *output = nullptr;
    usize label_length = 0, input_length = 0, output_capacity = 0;
    if (mal_value_is_undefined(roots[OPTIONS]) || mal_value_is_null(roots[OPTIONS])) {
        crypto_throw_arg_type(vm, "key",
            "of type string or an instance of ArrayBuffer, Buffer, TypedArray, DataView, KeyObject, or CryptoKey",
            roots[OPTIONS]);
        goto done;
    }
    key = crypto_pkey_from_input(vm, roots[OPTIONS], private_operation, nullptr);
    if (key == nullptr) goto done;
    if (mal_value_is_object(roots[OPTIONS]) && !crypto_is_byte_source(roots[OPTIONS])
        && (!crypto_option(vm, roots[OPTIONS], "padding", &roots[PADDING])
            || !crypto_option(vm, roots[OPTIONS], "oaepHash", &roots[HASH])
            || !crypto_option(vm, roots[OPTIONS], "oaepLabel", &roots[LABEL])
            || !crypto_option(vm, roots[OPTIONS], "encoding", &roots[ENCODING]))) {
        goto done;
    }
    u32 padding = default_padding;
    if (mal_value_is_truthy(roots[PADDING])) {
        f64 number;
        if (!mal_vm_to_number(vm, roots[PADDING], &number)) goto done;
        // Uint32Value: truncate toward zero, then wrap modulo 2^32.
        padding = isfinite(number) ? (u32) (i64) fmod(trunc(number), 4294967296.0) : 0;
    }
    if (!mal_value_is_undefined(roots[HASH]) && !mal_value_is_string(roots[HASH])) {
        crypto_throw_property_type(vm, "key.oaepHash", "of type string", roots[HASH]);
        goto done;
    }
    if (!mal_value_is_undefined(roots[LABEL])) {
        if (!mal_value_is_string(roots[LABEL]) && !crypto_is_byte_source(roots[LABEL])) {
            crypto_throw_property_type(vm, "key.oaepLabel",
                "of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView", roots[LABEL]);
            goto done;
        }
        if (!crypto_input_bytes(vm, roots[LABEL], roots[ENCODING], "key.oaepLabel", &label, &label_length)) goto done;
    }
    if (!crypto_input_bytes(vm, roots[BUFFER], roots[ENCODING], "buffer", &input, &input_length)) goto done;
    // Node resolves the digest name natively, after validating every argument.
    u32 hash = MAL_PKEY_HASH_SHA1;
    MalNodeCryptoStateKind kind;
    if (mal_value_is_string(roots[HASH])) {
        if (!crypto_digest_kind(mal_value_to_string(roots[HASH]), &kind)) {
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Invalid digest used", "ERR_OSSL_EVP_INVALID_DIGEST");
            goto done;
        }
        hash = crypto_pkey_hash_of(kind);
        if (hash == MAL_PKEY_HASH_NONE) {
            mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                "This digest is not supported for RSA-OAEP by this host", "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM");
            goto done;
        }
    }
    if (mal_pkey_kind(key) != MAL_PKEY_RSA && mal_pkey_kind(key) != MAL_PKEY_RSA_PSS) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "error:03000096:digital envelope routines::operation not supported for this keytype",
            "ERR_OSSL_EVP_OPERATION_NOT_SUPPORTED_FOR_THIS_KEYTYPE");
        goto done;
    }
    if (crypto_rsa_refuse_padding(vm, operation, padding)) goto done;
    output_capacity = (mal_pkey_modulus_bits(key) + 7) / 8;
    output = malloc(output_capacity > 0 ? output_capacity : 1);
    if (output == nullptr) { mal_vm_throw_allocation_error(vm); goto done; }
    usize written = 0;
    i32 status = mal_pkey_rsa_crypt(key, operation, padding, hash, (const u8 *) label, label_length,
        (const u8 *) input, input_length, (u8 *) output, output_capacity, &written);
    if (status != MAL_PKEY_OK) { crypto_throw_rsa_status(vm, status); goto done; }
    bool decrypted = operation == MAL_PKEY_PRIVATE_DECRYPT || operation == MAL_PKEY_PUBLIC_DECRYPT;
    roots[RESULT] = decrypted ? mal_node_buffer_from_owned_secret_bytes(vm, output, written)
                              : mal_node_buffer_from_owned_bytes(vm, output, written);
    output = nullptr;
done:
    if (output != nullptr) crypto_scrub_free(output, output_capacity);
    if (input != nullptr) crypto_scrub_free(input, input_length);
    if (label != nullptr) crypto_scrub_free(label, label_length);
    mal_pkey_free(key);
    mal_gc_unroot(&root);
    return roots[RESULT];
}

static MalValue mal_node_crypto_public_encrypt(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    return crypto_rsa_crypt(vm, args, argc, MAL_PKEY_PUBLIC_ENCRYPT, MAL_PKEY_PADDING_OAEP);
}

static MalValue mal_node_crypto_private_decrypt(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    return crypto_rsa_crypt(vm, args, argc, MAL_PKEY_PRIVATE_DECRYPT, MAL_PKEY_PADDING_OAEP);
}

static MalValue mal_node_crypto_private_encrypt(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    return crypto_rsa_crypt(vm, args, argc, MAL_PKEY_PRIVATE_ENCRYPT, MAL_PKEY_PADDING_PKCS1);
}

static MalValue mal_node_crypto_public_decrypt(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    return crypto_rsa_crypt(vm, args, argc, MAL_PKEY_PUBLIC_DECRYPT, MAL_PKEY_PADDING_PKCS1);
}


static MalValue crypto_x509_own(MalValue value, MalValue symbol) {
    if (!crypto_x509_ready || !mal_value_is_object(value)) return mal_value_new_undefined();
    MalPropertyLookup lookup = mal_object_get_own(mal_value_to_object(value),
        (MalKey) {.kind = MAL_KEY_SYMBOL, .value = symbol});
    return lookup.present ? lookup.desc.value : mal_value_new_undefined();
}

static bool crypto_x509_der(MalValue value, const byte **der, usize *length) {
    MalValue stored = crypto_x509_own(value, crypto_x509_symbol);
    if (!mal_value_is_array_buffer_object(stored)) return false;
    MalArrayBufferObject *buffer = mal_value_to_array_buffer_object(stored);
    *der = buffer->data;
    *length = buffer->byte_length;
    return true;
}

static bool crypto_x509_this(MalVm *vm, MalValue receiver, const byte **der, usize *length) {
    if (crypto_x509_der(receiver, der, length)) return true;
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "Value of \"this\" must be of type X509Certificate", "ERR_INVALID_THIS");
    return false;
}

static MalValue crypto_x509_string(MalVm *vm, const byte *text, usize length) {
    return mal_value_from_string(mal_string_from_utf8(&vm->heap, text, length));
}

// Rust writes T records as decimal Unix seconds; values are not NUL-terminated.
static double crypto_x509_seconds(const byte *value, usize length) {
    char text[32];
    if (length >= sizeof text) return NAN;
    memcpy(text, value, length);
    text[length] = '\0';
    return strtod(text, nullptr);
}

/* Builds the hidden field object once; getters read it, as Node's cache does. */
static MalValue crypto_x509_info_object(MalVm *vm, const byte *der, usize length) {
    intptr_t needed = mal_x509_info(der, length, nullptr, 0);
    byte *records = needed > 0 ? malloc((usize) needed) : nullptr;
    if (records == nullptr || mal_x509_info(der, length, records, (usize) needed) != needed) {
        free(records);
        return mal_value_new_undefined();
    }
    MalValue roots[] = {mal_value_from_object(mal_object_new(&vm->heap, nullptr)), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalX509Record record;
    for (usize at = 0; mal_x509_record_next(records, (usize) needed, &at, &record);) {
        byte kind = record.kind;
        const char *key = record.key;
        const byte *value = record.value;
        usize value_length = record.value_length;
        if (kind == 'K') {
            if (mal_value_is_array_object(roots[1])) {
                roots[2] = crypto_x509_string(vm, value, value_length);
                MalArrayObject *array = mal_value_to_array_object(roots[1]);
                (void) mal_array_object_set(array, mal_key_index(mal_array_object_length(array)), roots[2]);
            }
            continue;
        }
        if (kind == 'F' && strcmp(key, "keyUsage") == 0) {
            roots[1] = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
            roots[2] = roots[1];
        } else if (kind == 'T') {
            roots[2] = mal_value_from_f64(crypto_x509_seconds(value, value_length) * 1000.0);
        } else if (kind == 'B') {
            roots[2] = mal_value_new_boolean(value_length == 1 && value[0] == '1');
        } else {
            roots[2] = crypto_x509_string(vm, value, value_length);
        }
        mal_object_set(mal_value_to_object(roots[0]), mal_intrinsic_string_key(vm, (const byte *) key), roots[2]);
    }
    free(records);
    mal_gc_unroot(&root);
    return roots[0];
}

static MalValue mal_node_crypto_x509_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) callee;
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Class constructor X509Certificate cannot be invoked without 'new'");
        return mal_value_new_undefined();
    }
    MalValue input = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_string(input) && (!crypto_is_byte_source(input) || mal_value_is_array_buffer_object(input))) {
        crypto_throw_arg_type(vm, "buffer", "of type string or an instance of Buffer, TypedArray, or DataView", input);
        return mal_value_new_undefined();
    }
    byte *bytes;
    usize length;
    if (!crypto_input_bytes(vm, input, mal_value_new_undefined(), "buffer", &bytes, &length)) return mal_value_new_undefined();
    intptr_t der_length = mal_x509_from_input(bytes, length, nullptr, 0);
    byte *der = der_length > 0 ? malloc((usize) der_length) : nullptr;
    if (der != nullptr) (void) mal_x509_from_input(bytes, length, der, (usize) der_length);
    free(bytes);
    if (der == nullptr) {
        if (der_length == -1) {
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                "error:0480006C:PEM routines::no start line", "ERR_OSSL_PEM_NO_START_LINE");
        } else if (der_length == -2) {
            mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                "error:0680007B:asn1 encoding routines::header too long", "ERR_OSSL_ASN1_HEADER_TOO_LONG");
        } else {
            mal_vm_throw_allocation_error(vm);
        }
        return mal_value_new_undefined();
    }
    MalValue prototype = mal_vm_function_prototype(vm, new_target);
    MalValue roots[] = {mal_value_from_object(mal_object_new(&vm->heap, mal_value_to_object(
        mal_value_is_object(prototype) ? prototype : vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]))),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = crypto_x509_info_object(vm, der, (usize) der_length);
    if (mal_value_is_undefined(roots[1])) {
        free(der);
        mal_gc_unroot(&root);
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "error:0680007B:asn1 encoding routines::header too long", "ERR_OSSL_ASN1_HEADER_TOO_LONG");
        return mal_value_new_undefined();
    }
    byte *raw = malloc((usize) der_length);
    if (raw != nullptr) {
        memcpy(raw, der, (usize) der_length);
        roots[2] = mal_node_buffer_from_owned_bytes(vm, raw, (usize) der_length);
        mal_object_set(mal_value_to_object(roots[1]), mal_intrinsic_string_key(vm, (const byte *) "raw"), roots[2]);
    }
    roots[2] = mal_value_from_array_buffer_object(mal_array_buffer_object_adopt(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]), der, (u32) der_length, true));
    mal_object_set(mal_value_to_object(roots[0]), (MalKey) {.kind = MAL_KEY_SYMBOL, .value = crypto_x509_symbol}, roots[2]);
    mal_object_set(mal_value_to_object(roots[0]), (MalKey) {.kind = MAL_KEY_SYMBOL, .value = crypto_x509_info_symbol},
        roots[1]);
    MalValue result = roots[0];
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : result;
}

static MalValue mal_node_crypto_x509_field(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args, (void) argc, (void) new_target;
    const byte *der;
    usize length;
    if (!crypto_x509_this(vm, receiver, &der, &length)) return mal_value_new_undefined();
    MalValue name = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalValue info = crypto_x509_own(receiver, crypto_x509_info_symbol);
    MalValue value = mal_value_new_undefined();
    if (!mal_value_is_object(info) || !mal_value_is_string(name)) return value;
    MalPropertyLookup lookup = mal_object_get_own(mal_value_to_object(info), mal_key_from_value(name));
    if (lookup.present) value = lookup.desc.value;
    MalString *text = mal_value_to_string(name);
    if (mal_string_equals_ascii(text, "validFromDate") || mal_string_equals_ascii(text, "validToDate")) {
        if (!mal_ops_is_number(value)) return mal_value_new_undefined();
        return mal_value_from_object((MalObject *) mal_date_object_new(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_DATE_PROTOTYPE]), mal_ops_number_as_f64(value)));
    }
    if (mal_string_equals_ascii(text, "ca") && mal_value_is_undefined(value)) return mal_value_new_boolean(false);
    return value;
}

static MalValue mal_node_crypto_x509_public_key(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args, (void) argc, (void) new_target, (void) callee;
    const byte *der;
    usize length;
    if (!crypto_x509_this(vm, receiver, &der, &length)) return mal_value_new_undefined();
    usize offset = 0, spki_length = 0;
    MalPkey *key = nullptr;
    if (!mal_x509_part(der, length, MAL_X509_PART_SPKI, &offset, &spki_length)
        || mal_pkey_import(der + offset, spki_length, MAL_PKEY_FORMAT_DER, MAL_PKEY_TYPE_SPKI, false, nullptr, 0, &key)
            != MAL_PKEY_OK) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "error:03000072:digital envelope routines::decode error", "ERR_OSSL_EVP_DECODE_ERROR");
        return mal_value_new_undefined();
    }
    return crypto_new_pkey_object(vm, key);
}

static MalValue mal_node_crypto_x509_to_string(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args, (void) argc, (void) new_target, (void) callee;
    const byte *der;
    usize length;
    if (!crypto_x509_this(vm, receiver, &der, &length)) return mal_value_new_undefined();
    intptr_t needed = mal_x509_pem(der, length, nullptr, 0);
    byte *pem = needed > 0 ? malloc((usize) needed) : nullptr;
    if (pem == nullptr) { mal_vm_throw_allocation_error(vm); return mal_value_new_undefined(); }
    (void) mal_x509_pem(der, length, pem, (usize) needed);
    MalValue result = crypto_x509_string(vm, pem, (usize) needed);
    free(pem);
    return result;
}

static MalValue crypto_x509_san_match(MalVm *vm, MalValue receiver, MalValue wanted, const char *prefix, bool host) {
    MalValue info = crypto_x509_own(receiver, crypto_x509_info_symbol);
    if (!mal_value_is_string(wanted)) {
        crypto_throw_arg_type(vm, host ? "name" : prefix[0] == 'e' ? "email" : "ip", "of type string", wanted);
        return mal_value_new_undefined();
    }
    usize wanted_length = 0;
    byte *want = mal_string_to_utf8(mal_value_to_string(wanted), &wanted_length);
    MalValue result = mal_value_new_undefined();
    MalPropertyLookup san = mal_value_is_object(info)
        ? mal_object_get_own(mal_value_to_object(info), mal_intrinsic_string_key(vm, (const byte *) "subjectAltName"))
        : (MalPropertyLookup) {0};
    usize text_length = 0;
    byte *text = san.present && mal_value_is_string(san.desc.value)
        ? mal_string_to_utf8(mal_value_to_string(san.desc.value), &text_length) : nullptr;
    usize prefix_length = strlen(prefix);
    for (usize at = 0; text != nullptr && want != nullptr && at < text_length;) {
        usize end = at;
        while (end < text_length && !(text[end] == ',' && end + 1 < text_length && text[end + 1] == ' ')) end++;
        if (end - at > prefix_length && memcmp(text + at, prefix, prefix_length) == 0) {
            const byte *name = text + at + prefix_length;
            usize name_length = end - at - prefix_length;
            bool matched = name_length == wanted_length && strncasecmp((const char *) name, (const char *) want, name_length) == 0;
            // RFC 6125: a leftmost `*` label matches exactly one label of the host.
            if (!matched && host && name_length > 2 && name[0] == '*' && name[1] == '.') {
                const byte *dot = memchr(want, '.', wanted_length);
                usize suffix = dot == nullptr ? 0 : wanted_length - (usize) (dot - want);
                matched = dot != nullptr && dot != want && suffix == name_length - 1
                    && strncasecmp((const char *) dot, (const char *) name + 1, suffix) == 0;
            }
            if (matched) {
                result = crypto_x509_string(vm, name, name_length);
                break;
            }
        }
        at = end + 2;
    }
    free(text);
    free(want);
    return result;
}

static MalValue mal_node_crypto_x509_check_host(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target, (void) callee;
    const byte *der;
    usize length;
    if (!crypto_x509_this(vm, receiver, &der, &length)) return mal_value_new_undefined();
    return crypto_x509_san_match(vm, receiver, argc > 0 ? args[0] : mal_value_new_undefined(), "DNS:", true);
}

static MalValue mal_node_crypto_x509_check_email(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target, (void) callee;
    const byte *der;
    usize length;
    if (!crypto_x509_this(vm, receiver, &der, &length)) return mal_value_new_undefined();
    return crypto_x509_san_match(vm, receiver, argc > 0 ? args[0] : mal_value_new_undefined(), "email:", false);
}

static MalValue mal_node_crypto_x509_check_ip(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target, (void) callee;
    const byte *der;
    usize length;
    if (!crypto_x509_this(vm, receiver, &der, &length)) return mal_value_new_undefined();
    return crypto_x509_san_match(vm, receiver, argc > 0 ? args[0] : mal_value_new_undefined(), "IP Address:", false);
}

// OpenSSL's X509_check_issued compares names and requires a CA issuer; key identifiers are not compared.
static MalValue mal_node_crypto_x509_check_issued(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target, (void) callee;
    const byte *der, *other_der;
    usize length, other_length;
    if (!crypto_x509_this(vm, receiver, &der, &length)) return mal_value_new_undefined();
    MalValue other = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!crypto_x509_der(other, &other_der, &other_length)) {
        crypto_throw_arg_type(vm, "otherCert", "an instance of X509Certificate", other);
        return mal_value_new_undefined();
    }
    usize issuer_offset, issuer_length, subject_offset, subject_length;
    if (!mal_x509_part(der, length, MAL_X509_PART_ISSUER, &issuer_offset, &issuer_length)
        || !mal_x509_part(other_der, other_length, MAL_X509_PART_SUBJECT, &subject_offset, &subject_length)) {
        return mal_value_new_boolean(false);
    }
    MalValue info = crypto_x509_own(other, crypto_x509_info_symbol);
    MalPropertyLookup ca = mal_value_is_object(info)
        ? mal_object_get_own(mal_value_to_object(info), mal_intrinsic_string_key(vm, (const byte *) "ca"))
        : (MalPropertyLookup) {0};
    return mal_value_new_boolean(issuer_length == subject_length
        && memcmp(der + issuer_offset, other_der + subject_offset, issuer_length) == 0
        && ca.present && mal_value_is_truthy(ca.desc.value));
}

static bool crypto_x509_key_argument(MalVm *vm, MalValue value, bool private_key, const char *name) {
    const byte *key_der;
    usize key_length;
    if (crypto_pkey_der(value, &key_der, &key_length) && crypto_is_private_pkey(value) == private_key) return true;
    crypto_throw_arg_type(vm, name, "an instance of KeyObject", value);
    return false;
}

static MalValue mal_node_crypto_x509_check_private_key(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target, (void) callee;
    const byte *der;
    usize length;
    if (!crypto_x509_this(vm, receiver, &der, &length)) return mal_value_new_undefined();
    MalValue value = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!crypto_x509_key_argument(vm, value, true, "pkey")) return mal_value_new_undefined();
    MalPkey *private_key = crypto_pkey_from_object(value);
    MalPkey *public_key = nullptr, *certified = nullptr;
    usize offset = 0, spki_length = 0;
    bool matches = private_key != nullptr && mal_pkey_public(private_key, &public_key) == MAL_PKEY_OK
        && mal_x509_part(der, length, MAL_X509_PART_SPKI, &offset, &spki_length)
        && mal_pkey_import(der + offset, spki_length, MAL_PKEY_FORMAT_DER, MAL_PKEY_TYPE_SPKI, false, nullptr, 0, &certified)
            == MAL_PKEY_OK
        && mal_pkey_equals(public_key, certified);
    mal_pkey_free(private_key);
    mal_pkey_free(public_key);
    mal_pkey_free(certified);
    return mal_value_new_boolean(matches);
}

static MalValue mal_node_crypto_x509_verify(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target, (void) callee;
    const byte *der;
    usize length;
    if (!crypto_x509_this(vm, receiver, &der, &length)) return mal_value_new_undefined();
    MalValue value = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!crypto_x509_key_argument(vm, value, false, "pkey")) return mal_value_new_undefined();
    MalValue info = crypto_x509_own(receiver, crypto_x509_info_symbol);
    MalPropertyLookup algorithm = mal_value_is_object(info)
        ? mal_object_get_own(mal_value_to_object(info), mal_intrinsic_string_key(vm, (const byte *) "signatureAlgorithm"))
        : (MalPropertyLookup) {0};
    if (!algorithm.present || !mal_value_is_string(algorithm.desc.value)) return mal_value_new_boolean(false);
    MalString *name = mal_value_to_string(algorithm.desc.value);
    u32 hash = MAL_PKEY_HASH_NONE;
    if (mal_string_equals_ascii(name, "sha256WithRSAEncryption") || mal_string_equals_ascii(name, "ecdsa-with-SHA256")) {
        hash = MAL_PKEY_HASH_SHA256;
    } else if (mal_string_equals_ascii(name, "sha384WithRSAEncryption") || mal_string_equals_ascii(name, "ecdsa-with-SHA384")) {
        hash = MAL_PKEY_HASH_SHA384;
    } else if (mal_string_equals_ascii(name, "sha512WithRSAEncryption") || mal_string_equals_ascii(name, "ecdsa-with-SHA512")) {
        hash = MAL_PKEY_HASH_SHA512;
    } else if (!mal_string_equals_ascii(name, "ED25519")) {
        return mal_value_new_boolean(false);
    }
    usize tbs_offset, tbs_length, signature_offset, signature_length;
    MalPkey *key = crypto_pkey_from_object(value);
    bool valid = key != nullptr
        && mal_x509_part(der, length, MAL_X509_PART_TBS, &tbs_offset, &tbs_length)
        && mal_x509_part(der, length, MAL_X509_PART_SIGNATURE, &signature_offset, &signature_length)
        && mal_pkey_verify(key, hash, MAL_PKEY_PADDING_PKCS1, 0, false, der + tbs_offset, tbs_length,
            der + signature_offset, signature_length) == MAL_PKEY_OK;
    mal_pkey_free(key);
    return mal_value_new_boolean(valid);
}

// Node keeps a repeated name attribute (several OU, say) as an array of its values.
static void crypto_x509_name_add(MalVm *vm, MalValue name, const char *key, MalValue value) {
    MalKey property = mal_intrinsic_string_key(vm, (const byte *) key);
    MalPropertyLookup existing = mal_object_get_own(mal_value_to_object(name), property);
    if (!existing.present) {
        mal_object_set(mal_value_to_object(name), property, value);
        return;
    }
    MalValue roots[] = {value, existing.desc.value, property.value};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_value_is_array_object(roots[1])) {
        MalArrayObject *array = mal_intrinsic_new_array(vm, 0);
        (void) mal_array_object_set(array, mal_key_index(0), roots[1]);
        roots[1] = mal_value_from_array_object(array);
        property.value = roots[2];
        mal_object_set(mal_value_to_object(name), property, roots[1]);
    }
    MalArrayObject *array = mal_value_to_array_object(roots[1]);
    (void) mal_array_object_set(array, mal_key_index(mal_array_object_length(array)), roots[0]);
    mal_gc_unroot(&root);
}

static MalValue mal_node_crypto_x509_to_legacy_object(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args, (void) argc, (void) new_target, (void) callee;
    const byte *der;
    usize length;
    if (!crypto_x509_this(vm, receiver, &der, &length)) return mal_value_new_undefined();
    intptr_t needed = mal_x509_legacy(der, length, nullptr, 0);
    byte *records = needed > 0 ? malloc((usize) needed) : nullptr;
    if (records == nullptr || mal_x509_legacy(der, length, records, (usize) needed) != needed) {
        free(records);
        return mal_value_new_undefined();
    }
    MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm)),
        mal_value_from_object(mal_object_new(&vm->heap, nullptr)),
        mal_value_from_object(mal_object_new(&vm->heap, nullptr)), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *object = mal_value_to_object(roots[0]);
    mal_object_set(object, mal_intrinsic_string_key(vm, (const byte *) "subject"), roots[1]);
    mal_object_set(object, mal_intrinsic_string_key(vm, (const byte *) "issuer"), roots[2]);
    MalValue info = crypto_x509_own(receiver, crypto_x509_info_symbol);
    bool ca_written = false;
    MalX509Record record;
    for (usize at = 0; mal_x509_record_next(records, (usize) needed, &at, &record);) {
        byte kind = record.kind;
        const char *key = record.key;
        if (kind == 'F' && !ca_written && strcmp(key, "subjectaltname") != 0) {
            ca_written = true;
            MalPropertyLookup ca = mal_object_get_own(mal_value_to_object(info), mal_intrinsic_string_key(vm, (const byte *) "ca"));
            mal_object_set(object, mal_intrinsic_string_key(vm, (const byte *) "ca"),
                mal_value_new_boolean(ca.present && mal_value_is_truthy(ca.desc.value)));
        }
        if (kind == 'F' && strcmp(key, "serialNumber") == 0) {
            MalPropertyLookup usage = mal_object_get_own(mal_value_to_object(info),
                mal_intrinsic_string_key(vm, (const byte *) "keyUsage"));
            if (usage.present) mal_object_set(object, mal_intrinsic_string_key(vm, (const byte *) "ext_key_usage"), usage.desc.value);
        }
        roots[3] = crypto_x509_string(vm, record.value, record.value_length);
        if (kind == 'S' || kind == 'I') {
            crypto_x509_name_add(vm, kind == 'S' ? roots[1] : roots[2], key, roots[3]);
        } else {
            mal_object_set(object, mal_intrinsic_string_key(vm, (const byte *) key), roots[3]);
        }
    }
    free(records);
    MalPropertyLookup raw = mal_object_get_own(mal_value_to_object(info), mal_intrinsic_string_key(vm, (const byte *) "raw"));
    if (raw.present) mal_object_set(object, mal_intrinsic_string_key(vm, (const byte *) "raw"), raw.desc.value);
    mal_gc_unroot(&root);
    return roots[0];
}

static void crypto_install_x509(MalVm *vm, MalObject *module) {
    crypto_x509_symbol = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
    crypto_x509_info_symbol = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
    crypto_x509_ready = true;
    MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "X509Certificate"), 1, mal_node_crypto_x509_constructor);
    mal_native_function_object_set_constructor(constructor);
    roots[1] = mal_value_from_native_function_object(constructor);
    MalObject *prototype = mal_value_to_object(roots[0]);
    mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) "prototype", roots[0], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, (const byte *) "constructor", roots[1],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    // Node 26's X509Certificate.prototype order.
    static const char *const fields[] = {
        "subject", "subjectAltName", "issuer", "issuerCertificate", "infoAccess", "validFrom", "validTo",
        "validFromDate", "validToDate", "fingerprint", "fingerprint256", "fingerprint512", "keyUsage",
        "serialNumber", "signatureAlgorithm", "signatureAlgorithmOid", "raw", "publicKey",
    };
    for (usize i = 0; i < countof(fields); i++) {
        char getter_name[64];
        snprintf(getter_name, sizeof getter_name, "get %s", fields[i]);
        roots[2] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) fields[i]));
        MalNativeFunctionCallback callback = strcmp(fields[i], "publicKey") == 0
            ? mal_node_crypto_x509_public_key : mal_node_crypto_x509_field;
        MalValue getter = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) getter_name), 0, callback, &roots[2], 1));
        MalPropertyDesc desc = mal_intrinsic_accessor_desc(getter, mal_value_new_undefined(), MAL_PROPERTY_CONFIGURABLE);
        mal_object_define_own(prototype, mal_intrinsic_string_key(vm, (const byte *) fields[i]), &desc);
    }
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "toString", 0, mal_node_crypto_x509_to_string);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "toJSON", 0, mal_node_crypto_x509_to_string);
    roots[2] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "ca"));
    MalValue ca_getter = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "get ca"), 0, mal_node_crypto_x509_field, &roots[2], 1));
    MalPropertyDesc ca_desc = mal_intrinsic_accessor_desc(ca_getter, mal_value_new_undefined(), MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(prototype, mal_intrinsic_string_key(vm, (const byte *) "ca"), &ca_desc);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "checkHost", 2, mal_node_crypto_x509_check_host);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "checkEmail", 2, mal_node_crypto_x509_check_email);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "checkIP", 2, mal_node_crypto_x509_check_ip);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "checkIssued", 1, mal_node_crypto_x509_check_issued);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "checkPrivateKey", 1,
        mal_node_crypto_x509_check_private_key);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "verify", 1, mal_node_crypto_x509_verify);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "toLegacyObject", 0,
        mal_node_crypto_x509_to_legacy_object);
    mal_intrinsic_define_data(vm, module, (const byte *) "X509Certificate", roots[1],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_gc_unroot(&root);
}

// lib/internal/crypto/keygen.js generateKeyJob for the secret types: hmac takes 8..2^31-1 bits
// (truncated to whole bytes), aes exactly 128, 192 or 256.
static MalValue crypto_generate_secret_key(MalVm *vm, MalValue type, MalValue options) {
    if (!mal_value_is_string(type)) {
        crypto_throw_arg_type(vm, "type", "of type string", type);
        return mal_value_new_undefined();
    }
    MalString *name = mal_value_to_string(type);
    bool hmac = mal_string_equals_ascii(name, "hmac");
    if (!hmac && !mal_string_equals_ascii(name, "aes")) {
        usize text_length = 0;
        byte *text = mal_string_to_utf8(name, &text_length);
        char message[CRYPTO_MESSAGE_CAPACITY];
        snprintf(message, sizeof message, "The argument 'type' must be a supported key type. Received '%.*s'",
            text == nullptr ? 0 : (int) text_length, text == nullptr ? "" : (const char *) text);
        free(text);
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_VALUE");
        return mal_value_new_undefined();
    }
    if (!mal_value_is_object(options) || mal_value_is_callable(options) || mal_value_is_array_object(options)) {
        crypto_throw_arg_type(vm, "options", "of type object", options);
        return mal_value_new_undefined();
    }
    MalValue length = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &length, 1);
    bool ok = mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, (const byte *) "length"), &length);
    mal_gc_unroot(&root);
    if (!ok) return mal_value_new_undefined();
    f64 bits = mal_ops_is_number(length) ? mal_ops_number_as_f64(length) : NAN;
    if (hmac) {
        if (!mal_ops_is_number(length)) {
            crypto_throw_property_type(vm, "options.length", "of type number", length);
            return mal_value_new_undefined();
        }
        if (bits != floor(bits) || !isfinite(bits)) {
            crypto_throw_out_of_range(vm, "options.length", "an integer", length);
            return mal_value_new_undefined();
        }
        if (bits < 8 || bits > 2147483647.0) {
            crypto_throw_out_of_range(vm, "options.length", ">= 8 && <= 2147483647", length);
            return mal_value_new_undefined();
        }
    } else if (!(mal_ops_is_number(length) && (bits == 128 || bits == 192 || bits == 256))) {
        char received[CRYPTO_MESSAGE_CAPACITY / 2];
        if (mal_value_is_string(length)) {
            usize text_length = 0;
            byte *text = mal_string_to_utf8(mal_value_to_string(length), &text_length);
            snprintf(received, sizeof received, "'%.*s'", text == nullptr ? 0 : (int) text_length,
                text == nullptr ? "" : (const char *) text);
            free(text);
        } else {
            crypto_received_number(vm, length, received, sizeof received);
        }
        char message[CRYPTO_MESSAGE_CAPACITY];
        snprintf(message, sizeof message, "The property 'options.length' must be one of: 128, 192, 256. Received %s",
            received);
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_VALUE");
        return mal_value_new_undefined();
    }
    usize size = (usize) (bits / 8);
    byte *bytes = malloc(size > 0 ? size : 1);
    if (bytes == nullptr) { mal_vm_throw_allocation_error(vm); return mal_value_new_undefined(); }
    if (size > 0 && mal_host_entropy(bytes, size) != 0) {
        free(bytes);
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, CRYPTO_ENTROPY_UNAVAILABLE);
        return mal_value_new_undefined();
    }
    return crypto_new_secret_key(vm, bytes, size);
}

static MalValue mal_node_crypto_generate_key_sync(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    return crypto_generate_secret_key(vm, argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined());
}

static MalValue mal_node_crypto_generate_key(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    MalValue options = argc > 1 ? args[1] : mal_value_new_undefined();
    MalValue callback = argc > 2 ? args[2] : mal_value_new_undefined();
    if (mal_value_is_callable(options)) {
        callback = options;
        options = mal_value_new_undefined();
    }
    if (!mal_value_is_callable(callback)) {
        crypto_throw_arg_type(vm, "callback", "of type function", callback);
        return mal_value_new_undefined();
    }
    if (!crypto_require_host(vm)) return mal_value_new_undefined();
    MalValue roots[] = {callback, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = crypto_generate_secret_key(vm, argc > 0 ? args[0] : mal_value_new_undefined(), options);
    if (vm->completion.kind == MAL_COMPLETION_THROW) { mal_gc_unroot(&root); return mal_value_new_undefined(); }
    CryptoImmediateResult *result = calloc(1, sizeof(CryptoImmediateResult));
    // RANDOM_FILL delivers `value` as the callback's second argument.
    MalNodeCryptoAsync *state = crypto_async_new(vm, CRYPTO_ASYNC_RANDOM_FILL, roots[0]);
    if (result == nullptr || state == nullptr) {
        free(result);
        free(state);
        mal_gc_unroot(&root);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    state->value = roots[1];
    if (!crypto_complete_immediately(vm, state, result)) {
        crypto_immediate_destroy(result);
        free(state);
        crypto_throw(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Crypto operation failed");
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

/* Node's deprecated Hash/Hmac constructors build what createHash/createHmac build. */
static MalValue crypto_adopt_new_target(MalVm *vm, MalValue result, MalValue new_target) {
    if (vm->completion.kind == MAL_COMPLETION_THROW || !mal_value_is_object(result)) return result;
    if (mal_value_is_object(new_target)) {
        MalValue prototype = mal_vm_function_prototype(vm, new_target);
        if (mal_value_is_object(prototype)) {
            mal_object_set_prototype(mal_value_to_object(result), mal_value_to_object(prototype));
        }
    }
    return result;
}

static MalValue mal_node_crypto_hash_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    return crypto_adopt_new_target(vm,
        mal_node_crypto_create_hash(vm, receiver, args, argc, mal_value_new_undefined(), callee), new_target);
}

static MalValue mal_node_crypto_hmac_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    return crypto_adopt_new_target(vm,
        mal_node_crypto_create_hmac(vm, receiver, args, argc, mal_value_new_undefined(), callee), new_target);
}

static MalValue crypto_digest_class(
    MalVm *vm, MalObject *module, const char *name, i32 length, MalNativeFunctionCallback callback,
    const MalValue *slots) {
    MalValue values[] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    // Node exports deprecation wrappers, so prototype.constructor is a second, internal function.
    for (usize i = 0; i < countof(values); i++) {
        MalNativeFunctionObject *constructor = mal_native_function_object_new_with_slots_arity(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) name), length, callback, slots, 3);
        mal_native_function_object_set_constructor(constructor);
        values[i] = mal_value_from_native_function_object(constructor);
        mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) "prototype", slots[1], MAL_PROPERTY_NONE);
    }
    mal_intrinsic_define_data(vm, mal_value_to_object(slots[1]), (const byte *) "constructor", values[1],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_data(vm, module, (const byte *) name, values[0],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_gc_unroot(&root);
    return values[0];
}

/*
 * lib/internal/streams/lazy_transform.js: Hash, Hmac, Cipheriv and Decipheriv are Transforms
 * whose stream state appears on first stream use, so update()/digest() never pay for it. The
 * native stream methods read their state as own properties, so the stream entry points on these
 * prototypes create it before delegating to Transform.prototype.
 */
static const char *const CRYPTO_LAZY_STREAM_METHODS[] = {
    "write", "end", "pipe", "unpipe", "on", "addListener", "once", "prependListener",
    "prependOnceListener", "removeListener", "off", "removeAllListeners", "setEncoding", "read",
    "resume", "pause", "isPaused", "unshift", "cork", "uncork", "destroy", "setDefaultEncoding", "push",
};

/* LazyTransform's state getter body: Transform.call(this, this._options), after which
 * strings reach update() with their encoding instead of being decoded to Buffers first. */
static bool crypto_lazy_stream_build(MalVm *vm, MalValue receiver) {
    MalObject *object = mal_value_to_object(receiver);
    MalValue roots[] = {receiver, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_vm_get_property(vm, roots[0], mal_intrinsic_static_string_key(vm, (const byte *) "_options"), &roots[1])) {
        mal_gc_unroot(&root);
        return false;
    }
    MalCompletion initialized = mal_vm_call_value(
        vm, vm->intrinsics[MAL_INTRINSIC_NODE_TRANSFORM_CONSTRUCTOR], roots[0], &roots[1], 1);
    bool ok = initialized.kind != MAL_COMPLETION_THROW;
    if (ok) {
        MalPropertyLookup state = mal_object_get_own(object, mal_intrinsic_string_key(vm, (const byte *) "_writableState"));
        if (state.present) mal_node_stream_state_set(vm, state.desc.value, "decodeStrings", mal_value_new_boolean(false));
    }
    mal_gc_unroot(&root);
    return ok;
}

static bool crypto_lazy_stream_init(MalVm *vm, MalValue receiver) {
    if (!mal_value_is_object(receiver)) return true;
    if (mal_object_get_own(mal_value_to_object(receiver),
            mal_intrinsic_string_key(vm, (const byte *) "_readableState")).present) {
        return true;
    }
    return crypto_lazy_stream_build(vm, receiver);
}

static MalValue mal_node_crypto_lazy_stream_method(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target;
    MalValue name = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalValue roots[] = {receiver, name, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    if (crypto_lazy_stream_init(vm, roots[0])
        && mal_vm_get_property(vm, vm->intrinsics[MAL_INTRINSIC_NODE_TRANSFORM_PROTOTYPE], mal_key_from_value(roots[1]),
            &roots[2])) {
        MalCompletion called = mal_vm_call_value(vm, roots[2], roots[0], args, argc);
        if (called.kind != MAL_COMPLETION_THROW) result = called.value;
    }
    mal_gc_unroot(&root);
    return result;
}

static MalValue mal_node_crypto_lazy_stream_get(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target;
    MalValue getter = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    if (!crypto_lazy_stream_init(vm, receiver)) return mal_value_new_undefined();
    return mal_vm_call_value(vm, getter, receiver, nullptr, 0).value;
}

static MalValue mal_node_crypto_lazy_stream_set(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target;
    MalValue roots[] = {receiver, mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0),
        argc > 0 ? args[0] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (crypto_lazy_stream_init(vm, roots[0])) (void) mal_vm_call_value(vm, roots[1], roots[0], &roots[2], 1);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

/* LazyTransform's `_readableState` and `_writableState`: reading either builds the Transform
 * state, whose own data properties then shadow these accessors. A state deleted later is
 * missing again, so reading it rebuilds both, as Node does, even while the other is still
 * own. Assigning one first defines it as own data. Slot 0 holds the name. */
static MalValue mal_node_crypto_lazy_state_get(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target;
    if (!mal_value_is_object(receiver)) return mal_value_new_undefined();
    MalValue name = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalValue roots[] = {receiver, name, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (crypto_lazy_stream_build(vm, roots[0])) (void) mal_vm_get_property(vm, roots[0], mal_key_from_value(roots[1]), &roots[2]);
    mal_gc_unroot(&root);
    return roots[2];
}

static MalValue mal_node_crypto_lazy_state_set(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target;
    if (!mal_value_is_object(receiver)) return mal_value_new_undefined();
    MalValue name = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalPropertyDesc desc = mal_intrinsic_data_desc(argc > 0 ? args[0] : mal_value_new_undefined(),
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(mal_value_to_object(receiver), mal_key_from_value(name), &desc);
    return mal_value_new_undefined();
}

static MalValue crypto_lazy_function(
    MalVm *vm, MalValue name, i32 length, MalNativeFunctionCallback callback, MalValue slot) {
    return mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_value_to_string(name), length, callback, &slot, 1));
}

/* Every stream accessor the Transform prototype chain defines reads the stream state, so each
 * gets a wrapper on `object` that builds the state first, keeping the base's attributes. */
static void crypto_lazy_wrap_accessors(MalVm *vm, MalObject *object) {
    MalValue roots[] = {mal_value_from_object(object), vm->intrinsics[MAL_INTRINSIC_NODE_TRANSFORM_PROTOTYPE],
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *stop = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    while (mal_value_is_object(roots[1]) && mal_value_to_object(roots[1]) != stop
           && vm->completion.kind != MAL_COMPLETION_THROW) {
        if (!mal_vm_own_property_keys(vm, roots[1], &roots[2])) break;
        MalArrayObject *keys = mal_value_to_array_object(roots[2]);
        for (u32 i = 0; i < mal_array_object_length(keys); i++) {
            roots[3] = mal_value_new_undefined();
            mal_array_object_dense_get(keys, i, &roots[3]);
            MalKey key = mal_key_from_value(roots[3]);
            if (!mal_value_is_string(roots[3]) || mal_object_get_own(object, key).present) continue;
            MalPropertyLookup base = mal_object_get_own(mal_value_to_object(roots[1]), key);
            if (!base.present || !(base.desc.flags & MAL_PROPERTY_ACCESSOR)) continue;
            roots[4] = base.desc.getter;
            roots[5] = base.desc.setter;
            if (mal_value_is_callable(roots[4]))
                roots[4] = crypto_lazy_function(vm, roots[3], 0, mal_node_crypto_lazy_stream_get, roots[4]);
            if (mal_value_is_callable(roots[5]))
                roots[5] = crypto_lazy_function(vm, roots[3], 1, mal_node_crypto_lazy_stream_set, roots[5]);
            MalPropertyDesc desc = mal_intrinsic_accessor_desc(roots[4], roots[5],
                base.desc.flags & (MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE));
            mal_object_define_own(object, mal_key_from_value(roots[3]), &desc);
        }
        roots[1] = mal_value_from_object(mal_object_get_prototype(mal_value_to_object(roots[1])));
    }
    static const char *const states[] = {"_readableState", "_writableState"};
    for (usize i = 0; i < countof(states); i++) {
        roots[3] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) states[i]));
        roots[4] = crypto_lazy_function(vm, roots[3], 0, mal_node_crypto_lazy_state_get, roots[3]);
        roots[5] = crypto_lazy_function(vm, roots[3], 1, mal_node_crypto_lazy_state_set, roots[3]);
        MalPropertyDesc desc = mal_intrinsic_accessor_desc(roots[4], roots[5],
            MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
        mal_object_define_own(object, mal_key_from_value(roots[3]), &desc);
    }
    mal_gc_unroot(&root);
}

static void crypto_lazy_call_back(MalVm *vm, MalValue callback, MalValue error) {
    if (!mal_value_is_callable(callback)) return;
    (void) mal_vm_call_value(vm, callback, mal_value_new_undefined(), &error, mal_value_is_undefined(error) ? 0 : 1);
}

static MalValue crypto_lazy_take_error(MalVm *vm) {
    MalValue error = vm->completion.value;
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    return error;
}

static bool crypto_lazy_push(MalVm *vm, MalValue receiver, MalValue chunk) {
    MalValue push = mal_value_new_undefined();
    MalValue roots[] = {receiver, chunk, push};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = mal_vm_get_property(vm, roots[0], mal_intrinsic_string_key(vm, (const byte *) "push"), &roots[2])
        && mal_vm_call_value(vm, roots[2], roots[0], &roots[1], 1).kind != MAL_COMPLETION_THROW;
    mal_gc_unroot(&root);
    return ok;
}

/* Hash and Hmac: slot 0 is update, slot 1 digest, as installed (not as later patched). */
static MalValue mal_node_crypto_digest_transform(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target;
    MalNativeFunctionObject *self = mal_value_to_native_function_object(callee);
    MalValue roots[] = {receiver, argc > 2 ? args[2] : mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    crypto_digest_update(vm, roots[0], args, argc, mal_native_function_object_get_slot(self, 0), true);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        (void) crypto_lazy_take_error(vm);
        mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Hash update failed", "ERR_CRYPTO_HASH_UPDATE_FAILED");
        roots[2] = crypto_lazy_take_error(vm);
    }
    crypto_lazy_call_back(vm, roots[1], roots[2]);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue mal_node_crypto_digest_flush(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target;
    MalNativeFunctionObject *self = mal_value_to_native_function_object(callee);
    MalValue roots[] = {receiver, argc > 0 ? args[0] : mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalNodeCryptoState *state = mal_node_crypto_read_state(vm, roots[0], mal_native_function_object_get_slot(self, 1));
    MalValue digested = state == nullptr ? mal_value_new_undefined()
        : crypto_digest_result(vm, state, mal_value_new_undefined(), true);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        roots[2] = crypto_lazy_take_error(vm);
    } else if (!crypto_lazy_push(vm, roots[0], digested)) {
        roots[2] = crypto_lazy_take_error(vm);
    } else if (state->hmac) {
        // A data listener can call update or digest synchronously during push.
        state->phase = CRYPTO_DIGEST_FINALIZED;
    }
    crypto_lazy_call_back(vm, roots[1], roots[2]);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

/* Cipheriv and Decipheriv: slot 0 is update, slot 1 final. */
static MalValue mal_node_crypto_cipher_transform(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target;
    MalNativeFunctionObject *self = mal_value_to_native_function_object(callee);
    MalValue roots[] = {receiver, argc > 2 ? args[2] : mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue update_args[] = {argc > 0 ? args[0] : mal_value_new_undefined(), argc > 1 ? args[1] : mal_value_new_undefined()};
    MalCompletion updated = mal_vm_call_value(vm, mal_native_function_object_get_slot(self, 0), roots[0], update_args, 2);
    if (updated.kind == MAL_COMPLETION_THROW || !crypto_lazy_push(vm, roots[0], updated.value)) {
        roots[2] = crypto_lazy_take_error(vm);
    }
    crypto_lazy_call_back(vm, roots[1], roots[2]);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue mal_node_crypto_cipher_flush(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target;
    MalNativeFunctionObject *self = mal_value_to_native_function_object(callee);
    MalValue roots[] = {receiver, argc > 0 ? args[0] : mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalCompletion finished = mal_vm_call_value(vm, mal_native_function_object_get_slot(self, 1), roots[0], nullptr, 0);
    if (finished.kind == MAL_COMPLETION_THROW || !crypto_lazy_push(vm, roots[0], finished.value)) {
        roots[2] = crypto_lazy_take_error(vm);
    }
    crypto_lazy_call_back(vm, roots[1], roots[2]);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static void crypto_lazy_transform_prototype(
    MalVm *vm, MalValue prototype, const char *update_name, const char *finish_name,
    MalNativeFunctionCallback transform, MalNativeFunctionCallback flush) {
    if (!mal_value_is_object(prototype)) return;
    MalObject *object = mal_value_to_object(prototype);
    MalValue roots[] = {prototype, mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    mal_object_set_prototype(object, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_NODE_TRANSFORM_PROTOTYPE]));
    MalPropertyFlags hidden = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE;
    for (usize i = 0; i < countof(CRYPTO_LAZY_STREAM_METHODS); i++) {
        roots[1] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) CRYPTO_LAZY_STREAM_METHODS[i]));
        roots[2] = mal_value_new_undefined();
        (void) mal_vm_get_property(vm, vm->intrinsics[MAL_INTRINSIC_NODE_TRANSFORM_PROTOTYPE],
            mal_key_from_value(roots[1]), &roots[2]);
        i32 length = 0;
        MalValue length_value = mal_value_new_undefined();
        if (mal_value_is_callable(roots[2])
            && mal_vm_get_property(vm, roots[2], mal_intrinsic_string_key(vm, (const byte *) "length"), &length_value)
            && mal_ops_is_number(length_value)) {
            length = (i32) mal_ops_number_as_f64(length_value);
        }
        roots[3] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) CRYPTO_LAZY_STREAM_METHODS[i]), length,
            mal_node_crypto_lazy_stream_method, &roots[1], 1));
        mal_intrinsic_define_data(vm, object, (const byte *) CRYPTO_LAZY_STREAM_METHODS[i], roots[3], hidden);
    }
    // The native stream accessors read own state directly. A property read can be the first stream use.
    crypto_lazy_wrap_accessors(vm, object);
    MalValue methods[2];
    MalPropertyLookup update = mal_object_get_own(object, mal_intrinsic_string_key(vm, (const byte *) update_name));
    MalPropertyLookup finish = mal_object_get_own(object, mal_intrinsic_string_key(vm, (const byte *) finish_name));
    methods[0] = update.present ? update.desc.value : mal_value_new_undefined();
    methods[1] = finish.present ? finish.desc.value : mal_value_new_undefined();
    roots[1] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "_transform"), 3, transform, methods, 2));
    mal_intrinsic_define_data(vm, object, (const byte *) "_transform", roots[1], hidden);
    roots[1] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "_flush"), 1, flush, methods, 2));
    mal_intrinsic_define_data(vm, object, (const byte *) "_flush", roots[1], hidden);
    mal_gc_unroot(&root);
}

static const CryptoExport CRYPTO_RANDOM_EXPORTS[] = {
    {"randomBytes", 2, mal_node_crypto_random_bytes},
    {"randomFill", 4, mal_node_crypto_random_fill},
    {"randomFillSync", 1, mal_node_crypto_random_fill_sync},
    {"randomInt", 3, mal_node_crypto_random_int},
    {"randomUUID", 1, mal_node_crypto_random_uuid},
};

static MalValue node_crypto_get_fips(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue new_target, MalValue callee) {
    (void) vm; (void) self; (void) args; (void) argc; (void) new_target; (void) callee;
    return mal_value_from_i32(0);
}

static const CryptoExport CRYPTO_EXPORTS[] = {
    {"getFips", 0, node_crypto_get_fips},
    {"argon2", 3, mal_node_crypto_argon2},
    {"argon2Sync", 2, mal_node_crypto_argon2_sync},
    {"hash", 3, mal_node_crypto_hash},
    {"pbkdf2", 6, mal_node_crypto_pbkdf2},
    {"pbkdf2Sync", 5, mal_node_crypto_pbkdf2_sync},
    {"scrypt", 4, mal_node_crypto_scrypt},
    {"scryptSync", 3, mal_node_crypto_scrypt_sync},
    {"hkdf", 6, mal_node_crypto_hkdf},
    {"hkdfSync", 5, mal_node_crypto_hkdf_sync},
    {"randomFill", 4, mal_node_crypto_random_fill},
    {"randomFillSync", 1, mal_node_crypto_random_fill_sync},
    {"randomUUIDv7", 1, mal_node_crypto_random_uuid_v7},
    {"createSecretKey", 2, mal_node_crypto_create_secret_key},
    {"createCipheriv", 4, mal_node_crypto_create_cipheriv},
    {"createDecipheriv", 4, mal_node_crypto_create_decipheriv},
    {"getCipherInfo", 1, mal_node_crypto_get_cipher_info},
    {"getHashes", 0, mal_node_crypto_get_hashes},
    {"getCiphers", 0, mal_node_crypto_get_ciphers},
    {"getCurves", 0, mal_node_crypto_get_curves},
    {"randomBytes", 2, mal_node_crypto_random_bytes},
    {"randomInt", 3, mal_node_crypto_random_int},
    {"randomUUID", 1, mal_node_crypto_random_uuid},
    {"timingSafeEqual", 0, mal_node_crypto_timing_safe_equal},
    {"createPrivateKey", 1, mal_node_crypto_create_private_key},
    {"createPublicKey", 1, mal_node_crypto_create_public_key},
    {"createSign", 2, mal_node_crypto_create_sign},
    {"createVerify", 2, mal_node_crypto_create_verify},
    {"sign", 4, mal_node_crypto_sign_one_shot},
    {"verify", 5, mal_node_crypto_verify_one_shot},
    {"generateKeyPair", 3, mal_node_crypto_generate_key_pair},
    {"generateKeyPairSync", 2, mal_node_crypto_generate_key_pair_sync},
    {"generateKey", 3, mal_node_crypto_generate_key},
    {"generateKeySync", 2, mal_node_crypto_generate_key_sync},
    {"createECDH", 1, mal_node_crypto_create_ecdh},
    {"createDiffieHellman", 4, mal_node_crypto_create_diffie_hellman},
    {"checkPrime", 1, mal_node_crypto_check_prime},
    {"checkPrimeSync", 1, mal_node_crypto_check_prime_sync},
    {"generatePrime", 3, mal_node_crypto_generate_prime},
    {"generatePrimeSync", 1, mal_node_crypto_generate_prime_sync},
    {"secureHeapUsed", 0, mal_node_crypto_secure_heap_used},
    {"diffieHellman", 2, mal_node_crypto_diffie_hellman},
    {"publicEncrypt", 2, mal_node_crypto_public_encrypt},
    {"privateDecrypt", 2, mal_node_crypto_private_decrypt},
    {"privateEncrypt", 2, mal_node_crypto_private_encrypt},
    {"publicDecrypt", 2, mal_node_crypto_public_decrypt},
};

static void crypto_define_flat_export(MalVm *vm, MalObject *module, const CryptoExport *export_entry) {
    MalNativeFunctionObject *native = mal_native_function_object_new_arity(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) export_entry->name),
        export_entry->length, export_entry->callback);
    MalValue function = mal_value_from_native_function_object(native);
    MalRootSpan root;
    mal_gc_root(&root, &function, 1);
    mal_intrinsic_define_data(vm, module, (const byte *) export_entry->name, function,
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_gc_unroot(&root);
}

static void crypto_install_random_flat(MalVm *vm, MalObject *module) {
    for (usize i = 0; i < countof(CRYPTO_RANDOM_EXPORTS); i++)
        crypto_define_flat_export(vm, module, &CRYPTO_RANDOM_EXPORTS[i]);
}

static void crypto_install_flat_exports(MalVm *vm, MalObject *module) {
    for (usize i = 0; i < countof(CRYPTO_EXPORTS); i++)
        crypto_define_flat_export(vm, module, &CRYPTO_EXPORTS[i]);
}

static void crypto_install_digest_flat(MalVm *vm, MalObject *module) {
    const CryptoExport timing = {"timingSafeEqual", 0, mal_node_crypto_timing_safe_equal};
    const CryptoExport hash = {"hash", 3, mal_node_crypto_hash};
    crypto_define_flat_export(vm, module, &timing);
    crypto_define_flat_export(vm, module, &hash);
}

static void crypto_install_random_exports(MalVm *vm, MalObject *module) {
    if (!mal_vm_register_runtime_cleanup(vm, crypto_random_batch_free) || !mal_blocking_jobs_install(vm)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                           "Could not register node:crypto runtime cleanup");
        return;
    }
    crypto_install_random_flat(vm, module);
    MalValue marker = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
    MalRootSpan root;
    mal_gc_root(&root, &marker, 1);
    crypto_install_web_random(vm, module, marker, mal_value_new_null());
    mal_gc_unroot(&root);
}

static void crypto_install_digest_random_flat(MalVm *vm, MalObject *module) {
    crypto_install_digest_flat(vm, module);
    crypto_install_random_exports(vm, module);
}

/* The module's Node-compatible own accessors expose fixed values, so bind the
 * ESM slots without executing a JS accessor during host-module installation. */
static void crypto_export_accessors(MalVm *vm, const MalHostInstallSlot *slots, i32 count, MalValue module) {
    for (i32 i = 0; i < count; i++) {
        const char *name = slots[i].name;
        if (strcmp(name, "getRandomValues") != 0 && strcmp(name, "webcrypto") != 0 && strcmp(name, "subtle") != 0)
            continue;
        MalPropertyLookup found = mal_object_get_own(mal_value_to_object(module), mal_intrinsic_string_key(vm, name));
        if (found.present && (found.desc.flags & MAL_PROPERTY_ACCESSOR) != 0)
            vm->globals[slots[i].slot] = crypto_native_slot(found.desc.getter);
    }
}

static void crypto_install_advanced_objects(MalVm *vm, MalObject *module) {
    crypto_install_asymmetric(vm, module);
    crypto_install_diffie_hellman(vm, module);
    crypto_install_x509(vm, module);
    mal_node_crypto_key_brand = crypto_crypto_key_brand;
    crypto_install_webcrypto(vm, module);
    crypto_install_ciphers(vm, module);
}

static bool crypto_finish_full_install(MalVm *vm, MalObject *module) {
    crypto_lazy_transform_prototype(vm, crypto_cipheriv_prototype, "update", "final",
        mal_node_crypto_cipher_transform, mal_node_crypto_cipher_flush);
    crypto_lazy_transform_prototype(vm, crypto_decipheriv_prototype, "update", "final",
        mal_node_crypto_cipher_transform, mal_node_crypto_cipher_flush);
    MalValue constants = crypto_constants_object(vm);
    MalRootSpan root;
    mal_gc_root(&root, &constants, 1);
    mal_intrinsic_define_data(vm, module, (const byte *) "constants", constants, MAL_PROPERTY_ENUMERABLE);
    mal_gc_unroot(&root);

    if (!crypto_roots_installed) {
        mal_gc_register_root_source(crypto_scan_roots, nullptr);
        mal_host_register_macrotask_drain(mal_node_crypto_drain, nullptr, MAL_HOST_DRAIN_SHARED);
        // This program already links the entropy boundary, so Math.random's
        // generator can be seeded from it rather than from process divergence.
        // Math.random remains non-cryptographic; see builtin_math.h.
        mal_builtin_math_set_seed_source(mal_host_entropy);
        crypto_roots_installed = true;
    }
    // The WebCrypto methods run their bulk work as blocking jobs.
    if (!mal_vm_register_runtime_cleanup(vm, mal_node_crypto_free) || !mal_blocking_jobs_install(vm)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                           "Could not register node:crypto runtime cleanup");
        return false;
    }
    return true;
}

typedef struct CryptoModuleExtras {
    void (*flat)(MalVm *, MalObject *);
    void (*objects)(MalVm *, MalObject *);
    bool (*finish)(MalVm *, MalObject *);
} CryptoModuleExtras;

static void crypto_install(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch,
    const CryptoModuleExtras *extras) {
    MalValue cached = mal_node_module_get_cached(vm, "node:crypto");
    if (mal_value_is_undefined(cached)) cached = vm->intrinsics[MAL_INTRINSIC_NODE_CRYPTO_MODULE];
    if (!mal_value_is_undefined(cached)) {
        MAL_NODE_MODULE_PUBLISH(vm, "node:crypto", slots, count, cached, node_crypto);
        crypto_export_accessors(vm, slots, count, cached);
        return;
    }

    MalValue roots[10];
    for (usize i = 0; i < countof(roots); i++) roots[i] = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[0] = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
    roots[1] = mal_value_from_object(mal_object_new(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE])));

    roots[2] = mal_value_from_native_function_object(mal_node_crypto_function_with_slots(
        vm, "update", 2, mal_node_crypto_update, roots, 1));
    roots[3] = mal_value_from_native_function_object(mal_node_crypto_function_with_slots(
        vm, "digest", 1, mal_node_crypto_digest, roots, 1));
    MalPropertyFlags method_flags =
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[1]), (const byte *) "update",
        roots[2], method_flags);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[1]), (const byte *) "digest",
        roots[3], method_flags);

    // Hmac objects share the methods but not the prototype, so instanceof tells them apart.
    roots[7] = mal_value_from_object(mal_object_new(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE])));
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[7]), (const byte *) "update",
        roots[2], method_flags);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[7]), (const byte *) "digest",
        roots[3], method_flags);
    // These two fields have the same order and attributes on every digest instance in this realm.
    MalObject *layout = mal_object_new_reserved(&vm->heap, nullptr, 2);
    roots[9] = mal_value_from_object(layout);
    mal_object_add_private(layout, (MalKey) {.kind = MAL_KEY_SYMBOL, .value = roots[0]}, mal_value_new_undefined());
    mal_intrinsic_define_data(vm, layout, (const byte *) "_options", mal_value_new_undefined(), method_flags);
    MalValue factory_slots[] = {roots[0], roots[1], roots[9]};
    MalValue hmac_slots[] = {roots[0], roots[7], roots[9]};
    roots[8] = mal_value_from_native_function_object(mal_node_crypto_function_with_slots(
        vm, "copy", 1, mal_node_crypto_copy, factory_slots, countof(factory_slots)));
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[1]), (const byte *) "copy", roots[8], method_flags);
    roots[4] = mal_value_from_native_function_object(mal_node_crypto_function_with_slots(
        vm, "createHash", 2, mal_node_crypto_create_hash, factory_slots,
        countof(factory_slots)));
    roots[5] = mal_value_from_native_function_object(mal_node_crypto_function_with_slots(
        vm, "createHmac", 3, mal_node_crypto_create_hmac, hmac_slots,
        countof(hmac_slots)));

    roots[6] = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalObject *module = mal_value_to_object(roots[6]);
    mal_intrinsic_define_data(vm, module, (const byte *) "createHash", roots[4], method_flags);
    mal_intrinsic_define_data(vm, module, (const byte *) "createHmac", roots[5], method_flags);
    roots[8] = crypto_digest_class(vm, module, "Hash", 2, mal_node_crypto_hash_constructor, factory_slots);
    roots[8] = crypto_digest_class(vm, module, "Hmac", 3, mal_node_crypto_hmac_constructor, hmac_slots);
    extras->flat(vm, module);
    if (vm->completion.kind == MAL_COMPLETION_THROW) { mal_gc_unroot(&root); return; }

    crypto_install_key_objects(vm, module);
    mal_host_install_node_stream(vm, nullptr, 0, launch);
    if (vm->completion.kind == MAL_COMPLETION_THROW) { mal_gc_unroot(&root); return; }
    mal_node_key_object_brand = crypto_key_object_brand;
    if (extras->objects != nullptr) extras->objects(vm, module);
    crypto_lazy_transform_prototype(vm, roots[1], "update", "digest",
        mal_node_crypto_digest_transform, mal_node_crypto_digest_flush);
    crypto_lazy_transform_prototype(vm, roots[7], "update", "digest",
        mal_node_crypto_digest_transform, mal_node_crypto_digest_flush);
    if (extras->finish == nullptr) {
        mal_builtin_math_set_seed_source(mal_host_entropy);
        mal_node_module_export(vm, slots, count, roots[6]);
        crypto_export_accessors(vm, slots, count, roots[6]);
        mal_gc_unroot(&root);
        return;
    }
    if (!extras->finish(vm, module)) {
        mal_gc_unroot(&root);
        return;
    }
    vm->intrinsics[MAL_INTRINSIC_NODE_CRYPTO_MODULE] = roots[6];
    MAL_NODE_MODULE_PUBLISH(vm, "node:crypto", slots, count, roots[6], node_crypto);
    crypto_export_accessors(vm, slots, count, roots[6]);
    mal_gc_unroot(&root);
}


void mal_host_install_node_crypto(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    static const CryptoModuleExtras extras = {
        .flat = crypto_install_flat_exports,
        .objects = crypto_install_advanced_objects,
        .finish = crypto_finish_full_install,
    };
    crypto_enable_extra_digests();
    crypto_install(vm, slots, count, launch, &extras);
}

static const CryptoModuleExtras CRYPTO_DIGEST_EXTRAS = {.flat = crypto_install_digest_flat};
static const CryptoModuleExtras CRYPTO_DIGEST_RANDOM_EXTRAS = {.flat = crypto_install_digest_random_flat};

void mal_host_install_node_crypto_digests(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    crypto_enable_extra_digests();
    crypto_install(vm, slots, count, launch, &CRYPTO_DIGEST_EXTRAS);
}

void mal_host_install_node_crypto_common_digests(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    crypto_install(vm, slots, count, launch, &CRYPTO_DIGEST_EXTRAS);
}

void mal_host_install_node_crypto_digests_random(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    crypto_enable_extra_digests();
    crypto_install(vm, slots, count, launch, &CRYPTO_DIGEST_RANDOM_EXTRAS);
}

void mal_host_install_node_crypto_common_digests_random(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    crypto_install(vm, slots, count, launch, &CRYPTO_DIGEST_RANDOM_EXTRAS);
}

void mal_host_install_node_crypto_random(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    (void) launch;
    MalValue module = mal_node_module_get_cached(vm, "node:crypto");
    if (mal_value_is_undefined(module)) {
        module = mal_value_from_object(mal_intrinsic_new_object(vm));
        MalRootSpan root;
        mal_gc_root(&root, &module, 1);
        crypto_install_random_exports(vm, mal_value_to_object(module));
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            mal_builtin_math_set_seed_source(mal_host_entropy);
            mal_node_module_export(vm, slots, count, module);
            crypto_export_accessors(vm, slots, count, module);
        }
        mal_gc_unroot(&root);
    } else {
        mal_node_module_export(vm, slots, count, module);
        crypto_export_accessors(vm, slots, count, module);
    }
}
