#pragma once

#include <math.h>
#include <string.h>
#if defined(__ARM_FEATURE_JCVT)
#include <arm_acle.h>
#endif
#include "./defaults.h"
#include "heap.h"
#include "heap_bigint.h"
#include "heap_string.h"
#include "value.h"

MalString *mal_ops_to_string(MalHeap *heap, MalValue value);
/** Every Number::toString spelling fits in this many ASCII units. */
#define MAL_NUMBER_ASCII_CAPACITY 32
/** Write Number::toString(value) for a Number `value` and return its length. */
usize mal_ops_number_to_ascii(MalValue value, byte out[MAL_NUMBER_ASCII_CAPACITY]);
/** Length of Number::toString(value) for a Number `value`, without allocating it. */
usize mal_ops_number_string_length(MalValue value);

// Rooted string and int32 parts can write a flat result directly. A null result leaves larger ropes or other primitives to the caller.
MalString *mal_ops_try_concat_int32_parts(MalHeap *heap, const MalValue *parts, i32 count, bool compact);
/**
 * Flat Latin-1 string and Number parts whose result fits one string cell, written with
 * each Number's spelling and no intermediate strings. A null result leaves the parts
 * to the general concatenation.
 */
MalString *mal_ops_try_concat_number_parts(MalHeap *heap, const MalValue *parts, i32 count, usize limit);

f64 mal_ops_to_number(MalValue value);
// Converts nonthrowing primitives without collection or user code; false leaves coercion to the caller.
bool mal_ops_try_primitive_to_number(MalValue value, f64 *number_out);

/** StringToNumber over an already selected UTF-16 span. */
MalValue mal_ops_string_units_to_number(const c16 *code_units, usize length);

/** StringToNumber over an in-bounds range without changing the string's storage. */
MalValue mal_ops_string_range_to_number(MalString *string, usize offset, usize length);

/**
 * The value of a flat Latin-1 string of one to nine ASCII digits after an optional
 * sign, the shape of most numeric text. StringToNumber, base-10 parseInt and
 * parseFloat agree on it, and it always fits an int32. Every other form, including
 * "-0", whitespace and ropes, returns false so callers keep their grammar.
 */
static inline bool mal_ops_string_try_small_decimal(const MalString *string, i32 *out) {
    u32 length = string->length;
    if (length - 1 >= 10 || !string->latin1 || string->storage >= MAL_STRING_STORAGE_DEPENDENT) {
        return false;
    }
    const u8 *units = string->storage == MAL_STRING_STORAGE_INLINE
        ? mal_string_inline_latin1(string) : string->latin1_units;
    u32 first_digit = units[0] == '-' || units[0] == '+';
    if (length - first_digit - 1 >= 9) return false;
    u32 magnitude = 0;
    for (u32 i = first_digit; i < length; i++) {
        u32 digit = (u32) units[i] - '0';
        if (digit > 9) return false;
        magnitude = magnitude * 10 + digit;
    }
    if (units[0] == '-') {
        if (magnitude == 0) return false;
        *out = -(i32) magnitude;
    } else {
        *out = (i32) magnitude;
    }
    MAL_PERF_COUNT(string_small_decimal_numbers);
    return true;
}

/** StringToNumber of a whole string; it runs no user code, cannot throw and never allocates. */
MalValue mal_ops_string_value_to_number(MalString *string);

#define MAL_NUMBER_MAX_SAFE_INTEGER 9007199254740991.0
#define MAL_NUMBER_MIN_SAFE_INTEGER (-MAL_NUMBER_MAX_SAFE_INTEGER)

/** Pure-number tails; callers perform observable ToNumber coercion separately. */
static inline f64 mal_ops_number_to_integer_or_infinity(f64 number) {
    // Every double of magnitude 2^52 or more is an integer or infinite. Below that a
    // signed conversion truncates exactly and yields +0 for (-1, 0), as the spec's
    // mathematical 0 requires, while trunc() is a library call on baseline x86-64.
    if (!(fabs(number) < 0x1p52)) return isnan(number) ? 0.0 : number;
    return (f64) (i64) number;
}

