#include "value.h"
#include "value_ops.h"

#include <assert.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

#include "ecma_whitespace.h"
#include "builtin_bigint.h"
#include "heap_bigint.h"
#include "heap_string.h"
#include "mal_number_format.h"
#include "number_text.h"
#include "utf16.h"
#include "vm.h"

bool mal_ops_try_primitive_to_number(MalValue value, f64 *number_out) {
    if (mal_ops_is_number(value)) {
        *number_out = mal_ops_number_as_f64(value);
        return true;
    }
    if (mal_value_is_undefined(value) || mal_value_is_null(value) ||
        mal_value_is_boolean(value) || mal_value_is_string(value)) {
        *number_out = mal_ops_to_number(value);
        return true;
    }
    return false;
}

i32 mal_ops_number_to_i32_cold(f64 number) {
    return mal_ops_number_to_i32(number);
}

u64 mal_ops_number_to_uint_width(f64 number, u32 width) {
    if (!isfinite(number) || number == 0.0) {
        return 0;
    }
    // Truncation toward zero to an exact i64 followed by two's-complement
    // wrapping is the modulo-2^width reduction, without the software fmod.
    if (number > -0x1p63 && number < 0x1p63) {
        return (u64) (i64) number & ((width >= 64 ? 0 : (u64) 1 << width) - 1);
    }
    // Callers use integer element widths no larger than 32 bits, for which both
    // the modulus and every remainder are represented exactly by f64.
    f64 modulus = ldexp(1.0, (i32) width);
    f64 remainder = fmod(trunc(number), modulus);
    if (remainder < 0.0) {
        remainder += modulus;
    }
    return (u64) remainder;
}

u32 mal_ops_number_to_uint32(f64 number) {
    // The upper bound is exclusive because converting 2^63 to i64 is undefined.
    if (number >= -0x1p63 && number < 0x1p63) {
        return (u32) (i64) number;
    }
    return (u32) mal_ops_number_to_uint_width(number, 32);
}


static f64 mal_ops_to_f64(MalValue value) {
    // Precondition: value is a Number (every caller checks). Defers to the
    // shared inline recovery in value_ops.h.
    return mal_ops_number_as_f64(value);
}

MalValue mal_ops_number_value(f64 value);

static MalString *mal_ops_string_from_ascii(MalHeap *heap, const byte *bytes) {
    return mal_string_new_ascii(heap, bytes, strlen(bytes));
}

static int mal_ops_string_number_digit(char c) {
    if (c >= '0' && c <= '9') {
        return c - '0';
    }
    if (c >= 'a' && c <= 'f') {
        return c - 'a' + 10;
    }
    if (c >= 'A' && c <= 'F') {
        return c - 'A' + 10;
    }
    return -1;
}

// Units outside ASCII, including Latin-1 bytes and U+0000, fail every grammar
// form below, so a trimmed compact segment needs no ASCII pre-scan or copy.
static MalValue mal_ops_ascii_to_number(const byte *bytes, usize token_length) {
    const char *start = bytes;
    const char *end = bytes + token_length;

    // Empty (or all-whitespace) string is +0.
    if (token_length == 0) {
        return mal_value_from_i32(0);
    }

    // Infinity literals (signed); the bare tokens only — no "inf"/"infinity".
    if ((token_length == 8 && memcmp(start, "Infinity", 8) == 0) ||
        (token_length == 9 && memcmp(start, "+Infinity", 9) == 0)) {
        return mal_ops_number_value((f64) INFINITY);
    }
    if (token_length == 9 && memcmp(start, "-Infinity", 9) == 0) {
        return mal_ops_number_value((f64) -INFINITY);
    }

    // NonDecimalIntegerLiteral: 0x/0X (hex), 0o/0O (octal), 0b/0B (binary), no sign.
    if (token_length > 2 && start[0] == '0') {
        int base = 0;
        if (start[1] == 'x' || start[1] == 'X') {
            base = 16;
        } else if (start[1] == 'o' || start[1] == 'O') {
            base = 8;
        } else if (start[1] == 'b' || start[1] == 'B') {
            base = 2;
        }
        if (base != 0) {
            f64 number = 0;
            for (const char *p = start + 2; p < end; p++) {
                int digit = mal_ops_string_number_digit(*p);
                if (digit < 0 || digit >= base) {
                    return mal_value_new_nan();
                }
                number = number * (f64) base + (f64) digit;
            }
            return mal_ops_number_value(number);
        }
    }

    // The common structured-data case is a short signed decimal integer. Parse
    // it directly while every decimal step is exact; larger magnitudes and all
    // other grammar forms retain the correctly-rounded strtod path below.
    const char *digits = start;
    bool negative = false;
    if (digits < end && (*digits == '+' || *digits == '-')) {
        negative = *digits == '-';
        digits++;
    }
    if (digits < end) {
        bool decimal_integer = true;
        u64 magnitude = 0;
        for (const char *p = digits; p < end; p++) {
            if (*p < '0' || *p > '9') {
                decimal_integer = false;
                break;
            }
            u32 digit = (u32) (*p - '0');
            if (magnitude > ((u64) MAL_NUMBER_MAX_SAFE_INTEGER - digit) / 10u) {
                decimal_integer = false;
                break;
            }
            magnitude = magnitude * 10u + digit;
        }
        if (decimal_integer) {
            f64 number = negative ? -(f64) magnitude : (f64) magnitude;
            return mal_ops_number_value(number);
        }
    }

    return mal_ops_number_value(mal_number_parse_decimal(start, token_length));
}

