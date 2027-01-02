#include "builtin_members.h"
#include "builtin_number.h"

#include <float.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

#include "builtin_intl.h"
#include "ecma_whitespace.h"
#include "gc.h"
#include "heap_string.h"
#include "mal_number_format.h"
#include "number_text.h"
#include "primitive_wrapper_object.h"
#include "perf_stats.h"
#include "value_ops.h"
#include "vm.h"
#include "vm_ops.h"

typedef struct MalBuiltinNumberInput {
    const MalString *source;
    usize offset, length, segment_start;
    bool contiguous;
    MalStringSegment segment;
    MalStringIterator iterator;
} MalBuiltinNumberInput;

static void mal_builtin_number_input_init(
    MalBuiltinNumberInput *input, const MalString *source, usize offset, usize length
) {
    *input = (MalBuiltinNumberInput) {.source = source, .offset = offset, .length = length};
    input->contiguous = mal_string_try_get_segment(source, offset, length, &input->segment);
    if (!input->contiguous) mal_string_iterator_init(&input->iterator, source, offset, length);
}

// Prefix lookahead can rewind, but borrowed rope leaves never cross collection or JS reentry.
static c16 mal_builtin_number_input_at(MalBuiltinNumberInput *input, usize index) {
    if (input->contiguous) return mal_string_segment_code_unit_at(&input->segment, index);
    if (index < input->segment_start) {
        mal_string_iterator_dispose(&input->iterator);
        mal_string_iterator_init(&input->iterator, input->source, input->offset + index, input->length - index);
        input->segment_start = index;
        input->segment.length = 0;
    }
    while (index >= input->segment_start + input->segment.length) {
        input->segment_start += input->segment.length;
        if (!mal_string_iterator_next(&input->iterator, &input->segment)) abort();
    }
    return mal_string_segment_code_unit_at(&input->segment, index - input->segment_start);
}

static void mal_builtin_number_input_dispose(MalBuiltinNumberInput *input) {
    if (!input->contiguous) mal_string_iterator_dispose(&input->iterator);
}

// The longest decimal prefix of the units from `start` up to `length`.
static f64 mal_builtin_parse_decimal_units(MalBuiltinNumberInput *units, usize start, usize length) {
    if (units->contiguous && units->segment.latin1) {
        const byte *text = (const byte *) units->segment.latin1_units + start;
        return mal_number_parse_decimal_prefix(text, length - start);
    }

    // Stage only the ASCII grammar characters; any other unit ends the prefix.
    byte stack_buffer[64];
    byte *buffer = stack_buffer;
    usize capacity = sizeof(stack_buffer);
    usize token_length = 0;
    for (usize i = start; i < length; i++) {
        c16 unit = mal_builtin_number_input_at(units, i);
        if (!((unit >= '0' && unit <= '9') || unit == '.' || unit == 'e' || unit == 'E' ||
              unit == '+' || unit == '-')) {
            break;
        }
        if (token_length == capacity) {
            usize grown = capacity * 2;
            byte *next = buffer == stack_buffer ? malloc(grown) : realloc(buffer, grown);
            if (next == nullptr) abort();
            if (buffer == stack_buffer) memcpy(next, stack_buffer, token_length);
            buffer = next;
            capacity = grown;
        }
        buffer[token_length++] = (byte) unit;
    }
    f64 value = mal_number_parse_decimal_prefix(buffer, token_length);
    if (buffer != stack_buffer) {
        free(buffer);
    }
    return value;
}

// Up to here, another digit in any radix still fits a u64.
#define MAL_PARSE_INT_EXACT_LIMIT ((UINT64_MAX - 35) / 36)

/** The value of each Latin-1 unit as a digit in radix 36, or a greater number. */
static const u8 mal_builtin_digits[256] = {
    [0 ... '0' - 1] = UINT8_MAX,
    ['0'] = 0, 1, 2, 3, 4, 5, 6, 7, 8, 9,
    ['9' + 1 ... 'A' - 1] = UINT8_MAX,
    ['A'] = 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35,
    ['Z' + 1 ... 'a' - 1] = UINT8_MAX,
    ['a'] = 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35,
    ['z' + 1 ... UINT8_MAX] = UINT8_MAX,
};

static inline u32 mal_builtin_digit(c16 unit) {
    return unit <= UINT8_MAX ? mal_builtin_digits[unit] : UINT8_MAX;
}