static inline f64 mal_ops_number_to_length(f64 number) {
    f64 integer = mal_ops_number_to_integer_or_infinity(number);
    if (integer <= 0.0) {
        return 0.0;
    }
    return integer > MAL_NUMBER_MAX_SAFE_INTEGER ? MAL_NUMBER_MAX_SAFE_INTEGER : integer;
}
/**
 * ToIntegerOrInfinity clamped to [-limit, limit], for 0 <= limit < 2^53.
 *
 * Index arguments take this path on every call, so it uses only comparisons and
 * one signed conversion: baseline x86-64 has no rounding instruction, which makes
 * trunc() a library call there, and its unsigned conversions take several steps.
 */
static inline i64 mal_ops_number_to_clamped_integer(f64 number, i64 limit) {
    f64 bound = (f64) limit;
    // Selects rather than branches; NaN passes both and converts to 0 below.
    f64 clamped = bound < number ? bound : number;
    clamped = clamped < -bound ? -bound : clamped;
    return clamped == clamped ? (i64) clamped : 0;
}

/** ToIntegerOrInfinity clamped to [0, length], for 0 <= length < 2^53. */
static inline i64 mal_ops_number_clamp_index(f64 number, i64 length) {
    i64 index = mal_ops_number_to_clamped_integer(number, length);
    return index < 0 ? 0 : index;
}

/** ToIntegerOrInfinity followed by relative indexing and a [0, length] clamp. */
static inline i64 mal_ops_number_clamp_relative(f64 number, i64 length) {
    i64 relative = mal_ops_number_to_clamped_integer(number, length);
    return relative < 0 ? relative + length : relative;
}
/** Unsigned modulo 2^width conversion; width must be in [1, 32]. */
u64 mal_ops_number_to_uint_width(f64 number, u32 width);
u32 mal_ops_number_to_uint32(f64 number);

static inline bool mal_number_is_truthy(f64 value) {
    return value != 0.0 && !isnan(value);
}

static inline f64 mal_number_sign(f64 value) {
    return value > 0.0 ? 1.0 : (value < 0.0 ? -1.0 : value);
}

static inline f64 mal_number_round(f64 value) {
    // Adding 0.5 first can round twice; preserve signed zero and integral large values.
    if (!(fabs(value) < 0x1p52) || value == 0.0) return value;
    if (value >= -0.5 && value < 0.0) return -0.0;
    f64 lower = floor(value);
    return value - lower < 0.5 ? lower : lower + 1.0;
}

static inline f64 mal_number_min_max(f64 left, f64 right, bool maximum) {
    // C fmin/fmax can discard NaN and do not guarantee the required signed zero.
    if (isnan(left) || isnan(right)) return NAN;
    if (left == 0.0 && right == 0.0) {
        bool negative = maximum ? signbit(left) && signbit(right) : signbit(left) || signbit(right);
        return negative ? -0.0 : 0.0;
    }
    return maximum ? (left > right ? left : right) : (left < right ? left : right);
}

/**
 * Number::remainder (JS `%`). Semantically `fmod`, but libm `fmod` dominates any
 * modulo-heavy loop. A finite dividend smaller in magnitude than the divisor is
 * already the exact remainder; otherwise, real code overwhelmingly uses integer
 * operands (indices, hashes, ring buffers), which can take a native integer `%`.
 * Guarded to |operand| <= 2^53 so the double→int64 cast is exact and can't
 * overflow (which rules out the INT64_MIN % -1 UB), and a zero dividend returns
 * the input to preserve -0 (sign of the dividend). Kept `static inline`
 * (value_ops.h reaches both the runtime and the emitted C) so the native `%` path
 * inlines in hot loops. Everything else defers to fmod.
 */
static inline __attribute__((always_inline)) f64 mal_number_remainder(f64 a, f64 b) {
    // This test comes first: a running total kept below its modulus, such as
    // `sum = (sum + x) % MOD`, then carries no integer conversion or division on its
    // loop-carried path, only a predictable compare.
    if (fabs(a) < fabs(b)) {
        return a;
    }
    // Emitted code divides by constants such as `x % 4`. A positive int32 constant
    // lets an int32-valued dividend take a 32-bit remainder, which cannot overflow;
    // a zero result keeps the dividend's sign, so -4 % 4 is -0.
    if (__builtin_constant_p(b) && b >= 1.0 && b <= INT32_MAX && b == (f64) (i32) b &&
        a >= INT32_MIN && a <= INT32_MAX) {
        i32 integer = (i32) a;
        if ((f64) integer == a) {
            i32 remainder = integer % (i32) b;
            return remainder == 0 ? (signbit(a) ? -0.0 : 0.0) : (f64) remainder;
        }
    }
    if (b != 0.0 && a >= -9007199254740992.0 && a <= 9007199254740992.0 && b >= -9007199254740992.0 &&
        b <= 9007199254740992.0) {
        i64 ia = (i64) a;
        i64 ib = (i64) b;
        if ((f64) ia == a && (f64) ib == b) {
            if (ia == 0) {
                return a; // ±0 dividend: the result is the dividend, keeping its sign
            }
            i64 r = ia % ib;
            // A zero remainder takes the sign of the dividend (ECMAScript
            // Number::remainder / IEEE 754); the integer 0 would otherwise be +0.
            return r == 0 ? (ia < 0 ? -0.0 : 0.0) : (f64) r;
        }
    }
    return fmod(a, b);
}