MalValue mal_ops_string_units_to_number(const c16 *code_units, usize length) {
    // Nine unsigned decimal digits fit int32 without rounding or an ASCII copy.
    if (length != 0 && length <= 9) {
        u32 magnitude = 0;
        usize digits = 0;
        for (; digits < length; digits++) {
            u32 digit = (u32) code_units[digits] - '0';
            if (digit > 9) break;
            magnitude = magnitude * 10 + digit;
        }
        if (digits == length) return mal_value_from_i32((i32) magnitude);
    }
    usize start = 0;
    usize end = length;
    while (start < end && mal_ecma_is_string_whitespace(code_units[start])) start++;
    while (end > start && mal_ecma_is_string_whitespace(code_units[end - 1])) end--;
    usize token_length = end - start;
    byte stack_bytes[64];
    byte *bytes = token_length <= sizeof(stack_bytes) ? stack_bytes : malloc(token_length);
    if (bytes == nullptr) abort();
    MalValue result = mal_value_new_nan();
    for (usize i = 0; i < token_length; i++) {
        if (code_units[start + i] > 0x7F) goto done;
        bytes[i] = (byte) code_units[start + i];
    }
    result = mal_ops_ascii_to_number(bytes, token_length);
done:
    if (bytes != stack_bytes) free(bytes);
    return result;
}

MalValue mal_ops_string_range_to_number(MalString *string, usize offset, usize count) {
    MalStringSegment segment;
    if (mal_string_try_get_segment(string, offset, count, &segment)) {
        if (!segment.latin1) {
            return mal_ops_string_units_to_number(segment.utf16_units, count);
        }
        // Captured or split-out digits are the common operand; nine digits stay below 2^31.
        if (count != 0 && count <= 9) {
            u32 magnitude = 0;
            usize digits = 0;
            for (; digits < count; digits++) {
                u32 digit = (u32) segment.latin1_units[digits] - '0';
                if (digit > 9) break;
                magnitude = magnitude * 10 + digit;
            }
            if (digits == count) return mal_value_from_i32((i32) magnitude);
        }
        usize start = 0;
        usize end = count;
        while (start < end && mal_ecma_is_string_whitespace(segment.latin1_units[start])) start++;
        while (end > start && mal_ecma_is_string_whitespace(segment.latin1_units[end - 1])) end--;
        return mal_ops_ascii_to_number((const byte *) segment.latin1_units + start, end - start);
    }
    MalStringIterator iterator;
    mal_string_iterator_init(&iterator, string, offset, count);
    byte stack_bytes[64];
    byte *bytes = stack_bytes;
    usize capacity = sizeof(stack_bytes);
    usize length = 0;
    bool trailing_whitespace = false;
    MalValue result = mal_value_new_nan();
    while (mal_string_iterator_next(&iterator, &segment)) {
        for (usize i = 0; i < segment.length; i++) {
            c16 unit = mal_string_segment_code_unit_at(&segment, i);
            if (mal_ecma_is_string_whitespace(unit)) {
                if (length != 0) trailing_whitespace = true;
                continue;
            }
            if (trailing_whitespace || unit > 0x7F) goto done;
            if (length == capacity) {
                usize next_capacity = capacity * 2;
                byte *grown = bytes == stack_bytes
                    ? malloc(next_capacity) : realloc(bytes, next_capacity);
                if (grown == nullptr) abort();
                if (bytes == stack_bytes) memcpy(grown, bytes, length);
                bytes = grown;
                capacity = next_capacity;
            }
            bytes[length++] = (byte) unit;
        }
    }
    result = mal_ops_ascii_to_number(bytes, length);
done:
    mal_string_iterator_dispose(&iterator);
    if (bytes != stack_bytes) free(bytes);
    return result;
}

MalValue mal_ops_string_value_to_number(MalString *string) {
    i32 small;
    if (mal_ops_string_try_small_decimal(string, &small)) return mal_value_from_i32(small);
    return mal_ops_string_range_to_number(string, 0, string->length);
}

