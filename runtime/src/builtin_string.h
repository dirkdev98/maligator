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
 * Non-coercing semantic kernel for a compiler-proven primitive String receiver
 * and Number position. The surrounding protocol license proves that the loaded
 * method is the unmodified builtin. Keeping this header-local lets generated C
 * remove native dispatch entirely on an optimistic hit.
 */
static inline MalValue mal_builtin_string_char_code_at_number(
    MalValue this_value, f64 position
) {
    position = mal_ops_number_to_integer_or_infinity(position);
    MalString *string = mal_value_to_string(this_value);
    MalValue result = position < 0 || position >= (f64) mal_string_length(string)
        ? mal_value_new_nan()
        : mal_value_from_i32(mal_string_code_unit_at(string, (usize) position));
    return result;
}

/** Stronger compiler kernel when a dominating loop test proves the exact Number
 * position is non-negative and below this same primitive String's length. */
static inline MalValue mal_builtin_string_char_code_at_in_bounds(
    MalValue this_value, usize position
) {
    MalString *string = mal_value_to_string(this_value);
    MalValue result = mal_value_from_i32(mal_string_code_unit_at(string, position));
    return result;
}

typedef struct MalStringLeafReadCache {
    const MalString *source;
    const MalString *leaf;
    usize start;
    usize end;
    usize leaf_offset;
    u32 heap_epoch;
    /** Consecutive leaf misses on `source` within one heap epoch. */
    u32 misses;
} MalStringLeafReadCache;

#define MAL_STRING_LEAF_READ_FLATTEN_MISSES 16u
#define MAL_STRING_LEAF_READ_FLATTEN_CODE_UNITS ((usize) 1 << 20)

/** Rope and slice tail of `mal_builtin_string_char_code_at_cached_in_bounds`. */
MalValue mal_builtin_string_char_code_at_rope_in_bounds(
    MalVm *vm, MalStringLeafReadCache *cache, MalValue this_value, usize position
);

/** A flat or sliced string's code units, borrowed like typed-array bytes until a poll. */
typedef struct MalStringUnitSpan {
    const u8 *latin1;
    const c16 *units;
    u32 length;
} MalStringUnitSpan;

/**
 * A short rope, such as a header value assembled from a few parts, is flattened
 * in place when a loop region enters: the copy costs about as much as a few reads
 * through its leaves. A longer rope declines to the original loop, whose leaf cache
 * reads one that repeated appends keep extending without recopying it per entry.
 */
#define MAL_STRING_UNIT_SPAN_FLATTEN_CODE_UNITS 256u

/** Rope tail of `mal_string_unit_span`. Allocates but cannot collect. */
bool mal_string_unit_span_rope(MalString *string, MalStringUnitSpan *span);

/** The code units of a string a loop region reads, flattening a short rope. */
static inline bool mal_string_unit_span(MalValue value, MalStringUnitSpan *span) {
    if (!mal_value_is_string(value)) return false;
    MalString *string = mal_value_to_string(value);
    const MalString *flat = string;
    usize offset = 0;
    if (string->storage == MAL_STRING_STORAGE_DEPENDENT) {
        flat = string->parent;
        offset = string->slice_offset;
    } else if (string->storage > MAL_STRING_STORAGE_DEPENDENT) {
        return mal_string_unit_span_rope(string, span);
    }
    bool inline_units = flat->storage == MAL_STRING_STORAGE_INLINE;
    *span = (MalStringUnitSpan) {
        .latin1 = !flat->latin1 ? nullptr
            : (inline_units ? mal_string_inline_latin1(flat) : flat->latin1_units) + offset,
        .units = flat->latin1 ? nullptr
            : (inline_units ? mal_string_inline_utf16(flat) : flat->code_units) + offset,
        .length = string->length,
    };
    return true;
}

/** Flat in-range reads stay in generated code, which compilers otherwise call out
 * of line once a kernel carries its rope and conversion paths inline. */
static inline __attribute__((always_inline)) bool mal_builtin_string_char_code_at_flat(
    MalValue this_value, f64 position, MalValue *out
) {
    const MalString *string = mal_value_to_string(this_value);
    // Truncating a non-negative in-range position is its ToIntegerOrInfinity.
    if (string->storage < MAL_STRING_STORAGE_DEPENDENT && position >= 0 &&
        position < (f64) string->length) {
        *out = mal_value_from_i32(mal_string_flat_code_unit_at(string, (usize) position));
        return true;
    }
    return false;
}