/** Number::exponentiate for operands that have already passed ToNumeric. */
static inline f64 mal_number_exponentiate(f64 base, f64 exponent) {
    // Number::exponentiate differs from C pow for these two cases.
    if (isnan(exponent) || (isinf(exponent) && (base == 1.0 || base == -1.0))) {
        return NAN;
    }
    return pow(base, exponent);
}

/**
 * Whether the value is a JS Number, and the f64 recovery of a value already known
 * to be one (precondition: mal_ops_is_number). Every double is stored as its own
 * bits and int32 is the lowest boxed class, so both are a single compare.
 * mal_ops_number_as_f64 matches mal_ops_to_number on Numbers.
 */
static inline bool mal_ops_is_number(MalValue value) {
    return value < MAL_VALUE_STATIC;
}

static inline f64 mal_ops_number_as_f64(MalValue value) {
    return __builtin_expect(value < MAL_VALUE_TAG_BASE, 1)
        ? mal_value_to_f64(value) : (f64) (i32) (u32) (value & MASK_INT32);
}

static inline bool mal_ops_try_bigint_wrap_f64(f64 number, u64 *bits) {
    /* Check the range before the signed cast; NaN fails the same comparisons. */
    if (!(number > -0x1p63 && number < 0x1p63)) return false;
    i64 integer = (i64) number;
    if ((f64) integer != number) return false;
    *bits = (u64) integer;
    return true;
}

static inline bool mal_ops_try_bigint_wrap_value(MalValue value, u64 *bits) {
    if (mal_value_is_int32(value)) {
        *bits = (u64) (i64) mal_value_to_i32(value);
        return true;
    }
    return mal_ops_is_number(value) &&
        mal_ops_try_bigint_wrap_f64(mal_value_to_f64(value), bits);
}

typedef struct {
    MalValue number;
    MalValue double_value;
} MalNumberTagLimits;

static const MalNumberTagLimits MAL_NUMBER_TAG_LIMITS = {
    .number = MAL_VALUE_STATIC,
    .double_value = MAL_VALUE_TAG_BASE,
};

static inline MalNumberTagLimits mal_ops_loop_number_tag_limits(void) {
    MalNumberTagLimits limits = MAL_NUMBER_TAG_LIMITS;
#if defined(__clang__) && defined(__aarch64__)
    // AArch64 Clang can rematerialize these compare operands on every iteration.
    // Make their values opaque once at loop entry so the compares reuse registers.
    __asm__("" : "+r"(limits.number), "+r"(limits.double_value));
#endif
    return limits;
}

static inline __attribute__((always_inline)) bool mal_ops_try_number_as_f64_with_limits(
    MalValue value, f64 *out, MalNumberTagLimits limits
) {
    if (value >= limits.number) return false;
    *out = __builtin_expect(value < limits.double_value, 1)
        ? mal_value_to_f64(value) : (f64) mal_value_to_i32(value);
    return true;
}

/** Classify and decode one Number without retaining its boxed form across a guard join. */
static inline __attribute__((always_inline)) bool mal_ops_try_number_as_f64(MalValue value, f64 *out) {
    return mal_ops_try_number_as_f64_with_limits(value, out, MAL_NUMBER_TAG_LIMITS);
}

/** Reinterpret a uint32 result as the corresponding signed two's-complement value. */
static inline i32 mal_ops_u32_to_i32(u32 value) {
    return value <= 2147483647u ? (i32) value : (i32) ((i64) value - 4294967296ll);
}

// Safe-integer loop regions compute in i64 while every value stays within
// Number.MAX_SAFE_INTEGER and is never -0, where integer and double results agree.
// A helper that returns false leaves the result to the double path.
#define MAL_SAFE_INTEGER_MAX INT64_C(9007199254740991)