static MalValue mal_ops_string_to_number(MalValue value) {
    return mal_ops_string_value_to_number(mal_value_to_string(value));
}

// Every conversion that allocates or formats into a local buffer, out of line so the
// buffers' stack guard and frame stay off mal_ops_to_string's string and cache hits.
static __attribute__((noinline)) MalString *mal_ops_to_string_uncached(
    MalHeap *heap, MalValue value
) {
    if (mal_value_is_int32(value)) {
        i32 integer = mal_value_to_i32(value);
        MalVm *owner = nullptr;
        if ((u32) integer < MAL_SMALL_UINT_STRING_CACHE_CAPACITY) {
            owner = mal_vm_from_heap(heap);
            if (owner->small_uint_string_cache == nullptr) {
                owner->small_uint_string_cache = calloc(
                    MAL_SMALL_UINT_STRING_CACHE_CAPACITY,
                    sizeof(*owner->small_uint_string_cache));
                if (owner->small_uint_string_cache == nullptr) abort();
            }
        }
        u8 buffer[11];
        u8 *end = buffer + sizeof(buffer);
        u8 *cursor = mal_number_write_int32_digits(integer, end);
        // Digits fit an inline string; hashing them into the tiny-string cache costs
        // more than the cell it might share.
        MalString *string =
            mal_string_new_inline_latin1(heap, cursor, (usize) (end - cursor));
        if (owner != nullptr) {
            owner->small_uint_string_cache[integer] = string;
            u16 scan_limit = (u16) integer + 1;
            if (scan_limit > owner->small_uint_string_cache_scan_limit) {
                owner->small_uint_string_cache_scan_limit = scan_limit;
            }
        }
        return string;
    }

    if (mal_value_is_undefined(value)) {
        return mal_ops_string_from_ascii(heap, "undefined");
    }

    if (mal_value_is_null(value)) {
        return mal_ops_string_from_ascii(heap, "null");
    }

    if (mal_value_is_nan(value)) {
        return mal_ops_string_from_ascii(heap, "NaN");
    }

    if (value == MAL_VALUE_POSITIVE_INFINITY) {
        return mal_ops_string_from_ascii(heap, "Infinity");
    }

    if (value == MAL_VALUE_NEGATIVE_INFINITY) {
        return mal_ops_string_from_ascii(heap, "-Infinity");
    }

    // Number::toString(-0) is "0".
    if (value == MAL_VALUE_NEGATIVE_ZERO) {
        return mal_ops_string_from_ascii(heap, "0");
    }


    if (mal_value_is_bigint(value)) {
        return mal_bigint_operations()->to_string(heap, mal_value_to_bigint(value), 10);
    }

    if (mal_value_is_f64(value)) {
        f64 number = mal_value_to_f64(value);
        // Number::toString(±0) is "0".
        if (number == 0.0) {
            return mal_ops_string_from_ascii(heap, "0");
        }
        byte buffer[32];
        usize plain = mal_number_format_shortest_plain(number, buffer);
        if (plain != 0) return mal_string_new_ascii(heap, buffer, plain);
        i32 length = mal_number_format_shortest(number, (u8 *) buffer, (i32) sizeof(buffer));
        if (length <= 0 || length > (i32) sizeof(buffer)) {
            abort();
        }
        return mal_string_new_ascii(heap, buffer, (usize) length);
    }

    return mal_ops_string_from_ascii(heap, "[object Object]");
}

usize mal_ops_number_to_ascii(MalValue value, byte out[MAL_NUMBER_ASCII_CAPACITY]) {
    if (mal_value_is_int32(value)) {
        u8 *end = (u8 *) out + MAL_NUMBER_ASCII_CAPACITY;
        u8 *start = mal_number_write_int32_digits(mal_value_to_i32(value), end);
        usize length = (usize) (end - start);
        memmove(out, start, length);
        return length;
    }
    f64 number = mal_ops_number_as_f64(value);
    const char *word = number != number ? "NaN"
        : isinf(number) ? (number > 0 ? "Infinity" : "-Infinity")
        // Number::toString(±0) is "0".
        : number == 0.0 ? "0" : nullptr;
    if (word != nullptr) {
        usize length = strlen(word);
        memcpy(out, word, length);
        return length;
    }
    // The same formatter as mal_ops_to_string_uncached, so the text matches its spelling.
    usize plain = mal_number_format_shortest_plain(number, out);
    if (plain != 0) return plain;
    i32 length = mal_number_format_shortest(number, (u8 *) out, MAL_NUMBER_ASCII_CAPACITY);
    if (length <= 0 || length > MAL_NUMBER_ASCII_CAPACITY) abort();
    return (usize) length;
}

