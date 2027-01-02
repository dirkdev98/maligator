#include "hex.h"

#include "checked_size.h"
#include "heap_string.h"
#include "profile.h"

static const byte mal_hex_lower_digits[] = "0123456789abcdef";

bool mal_hex_encoded_length(usize input_length, usize limit, usize *out) {
    return mal_checked_size_multiply(input_length, 2, limit, out);
}

i32 mal_hex_decode_digit(u32 unit) {
    if (unit >= '0' && unit <= '9') return (i32) (unit - '0');
    if (unit >= 'a' && unit <= 'f') return (i32) (unit - 'a' + 10);
    if (unit >= 'A' && unit <= 'F') return (i32) (unit - 'A' + 10);
    return -1;
}

void mal_hex_encode_byte_lower(byte value, byte output[2]) {
    u8 octet = (u8) value;
    output[0] = mal_hex_lower_digits[octet >> 4];
    output[1] = mal_hex_lower_digits[octet & 0x0f];
}

typedef u8 MalHexBlock __attribute__((vector_size(16)));

static inline void mal_hex_encode_block(const byte *input, byte *output) {
    MalHexBlock octets;
    memcpy(&octets, input, sizeof(octets));
    MalHexBlock high = octets >> 4;
    MalHexBlock low = octets & 0x0f;
    MalHexBlock digits[2] = {
        __builtin_shufflevector(high, low, 0, 16, 1, 17, 2, 18, 3, 19, 4, 20, 5, 21, 6, 22, 7, 23),
        __builtin_shufflevector(high, low, 8, 24, 9, 25, 10, 26, 11, 27, 12, 28, 13, 29, 14, 30, 15, 31),
    };
    for (usize i = 0; i < 2; i++) digits[i] += '0' + ((MalHexBlock) (digits[i] > 9) & ('a' - '0' - 10));
    memcpy(output, digits, sizeof(digits));
}

// Never inlined: the call is little next to the work, and the blocks are large.
__attribute__((noinline)) void mal_hex_encode_lower(const byte *input, usize input_length, byte *output) {
    if (input_length < sizeof(MalHexBlock)) {
        for (usize i = 0; i < input_length; i++) mal_hex_encode_byte_lower(input[i], output + i * 2);
        return;
    }
    usize last = input_length - sizeof(MalHexBlock);
    for (usize i = 0;; i += sizeof(MalHexBlock)) {
        // The last block may write digits again that the one before it wrote.
        usize at = i < last ? i : last;
        mal_hex_encode_block(input + at, output + at * 2);
        if (at == last) return;
    }
}

MalString *mal_hex_encode_string(
    MalHeap *heap, const byte *input, usize input_length
) {
    usize output_length;
    if (!mal_hex_encoded_length(
            input_length, MAL_STRING_MAX_CODE_UNITS, &output_length)) {
        return nullptr;
    }
    byte digits[128];
    bool copied = output_length <= sizeof(digits);
    byte *output = copied ? digits : mal_heap_alloc_raw_profiled(
        heap, output_length, MAL_PROFILE_ALLOCATION_FAMILY_STRING);
    mal_hex_encode_lower(input, input_length, output);
    return copied ? mal_string_new_ascii(heap, output, output_length)
        : mal_string_new_latin1_owned(heap, (const u8 *) output, output_length);
}