static inline bool mal_safe_integer_admit(f64 value, i64 *out) {
    if (!(value >= -9007199254740991.0 && value <= 9007199254740991.0)) return false;
    i64 integer = (i64) value;
    if ((f64) integer != value || (integer == 0 && signbit(value))) return false;
    *out = integer;
    return true;
}

/** Admit without coercion, retaining an int32 payload instead of widening it first. */
static inline bool mal_safe_integer_value_admit(MalValue value, i64 *out) {
    if (value >= MAL_VALUE_TAG_BASE) {
        if (value >= MAL_VALUE_STATIC) return false;
        *out = mal_value_to_i32(value);
        return true;
    }
    return mal_safe_integer_admit(mal_value_to_f64(value), out);
}

/**
 * Admit a loaded element holding a signed or unsigned 32-bit integer, the values
 * ToInt32 and ToUint32 produce. Unlike a wider safe integer, its bounded range spares
 * the sums and differences it feeds their overflow checks.
 */
static inline __attribute__((always_inline)) bool mal_integer_element_admit(
    MalValue value, i64 *out
) {
    if (__builtin_expect(mal_value_is_int32(value), 1)) {
        *out = mal_value_to_i32(value);
        return true;
    }
    // Boxing gives int32-range integers int32 tags, which leaves the unsigned range above
    // them to doubles; any other double restarts the iteration.
    f64 number = mal_value_to_f64(value);
    if (!(value < MAL_VALUE_TAG_BASE && number >= 2147483648.0 && number <= 4294967295.0 &&
            number == trunc(number))) {
        return false;
    }
    *out = (i64) (u32) number;
    return true;
}

static inline bool mal_safe_integer_fits(i64 value, i64 *out) {
    if (value > MAL_SAFE_INTEGER_MAX || value < -MAL_SAFE_INTEGER_MAX) return false;
    *out = value;
    return true;
}

static inline bool mal_safe_integer_add(i64 left, i64 right, i64 *out) {
    return mal_safe_integer_fits(left + right, out);
}

static inline bool mal_safe_integer_sub(i64 left, i64 right, i64 *out) {
    return mal_safe_integer_fits(left - right, out);
}

static inline bool mal_safe_integer_mul(i64 left, i64 right, i64 *out) {
    i64 product;
    // A zero product with a negative factor is -0.
    if (__builtin_mul_overflow(left, right, &product) ||
        (product == 0 && (left < 0 || right < 0))) {
        return false;
    }
    return mal_safe_integer_fits(product, out);
}

static inline bool mal_safe_integer_div(i64 left, i64 right, i64 *out) {
    if (right == 0 || left % right != 0 || (left == 0 && right < 0)) return false;
    *out = left / right;
    return true;
}

static inline bool mal_safe_integer_rem(i64 left, i64 right, i64 *out) {
    if (right == 0) return false;
    i64 remainder = left % right;
    if (remainder == 0 && left < 0) return false;
    *out = remainder;
    return true;
}

/* The caller proves the exact product is within +/-2^52 and cannot be negative zero.
 * Every signed 54-bit integer is exactly representable as a double, so the C
 * optimizer can cancel a later conversion back to integer. */
static inline f64 mal_exact_i32_product(i32 left, i32 right) {
#if defined(__BITINT_MAXWIDTH__) && __BITINT_MAXWIDTH__ >= 54
    return (f64) ((_BitInt(54)) left * right);
#else
    return (f64) ((i64) left * right);
#endif
}

/** ToInt32 of a safe integer: its value modulo 2^32 in two's complement. */
static inline i32 mal_safe_integer_to_i32(i64 value) {
    return mal_ops_u32_to_i32((u32) (u64) value);
}

/** ToInt32 of a Number proven to be an exact safe integer. */
static inline i32 mal_safe_integer_number_to_i32(f64 number) {
#if defined(__ARM_FEATURE_JCVT)
    return __jcvt(number);
#else
    return mal_safe_integer_to_i32((i64) number);
#endif
}

