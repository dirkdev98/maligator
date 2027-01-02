#pragma once

#include "./defaults.h"

static inline usize mal_number_int32_decimal_length(i32 value) {
    usize length = value < 0 ? 1 : 0;
    u32 magnitude = value < 0 ? (u32) -(i64) value : (u32) value;
    length++;
    for (u64 bound = 10; magnitude >= bound; bound *= 10) length++;
    return length;
}

/** The two digits of 0 to 99, one pair after the other. */
static inline const char *mal_number_digit_pairs(void) {
    return "00010203040506070809101112131415161718192021222324252627282930313233343536373839"
        "40414243444546474849505152535455565758596061626364656667686970717273747576777879"
        "8081828384858687888990919293949596979899";
}

/** Write an int32's decimal digits ending at `end`, two per division, and return the start. */
static inline u8 *mal_number_write_int32_digits(i32 integer, u8 *end) {
    const char *pairs = mal_number_digit_pairs();
    u8 *cursor = end;
    u32 magnitude = integer < 0 ? (u32) -(i64) integer : (u32) integer;
    while (magnitude >= 100) {
        u32 pair = magnitude % 100;
        magnitude /= 100;
        cursor -= 2;
        cursor[0] = (u8) pairs[pair * 2];
        cursor[1] = (u8) pairs[pair * 2 + 1];
    }
    if (magnitude >= 10) {
        cursor -= 2;
        cursor[0] = (u8) pairs[magnitude * 2];
        cursor[1] = (u8) pairs[magnitude * 2 + 1];
    } else {
        *--cursor = (u8) ('0' + magnitude);
    }
    if (integer < 0) *--cursor = '-';
    return cursor;
}

/**
 * Length of the longest prefix matching [+-] (digits [. [digits]] | . digits)
 * [(e|E) [+-] digits], the StrDecimalLiteral grammar without Infinity. Returns
 * zero when the prefix contains no significand digit.
 */
usize mal_number_decimal_prefix_length(const byte *text, usize length);

/** Correctly rounded decimal literal, or NaN when the whole input cannot be parsed. */
f64 mal_number_parse_decimal(const byte *text, usize length);

/** Correctly rounded longest decimal prefix, or NaN when no prefix is present. */
f64 mal_number_parse_decimal_prefix(const byte *text, usize length);

/**
 * Shortest plain Number::toString digits when the rounding interval proves
 * them directly. Writes at most 32 bytes and returns their length, or zero
 * when the general formatter must decide.
 */
usize mal_number_format_shortest_plain(f64 value, byte out[32]);

/**
 * Number::prototype.toFixed digits for magnitudes below 2^53 with at most 20
 * fraction digits whose scaled value fits 64 bits. Writes at most 48 bytes and
 * returns their length, or zero when the general formatter must decide.
 */
usize mal_number_format_fixed_plain(f64 value, u32 fraction_digits, byte out[48]);
