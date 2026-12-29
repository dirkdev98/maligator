#include "number_text.h"

#include <float.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

static inline bool mal_number_is_digit(byte unit) {
    return (u8) (unit - '0') < 10;
}

typedef struct MalNumberDecimal {
    usize length;
    u64 significand;
    i64 exponent;
    bool negative;
    bool truncated;
} MalNumberDecimal;

static inline __attribute__((always_inline)) MalNumberDecimal mal_number_scan_decimal(
    const byte *text, usize length, bool accumulate
) {
    MalNumberDecimal result = {0};
    usize cursor = 0;
    if (cursor < length && (text[cursor] == '+' || text[cursor] == '-')) {
        result.negative = text[cursor] == '-';
        cursor++;
    }
    usize integer_start = cursor;
    u32 digits = 0;
    for (; cursor < length && mal_number_is_digit(text[cursor]); cursor++) {
        if (!accumulate) continue;
        u32 digit = (u32) (text[cursor] - '0');
        if (digits == 0 && digit == 0) continue;
        if (digits < 19) {
            result.significand = result.significand * 10 + digit;
            digits++;
        } else {
            result.exponent++;
            result.truncated |= digit != 0;
        }
    }
    bool any_digit = cursor != integer_start;
    if (cursor < length && text[cursor] == '.') {
        usize fraction_start = ++cursor;
        for (; cursor < length && mal_number_is_digit(text[cursor]); cursor++) {
            if (!accumulate) continue;
            u32 digit = (u32) (text[cursor] - '0');
            if (digits == 0 && digit == 0) {
                result.exponent--;
            } else if (digits < 19) {
                result.significand = result.significand * 10 + digit;
                digits++;
                result.exponent--;
            } else {
                result.truncated |= digit != 0;
            }
        }
        any_digit |= cursor != fraction_start;
    }
    if (!any_digit) return result;
    if (cursor < length && (text[cursor] == 'e' || text[cursor] == 'E')) {
        usize exponent_end = cursor + 1;
        bool exponent_negative = false;
        if (exponent_end < length && (text[exponent_end] == '+' || text[exponent_end] == '-')) {
            exponent_negative = text[exponent_end++] == '-';
        }
        usize exponent_start = exponent_end;
        i64 explicit_exponent = 0;
        for (; exponent_end < length && mal_number_is_digit(text[exponent_end]); exponent_end++) {
            // A fraction of as many zeros can bring a dropped digit's exponent back into
            // double range, so the slow path decides about a token that lost one.
            if (explicit_exponent < 1000000) {
                explicit_exponent = explicit_exponent * 10 + (text[exponent_end] - '0');
            } else {
                result.truncated = true;
            }
        }
        // A prefix ending just before an uncompleted exponent still parses.
        if (exponent_end != exponent_start) {
            cursor = exponent_end;
            result.exponent += exponent_negative ? -explicit_exponent : explicit_exponent;
        }
    }
    result.length = cursor;
    return result;
}

usize mal_number_decimal_prefix_length(const byte *text, usize length) {
    return mal_number_scan_decimal(text, length, false).length;
}

static f64 mal_number_parse_decimal_slow(const byte *text, usize length) {
    byte stack_buffer[64];
    byte *buffer = length < sizeof(stack_buffer) ? stack_buffer : malloc(length + 1);
    if (buffer == nullptr) abort();
    memcpy(buffer, text, length);
    buffer[length] = '\0';
    f64 value = strtod(buffer, nullptr);
    if (buffer != stack_buffer) free(buffer);
    return value;
}

static f64 mal_number_parse_decimal_text(const byte *text, usize length, bool allow_suffix) {
#if defined(FLT_EVAL_METHOD) && FLT_EVAL_METHOD == 0
    MalNumberDecimal decimal = mal_number_scan_decimal(text, length, true);
#else
    MalNumberDecimal decimal = mal_number_scan_decimal(text, length, false);
#endif
    if (decimal.length == 0 || (!allow_suffix && decimal.length != length)) return NAN;
#if defined(FLT_EVAL_METHOD) && FLT_EVAL_METHOD == 0
    // Clinger's fast path: an exact significand of at most 2^53 scaled by an
    // exactly representable power of ten needs one correctly rounded IEEE
    // operation. Excess precision (FLT_EVAL_METHOD != 0) would double-round.
    static const f64 powers_of_ten[] = {
        1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11,
        1e12, 1e13, 1e14, 1e15, 1e16, 1e17, 1e18, 1e19, 1e20, 1e21, 1e22,
    };
    const u64 exact_limit = (u64) 1 << 53;
    if (decimal.significand == 0) return decimal.negative ? -0.0 : 0.0;
    if (!decimal.truncated && decimal.significand <= exact_limit) {
        // Move surplus exponent into the significand while it stays exact.
        while (decimal.exponent > 22 && decimal.significand <= exact_limit / 10) {
            decimal.significand *= 10;
            decimal.exponent--;
        }
        if (decimal.exponent >= -22 && decimal.exponent <= 22) {
            f64 value = (f64) decimal.significand;
            i64 exponent = decimal.exponent;
            value = exponent < 0 ? value / powers_of_ten[-exponent] : value * powers_of_ten[exponent];
            return decimal.negative ? -value : value;
        }
    }
#endif
    return mal_number_parse_decimal_slow(text, decimal.length);
}

f64 mal_number_parse_decimal(const byte *text, usize length) {
    return mal_number_parse_decimal_text(text, length, false);
}

f64 mal_number_parse_decimal_prefix(const byte *text, usize length) {
    return mal_number_parse_decimal_text(text, length, true);
}

#define MAL_NUMBER_PLAIN_FRACTION_DIGITS 8u
#define MAL_NUMBER_FIXED_PLAIN_MAX_FRACTION_DIGITS 20u