/** ToInt32 for a value already known to be a JS Number. */
static inline i32 mal_ops_number_to_i32(f64 number) {
#if defined(__ARM_FEATURE_JCVT)
    // FJCVTZS is ToInt32 in one instruction, including the modulo wrap, NaN and infinities.
    return __jcvt(number);
#else
    // In-range finite values need only C's truncating conversion. This is the
    // overwhelmingly common case for native bitwise code (indices, counters,
    // flags), and avoids the general ToUint32 fmod/ldexp path. Comparisons also
    // reject NaN and infinities; keep the bounds conservative so the cast is
    // always defined by C.
    if (number >= -2147483648.0 && number <= 2147483647.0) {
        return (i32) number;
    }
    // Wider integers wrap exactly through i64, e.g. hash loops such as `h * 33 | 0`.
    if (number > -0x1p63 && number < 0x1p63) {
        return mal_ops_u32_to_i32((u32) (u64) (i64) number);
    }
    return mal_ops_u32_to_i32(mal_ops_number_to_uint32(number));
#endif
}

/**
 * ToInt32 kept out of line for compiled code whose int32 guard failed. A branch whose
 * cold side is plain arithmetic is if-converted into a select, which puts the double
 * conversions on the loop's dependency chain even while the guard always holds.
 */
__attribute__((cold, noinline)) i32 mal_ops_number_to_i32_cold(f64 number);

/**
 * ToInt32 of a boxed Number; an int32-tagged value already is its own result. This
 * stays a select rather than a branch on the tag: values such as `hash >>> 0` alternate
 * between int32 tags and doubles, which a branch would mispredict.
 */
static inline i32 mal_ops_number_value_to_i32(MalValue value) {
    return value >= MAL_VALUE_TAG_BASE
        ? (i32) (u32) (value & MASK_INT32)
        : mal_ops_number_to_i32(mal_value_to_f64(value));
}

/**
 * ToInt32 of a boxed Number expected to carry an int32 tag, such as the running
 * state of `seed = Math.imul(seed, a) + b | 0`. The tag extraction costs nothing on
 * the loop's dependency chain, where the select above waits for its double conversion;
 * a double converts out of line, and a mix of both pays for mispredicted branches.
 */
static inline i32 mal_ops_int32_tagged_number_to_i32(MalValue value) {
    if (__builtin_expect(value >= MAL_VALUE_TAG_BASE, 1)) return (i32) (u32) (value & MASK_INT32);
    return mal_ops_number_to_i32_cold(mal_value_to_f64(value));
}

/**
 * Box a f64 as an int32 when integral and in range, else as f64/NaN. Kept
 * `static inline` (value_ops.h reaches both the runtime and the emitted C) so the
 * native-C backend's boundary boxing inlines in the hot loop instead of a cross-TU
 * call per boxed arithmetic result — and so `mal_ops_number_as_f64` composed with
 * it (a chained guarded-numeric op re-boxing then re-unboxing) can fold to identity.
 */
static inline __attribute__((always_inline)) MalValue mal_ops_number_value(f64 value) {
    if (value >= INT32_MIN && value <= INT32_MAX) {
        i32 integer = (i32) value;
        if ((f64) integer == value && (integer != 0 || !signbit(value))) {
            return mal_value_from_i32(integer);
        }
    }

    return mal_value_from_f64_convert_nan(value);
}

/** Number::remainder of an int32 dividend by a positive int32 divisor, which cannot
 * overflow. A zero result keeps the dividend's sign, so -4 % 4 is -0. */
static inline __attribute__((always_inline)) MalValue mal_ops_int32_remainder_by_positive(
    i32 dividend, i32 divisor
) {
    i32 remainder = dividend % divisor;
    return remainder != 0 || dividend >= 0
        ? mal_value_from_i32(remainder) : mal_value_from_f64(-0.0);
}

/** Add two values already proven to be JS Numbers without coercion. */
static inline MalValue mal_ops_add_numbers(MalValue left, MalValue right) {
    if (mal_value_is_int32(left) && mal_value_is_int32(right)) {
        i64 result = (i64) mal_value_to_i32(left) + (i64) mal_value_to_i32(right);
        return result >= INT32_MIN && result <= INT32_MAX
            ? mal_value_from_i32((i32) result)
            : mal_ops_number_value((f64) result);
    }

    return mal_ops_number_value(
        mal_ops_number_as_f64(left) + mal_ops_number_as_f64(right));
}

/** Strict equality of two distinct heap words: only String or BigInt contents can match. */
bool mal_ops_strict_equal_heap_contents(MalValue left, MalValue right);

/**
 * Canonical Strict Equality Comparison (7.2.15). String comparison may flatten.
 * Kept small enough to inline; content comparison stays out of line.
 */