static f64 mal_builtin_parse_int_units(MalBuiltinNumberInput *units, i32 radix) {
    usize length = units->length;
    usize i = 0;
    while (i < length && mal_ecma_is_string_whitespace(mal_builtin_number_input_at(units, i))) {
        i++;
    }

    f64 sign = 1;
    if (i < length) {
        c16 unit = mal_builtin_number_input_at(units, i);
        if (unit == '+' || unit == '-') {
            sign = unit == '-' ? -1 : 1;
            i++;
        }
    }

    bool strip_prefix = true;
    if (radix != 0) {
        if (radix < 2 || radix > 36) {
            return NAN;
        }
        strip_prefix = radix == 16;
    } else {
        radix = 10;
    }

    if (strip_prefix && i + 1 < length && mal_builtin_number_input_at(units, i) == '0') {
        c16 marker = mal_builtin_number_input_at(units, i + 1);
        if (marker == 'x' || marker == 'X') {
            i += 2;
            radix = 16;
        }
    }

    // A sum that fits rounds once on conversion. What follows it in a radix that is a power
    // of two only moves the point and can break a tie, a decimal text goes to the decimal
    // parser, and the specification lets the other radixes approximate.
    const usize digits = i;
    bool binary = (radix & (radix - 1)) == 0;
    u64 exact = 0;
    f64 value = 0;
    u64 skipped = 0;
    bool remainder = false;
    for (; i < length; i++) {
        u32 digit = mal_builtin_digit(mal_builtin_number_input_at(units, i));
        if (digit >= (u32) radix) break;
        if (skipped == 0 && exact <= MAL_PARSE_INT_EXACT_LIMIT) {
            exact = exact * (u32) radix + digit;
            continue;
        }
        if (skipped++ == 0) value = (f64) exact;
        if (binary) remainder = remainder || digit != 0;
        else if (radix != 10) value = value * radix + digit;
    }

    if (i == digits) return NAN;
    if (skipped == 0) value = (f64) exact;
    else if (radix == 10) value = mal_builtin_parse_decimal_units(units, digits, i);
    else if (binary) {
        u64 shift = skipped * (u64) __builtin_ctz((u32) radix);
        value = shift > DBL_MAX_EXP ? INFINITY : ldexp((f64) (exact | remainder), (int) shift);
    }
    return sign * value;
}

static f64 mal_builtin_parse_float_units(MalBuiltinNumberInput *units) {
    usize length = units->length;
    usize start = 0;
    while (start < length && mal_ecma_is_string_whitespace(mal_builtin_number_input_at(units, start))) {
        start++;
    }
    if (start == length) return NAN;

    usize cursor = start;
    if (cursor < length) {
        c16 unit = mal_builtin_number_input_at(units, cursor);
        if (unit == '+' || unit == '-') cursor++;
    }

    static const byte infinity[] = "Infinity";
    if (length - cursor >= sizeof(infinity) - 1) {
        bool matches = true;
        for (usize i = 0; i < sizeof(infinity) - 1; i++) {
            if (mal_builtin_number_input_at(units, cursor + i) != (c16) infinity[i]) {
                matches = false;
                break;
            }
        }
        if (matches) {
            return cursor > start && mal_builtin_number_input_at(units, start) == '-'
                ? -INFINITY
                : INFINITY;
        }
    }

    return mal_builtin_parse_decimal_units(units, start, length);
}

/**
 * Number(value): ToNumeric the argument (BigInt folds to its numeric value,
 * Symbol throws), boxing into a wrapper when constructed with new.
 */
static MalValue mal_builtin_number_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) callee;
    MalValue number;
    if (arg_count == 0) {
        number = mal_value_from_i32(0);
    } else if (mal_value_is_symbol(args[0])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert a Symbol value to a number");
        return mal_value_new_undefined();
    } else if (mal_value_is_object(args[0])) {
        // Number(object) uses ToNumeric, not ToNumber: an object whose numeric
        // primitive is a BigInt is accepted by the Number constructor. Preserve
        // the exact Number primitive returned by the shared coercion path, and
        // convert only a BigInt result to its f64 numeric value.
        MalValue numeric;
        if (!mal_vm_to_numeric(vm, args[0], &numeric)) {
            return mal_value_new_undefined();
        }
        number = mal_value_is_bigint(numeric)
            ? mal_ops_number_value(mal_ops_to_number(numeric))
            : numeric;
    } else if (mal_ops_is_number(args[0])) {
        // Number(number) is an exact primitive identity, including NaN, -0,
        // and infinities. Construction still stores that primitive in a fresh
        // wrapper below.
        number = args[0];
    } else if (mal_value_is_string(args[0])) {
        number = mal_ops_string_value_to_number(mal_value_to_string(args[0]));
    } else {
        number = mal_ops_number_value(mal_ops_to_number(args[0]));
    }

    if (mal_value_is_undefined(new_target)) {
        return number;
    }

    MalValue roots[2] = {
        number,
        mal_value_new_undefined(),
    };
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, 2);
    MalObject *prototype;
    if (!mal_vm_get_prototype_from_constructor(
            vm, new_target, MAL_INTRINSIC_NUMBER_PROTOTYPE, &prototype)) {
        mal_gc_unroot(&root_span);
        return mal_value_new_undefined();
    }
    roots[1] = mal_value_from_object(prototype);

    MalValue result = mal_value_from_primitive_wrapper(mal_primitive_wrapper_object_new(
        &vm->heap,
        mal_value_to_object(roots[1]),
        MAL_PRIMITIVE_WRAPPER_NUMBER,
        roots[0]
    ));
    mal_gc_unroot(&root_span);
    return result;
}