usize mal_ops_number_string_length(MalValue value) {
    if (mal_value_is_int32(value)) return mal_number_int32_decimal_length(mal_value_to_i32(value));
    byte text[MAL_NUMBER_ASCII_CAPACITY];
    return mal_ops_number_to_ascii(value, text);
}

// Out of line: inlined at its many mostly cold call sites, the hits would cost several
// kilobytes of text for the call they save.
__attribute__((noinline)) MalString *mal_ops_to_string(MalHeap *heap, MalValue value) {
    if (mal_value_is_string(value)) {
        return mal_value_to_string(value);
    }
    if (mal_value_is_boolean(value)) {
        return mal_intrinsic_hot_ascii(mal_vm_from_heap(heap),
            mal_value_to_boolean(value) ? MAL_HOT_KEY_TRUE : MAL_HOT_KEY_FALSE);
    }
    // Collection keys expose integral Numbers as doubles. Both representations
    // have the same decimal spelling and can share the VM's small integer strings.
    if (mal_value_is_f64(value)) {
        f64 number = mal_value_to_f64(value);
        if (number >= 0 && number < MAL_SMALL_UINT_STRING_CACHE_CAPACITY &&
            (f64) (i32) number == number) {
            value = mal_value_from_i32((i32) number);
        }
    }
    if (mal_value_is_int32(value) &&
        (u32) mal_value_to_i32(value) < MAL_SMALL_UINT_STRING_CACHE_CAPACITY) {
        MalString *const *cache = mal_vm_from_heap(heap)->small_uint_string_cache;
        if (cache != nullptr && cache[mal_value_to_i32(value)] != nullptr) {
            return cache[mal_value_to_i32(value)];
        }
    }
    return mal_ops_to_string_uncached(heap, value);
}

f64 mal_ops_to_number(MalValue value) {
    if (mal_value_is_int32(value)) {
        return mal_value_to_i32(value);
    }

    if (mal_value_is_f64(value)) {
        return mal_value_to_f64(value);
    }

    if (mal_value_is_nan(value)) {
        return NAN;
    }

    // Abstract ToNumber throws on BigInt, but Number(bigint) and the relational
    // operators rely on the numeric value; arithmetic/unary-plus paths that must
    // throw intercept BigInt before reaching here.
    if (mal_value_is_bigint(value)) {
        return mal_bigint_operations()->to_number(mal_value_to_bigint(value));
    }

    if (mal_value_is_null(value)) {
        return 0;
    }

    if (mal_value_is_boolean(value)) {
        return mal_value_to_boolean(value) ? 1 : 0;
    }

    if (mal_value_is_string(value)) {
        return mal_ops_to_f64(mal_ops_string_to_number(value));
    }

    return NAN;
}

static i32 mal_ops_to_i32(MalValue value) {
    if (mal_value_is_int32(value)) {
        return mal_value_to_i32(value);
    }

    return mal_ops_number_to_i32(mal_ops_to_number(value));
}

// The case of mal_ops_add_string_int32 whose text isn't Latin-1 in one leaf, out of line so
// that case keeps its registers. A rope takes the general path. A UTF-16 leaf can be a slice
// whose units all fit Latin-1; those narrow.
static __attribute__((noinline)) bool mal_ops_add_utf16_int32(
    MalHeap *heap, MalString *string, i32 integer, bool number_first, MalValue *out
) {
    MalStringSegment segment;
    if (!mal_string_try_get_segment(string, 0, string->length, &segment) || segment.latin1) return false;
    const c16 *units = segment.utf16_units;
    usize unit_count = segment.length;
    u8 buffer[11];
    const u8 *digits = mal_number_write_int32_digits(integer, buffer + sizeof(buffer));
    usize digit_count = (usize) (buffer + sizeof(buffer) - digits);
    usize length = unit_count + digit_count;
    bool latin1 = mal_utf16_units_fit_latin1(units, unit_count);
    if (length > (latin1 ? MAL_STRING_CELL_LATIN1_CODE_UNITS : MAL_STRING_CELL_CODE_UNITS)) {
        return false;
    }
    usize text_start = number_first ? digit_count : 0;
    usize digit_start = number_first ? 0 : unit_count;
    MalString *result;
    if (latin1) {
        result = mal_string_new_latin1_cell(heap, length);
        u8 *write = mal_string_inline_latin1(result);
        for (usize i = 0; i < unit_count; i++) write[text_start + i] = (u8) units[i];
        for (usize i = 0; i < digit_count; i++) write[digit_start + i] = digits[i];
    } else {
        result = mal_string_new_utf16_cell(heap, length);
        c16 *write = mal_string_inline_utf16(result);
        memcpy(write + text_start, units, unit_count * sizeof(c16));
        for (usize i = 0; i < digit_count; i++) write[digit_start + i] = digits[i];
    }
    *out = mal_value_from_string(result);
    return true;
}

