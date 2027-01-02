#pragma once

#include "unicode.h"
#include "utf16.h"

#include "./defaults.h"
#include "heap_string.h"
#include "intrinsics.h"
#include "perf_stats.h"
#include "value_ops.h"
#include "vm.h"

void mal_builtin_string_install(MalVm *vm);

/**
 * The caller resolves the builtin and supplies a primitive string and numeric
 * position. The kernel applies ToIntegerOrInfinity and returns NaN out of range.
 */
static inline MalValue mal_builtin_string_char_code_at_number(
    MalValue this_value, f64 position
) {
    position = mal_ops_number_to_integer_or_infinity(position);
    MalString *string = mal_value_to_string(this_value);
    if (position < 0 || position >= (f64) mal_string_length(string)) return mal_value_new_nan();
    mal_string_note_read(string);
    return mal_value_from_i32(mal_string_code_unit_at(string, (usize) position));
}

/** Identifies a callee as the unreplaced `String.prototype.charCodeAt`. */
extern const MalNativeFunctionCallback mal_builtin_string_char_code_at_callback;
extern const MalNativeFunctionCallback mal_builtin_string_match_callback;

// Hits cannot allocate or reenter; misses leave output untouched without coercion.
typedef enum MalStringSearchOp {
    MAL_STRING_SEARCH_INDEX_OF,
    MAL_STRING_SEARCH_LAST_INDEX_OF,
    MAL_STRING_SEARCH_INCLUDES,
    MAL_STRING_SEARCH_STARTS_WITH,
    MAL_STRING_SEARCH_ENDS_WITH,
} MalStringSearchOp;

typedef enum MalStringCharacterOp {
    MAL_STRING_CHARACTER_AT,
    MAL_STRING_CHARACTER_CHAR_AT,
    MAL_STRING_CHARACTER_CODE_POINT_AT,
    MAL_STRING_CHARACTER_CHAR_CODE_AT,
} MalStringCharacterOp;

// The end belongs to the logical string, which may stop inside a source surrogate pair.
static inline u32 mal_builtin_string_code_point_in_range(MalString *string, usize index, usize end) {
    c16 first = mal_string_code_unit_at(string, index);
    if (mal_utf16_is_lead_surrogate(first) && index + 1 < end) {
        c16 second = mal_string_code_unit_at(string, index + 1);
        if (mal_utf16_is_trail_surrogate(second)) return mal_utf16_compose_pair(first, second);
    }
    return first;
}

// Character positions remain UTF-16 code-unit offsets for every physical encoding.
static inline MalValue mal_builtin_string_character_numeric(
    MalVm *vm, MalString *string, usize start, usize end, f64 position, MalStringCharacterOp operation
) {
    usize length = end - start;
    position = mal_ops_number_to_integer_or_infinity(position);
    if (operation == MAL_STRING_CHARACTER_AT && position < 0) position += (f64) length;
    if (position < 0 || position >= (f64) length) {
        if (operation == MAL_STRING_CHARACTER_CHAR_CODE_AT) return mal_ops_number_value(NAN);
        return operation == MAL_STRING_CHARACTER_CHAR_AT
            ? mal_value_from_string(mal_intrinsic_ascii(vm, "")) : mal_value_new_undefined();
    }
    usize index = start + (usize) position;
    mal_string_note_read(string);
    if (operation == MAL_STRING_CHARACTER_CODE_POINT_AT)
        return mal_value_from_i32((i32) mal_builtin_string_code_point_in_range(string, index, end));
    c16 unit = mal_string_code_unit_at(string, index);
    if (operation == MAL_STRING_CHARACTER_CHAR_CODE_AT) return mal_value_from_i32((i32) unit);
    return mal_value_from_string(mal_intrinsic_code_unit(vm, unit));
}

// Flat-string guard misses leave receiver coercion and position conversion to the caller.
bool mal_builtin_string_character_direct(
    MalVm *vm, MalValue receiver, f64 position,
    MalStringCharacterOp operation, MalValue *result
);

// Bounds delimit the logical string; returned indices are relative to start.
MalValue mal_builtin_string_search_strings(
    MalString *string, usize start, usize end, MalString *search, f64 position, MalStringSearchOp operation
);

// A false result is side-effect-free; primitive strings search their borrowed leaf storage.
bool mal_builtin_string_search_direct(
    MalValue receiver, MalValue needle, f64 position,
    MalStringSearchOp operation, MalValue *result
);

typedef enum MalStringRangeOp {
    MAL_STRING_RANGE_SLICE,
    MAL_STRING_RANGE_SUBSTRING,
    MAL_STRING_RANGE_SUBSTR,
    MAL_STRING_RANGE_TRIM,
    MAL_STRING_RANGE_TRIM_START,
    MAL_STRING_RANGE_TRIM_END,
    MAL_STRING_RANGE_TO_STRING,
    MAL_STRING_RANGE_VALUE_OF,
} MalStringRangeOp;