/**
 * Spec thisNumberValue: unwrap a Number primitive or Number wrapper receiver to
 * its f64, throwing a TypeError on a foreign receiver.
 */
static bool mal_builtin_number_this(MalVm *vm, MalValue this_value, f64 *out) {
    MalValue primitive;
    if (!mal_value_this_number_value(this_value, &primitive)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Number.prototype method called on incompatible receiver");
        return false;
    }
    *out = mal_ops_to_number(primitive);
    return true;
}

static bool mal_builtin_number_to_number(MalVm *vm, MalValue value, f64 *out) {
    if (mal_ops_is_number(value)) {
        *out = mal_ops_number_as_f64(value);
        return true;
    }
    return mal_vm_to_number(vm, value, out);
}

MalValue mal_builtin_number_is_nan_known(const MalValue *args, i32 arg_count) {
    if (arg_count < 1) {
        return mal_value_new_boolean(false);
    }

    return mal_value_new_boolean(mal_builtin_number_value_is_nan(args[0]));
}

static MalValue mal_builtin_number_is_nan(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) vm;
    (void) this_value;
    return mal_builtin_number_is_nan_known(args, arg_count);
}

MalValue mal_builtin_number_is_finite_known(const MalValue *args, i32 arg_count) {
    return mal_value_new_boolean(arg_count >= 1 && mal_builtin_number_value_is_finite(args[0]));
}

static MalValue mal_builtin_number_is_finite(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) vm;
    (void) this_value;
    return mal_builtin_number_is_finite_known(args, arg_count);
}

MalValue mal_builtin_number_is_integer_known(const MalValue *args, i32 arg_count) {
    return mal_value_new_boolean(arg_count >= 1 && mal_builtin_number_value_is_integer(args[0]));
}

static MalValue mal_builtin_number_is_integer(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) vm;
    (void) this_value;
    return mal_builtin_number_is_integer_known(args, arg_count);
}

MalValue mal_builtin_number_is_safe_integer_known(const MalValue *args, i32 arg_count) {
    return mal_value_new_boolean(arg_count >= 1 && mal_builtin_number_value_is_safe_integer(args[0]));
}

static MalValue mal_builtin_number_is_safe_integer(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) vm;
    (void) this_value;
    return mal_builtin_number_is_safe_integer_known(args, arg_count);
}

/*
 * `parseInt` of text that lies in one piece. A sum that stays below the limit rounds once on
 * conversion; past it, how the digits round depends on the radix and the other parser decides.
 */
static bool mal_builtin_parse_short_int(
    const MalString *source, usize offset, usize length, i32 radix, f64 *out
) {
    MalStringSegment segment;
    if (!mal_string_try_get_segment(source, offset, length, &segment)) return false;

    usize start = 0;
    while (start < length && mal_ecma_is_string_whitespace(mal_string_segment_code_unit_at(&segment, start))) {
        start++;
    }
    bool negative = false;
    if (start < length) {
        c16 sign = mal_string_segment_code_unit_at(&segment, start);
        negative = sign == '-';
        start += negative || sign == '+';
    }
    if ((radix == 0 || radix == 16) && length - start >= 2 &&
        mal_string_segment_code_unit_at(&segment, start) == '0' &&
        (mal_string_segment_code_unit_at(&segment, start + 1) | 0x20) == 'x') {
        start += 2;
        radix = 16;
    }
    if (radix == 0) radix = 10;
    if (radix < 2 || radix > 36) {
        *out = NAN;
        return true;
    }

    usize cursor = start;
    u64 value = 0;
    for (; cursor < length; cursor++) {
        u32 digit = mal_builtin_digit(mal_string_segment_code_unit_at(&segment, cursor));
        if (digit >= (u32) radix) break;
        if (value > MAL_PARSE_INT_EXACT_LIMIT) return false;
        value = value * (u32) radix + digit;
    }
    *out = cursor == start ? NAN : negative ? -(f64) value : (f64) value;
    return true;
}