static inline bool mal_ops_strict_equal_bool(MalValue left, MalValue right) {
    // Numbers compare by value (NaN and signed zeros); every other kind has one encoding per identity.
    if (mal_ops_is_number(left) && mal_ops_is_number(right)) {
        return mal_ops_number_as_f64(left) == mal_ops_number_as_f64(right);
    }
    if (left == right) return true;
    return mal_value_is_heap(left) && mal_value_is_heap(right) &&
        mal_ops_strict_equal_heap_contents(left, right);
}

/** Strict equality of two different words: only Numbers and heap contents can still match. */
bool mal_ops_strict_equal_distinct(MalValue left, MalValue right);

/**
 * Strict equality where generated code knows neither operand's kind. Every such
 * site expands this, so only identical words, objects and two int32s answer inline.
 */
static inline bool mal_ops_strict_equal_boxed(MalValue left, MalValue right) {
    // NaN is the only word that is not strictly equal to itself.
    if (left == right) return left != MAL_VALUE_NAN;
    // An object equals only its own word; only Numbers and String or BigInt contents compare.
    if (mal_value_is_object(left) || mal_value_is_object(right)) return false;
    if ((left & MAL_VALUE_CLASS_MASK) == MAL_VALUE_INT32 &&
        (right & MAL_VALUE_CLASS_MASK) == MAL_VALUE_INT32) {
        return false;
    }
    // Two Strings, as an id lookup compares, settle lengths and atoms inline.
    if (mal_value_is_string(left) && mal_value_is_string(right)) {
        return mal_string_equals(mal_value_to_string(left), mal_value_to_string(right));
    }
    return mal_ops_strict_equal_distinct(left, right);
}

// The caller proves constant is a String of length units; value can have any kind.
static inline __attribute__((always_inline)) bool mal_ops_strict_equal_string_constant(
    MalValue value, MalValue constant, u32 length
) {
    if (!mal_value_is_string(value)) return false;
    return mal_string_equals_constant(
        mal_value_to_string(value), mal_value_to_string(constant), length);
}

/** Returns false without allocating when string concatenation exceeds the engine limit. */
bool mal_ops_add_checked(MalHeap *heap, MalValue left, MalValue right, MalValue *out);
/** `+` of a flat string and an int32 whose result fits a string cell; false otherwise. */
bool mal_ops_add_string_int32(MalHeap *heap, MalValue left, MalValue right, MalValue *out);

static inline bool mal_ops_try_add_string_int32(
    MalHeap *heap, MalValue left, MalValue right, MalValue *out
) {
    if (!(mal_value_is_int32(left) ? mal_value_is_string(right)
            : mal_value_is_int32(right) && mal_value_is_string(left))) {
        return false;
    }
    return mal_ops_add_string_int32(heap, left, right, out);
}

MalValue mal_ops_subtract(MalValue left, MalValue right);

MalValue mal_ops_multiply(MalValue left, MalValue right);

MalValue mal_ops_divide(MalValue left, MalValue right);

MalValue mal_ops_remainder(MalValue left, MalValue right);

MalValue mal_ops_exponentiate(MalValue left, MalValue right);

MalValue mal_ops_bit_and(MalValue left, MalValue right);

MalValue mal_ops_bit_or(MalValue left, MalValue right);

MalValue mal_ops_bit_xor(MalValue left, MalValue right);

MalValue mal_ops_shift_left(MalValue left, MalValue right);

MalValue mal_ops_shift_right(MalValue left, MalValue right);

MalValue mal_ops_shift_right_unsigned(MalValue left, MalValue right);

/** Primitive comparisons excluding BigInt/String pairs, which need VM-owned parsing. */
MalValue mal_ops_less_than(MalValue left, MalValue right);

MalValue mal_ops_less_equal(MalValue left, MalValue right);

MalValue mal_ops_greater_than(MalValue left, MalValue right);

MalValue mal_ops_greater_equal(MalValue left, MalValue right);

MalValue mal_ops_equal(MalValue left, MalValue right);

MalValue mal_ops_not_equal(MalValue left, MalValue right);

MalValue mal_ops_strict_equal(MalValue left, MalValue right);

/** Spec SameValue (7.2.10): like ===, but NaN equals NaN and +0 differs from -0. */
bool mal_ops_same_value(MalValue left, MalValue right);

MalValue mal_ops_strict_not_equal(MalValue left, MalValue right);