// SIZE_MAX selects the full receiver; other source bounds delimit a rooted parent span.
// Primitive-only admission ensures failure never repeats coercion effects.
bool mal_builtin_string_range_span_init(
    MalValue callee, MalValue receiver, usize source_start, usize source_end,
    MalValue start_value, MalValue end_value, MalStringRangeOp operation, bool identity_locked,
    MalValue *subject_out, usize *start_out, usize *end_out
);

/** Exact locked String.prototype.split call after property/callback resolution. */
MalValue mal_builtin_string_split_direct(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 arg_count
);

typedef struct {
    usize position;
    bool done;
} MalStringSplitCursor;

/**
 * The caller resolves builtin identity and keeps both output values rooted across
 * reentry. A successful traversal retains the separator or owns a rope frontier
 * and copied search pattern.
 */
bool mal_builtin_string_split_cursor_init_locked(
    MalVm *vm,
    MalValue receiver,
    MalValue separator,
    MalValue *subject_out,
    MalValue *traversal_out,
    MalStringSplitCursor *cursor_out
);

/** Publish the next split element as an immutable subject span. */
bool mal_builtin_string_split_cursor_next(
    MalValue subject,
    MalValue traversal,
    MalStringSplitCursor *cursor,
    usize *start_out,
    usize *end_out
);

// The source stays rooted by the caller; no borrowed backing pointer crosses materialization.
MalValue mal_builtin_string_span_materialize(
    MalVm *vm, MalValue subject, usize start, usize end
);

/** Caller proves the captured builtin identity and any required semantic epochs. */
bool mal_builtin_string_trim_span_length_locked(
    MalValue subject, usize start, usize end, u32 *out);

// Canonical builtin identity, primitive receiver, and numeric bounds are caller proofs.
MalValue mal_builtin_string_range_numeric(MalVm *vm, MalString *string, f64 start, f64 end, MalStringRangeOp operation);
// Publishes its roots and polls without changing the caller's native-frame suppression.
MalValue mal_builtin_string_repeat_numeric(MalVm *vm, MalString *string, f64 count);
// A miss has no effects; an admitted output may allocate or leave a pending throw.
bool mal_builtin_string_span_repeat(
    MalVm *vm, MalValue callee, bool locked, MalValue subject, usize start, usize end,
    MalValue count, MalValue *out
);

MalValue mal_builtin_string_pad_range_to_length(
    MalVm *vm, MalString *string, usize start, usize length, f64 target_length, MalValue filler, bool pad_start
);

/** A whole string that meets the requested width is returned before filler coercion.
 * Keep that decision at the caller so constant widths fold into a code-unit length test. */
static inline MalValue mal_builtin_string_pad_numeric(
    MalVm *vm, MalString *string, f64 target, MalValue filler, bool pad_start
) {
    usize length = mal_string_length(string);
    f64 target_length = mal_ops_number_to_length(target);
    if (target_length <= (f64) length) return mal_value_from_string(string);
    return mal_builtin_string_pad_range_to_length(vm, string, 0, length, target_length, filler, pad_start);
}

// A guard miss has no effects; a hit may allocate or leave a pending throw.
bool mal_builtin_string_concat_direct(MalVm *vm, MalValue receiver, const MalValue *arguments, i32 argument_count, MalValue *result);

MalValue mal_builtin_string_case_known(MalVm *vm, MalString *string, bool upper, MalUnicodeLocale locale);

MalValue mal_builtin_string_trim_known(MalVm *vm, MalString *string, bool start, bool end);
MalValue mal_builtin_string_is_well_formed_known(MalString *string);
MalValue mal_builtin_string_to_well_formed_known(MalVm *vm, MalString *string);

// Canonical primitive-string calls; replacement and attribute coercion remain observable.
MalValue mal_builtin_string_replace_known(MalVm *vm, MalString *string, MalString *search, MalValue replacement, bool all);
MalValue mal_builtin_string_html_known(MalVm *vm, MalString *string, MalValue attribute_value, const byte *tag, const byte *attribute);

/**
 * What enters a method of strings that nothing can replace. It answers the calls that need no
 * conversion and reach no safepoint, which need no roots, and passes others on to `method`.
 */
typedef MalValue (*MalStringLeaf)(
    MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_constructor_leaf(MalVm *vm, MalNativeFunctionCallback constructor, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_from_char_code_leaf(MalVm *vm, MalNativeFunctionCallback function, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_from_code_point_leaf(MalVm *vm, MalNativeFunctionCallback function, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_at_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_char_at_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_char_code_at_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_code_point_at_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_concat_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_ends_with_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_includes_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_index_of_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_last_index_of_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_match_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_pad_end_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_pad_start_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_repeat_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_replace_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_replace_all_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_search_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_slice_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_split_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_starts_with_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_substring_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_to_lower_case_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_to_upper_case_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_trim_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_trim_end_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_trim_start_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