/** A read within the rope leaf the site's cache last resolved. */
static inline __attribute__((always_inline)) bool mal_builtin_string_char_code_at_cached_leaf(
    const MalVm *vm, const MalStringLeafReadCache *cache, MalValue this_value, usize position,
    MalValue *out
) {
    // Sweep epochs protect unrooted leaf identities; payload addresses are reacquired each read.
    if (cache->source != mal_value_to_string(this_value) || cache->heap_epoch != vm->heap.epoch ||
        position < cache->start || position >= cache->end) {
        return false;
    }
    *out = mal_value_from_i32(mal_string_flat_code_unit_at(
        cache->leaf, cache->leaf_offset + position - cache->start));
    return true;
}

static inline __attribute__((always_inline)) MalValue mal_builtin_string_char_code_at_cached_in_bounds(
    MalVm *vm, MalStringLeafReadCache *cache, MalValue this_value, usize position
) {
    MalValue result;
    if (mal_builtin_string_char_code_at_flat(this_value, (f64) position, &result) ||
        mal_builtin_string_char_code_at_cached_leaf(vm, cache, this_value, position, &result)) {
        return result;
    }
    return mal_builtin_string_char_code_at_rope_in_bounds(vm, cache, this_value, position);
}

/** Every `mal_builtin_string_char_code_at_cached_number` case off the flat path. */
MalValue mal_builtin_string_char_code_at_cached_number_slow(
    MalVm *vm, MalStringLeafReadCache *cache, MalValue this_value, f64 position
);

/** `mal_builtin_string_char_code_at_number` for generated sites, which keep a leaf
 * cache so repeated reads of one rope do not walk it from the root. */
static inline __attribute__((always_inline)) MalValue mal_builtin_string_char_code_at_cached_number(
    MalVm *vm, MalStringLeafReadCache *cache, MalValue this_value, f64 position
) {
    MalValue result;
    if (mal_builtin_string_char_code_at_flat(this_value, position, &result)) return result;
    // Cached leaves only cover in-range positions, so a hit needs no conversion.
    if (position >= 0 && position < (f64) mal_string_length(mal_value_to_string(this_value))) {
        if (mal_builtin_string_char_code_at_cached_leaf(vm, cache, this_value, (usize) position, &result)) {
            return result;
        }
        return mal_builtin_string_char_code_at_rope_in_bounds(vm, cache, this_value, (usize) position);
    }
    return mal_builtin_string_char_code_at_cached_number_slow(vm, cache, this_value, position);
}

/** Identifies a callee as the unreplaced `String.prototype.charCodeAt`. */
extern const MalNativeFunctionCallback mal_builtin_string_char_code_at_callback;
extern const MalNativeFunctionCallback mal_builtin_string_match_callback;

// Hits cannot allocate or reenter; misses leave output untouched without coercion.
bool mal_builtin_string_char_code_at_try(
    MalVm *vm, MalValue callee, MalValue this_value,
    const MalValue *args, i32 arg_count,
    MalStringLeafReadCache *leaf_cache, MalValue *out
);

/** Every case of `mal_builtin_string_char_code_at_direct` off its inline flat read. */
MalCompletion mal_builtin_string_char_code_at_direct_slow(
    MalVm *vm,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count,
    MalStringLeafReadCache *leaf_cache
);

/**
 * Guarded native-backend dispatch for a direct `.charCodeAt(...)` site.
 * Primitive strings with the live builtin callback and an absent or numeric position
 * read their UTF-16 code unit directly; every guard miss uses the ordinary
 * per-site cached call path unchanged. An in-range read of a flat string stays inline,
 * so a site whose callee is only known at run time, as under mutable primordials,
 * costs no call.
 */
static inline __attribute__((always_inline)) MalCompletion mal_builtin_string_char_code_at_direct(
    MalVm *vm,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count,
    MalStringLeafReadCache *leaf_cache
) {
    MalValue result;
    if (arg_count >= 1 && mal_value_is_string(this_value) && mal_ops_is_number(args[0]) &&
        mal_value_is_native_function_object(callee) &&
        mal_native_function_object_callback(mal_value_to_native_function_object(callee)) ==
            mal_builtin_string_char_code_at_callback &&
        mal_builtin_string_char_code_at_flat(this_value, mal_ops_number_as_f64(args[0]), &result)) {
        return (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = result};
    }
    return mal_builtin_string_char_code_at_direct_slow(
        vm, callee, this_value, args, arg_count, leaf_cache);
}

/** Guarded direct dispatch whose Core certificate proves the raw f64 position is
 * an exact non-negative integer below the same primitive String receiver length.
 * The cast happens only after the live receiver and builtin identity guards pass. */
MalCompletion mal_builtin_string_char_code_at_direct_in_bounds(
    MalVm *vm,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count,
    f64 position,
    MalStringLeafReadCache *leaf_cache
);

MalValue mal_builtin_string_char_code_at_known_generic(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count
);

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