static __attribute__((noinline)) f64 mal_builtin_parse_int_general(
    MalValue source, usize offset, usize length, i32 radix
) {
    MalRootSpan root;
    mal_gc_root(&root, &source, 1);
    MalBuiltinNumberInput units;
    mal_builtin_number_input_init(&units, mal_value_to_string(source), offset, length);
    f64 result = mal_builtin_parse_int_units(&units, radix);
    mal_builtin_number_input_dispose(&units);
    mal_gc_unroot(&root);
    return result;
}

f64 mal_builtin_parse_int_range(MalValue source, usize offset, usize length, f64 raw_radix) {
    i32 radix = mal_ops_number_to_i32(raw_radix);
    f64 result;
    if (mal_builtin_parse_short_int(mal_value_to_string(source), offset, length, radix, &result)) return result;
    return mal_builtin_parse_int_general(source, offset, length, radix);
}

f64 mal_builtin_parse_float_range(MalValue source, usize offset, usize length) {
    MalRootSpan root;
    mal_gc_root(&root, &source, 1);
    MalBuiltinNumberInput units;
    mal_builtin_number_input_init(&units, mal_value_to_string(source), offset, length);
    f64 result = mal_builtin_parse_float_units(&units);
    mal_builtin_number_input_dispose(&units);
    mal_gc_unroot(&root);
    return result;
}

f64 mal_builtin_parse_int_string(MalValue source, f64 radix) {
    // An omitted, zero or ten radix reads a run of decimal digits the same way.
    i32 small;
    if ((radix == 10.0 || radix == 0.0) &&
        mal_ops_string_try_small_decimal(mal_value_to_string(source), &small)) {
        return small;
    }
    return mal_builtin_parse_int_range(source, 0, mal_string_length(mal_value_to_string(source)), radix);
}

f64 mal_builtin_parse_float_string(MalValue source) {
    i32 small;
    if (mal_ops_string_try_small_decimal(mal_value_to_string(source), &small)) {
        return small;
    }
    return mal_builtin_parse_float_range(source, 0, mal_string_length(mal_value_to_string(source)));
}

static MalValue mal_builtin_parse_int(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    MalValue roots[2] = {
        arg_count >= 1 ? args[0] : mal_value_new_undefined(),
        arg_count >= 2 ? args[1] : mal_value_new_undefined()
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, 2);
    MalValue result = mal_value_new_undefined();
    MalString *string;
    if (!mal_vm_to_string(vm, roots[0], &string)) goto done;
    roots[0] = mal_value_from_string(string);
    f64 radix;
    // Radix coercion may collect the freshly converted string.
    if (!mal_vm_to_number(vm, roots[1], &radix)) goto done;
    result = mal_ops_number_value(mal_builtin_parse_int_string(roots[0], radix));
done:
    mal_gc_unroot(&root);
    return result;
}

/** Apart, since what reads any text takes a stack frame. */
static MAL_COMPILED_CALL __attribute__((noinline)) MalValue mal_number_direct_parse_int_text(
    MAL_NATIVE_DIRECT_PARAMETERS
) {
    const MalString *string = mal_value_to_string(first);
    i32 radix = count == ~1 || mal_value_is_undefined(second) ? 0 : mal_value_to_i32(second);
    f64 result;
    if (!mal_builtin_parse_short_int(string, 0, string->length, radix, &result)) MAL_NATIVE_DECLINE();
    return mal_ops_number_value(result);
}

static MAL_COMPILED_CALL MalValue mal_number_direct_parse_int(MAL_NATIVE_DIRECT_PARAMETERS) {
    if (count > ~1 || !mal_value_is_string(first)) MAL_NATIVE_DECLINE();
    u32 radix = 0;
    if (count != ~1 && !mal_value_is_undefined(second)) {
        if (!mal_value_is_int32(second)) MAL_NATIVE_DECLINE();
        radix = (u32) mal_value_to_i32(second);
    }
    if (radix == 0) radix = 10;
    const MalString *string = mal_value_to_string(first);
    const u8 *units = mal_string_contiguous_latin1(string);
    usize length = string->length, cursor = 0;
    // Ten digits are exact in a double in every radix.
    if (units != nullptr && length != 0 && length <= 10 && radix >= 2 && radix <= 36) {
        u64 value = 0;
        for (; cursor < length; cursor++) {
            u32 digit = mal_builtin_digits[units[cursor]];
            if (digit >= radix) break;
            value = value * radix + digit;
        }
        if (cursor == length)
            return value <= INT32_MAX ? mal_value_from_i32((i32) value) : mal_value_from_f64((f64) value);
    }
    MAL_COMPILED_TAIL_RETURN(vm, mal_number_direct_parse_int_text(
        receiver, count, first, second, env, callee, entry_state, vm));
}

static MalValue mal_builtin_parse_float(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    MalString *string;
    if (!mal_vm_to_string(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined(), &string)) {
        return mal_value_new_undefined();
    }
    return mal_ops_number_value(mal_builtin_parse_float_string(mal_value_from_string(string)));
}