/*
 * A result that isn't a few flat Latin-1 parts in one cell. A template copies its parts as well,
 * unless one at either end makes up most of a long result: that is how a loop grows a string,
 * whose steps then share what they have in common. The other parts become one string first.
 */
static __attribute__((noinline)) MalString *mal_ops_try_copy_int32_parts(
    MalHeap *heap, const MalValue *parts, i32 count, bool template
) {
    if (!template) return mal_string_try_copy_int32_parts(heap, parts, count);
    usize length = 0, longest = 0;
    i32 longest_at = 0;
    for (i32 i = 0; i < count; i++) {
        if (!mal_value_is_string(parts[i]) && !mal_value_is_int32(parts[i])) return nullptr;
        usize part_length = mal_value_is_int32(parts[i])
            ? mal_number_int32_decimal_length(mal_value_to_i32(parts[i]))
            : mal_value_to_string(parts[i])->length;
        length += part_length;
        if (part_length > longest) {
            longest = part_length;
            longest_at = i;
        }
    }
    if (length == longest) return nullptr;
    if (length <= MAL_STRING_CELL_LATIN1_CODE_UNITS || longest <= length / 2)
        return mal_string_try_copy_int32_parts(heap, parts, count);
    if (longest_at != 0 && longest_at != count - 1) return nullptr;
    // Allocation runs no collection, so the joined parts need no root.
    const MalValue *others = longest_at == 0 ? parts + 1 : parts;
    MalString *joined = count == 2 ? mal_ops_to_string(heap, others[0])
        : mal_ops_try_concat_int32_parts(heap, others, count - 1, false);
    if (joined == nullptr) return nullptr;
    MalString *grown = mal_value_to_string(parts[longest_at]);
    MalString *result;
    bool built = longest_at == 0 ? mal_string_append_checked(heap, grown, joined, &result)
        : mal_string_append_checked(heap, joined, grown, &result);
    return built ? result : nullptr;
}

static __attribute__((noinline)) MalString *mal_ops_try_measure_int32_parts(
    MalHeap *heap, const MalValue *parts, i32 count, bool template
) {
    usize length = 0;
    MalString *longest = nullptr;
    for (i32 i = 0; i < count; i++) {
        if (mal_value_is_int32(parts[i])) {
            length += mal_number_int32_decimal_length(mal_value_to_i32(parts[i]));
        } else if (mal_value_is_string(parts[i])) {
            MalString *string = mal_value_to_string(parts[i]);
            if (!string->latin1 || string->storage >= MAL_STRING_STORAGE_DEPENDENT)
                return mal_ops_try_copy_int32_parts(heap, parts, count, template);
            length += string->length;
            if (longest == nullptr || string->length > longest->length) longest = string;
        } else return nullptr;
        if (length > MAL_STRING_CELL_LATIN1_CODE_UNITS)
            return mal_ops_try_copy_int32_parts(heap, parts, count, template);
    }
    // The other parts are empty.
    if (longest != nullptr && longest->length == length) return longest;
    MalString *result = mal_string_new_latin1_cell(heap, length);
    u8 *cursor = mal_string_inline_latin1(result) + length;
    for (i32 i = count; i-- > 0;) {
        if (mal_value_is_int32(parts[i])) {
            cursor = mal_number_write_int32_digits(mal_value_to_i32(parts[i]), cursor);
        } else {
            const MalString *string = mal_value_to_string(parts[i]);
            cursor -= string->length;
            const u8 *units = string->storage == MAL_STRING_STORAGE_INLINE
                ? mal_string_inline_latin1(string) : string->latin1_units;
            if (string->length <= MAL_STRING_INLINE_LATIN1_CODE_UNITS)
                mal_string_copy_inline_latin1(cursor, units, string->length);
            else memcpy(cursor, units, string->length);
        }
    }
    return result;
}

/*
 * Most results are short, and writing one from its end on the stack looks at each part once.
 * One that turns out longer than the stack's text is measured before it gets its cell.
 */