/** Allocation-free summary of a closed ASCII upper/lower-case capture chain. */
bool mal_builtin_string_ascii_case_chain_length_span(
    MalVm *vm,
    MalValue upper_callee,
    MalValue lower_callee,
    MalValue subject,
    i32 start,
    i32 end,
    u32 *length_out
);

/** Authority-closed variant: Core proved both String method identities. */
bool mal_builtin_string_ascii_case_chain_length_span_locked(
    MalVm *vm,
    MalValue subject,
    i32 start,
    i32 end,
    u32 *length_out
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
// Guard misses precede effects; admitted primitive needle conversion may allocate or throw.
bool mal_builtin_string_span_search(
    MalVm *vm, MalValue callee, bool locked, MalValue subject, usize start, usize end,
    MalValue needle, MalValue position, MalStringSearchOp operation, MalValue *out
);

bool mal_builtin_string_span_equal(MalValue subject, usize start, usize end, MalValue other);

// Callers publish ordinary CALL roots; success may allocate a one-code-unit string.
bool mal_builtin_string_span_character(
    MalVm *vm, MalValue callee, bool locked, MalValue subject, usize start, usize end,
    MalValue position, MalStringCharacterOp operation, MalValue *out
);

#define MAL_STRING_SPLIT_PROJECTION_MAX_OUTPUTS 8u

/**
 * Project selected fields as source offsets; SIZE_MAX denotes a missing field.
 * The caller roots the immutable receiver until all spans are consumed.
 * A decline performs no JavaScript observations; the original call remains valid.
 */
bool mal_builtin_string_split_projection(
    MalVm *vm,
    MalValue callee,
    MalValue receiver,
    MalValue separator,
    const u32 *indices,
    usize *starts,
    usize *ends,
    u32 output_count,
    u32 *length_out
);

/**
 * Locked-world variant of the split projection. The compiler has proved the
 * builtin identity and retained the ordinary Get+Call as the local-guard
 * fallback, so this entry point validates only the receiver and arguments.
 */
bool mal_builtin_string_split_projection_locked(
    MalVm *vm,
    MalValue receiver,
    MalValue separator,
    const u32 *indices,
    usize *starts,
    usize *ends,
    u32 output_count,
    u32 *length_out
);

/** Exact locked String.prototype.split call after property/callback resolution. */
MalValue mal_builtin_string_split_direct(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 arg_count
);

/** Loop-carried state for a compiler-proven closed String#split result. */
typedef struct {
    usize position;
    bool done;
} MalStringSplitCursor;

/**
 * Start a closed split cursor. A false result is side-effect-free and leaves the
 * ordinary String#split call as the complete fallback. On success, both output
 * values must remain rooted across reentry. The opaque traversal root retains the
 * separator for flat input, or owns a rope frontier and copied search pattern.
 */
bool mal_builtin_string_split_cursor_init(
    MalVm *vm,
    MalValue callee,
    MalValue receiver,
    MalValue separator,
    MalValue *subject_out,
    MalValue *traversal_out,
    MalStringSplitCursor *cursor_out
);

/** Locked-world cursor initialization with the builtin identity proved by C emission. */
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

/** Validate the exact current-Realm trim callback once for a licensed region. */
bool mal_builtin_string_trim_identity(MalVm *vm, MalValue callee);

/** For a certified length-only consumer; never creates a trimmed string. */
bool mal_builtin_string_trim_span_length_direct(
    MalVm *vm, MalValue callee, MalValue subject, usize start, usize end, u32 *out);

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

MalValue mal_builtin_string_from_codes_numbers(MalVm *vm, const f64 *numbers, i32 count, bool code_points);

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

// Guard misses have no effects; admitted calls may coerce the rooted filler, allocate or throw.
bool mal_builtin_string_span_pad(
    MalVm *vm, MalValue callee, bool locked, MalValue subject, usize start, usize end,
    MalValue target, MalValue filler, bool pad_start, MalValue *out
);
// A guard miss has no effects; a hit may allocate or leave a pending throw.
bool mal_builtin_string_concat_direct(MalVm *vm, MalValue receiver, const MalValue *arguments, i32 argument_count, MalValue *result);
// A miss has no effects; primitive arguments and source remain rooted through conversion and output.
bool mal_builtin_string_span_concat(
    MalVm *vm, MalValue callee, bool locked, MalValue subject, usize start, usize end,
    const MalValue *arguments, i32 argument_count, MalValue *result
);

// A miss has no effects; admitted Unicode conversion may allocate or throw.
bool mal_builtin_string_span_case(
    MalVm *vm, MalValue callee, bool locked, MalValue subject, usize start, usize end,
    bool upper, MalValue *out
);
// Guard misses have no effects; locale resolution may re-enter or throw before any case conversion.
bool mal_builtin_string_span_locale_case(
    MalVm *vm, MalValue callee, bool locked, MalValue subject, usize start, usize end,
    MalValue locales, bool upper, MalValue *out
);
MalValue mal_builtin_string_case_known(MalVm *vm, MalString *string, bool upper, MalUnicodeLocale locale);

typedef enum MalStringGuardedMethod {
    MAL_STRING_GUARDED_TO_LOWER_CASE,
    MAL_STRING_GUARDED_TO_UPPER_CASE,
    MAL_STRING_GUARDED_INDEX_OF,
    MAL_STRING_GUARDED_LAST_INDEX_OF,
    MAL_STRING_GUARDED_INCLUDES,
    MAL_STRING_GUARDED_STARTS_WITH,
    MAL_STRING_GUARDED_ENDS_WITH,
    MAL_STRING_GUARDED_SLICE,
    MAL_STRING_GUARDED_SUBSTRING,
    MAL_STRING_GUARDED_SUBSTR,
    MAL_STRING_GUARDED_CODE_POINT_AT,
    MAL_STRING_GUARDED_CHAR_AT,
    MAL_STRING_GUARDED_PAD_START,
    MAL_STRING_GUARDED_PAD_END,
} MalStringGuardedMethod;

/**
 * Call `callee` as `receiver.<method>(...args)` from a site that guessed this String
 * builtin from the method name alone. The current realm's own builtin on a primitive
 * string runs without a call frame; anything else, including a String wrapper object,
 * takes the ordinary call with nothing observable before it. Returns the result, or
 * undefined with a pending throw.
 */
MalValue mal_builtin_string_method_call(
    MalVm *vm, MalStringGuardedMethod method, MalValue callee, MalValue receiver,
    const MalValue *args, i32 arg_count
);

// Guard misses have no effects; admitted form conversion may re-enter, allocate or throw.
bool mal_builtin_string_span_normalize(
    MalVm *vm, MalValue callee, bool locked, MalValue subject, usize start, usize end,
    MalValue form, MalValue *out
);
MalValue mal_builtin_string_normalize_known(MalVm *vm, MalString *string, bool compatibility, bool compose);

MalValue mal_builtin_string_trim_known(MalVm *vm, MalString *string, bool start, bool end);
// Guard misses are effect-free; repair roots the source through result allocation.
bool mal_builtin_string_span_well_formed(
    MalVm *vm, MalValue callee, bool locked, MalValue subject, usize start, usize end,
    bool repair, MalValue *out
);
MalValue mal_builtin_string_is_well_formed_known(MalString *string);
MalValue mal_builtin_string_to_well_formed_known(MalVm *vm, MalString *string);

// Canonical primitive-string calls; replacement and attribute coercion remain observable.
MalValue mal_builtin_string_replace_known(MalVm *vm, MalString *string, MalString *search, MalValue replacement, bool all);
// Guard misses precede effects; primitive conversion and replacement use span-relative substitution contexts.
bool mal_builtin_string_span_replace(
    MalVm *vm, MalValue callee, bool locked, MalValue subject, usize start, usize end,
    MalValue search, MalValue replacement, bool all, MalValue *out
);
MalValue mal_builtin_string_html_known(MalVm *vm, MalString *string, MalValue attribute_value, const byte *tag, const byte *attribute);

// Primitive locale/options data are prepared; receiver and comparison coercions still run in order.
MalValue mal_builtin_string_locale_compare_prepared(MalVm *vm, MalValue receiver, MalValue that, const byte *locale, usize locale_length, u8 options);
/** The interpreter's form: the locale tag stays a string constant until a collator needs its bytes. */
MalValue mal_builtin_string_locale_compare_prepared_tag(MalVm *vm, MalValue receiver, MalValue that, MalString *locale, u8 options);

bool mal_builtin_string_span_locale_compare(MalVm *vm, MalValue callee, bool locked, MalValue subject, usize start, usize end, MalValue that, MalValue locales, MalValue options, MalValue *out);
bool mal_builtin_string_span_locale_compare_prepared(MalVm *vm, MalValue subject, usize start, usize end, MalValue that, const byte *locale, usize locale_length, u8 options, MalValue *out);

/**
 * What enters a method of strings that nothing can replace. It answers the calls that need no
 * conversion and reach no safepoint, which need no roots, and passes others on to `method`.
 */
typedef MalValue (*MalStringLeaf)(
    MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_at_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_char_at_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_char_code_at_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_code_point_at_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_ends_with_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_includes_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_index_of_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_pad_end_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_pad_start_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_repeat_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_slice_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_starts_with_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_substring_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_trim_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_trim_end_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
MalValue mal_builtin_string_prototype_trim_start_leaf(MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count);