static MalValue mal_builtin_global_is_nan(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    // isNaN(number): num = ? ToNumber(number). ToNumber invokes @@toPrimitive /
    // valueOf / toString, whose abrupt completions must propagate (VM-aware).
    MalValue input = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    f64 number;
    if (!mal_builtin_number_to_number(vm, input, &number)) {
        return mal_value_new_undefined();
    }
    return mal_value_new_boolean(isnan(number));
}

static MalValue mal_builtin_global_is_finite(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    // isFinite(number): num = ? ToNumber(number) — same abrupt-propagation rule.
    MalValue input = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    f64 number;
    if (!mal_builtin_number_to_number(vm, input, &number)) {
        return mal_value_new_undefined();
    }
    return mal_value_new_boolean(isfinite(number));
}

/* Exact integer division is the lowest-overhead path for common IDs and masks. */
static MalString *mal_builtin_number_safe_integer_radix_string(MalHeap *heap, f64 number, i32 radix) {
    static const byte digits[] = "0123456789abcdefghijklmnopqrstuvwxyz";
    byte buffer[56];
    byte *end = buffer + sizeof(buffer);
    byte *cursor = end;
    bool negative = number < 0.0;
    u64 magnitude = (u64) fabs(number);
    i32 shift = radix == 2 ? 1 :
        radix == 4 ? 2 :
        radix == 8 ? 3 :
        radix == 16 ? 4 :
        radix == 32 ? 5 : 0;
    if (shift != 0) {
        u64 mask = (u64) radix - 1;
        do {
            *--cursor = digits[magnitude & mask];
            magnitude >>= shift;
        } while (magnitude != 0);
    } else {
        do {
            *--cursor = digits[magnitude % (u64) radix];
            magnitude /= (u64) radix;
        } while (magnitude != 0);
    }
    if (negative) {
        *--cursor = '-';
    }
    return mal_string_new_ascii(heap, cursor, (usize) (end - cursor));
}

MalValue mal_builtin_number_to_string_numeric(MalVm *vm, f64 number, i32 radix) {
    if (radix == 10 || !isfinite(number)) {
        return mal_value_from_string(mal_ops_to_string(&vm->heap, mal_ops_number_value(number)));
    }

    // A single digit, including -0, is a one-unit string that the VM already keeps,
    // so digit-at-a-time formatting allocates nothing.
    if (number >= 0.0 && number < (f64) radix && trunc(number) == number) {
        static const byte digits[] = "0123456789abcdefghijklmnopqrstuvwxyz";
        return mal_value_from_string(mal_intrinsic_code_unit(vm, digits[(usize) number]));
    }

    // Every safe integer has an exact u64 magnitude, so common IDs, masks, and
    // counters use integer division rather than the general f64 expansion.
    if (trunc(number) == number && fabs(number) <= MAL_NUMBER_MAX_SAFE_INTEGER) {
        return mal_value_from_string(
            mal_builtin_number_safe_integer_radix_string(&vm->heap, number, radix)
        );
    }

    byte buffer[1200];
    i32 length = mal_number_format_radix(
        number, radix, buffer, (i32) sizeof(buffer)
    );
    if (length <= 0 || (usize) length > sizeof(buffer)) {
        abort();
    }
    return mal_value_from_string(
        mal_string_new_ascii(&vm->heap, buffer, (usize) length)
    );
}

static MalValue mal_builtin_number_prototype_to_string(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    f64 number;
    if (!mal_builtin_number_this(vm, this_value, &number)) {
        return mal_value_new_undefined();
    }

    // ToIntegerOrInfinity(radix) via the VM ToNumber, so a poisoned valueOf runs
    // (and a Symbol/BigInt throws TypeError) before the range check. NaN -> 0.
    f64 radix = 10;
    if (arg_count >= 1 && !mal_value_is_undefined(args[0])) {
        f64 raw;
        if (!mal_builtin_number_to_number(vm, args[0], &raw)) {
            return mal_value_new_undefined();
        }
        radix = mal_ops_number_to_integer_or_infinity(raw);
    }
    if (radix < 2 || radix > 36) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "toString() radix must be between 2 and 36");
        return mal_value_new_undefined();
    }

    return mal_builtin_number_to_string_numeric(vm, number, (i32) radix);
}

static MalValue mal_builtin_number_prototype_to_locale_string(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    f64 number;
    if (!mal_builtin_number_this(vm, this_value, &number)) {
        return mal_value_new_undefined();
    }
    MalValue locales = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    MalValue options = arg_count >= 2 ? args[1] : mal_value_new_undefined();
    return mal_intl_number_to_locale_string(vm, mal_ops_number_value(number), locales, options);
}