MalString *mal_ops_try_concat_int32_parts(MalHeap *heap, const MalValue *parts, i32 count, bool template) {
    u8 text[64];
    u8 *const end = text + sizeof(text), *cursor = end;
    MalString *last = nullptr;
    for (i32 i = count; i-- > 0;) {
        MalValue part = parts[i];
        usize room = (usize) (cursor - text);
        if (mal_value_is_int32(part)) {
            if (room < sizeof("-2147483648") - 1) return mal_ops_try_measure_int32_parts(heap, parts, count, template);
            cursor = mal_number_write_int32_digits(mal_value_to_i32(part), cursor);
            continue;
        }
        if (!mal_value_is_string(part)) return nullptr;
        MalString *string = mal_value_to_string(part);
        usize length = string->length;
        if (!string->latin1 || string->storage >= MAL_STRING_STORAGE_DEPENDENT)
            return mal_ops_try_copy_int32_parts(heap, parts, count, template);
        if (length > room) return mal_ops_try_measure_int32_parts(heap, parts, count, template);
        if (cursor == end) last = string;
        const u8 *units = string->storage == MAL_STRING_STORAGE_INLINE
            ? mal_string_inline_latin1(string) : string->latin1_units;
        cursor -= length;
        if (length <= MAL_STRING_INLINE_LATIN1_CODE_UNITS) mal_string_copy_inline_latin1(cursor, units, length);
        else memcpy(cursor, units, length);
    }
    usize length = (usize) (end - cursor);
    // The other parts are empty.
    if (last != nullptr && last->length == length) return last;
    MalString *result = mal_string_new_latin1_cell(heap, length);
    u8 *units = mal_string_inline_latin1(result);
    if (length <= MAL_STRING_INLINE_LATIN1_CODE_UNITS) mal_string_copy_inline_latin1(units, cursor, length);
    else memcpy(units, cursor, length);
    return result;
}

MalString *mal_ops_try_concat_number_parts(MalHeap *heap, const MalValue *parts, i32 count) {
    const usize limit = MAL_STRING_CELL_LATIN1_CODE_UNITS;
    // Formatting forward into the stack sizes the result before its single allocation.
    u8 text[MAL_STRING_CELL_LATIN1_CODE_UNITS + MAL_NUMBER_ASCII_CAPACITY];
    usize length = 0;
    for (i32 i = 0; i < count; i++) {
        if (mal_ops_is_number(parts[i])) {
            length += mal_ops_number_to_ascii(parts[i], (byte *) text + length);
        } else if (mal_value_is_string(parts[i])) {
            const MalString *string = mal_value_to_string(parts[i]);
            if (!string->latin1 || string->storage >= MAL_STRING_STORAGE_DEPENDENT ||
                string->length > limit - length)
                return nullptr;
            const u8 *units = string->storage == MAL_STRING_STORAGE_INLINE
                ? mal_string_inline_latin1(string) : string->latin1_units;
            memcpy(text + length, units, string->length);
            length += string->length;
        } else return nullptr;
        if (length > limit) return nullptr;
    }
    MalString *result = mal_string_new_latin1_cell(heap, length);
    memcpy(mal_string_inline_latin1(result), text, length);
    return result;
}

/*
 * A flat string plus an int32, such as `"row" + i` or `i + "px"`, whose result fits
 * in its own cell. It is built in one copy, without the number's own string.
 */
bool mal_ops_add_string_int32(
    MalHeap *heap, MalValue left, MalValue right, MalValue *out
) {
    bool number_first = mal_value_is_int32(left);
    MalString *string = mal_value_to_string(number_first ? right : left);
    if (string->length == 0) {
        *out = mal_value_from_string(mal_ops_to_string(heap, number_first ? left : right));
        return true;
    }
    i32 integer = mal_value_to_i32(number_first ? left : right);
    usize digit_count = mal_number_int32_decimal_length(integer);
    usize text_length = string->length, length = text_length + digit_count;
    if (length > MAL_STRING_CELL_LATIN1_CODE_UNITS) return false;
    const u8 *text = mal_string_contiguous_latin1(string);
    if (text == nullptr) return mal_ops_add_utf16_int32(heap, string, integer, number_first, out);
    // Allocation runs no collection, so the units stay valid while the cell is filled.
    MalString *result = mal_string_new_latin1_cell(heap, length);
    u8 *units = mal_string_inline_latin1(result);
    mal_number_write_int32_digits(integer, units + (number_first ? digit_count : length));
    if (number_first) units += digit_count;
    if (text_length <= MAL_STRING_INLINE_LATIN1_CODE_UNITS) mal_string_copy_inline_latin1(units, text, text_length);
    else memcpy(units, text, text_length);
    *out = mal_value_from_string(result);
    return true;
}

bool mal_ops_add_checked(MalHeap *heap, MalValue left, MalValue right, MalValue *out) {
    if (mal_ops_try_add_string_int32(heap, left, right, out)) return true;
    if (mal_value_is_string(left) || mal_value_is_string(right)) {
        MalValue roots[] = {left, right};
        MalRootSpan span;
        mal_gc_root(&span, roots, countof(roots));
        bool ok = false;
        MalString *left_string = mal_ops_to_string(heap, left);
        if (left_string == nullptr) goto done;
        roots[0] = mal_value_from_string(left_string);
        MalString *right_string = mal_ops_to_string(heap, right);
        if (right_string == nullptr) goto done;
        roots[1] = mal_value_from_string(right_string);
        MalString *result;
        if (left_string->length == 0) {
            result = right_string;
            ok = true;
        } else if (right_string->length == 0) {
            result = left_string;
            ok = true;
        } else {
            ok = mal_string_append_checked(heap, left_string, right_string, &result);
        }
        if (ok) *out = mal_value_from_string(result);
    done:
        mal_gc_unroot(&span);
        return ok;
    }

    if (mal_value_is_int32(left) && mal_value_is_int32(right)) {
        // f64 sum keeps the result exact in int32 range and promotes to double
        // on overflow (spec ToNumber arithmetic), instead of wrapping.
        *out = mal_ops_number_value((f64) mal_value_to_i32(left) + (f64) mal_value_to_i32(right));
        return true;
    }

    *out = mal_ops_number_value(mal_ops_to_number(left) + mal_ops_to_number(right));
    return true;
}