static const u64 powers_of_five[] = {
    1ull, 5ull, 25ull, 125ull, 625ull, 3125ull, 15625ull, 78125ull, 390625ull,
    1953125ull, 9765625ull, 48828125ull, 244140625ull, 1220703125ull,
    6103515625ull, 30517578125ull, 152587890625ull, 762939453125ull,
    3814697265625ull, 19073486328125ull, 95367431640625ull,
};

static usize mal_number_write_plain(f64 value, u64 digits, u32 fraction, byte *out) {
    byte reversed[MAL_NUMBER_FIXED_PLAIN_MAX_FRACTION_DIGITS + 1];
    usize count = 0;
    do {
        reversed[count++] = (byte) ('0' + digits % 10);
        digits /= 10;
    } while (digits != 0);
    while (count <= fraction) reversed[count++] = '0';
    usize length = 0;
    if (value < 0) out[length++] = '-';
    for (usize i = count; i > 0; i--) {
        if (i == fraction) out[length++] = '.';
        out[length++] = reversed[i - 1];
    }
    return length;
}

usize mal_number_format_shortest_plain(f64 value, byte out[32]) {
#if defined(FLT_EVAL_METHOD) && FLT_EVAL_METHOD == 0
    static const f64 powers_of_ten[] = {1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8};
    static_assert(countof(powers_of_ten) == MAL_NUMBER_PLAIN_FRACTION_DIGITS + 1);
    const u64 exact_limit = (u64) 1 << 53;
    f64 magnitude = fabs(value);
    // Below 2^53 every integer is exact, so integer-part rounding never
    // round-trips; at least 1e-6 keeps ECMAScript's plain notation.
    if (!(magnitude >= 1e-6 && magnitude < 0x1p53)) return 0;
    u64 bits;
    memcpy(&bits, &magnitude, sizeof(bits));
    u64 significand = (bits & ((exact_limit >> 1) - 1)) | (exact_limit >> 1);
    i32 binary_exponent = (i32) ((bits >> 52) & 0x7ff) - 1075;

    // In lowest terms an odd numerator over 2^k has exactly k decimal places.
    // When the scaled integer is at most 2^53, half an ulp spans at most one
    // unit in the last decimal place. Dropping the final 5 would move five units.
    i32 trailing = __builtin_ctzll(significand);
    i32 places = -binary_exponent - trailing;
    if (places <= 0) return mal_number_write_plain(value, (u64) magnitude, 0, out);
    if ((u32) places < countof(powers_of_five)) {
        unsigned __int128 exact = (unsigned __int128) (significand >> trailing) *
            powers_of_five[places];
        if (exact <= exact_limit) {
            return mal_number_write_plain(value, (u64) exact, (u32) places, out);
        }
    }

    // The first fraction length whose nearest decimal rounds back is the
    // shortest representation, and nearest-even selects the closest digits
    // that Number::toString recommends.
    for (u32 fraction = 0; fraction <= MAL_NUMBER_PLAIN_FRACTION_DIGITS; fraction++) {
        unsigned __int128 scaled = (unsigned __int128) significand * powers_of_five[fraction];
        i32 drop = -(binary_exponent + (i32) fraction);
        u64 digits;
        if (drop <= 0) {
            scaled <<= -drop;
            if (scaled > exact_limit) return 0;
            digits = (u64) scaled;
        } else {
            unsigned __int128 integer = scaled >> drop;
            unsigned __int128 remainder = scaled - (integer << drop);
            unsigned __int128 half = (unsigned __int128) 1 << (drop - 1);
            if (integer > exact_limit) return 0;
            digits = (u64) integer;
            if (remainder > half || (remainder == half && (digits & 1) != 0)) digits++;
            if (digits == 0 || digits > exact_limit ||
                (f64) digits / powers_of_ten[fraction] != magnitude) {
                continue;
            }
        }

        return mal_number_write_plain(value, digits, fraction, out);
    }
#else
    (void) value;
    (void) out;
#endif
    return 0;
}

usize mal_number_format_fixed_plain(f64 value, u32 fraction_digits, byte out[48]) {
    static_assert(countof(powers_of_five) == MAL_NUMBER_FIXED_PLAIN_MAX_FRACTION_DIGITS + 1);
    f64 magnitude = fabs(value);
    if (fraction_digits > MAL_NUMBER_FIXED_PLAIN_MAX_FRACTION_DIGITS ||
        !(magnitude < 0x1p53)) {
        return 0;
    }
    // toFixed picks the integer n nearest to value * 10^f, the larger on a tie.
    // value * 10^f = significand * 5^f * 2^(exponent + f) is exact in 128 bits,
    // so adding half of the dropped binary unit rounds the exact product.
    u64 digits = 0;
    // Below 2^-70 even 20 fraction digits scale the value under 0.5.
    if (magnitude >= 0x1p-70) {
        u64 bits;
        memcpy(&bits, &magnitude, sizeof(bits));
        u64 significand = (bits & (((u64) 1 << 52) - 1)) | ((u64) 1 << 52);
        i32 binary_exponent = (i32) ((bits >> 52) & 0x7ff) - 1075;
        unsigned __int128 scaled =
            (unsigned __int128) significand * powers_of_five[fraction_digits];
        i32 drop = -(binary_exponent + (i32) fraction_digits);
        if (drop <= 0) {
            scaled <<= -drop;
        } else {
            scaled = (scaled + ((unsigned __int128) 1 << (drop - 1))) >> drop;
        }
        if ((scaled >> 64) != 0) return 0;
        digits = (u64) scaled;
    }

    return mal_number_write_plain(value, digits, fraction_digits, out);
}