static MalValue mal_builtin_number_format_result(
    MalVm *vm, const byte *buffer, i32 length, usize capacity
) {
    if (length <= 0 || (usize) length > capacity) {
        abort();
    }
    if ((usize) length <= MAL_STRING_INLINE_LATIN1_CODE_UNITS) {
        return mal_value_from_string(
            mal_string_new_inline_latin1(&vm->heap, buffer, (usize) length));
    }
    return mal_value_from_string(mal_string_new_ascii(&vm->heap, buffer, (usize) length));
}

static i32 mal_builtin_number_format_safe_integer_fixed(
    f64 number, i32 fraction_digits, byte *out, usize capacity
) {
    byte reverse_digits[24];
    usize digit_count = 0;
    u64 magnitude = (u64) fabs(number);
    do {
        reverse_digits[digit_count++] = (byte) ('0' + magnitude % 10);
        magnitude /= 10;
    } while (magnitude != 0);

    usize required = digit_count + (number < 0.0 ? 1 : 0) +
        (fraction_digits > 0 ? (usize) fraction_digits + 1 : 0);
    if (required > capacity) {
        abort();
    }

    usize length = 0;
    if (number < 0.0) {
        out[length++] = '-';
    }
    while (digit_count > 0) {
        out[length++] = reverse_digits[--digit_count];
    }
    if (fraction_digits > 0) {
        out[length++] = '.';
        for (i32 i = 0; i < fraction_digits; i++) {
            out[length++] = '0';
        }
    }
    return (i32) length;
}

static i32 mal_builtin_number_format_zero_exponential(
    i32 fraction_digits, byte *out
) {
    usize length = 0;
    out[length++] = '0';
    if (fraction_digits > 0) {
        out[length++] = '.';
        for (i32 i = 0; i < fraction_digits; i++) {
            out[length++] = '0';
        }
    }
    out[length++] = 'e';
    out[length++] = '+';
    out[length++] = '0';
    return (i32) length;
}

static i32 mal_builtin_number_format_zero_precision(
    i32 precision, byte *out
) {
    usize length = 0;
    out[length++] = '0';
    if (precision > 1) {
        out[length++] = '.';
        for (i32 i = 1; i < precision; i++) {
            out[length++] = '0';
        }
    }
    return (i32) length;
}

MalValue mal_builtin_number_to_fixed_numeric(MalVm *vm, f64 number, i32 digits) {
    if (isnan(number)) {
        return mal_value_from_string(mal_intrinsic_ascii(vm, "NaN"));
    }
    // For magnitudes >= 1e21 the spec falls back to ToString(number).
    if (fabs(number) >= 1e21) {
        return mal_value_from_string(mal_ops_to_string(&vm->heap, mal_ops_number_value(number)));
    }

    byte buffer[160];
    i32 length;
    if (trunc(number) == number &&
        fabs(number) <= MAL_NUMBER_MAX_SAFE_INTEGER) {
        length = mal_builtin_number_format_safe_integer_fixed(
            number, digits, buffer, sizeof(buffer));
    } else {
        length = (i32) mal_number_format_fixed_plain(number, (u32) digits, buffer);
        if (length == 0) {
            length = mal_number_format_fixed(
                number, digits, buffer, (i32) sizeof(buffer));
        }
    }
    return mal_builtin_number_format_result(vm, buffer, length, sizeof(buffer));
}

static MalValue mal_builtin_number_prototype_to_fixed(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    f64 number;
    if (!mal_builtin_number_this(vm, this_value, &number)) {
        return mal_value_new_undefined();
    }

    // ToIntegerOrInfinity(fractionDigits) via the VM ToNumber, so a Symbol/BigInt
    // throws TypeError (and a user valueOf runs) before the range check.
    f64 digits = 0;
    if (arg_count >= 1 && !mal_value_is_undefined(args[0])) {
        f64 raw;
        if (!mal_builtin_number_to_number(vm, args[0], &raw)) {
            return mal_value_new_undefined();
        }
        digits = mal_ops_number_to_integer_or_infinity(raw);
    }
    if (digits < 0 || digits > 100) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "toFixed() digits argument must be between 0 and 100");
        return mal_value_new_undefined();
    }

    return mal_builtin_number_to_fixed_numeric(vm, number, (i32) digits);
}