static bool mal_ops_equal_bool(MalValue left, MalValue right) {
    if (mal_ops_strict_equal_bool(left, right)) {
        return true;
    }

    if (mal_value_is_nil(left) && mal_value_is_nil(right)) {
        return true;
    }

    if (mal_value_is_string(left) && mal_ops_is_number(right)) {
        return mal_ops_to_f64(mal_ops_string_to_number(left)) == mal_ops_to_f64(right);
    }

    if (mal_ops_is_number(left) && mal_value_is_string(right)) {
        return mal_ops_to_f64(left) == mal_ops_to_f64(mal_ops_string_to_number(right));
    }

    if (mal_value_is_bigint(left) && mal_ops_is_number(right)) {
        return mal_bigint_operations()->compare_number(mal_value_to_bigint(left), mal_ops_to_f64(right)) == 0;
    }
    if (mal_ops_is_number(left) && mal_value_is_bigint(right)) {
        return mal_bigint_operations()->compare_number(mal_value_to_bigint(right), mal_ops_to_f64(left)) == 0;
    }
    assert(!((mal_value_is_bigint(left) && mal_value_is_string(right)) ||
        (mal_value_is_string(left) && mal_value_is_bigint(right))));

    if (mal_value_is_boolean(left)) {
        return mal_ops_equal_bool(mal_value_from_i32(mal_value_to_boolean(left) ? 1 : 0), right);
    }

    if (mal_value_is_boolean(right)) {
        return mal_ops_equal_bool(left, mal_value_from_i32(mal_value_to_boolean(right) ? 1 : 0));
    }

    return false;
}

static bool mal_ops_relational_bool(MalValue left, MalValue right, i32 comparison) {
    i32 order;
    if (mal_value_is_string(left) && mal_value_is_string(right)) {
        order = mal_string_compare(mal_value_to_string(left), mal_value_to_string(right));
    } else if (mal_value_is_bigint(left) || mal_value_is_bigint(right)) {
        if (mal_value_is_bigint(left) && mal_value_is_bigint(right))
            order = mal_bigint_compare(mal_value_to_bigint(left), mal_value_to_bigint(right));
        else {
            assert(!mal_value_is_string(left) && !mal_value_is_string(right));
            bool bigint_left = mal_value_is_bigint(left);
            order = mal_bigint_operations()->compare_number(
                mal_value_to_bigint(bigint_left ? left : right),
                mal_ops_to_number(bigint_left ? right : left));
            if (order == 2) return false;
            if (!bigint_left) order = -order;
        }
    } else {
        f64 a = mal_ops_to_number(left), b = mal_ops_to_number(right);
        if (isnan(a) || isnan(b)) return false;
        order = a < b ? -1 : a > b ? 1 : 0;
    }
    switch (comparison) {
        case 0: return order < 0;
        case 1: return order <= 0;
        case 2: return order > 0;
        case 3: return order >= 0;
        default: abort();
    }
}

bool mal_ops_strict_equal_heap_contents(MalValue left, MalValue right) {
    if (mal_value_is_string(left) && mal_value_is_string(right)) {
        return mal_string_equals(mal_value_to_string(left), mal_value_to_string(right));
    }
    return mal_value_is_bigint(left) && mal_value_is_bigint(right) &&
        mal_bigint_compare(mal_value_to_bigint(left), mal_value_to_bigint(right)) == 0;
}

bool mal_ops_strict_equal_distinct(MalValue left, MalValue right) {
    if (mal_value_is_string(left)) {
        return mal_value_is_string(right) &&
            mal_string_equals(mal_value_to_string(left), mal_value_to_string(right));
    }
    if (mal_ops_is_number(left) && mal_ops_is_number(right)) {
        return mal_ops_number_as_f64(left) == mal_ops_number_as_f64(right);
    }
    return mal_value_is_heap(left) && mal_value_is_heap(right) &&
        mal_ops_strict_equal_heap_contents(left, right);
}