MalValue mal_builtin_number_to_exponential_numeric(MalVm *vm, f64 number, i32 digits) {
    if (!isfinite(number)) {
        return mal_value_from_string(mal_ops_to_string(&vm->heap, mal_ops_number_value(number)));
    }

    if (number == 0.0) {
        byte out[105];
        i32 length = mal_builtin_number_format_zero_exponential(
            digits < 0 ? 0 : digits, out);
        return mal_builtin_number_format_result(
            vm, out, length, sizeof(out));
    }

    if (digits < 0) {
        byte buffer[32];
        i32 length = mal_number_format_shortest_exponential(
            number, buffer, (i32) sizeof(buffer)
        );
        return mal_builtin_number_format_result(vm, buffer, length, sizeof(buffer));
    }

    byte out[256];
    i32 length = mal_number_format_exponential(
        number, digits, out, (i32) sizeof(out)
    );
    return mal_builtin_number_format_result(vm, out, length, sizeof(out));
}

static MalValue mal_builtin_number_prototype_to_exponential(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    f64 number;
    if (!mal_builtin_number_this(vm, this_value, &number)) {
        return mal_value_new_undefined();
    }

    // ToIntegerOrInfinity(fractionDigits) precedes the finite short-circuit and
    // the range check: a Symbol argument throws TypeError before any RangeError.
    bool digits_undefined = arg_count < 1 || mal_value_is_undefined(args[0]);
    f64 digits = 0;
    if (!digits_undefined) {
        f64 raw;
        if (!mal_builtin_number_to_number(vm, args[0], &raw)) {
            return mal_value_new_undefined();
        }
        digits = mal_ops_number_to_integer_or_infinity(raw);
    }

    if (!isfinite(number)) {
        return mal_value_from_string(mal_ops_to_string(&vm->heap, mal_ops_number_value(number)));
    }

    if (!digits_undefined && (digits < 0 || digits > 100)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "toExponential() argument must be between 0 and 100");
        return mal_value_new_undefined();
    }

    return mal_builtin_number_to_exponential_numeric(vm, number, digits_undefined ? -1 : (i32) digits);
}

MalValue mal_builtin_number_to_precision_numeric(MalVm *vm, f64 number, i32 precision) {
    if (!isfinite(number) || precision < 0) {
        return mal_value_from_string(mal_ops_to_string(&vm->heap, mal_ops_number_value(number)));
    }

    if (number == 0.0) {
        byte out[102];
        i32 length = mal_builtin_number_format_zero_precision(
            precision, out);
        return mal_builtin_number_format_result(
            vm, out, length, sizeof(out));
    }

    byte out[256];
    i32 length = mal_number_format_precision(
        number, precision, out, (i32) sizeof(out)
    );
    return mal_builtin_number_format_result(vm, out, length, sizeof(out));
}

static MalValue mal_builtin_number_prototype_to_precision(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    f64 number;
    if (!mal_builtin_number_this(vm, this_value, &number)) {
        return mal_value_new_undefined();
    }

    // Undefined precision behaves exactly like Number.prototype.toString().
    if (arg_count < 1 || mal_value_is_undefined(args[0])) {
        return mal_value_from_string(mal_ops_to_string(&vm->heap, mal_ops_number_value(number)));
    }

    // ToIntegerOrInfinity(precision) precedes the finite short-circuit and the
    // range check: a Symbol argument throws TypeError before any RangeError.
    f64 raw;
    if (!mal_builtin_number_to_number(vm, args[0], &raw)) {
        return mal_value_new_undefined();
    }
    f64 precision = mal_ops_number_to_integer_or_infinity(raw);
    if (!isfinite(number)) {
        return mal_value_from_string(mal_ops_to_string(&vm->heap, mal_ops_number_value(number)));
    }
    if (precision < 1 || precision > 100) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "toPrecision() argument must be between 1 and 100");
        return mal_value_new_undefined();
    }

    return mal_builtin_number_to_precision_numeric(vm, number, (i32) precision);
}

static MalValue mal_builtin_number_prototype_value_of(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;
    MalValue primitive;
    if (!mal_value_this_number_value(this_value, &primitive)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Number.prototype method called on incompatible receiver");
        return mal_value_new_undefined();
    }
    return primitive;
}

MAL_DEFINE_NATIVE_LEAF(mal_number_direct_to_string, 0, mal_ops_is_number(receiver) &&
    (count == ~0 || (mal_value_is_int32(first) && mal_value_to_i32(first) >= 2 && mal_value_to_i32(first) <= 36)))
MAL_DEFINE_NATIVE_DIRECT(mal_number_direct_is_nan, mal_builtin_global_is_nan, 1, mal_ops_is_number(first))
MAL_DEFINE_NATIVE_DIRECT(mal_number_direct_is_finite, mal_builtin_global_is_finite, 1, mal_ops_is_number(first))

#define MAL_NUMBER_MEMBERS_1(X) \
    X(number_members_1_isNaN, "isNaN", 1, mal_builtin_number_is_nan) \
    X(number_members_1_isFinite, "isFinite", 1, mal_builtin_number_is_finite) \
    X(number_members_1_isInteger, "isInteger", 1, mal_builtin_number_is_integer) \
    X(number_members_1_isSafeInteger, "isSafeInteger", 1, mal_builtin_number_is_safe_integer)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(number_members_1, MAL_NUMBER_MEMBERS_1)
#undef MAL_NUMBER_MEMBERS_1

#define MAL_NUMBER_MEMBERS_2(X) \
    X(number_members_2_toString, "toString", 1, mal_builtin_number_prototype_to_string, mal_number_direct_to_string) \
    X(number_members_2_toLocaleString, "toLocaleString", 0, mal_builtin_number_prototype_to_locale_string) \
    X(number_members_2_toFixed, "toFixed", 1, mal_builtin_number_prototype_to_fixed) \
    X(number_members_2_toExponential, "toExponential", 1, mal_builtin_number_prototype_to_exponential) \
    X(number_members_2_toPrecision, "toPrecision", 1, mal_builtin_number_prototype_to_precision) \
    X(number_members_2_valueOf, "valueOf", 0, mal_builtin_number_prototype_value_of)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(number_members_2, MAL_NUMBER_MEMBERS_2)
#undef MAL_NUMBER_MEMBERS_2

MAL_RARELY_RUN void mal_builtin_number_install(MalVm *vm) {
    // %Number.prototype% is itself a Number object with [[NumberData]] = +0, so
    // Number.prototype.valueOf()/toString() and friends work on the prototype.
    MalObject *prototype = (MalObject *) mal_primitive_wrapper_object_new(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]),
        MAL_PRIMITIVE_WRAPPER_NUMBER,
        mal_value_from_i32(0)
    );
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, "Number"),
        1,
        mal_builtin_number_constructor
    );
    mal_native_function_object_set_handles_new_target_prototype(constructor);
    MalObject *constructor_object = (MalObject *) constructor;

    vm->intrinsics[MAL_INTRINSIC_NUMBER_CONSTRUCTOR] = mal_value_from_native_function_object(constructor);
    vm->intrinsics[MAL_INTRINSIC_NUMBER_PROTOTYPE] = mal_value_from_object(prototype);

    mal_intrinsic_define_data(vm, constructor_object, "prototype", vm->intrinsics[MAL_INTRINSIC_NUMBER_PROTOTYPE], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, "constructor", vm->intrinsics[MAL_INTRINSIC_NUMBER_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);

    mal_intrinsic_define_data(vm, constructor_object, "MAX_SAFE_INTEGER", mal_value_from_f64(MAL_NUMBER_MAX_SAFE_INTEGER), MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, constructor_object, "MIN_SAFE_INTEGER", mal_value_from_f64(MAL_NUMBER_MIN_SAFE_INTEGER), MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, constructor_object, "EPSILON", mal_value_from_f64(DBL_EPSILON), MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, constructor_object, "MAX_VALUE", mal_value_from_f64(DBL_MAX), MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, constructor_object, "MIN_VALUE", mal_value_from_f64(5e-324), MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, constructor_object, "POSITIVE_INFINITY", mal_value_from_f64_convert_nan(INFINITY), MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, constructor_object, "NEGATIVE_INFINITY", mal_value_from_f64_convert_nan(-INFINITY), MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, constructor_object, "NaN", mal_value_new_nan(), MAL_PROPERTY_NONE);

    mal_builtin_members_define(vm, constructor_object, MAL_BUILTIN_MEMBER_number_members_1);
    vm->intrinsics[MAL_INTRINSIC_PARSE_INT] = mal_intrinsic_define_direct_method(
        vm, constructor_object, "parseInt", 2, mal_builtin_parse_int, mal_number_direct_parse_int);
    vm->intrinsics[MAL_INTRINSIC_PARSE_FLOAT] = mal_intrinsic_define_method_n(vm, constructor_object, "parseFloat", 1, mal_builtin_parse_float);

    mal_builtin_members_define(vm, prototype, MAL_BUILTIN_MEMBER_number_members_2);

    // The global function flavors coerce their argument, unlike the statics.
    MalNativeFunctionObject *global_is_nan = mal_intrinsic_direct_function(
        vm, mal_intrinsic_ascii(vm, "isNaN"), 1, mal_builtin_global_is_nan, mal_number_direct_is_nan);
    MalNativeFunctionObject *global_is_finite = mal_intrinsic_direct_function(
        vm, mal_intrinsic_ascii(vm, "isFinite"), 1, mal_builtin_global_is_finite, mal_number_direct_is_finite);
    vm->intrinsics[MAL_INTRINSIC_IS_NAN] = mal_value_from_native_function_object(global_is_nan);
    vm->intrinsics[MAL_INTRINSIC_IS_FINITE] = mal_value_from_native_function_object(global_is_finite);
}

#include "generated/known_native_builtin_number_c.inc"