MalValue mal_ops_less_than(MalValue left, MalValue right) {
    return mal_value_new_boolean(mal_ops_relational_bool(left, right, 0));
}

MalValue mal_ops_less_equal(MalValue left, MalValue right) {
    return mal_value_new_boolean(mal_ops_relational_bool(left, right, 1));
}

MalValue mal_ops_greater_than(MalValue left, MalValue right) {
    return mal_value_new_boolean(mal_ops_relational_bool(left, right, 2));
}

MalValue mal_ops_greater_equal(MalValue left, MalValue right) {
    return mal_value_new_boolean(mal_ops_relational_bool(left, right, 3));
}

MalValue mal_ops_equal(MalValue left, MalValue right) {
    return mal_value_new_boolean(mal_ops_equal_bool(left, right));
}

MalValue mal_ops_not_equal(MalValue left, MalValue right) {
    return mal_value_new_boolean(!mal_ops_equal_bool(left, right));
}

MalValue mal_ops_strict_equal(MalValue left, MalValue right) {
    return mal_value_new_boolean(mal_ops_strict_equal_bool(left, right));
}

bool mal_ops_same_value(MalValue left, MalValue right) {
    // SameValue (7.2.10) differs from === only for Numbers: NaN equals NaN, and
    // +0 does not equal -0. Everything else (strings/BigInts by content, objects
    // by identity) matches strict equality.
    if (mal_ops_is_number(left) && mal_ops_is_number(right)) {
        f64 x = mal_ops_number_as_f64(left);
        f64 y = mal_ops_number_as_f64(right);
        if (x != x || y != y) {
            return (x != x) && (y != y);
        }
        if (x == 0.0 && y == 0.0) {
            return signbit(x) == signbit(y);
        }
        return x == y;
    }
    return mal_ops_strict_equal_bool(left, right);
}

MalValue mal_ops_strict_not_equal(MalValue left, MalValue right) {
    return mal_value_new_boolean(!mal_ops_strict_equal_bool(left, right));
}

MalValue mal_ops_subtract(MalValue left, MalValue right) {
    if (mal_value_is_int32(left) && mal_value_is_int32(right)) {
        return mal_ops_number_value((f64) mal_value_to_i32(left) - (f64) mal_value_to_i32(right));
    }

    return mal_ops_number_value(mal_ops_to_number(left) - mal_ops_to_number(right));
}

MalValue mal_ops_multiply(MalValue left, MalValue right) {
    if (mal_value_is_int32(left) && mal_value_is_int32(right)) {
        // f64 product is the spec result (it rounds beyond 2^53 just like JS);
        // the old int32 multiply silently wrapped.
        return mal_ops_number_value((f64) mal_value_to_i32(left) * (f64) mal_value_to_i32(right));
    }

    return mal_ops_number_value(mal_ops_to_number(left) * mal_ops_to_number(right));
}

MalValue mal_ops_divide(MalValue left, MalValue right) {
    return mal_ops_number_value(mal_ops_to_number(left) / mal_ops_to_number(right));
}

MalValue mal_ops_remainder(MalValue left, MalValue right) {
    return mal_ops_number_value(
        mal_number_remainder(mal_ops_to_number(left), mal_ops_to_number(right)));
}

MalValue mal_ops_exponentiate(MalValue left, MalValue right) {
    return mal_ops_number_value(
        mal_number_exponentiate(mal_ops_to_number(left), mal_ops_to_number(right)));
}

MalValue mal_ops_bit_and(MalValue left, MalValue right) {
    return mal_value_from_i32(mal_ops_to_i32(left) & mal_ops_to_i32(right));
}

MalValue mal_ops_bit_or(MalValue left, MalValue right) {
    return mal_value_from_i32(mal_ops_to_i32(left) | mal_ops_to_i32(right));
}

MalValue mal_ops_bit_xor(MalValue left, MalValue right) {
    return mal_value_from_i32(mal_ops_to_i32(left) ^ mal_ops_to_i32(right));
}

MalValue mal_ops_shift_left(MalValue left, MalValue right) {
    u32 result = (u32) mal_ops_to_i32(left) << (mal_ops_to_i32(right) & 0x1F);
    return mal_value_from_i32(mal_ops_u32_to_i32(result));
}

MalValue mal_ops_shift_right(MalValue left, MalValue right) {
    return mal_value_from_i32(mal_ops_to_i32(left) >> (mal_ops_to_i32(right) & 0x1F));
}

MalValue mal_ops_shift_right_unsigned(MalValue left, MalValue right) {
    u32 result = (u32) mal_ops_to_i32(left) >> (mal_ops_to_i32(right) & 0x1F);

    if ((result & (u32) MASK_UINT32_SIGN) == 0) {
        return mal_value_from_i32((i32) result);
    }

    return mal_value_from_f64(result);
}
