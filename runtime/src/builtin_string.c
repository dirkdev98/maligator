#include "builtin_members.h"
#include "builtin_string.h"
#include "builtin_symbol.h"

#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "builtin_intl.h"
#include "builtin_iterator.h"
#include "error_text.h"
#include "regexp_engine.h"
#include "ascii.h"
#include "checked_size.h"
#include "ecma_whitespace.h"
#include "heap_string.h"
#include "heap_symbol.h"
#include "perf_stats.h"
#include "profile.h"
#include "primitive_wrapper_object.h"
#include "rooted_collection.h"
#include "text_buffer.h"
#include "utf16.h"
#include "unicode.h"
#include "value_ops.h"
#include "vm.h"
#include "vm_ops.h"

// ToString of a String argument (the constructor's input and the search/replace/
// separator arguments of the prototype methods): full ToString, so an object's
// @@toPrimitive / toString / valueOf runs and a Symbol throws a TypeError. On an
// abrupt completion (or one already pending — e.g. a sibling argument threw)
// returns the empty string; the throw is detected at the native-call boundary
// and the harmless computed result discarded, matching the spec's ReturnIfAbrupt.
static MalString *mal_builtin_string_coerce(MalVm *vm, MalValue value) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_intrinsic_ascii(vm, "");
    }
    if (mal_value_is_string(value)) {
        return mal_value_to_string(value);
    }
    MalString *string;
    if (!mal_vm_to_string(vm, value, &string)) {
        return mal_intrinsic_ascii(vm, "");
    }
    return string;
}

static MalString *mal_builtin_string_this_to_string(MalVm *vm, MalValue this_value) {
    if (mal_value_is_nil(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "String.prototype method called on null or undefined");
        return mal_intrinsic_ascii(vm, "");
    }
    if (mal_value_is_string(this_value)) {
        return mal_value_to_string(this_value);
    }

    // ToString of a Symbol throws (the abstract operation, unlike String(sym)).
    if (mal_value_is_symbol(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot convert a Symbol value to a string");
        return mal_intrinsic_ascii(vm, "");
    }

    // VM ToString runs a user toString/valueOf (and ToPrimitive); on a throw it
    // sets vm->completion, detected at the call boundary, and we return the
    // harmless empty string.
    MalString *string;
    if (!mal_vm_to_string(vm, this_value, &string)) {
        return mal_intrinsic_ascii(vm, "");
    }
    return string;
}

/**
 * ToNumber of a method argument that must throw on the non-coercible numeric
 * inputs (Symbol, BigInt) the way ToIntegerOrInfinity does. On a throwing input
 * it sets a pending TypeError and returns NaN; the throw is detected at the call
 * boundary so callers need no extra guard.
 */
static f64 mal_builtin_string_arg_to_number(MalVm *vm, MalValue value) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return NAN;
    }
    if (mal_ops_is_number(value)) {
        return mal_ops_number_as_f64(value);
    }
    // VM ToNumber runs ToPrimitive (a user valueOf/toString, and unwraps a
    // primitive wrapper) and throws TypeError on a Symbol or BigInt input. On a
    // throw it sets vm->completion, detected at the call boundary, and we return
    // NaN.
    f64 number;
    if (!mal_vm_to_number(vm, value, &number)) {
        return NAN;
    }
    return number;
}

static bool mal_builtin_string_primitive_number_arg(
    const MalValue *args,
    i32 arg_count,
    i32 index,
    f64 missing,
    f64 *number_out
) {
    if (arg_count <= index) {
        *number_out = missing;
        return true;
    }
    return mal_ops_try_primitive_to_number(args[index], number_out);
}

static bool mal_builtin_string_is_flat_value(MalValue value) {
    return mal_value_is_string(value) &&
        mal_string_storage(mal_value_to_string(value)) != MAL_STRING_STORAGE_CONS;
}

static bool mal_builtin_string_throw_length(MalVm *vm) {
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
    }
    return false;
}

static MalValue mal_builtin_string_from_units(MalVm *vm, const c16 *code_units, usize length) {
    if (length > MAL_STRING_MAX_CODE_UNITS) {
        mal_builtin_string_throw_length(vm);
        return mal_value_new_undefined();
    }
    if (length == 0) {
        return mal_value_from_string(mal_intrinsic_ascii(vm, ""));
    }
    if (length == 1) {
        return mal_value_from_string(
            mal_intrinsic_code_unit(vm, code_units[0]));
    }
    return mal_value_from_string(mal_string_new_copy(&vm->heap, code_units, length));
}

static MalValue mal_builtin_string_empty(MalVm *vm) {
    return mal_value_from_string(mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_EMPTY));
}

typedef struct MalBuiltinRootedString {
    MalValue value;
    MalRootSpan span;
} MalBuiltinRootedString;

static void mal_builtin_string_root_init(
    MalBuiltinRootedString *root, MalString *string
) {
    root->value = mal_value_from_string(string);
    mal_gc_root(&root->span, &root->value, 1);
}

static MalString *mal_builtin_string_root_get(
    const MalBuiltinRootedString *root
) {
    return mal_value_to_string(root->value);
}

static void mal_builtin_string_root_dispose(MalBuiltinRootedString *root) {
    mal_gc_unroot(&root->span);
}

static MalValue mal_builtin_string_slice(MalVm *vm, MalString *string, usize offset, usize length) {
    if (offset == 0 && length == mal_string_length(string)) {
        return mal_value_from_string(string);
    }
    if (length == 0) {
        return mal_builtin_string_empty(vm);
    }
    if (length == 1) {
        return mal_value_from_string(
            mal_intrinsic_code_unit(vm, mal_string_code_unit_at(string, offset))
        );
    }
    return mal_value_from_string(mal_string_new_slice(&vm->heap, string, offset, length));
}

static bool mal_builtin_string_segments_equal(
    const MalStringSegment *left, usize left_offset,
    const MalStringSegment *right, usize right_offset, usize length
) {
    // Search needles are mostly a few units long, where a libc memcmp call costs more
    // than the comparison itself.
    if (left->latin1 && right->latin1 && length <= 16) {
        return length == 0 || mal_string_short_latin1_equal(
            left->latin1_units + left_offset, right->latin1_units + right_offset, length);
    }
    if (left->latin1 == right->latin1) {
        const void *a = left->latin1
            ? (const void *) (left->latin1_units + left_offset)
            : (const void *) (left->utf16_units + left_offset);
        const void *b = right->latin1
            ? (const void *) (right->latin1_units + right_offset)
            : (const void *) (right->utf16_units + right_offset);
        return memcmp(a, b, length * (left->latin1 ? 1 : sizeof(c16))) == 0;
    }
    for (usize i = 0; i < length; i++) {
        if (mal_string_segment_code_unit_at(left, left_offset + i) !=
            mal_string_segment_code_unit_at(right, right_offset + i)) return false;
    }
    return true;
}

static bool mal_builtin_string_matches_at(const MalString *string, const MalString *search, usize position) {
    usize search_length = mal_string_length(search);
    if (position + search_length > mal_string_length(string)) {
        return false;
    }
    if (search_length == 0 || (position == 0 && string == search)) {
        return true;
    }

    const u8 *units = mal_string_contiguous_latin1(string);
    const u8 *needle_units = mal_string_contiguous_latin1(search);
    if (units != nullptr && needle_units != nullptr) {
        return search_length <= 16
            ? mal_string_short_latin1_equal(units + position, needle_units, search_length)
            : memcmp(units + position, needle_units, search_length) == 0;
    }
    MalStringSegment left, right;
    if (mal_string_try_get_segment(string, position, search_length, &left) &&
        mal_string_try_get_segment(search, 0, search_length, &right)) {
        return mal_builtin_string_segments_equal(&left, 0, &right, 0, search_length);
    }
    MalStringIterator haystack, needle;
    mal_string_iterator_init(&haystack, string, position, search_length);
    mal_string_iterator_init(&needle, search, 0, search_length);
    usize left_offset = 0, right_offset = 0, remaining = search_length;
    bool equal = true;
    mal_string_iterator_next(&haystack, &left);
    mal_string_iterator_next(&needle, &right);
    while (remaining != 0) {
        usize count = left.length - left_offset;
        if (count > right.length - right_offset) count = right.length - right_offset;
        equal = mal_builtin_string_segments_equal(
            &left, left_offset, &right, right_offset, count);
        if (!equal) break;
        remaining -= count;
        left_offset += count;
        right_offset += count;
        if (remaining != 0 && left_offset == left.length) {
            mal_string_iterator_next(&haystack, &left);
            left_offset = 0;
        }
        if (remaining != 0 && right_offset == right.length) {
            mal_string_iterator_next(&needle, &right);
            right_offset = 0;
        }
    }
    mal_string_iterator_dispose(&haystack);
    mal_string_iterator_dispose(&needle);
    return equal;
}

#define MAL_STRING_UNIT_SCAN_LANES ((usize) 4)
#define MAL_STRING_UNIT_NOT_FOUND ((usize) -1)

/**
 * Test four UTF-16 code units at once for a possible match. The subtraction
 * may mark an adjacent lane after a zero lane, so callers confirm the four
 * units before returning; it cannot miss an equal lane.
 */
static inline bool mal_builtin_string_word_may_contain_unit(u64 word, c16 unit) {
    const u64 lane_ones = 0x0001000100010001ULL;
    const u64 lane_high_bits = 0x8000800080008000ULL;
    u64 different = word ^ ((u64) unit * lane_ones);
    return ((different - lane_ones) & ~different & lane_high_bits) != 0;
}

/**
 * Find one UTF-16 code unit in [from, end). Eight-unit blocks build a match mask the
 * compiler vectorizes, so a short scan resolves its position without per-lane branches.
 */
static usize mal_builtin_string_find_unit_words(
    const c16 *units,
    usize from,
    usize end,
    c16 unit
) {
    for (; end - from >= 8; from += 8) {
        MAL_PERF_COUNT(string_unit_scan_word_blocks);
        u32 mask = 0;
        for (u32 lane = 0; lane < 8; lane++) mask |= (u32) (units[from + lane] == unit) << lane;
        if (mask != 0) {
            MAL_PERF_COUNT(string_unit_scan_candidate_blocks);
            return from + (usize) __builtin_ctz(mask);
        }
    }
    while (from < end) {
        MAL_PERF_COUNT(string_unit_scan_scalar_code_units);
        if (units[from] == unit) return from;
        from++;
    }
    return end;
}

[[gnu::noinline]]
static usize mal_builtin_string_find_unit_bytes(
    const c16 *units, usize from, usize end, c16 unit
) {
    u8 needle[sizeof(c16)];
    memcpy(needle, &unit, sizeof(unit));
    usize lane = needle[0] == 0 ? 1 : 0;
    usize rejected = 0;
    while (from < end) {
        const u8 *bytes = (const u8 *) (units + from);
        const u8 *match = memchr(bytes + lane, needle[lane],
            (end - from) * sizeof(c16) - lane);
        if (match == nullptr) return end;
        usize offset = (usize) (match - bytes);
        usize position = from + offset / sizeof(c16);
        if (offset % sizeof(c16) == lane) {
            MAL_PERF_COUNT(string_unit_scan_scalar_code_units);
            if (units[position] == unit) return position;
        }
        // A hit in the other byte cannot establish a unit match. Bound these
        // false hits so dense byte aliases fall back to the word scanner.
        from = position + 1;
        if (++rejected == 4) break;
    }
    return mal_builtin_string_find_unit_words(units, from, end, unit);
}

static usize mal_builtin_string_find_unit(
    const c16 *units, usize from, usize end, c16 unit
) {
    // Avoid the zero high byte in ASCII UTF-16; memchr can scan long spans with
    // the platform's vector implementation while complete units verify hits.
    if (unit != 0 && end - from >= 64) {
        return mal_builtin_string_find_unit_bytes(units, from, end, unit);
    }
    return mal_builtin_string_find_unit_words(units, from, end, unit);
}

/**
 * Find one UTF-16 code unit backwards in [0, end). Returns the sentinel when
 * absent so index zero remains a valid result.
 */
static usize mal_builtin_string_reverse_find_unit(
    const c16 *units,
    usize end,
    c16 unit
) {
    while (end >= MAL_STRING_UNIT_SCAN_LANES) {
        MAL_PERF_COUNT(string_unit_scan_word_blocks);
        usize start = end - MAL_STRING_UNIT_SCAN_LANES;
        u64 word;
        memcpy(&word, units + start, sizeof(word));
        if (mal_builtin_string_word_may_contain_unit(word, unit)) {
            MAL_PERF_COUNT(string_unit_scan_candidate_blocks);
            for (usize lane = MAL_STRING_UNIT_SCAN_LANES; lane > 0; lane--) {
                usize position = start + lane - 1;
                if (units[position] == unit) {
                    return position;
                }
            }
        }
        end = start;
    }
    while (end > 0) {
        MAL_PERF_COUNT(string_unit_scan_scalar_code_units);
        end--;
        if (units[end] == unit) return end;
    }
    return MAL_STRING_UNIT_NOT_FOUND;
}

static usize mal_builtin_string_segment_find_unit(
    const MalStringSegment *segment, usize start, c16 unit
) {
    if (!segment->latin1) {
        return mal_builtin_string_find_unit(segment->utf16_units, start, segment->length, unit);
    }
    if (unit > 0xff) return segment->length;
    // Split and search separators are usually a few units apart, where a libc memchr call
    // costs more than the scan; the first 32 units go eight at a time inline.
    const u8 *units = segment->latin1_units;
    usize length = segment->length;
    u64 pattern = UINT64_C(0x0101010101010101) * (u8) unit;
    usize position = start;
    usize inline_end = length - start > 32 ? start + 32 : length;
    while (position + 8 <= inline_end) {
        u64 word;
        memcpy(&word, units + position, sizeof(word));
        u64 difference = word ^ pattern;
        // The lowest flagged byte is always a real match; borrows only flag bytes above it.
        u64 found = (difference - UINT64_C(0x0101010101010101)) & ~difference &
            UINT64_C(0x8080808080808080);
        if (found != 0) return position + ((usize) __builtin_ctzll(found) >> 3);
        position += 8;
    }
    if (inline_end == length) {
        for (; position < length; position++) {
            if (units[position] == (u8) unit) return position;
        }
        return length;
    }
    const u8 *match = memchr(units + position, (u8) unit, length - position);
    return match == nullptr ? length : (usize) (match - units);
}

static usize mal_builtin_string_segment_reverse_find_unit(
    const MalStringSegment *segment, usize end, c16 unit
) {
    if (!segment->latin1) {
        return mal_builtin_string_reverse_find_unit(segment->utf16_units, end, unit);
    }
    if (unit <= 0xff) {
        for (usize i = end; i > 0; i--) {
            if (segment->latin1_units[i - 1] == unit) return i - 1;
        }
    }
    return MAL_STRING_UNIT_NOT_FOUND;
}

// Finds a nonempty needle at or after `from`; returns the haystack length when absent.
static usize mal_builtin_string_segment_find(
    const MalStringSegment *haystack, usize from, const MalStringSegment *needle
) {
    if (needle->length > haystack->length) return haystack->length;
    c16 first = mal_string_segment_code_unit_at(needle, 0);
    MalStringSegment starts = *haystack;
    starts.length = haystack->length - needle->length + 1;
    while (from < starts.length) {
        usize candidate = mal_builtin_string_segment_find_unit(&starts, from, first);
        if (candidate == starts.length) break;
        if (mal_builtin_string_segments_equal(haystack, candidate + 1, needle, 1, needle->length - 1)) {
            return candidate;
        }
        from = candidate + 1;
    }
    return haystack->length;
}

#define MAL_STRING_SEARCH_INLINE_UNITS 32u

typedef struct MalBuiltinStringSearch {
    MalStringIterator iterator;
    MalStringSegment segment;
    c16 *needle;
    u32 *prefix;
    usize length;
    usize local;
    usize position;
    bool reverse;
    c16 inline_needle[MAL_STRING_SEARCH_INLINE_UNITS];
    u32 inline_prefix[MAL_STRING_SEARCH_INLINE_UNITS];
} MalBuiltinStringSearch;

// KMP owns its pattern so a split can allocate results between matches without
// borrowing the needle's representation. The haystack cursor still must not
// cross JS reentry or a UTF-16 bridge that can materialize its leaves.
static void mal_builtin_string_search_cursor_init(
    MalBuiltinStringSearch *cursor, const MalString *string,
    const MalString *search, usize from, bool reverse, usize start, usize end
) {
    cursor->length = mal_string_length(search);
    assert(cursor->length != 0);
    cursor->needle = cursor->inline_needle;
    cursor->prefix = cursor->inline_prefix;
    if (cursor->length > MAL_STRING_SEARCH_INLINE_UNITS) {
        cursor->prefix = malloc(cursor->length * (sizeof(u32) + sizeof(c16)));
        if (cursor->prefix == nullptr) abort();
        cursor->needle = (c16 *) (cursor->prefix + cursor->length);
    }
    mal_string_copy_range_to((MalString *) search, 0, cursor->length, cursor->needle);
    if (reverse) {
        for (usize i = 0; i < cursor->length / 2; i++) {
            c16 unit = cursor->needle[i];
            cursor->needle[i] = cursor->needle[cursor->length - i - 1];
            cursor->needle[cursor->length - i - 1] = unit;
        }
    }
    cursor->prefix[0] = 0;
    for (usize i = 1, matched = 0; i < cursor->length; i++) {
        while (matched != 0 && cursor->needle[i] != cursor->needle[matched]) {
            MAL_PERF_COUNT(string_search_linear_comparisons);
            matched = cursor->prefix[matched - 1];
        }
        MAL_PERF_COUNT(string_search_linear_comparisons);
        if (cursor->needle[i] == cursor->needle[matched]) matched++;
        cursor->prefix[i] = (u32) matched;
    }
    cursor->reverse = reverse;
    cursor->segment.length = 0;
    cursor->local = 0;
    cursor->position = reverse ? from + cursor->length : from;
    if (reverse) {
        mal_string_iterator_init_reverse(&cursor->iterator, string, start, cursor->position - start);
    } else {
        if (end == SIZE_MAX) end = mal_string_length(string);
        mal_string_iterator_init(&cursor->iterator, string, from, end - from);
    }
}

// Matches do not overlap: split/replace resume after the complete previous match.
static i64 mal_builtin_string_search_cursor_next(MalBuiltinStringSearch *cursor) {
    usize matched = 0;
    for (;;) {
        if (cursor->local == cursor->segment.length) {
            if (!mal_string_iterator_next(&cursor->iterator, &cursor->segment)) return -1;
            cursor->local = 0;
        }
        if (matched == 0 && cursor->length <= MAL_STRING_SEARCH_INLINE_UNITS) {
            usize next;
            if (cursor->reverse) {
                usize found = mal_builtin_string_segment_reverse_find_unit(
                    &cursor->segment, cursor->segment.length - cursor->local, cursor->needle[0]);
                next = found == MAL_STRING_UNIT_NOT_FOUND
                    ? cursor->segment.length : cursor->segment.length - found - 1;
                cursor->position -= next - cursor->local;
            } else {
                next = mal_builtin_string_segment_find_unit(
                    &cursor->segment, cursor->local, cursor->needle[0]);
                cursor->position += next - cursor->local;
            }
            cursor->local = next;
            if (next == cursor->segment.length) continue;
            cursor->local++;
            if (cursor->reverse) cursor->position--;
            else cursor->position++;
            MAL_PERF_COUNT(string_search_linear_comparisons);
            if (cursor->length == 1) return (i64) (cursor->reverse ? cursor->position : cursor->position - 1);
            matched = 1;
            continue;
        }
        usize index = cursor->reverse
            ? cursor->segment.length - cursor->local - 1 : cursor->local;
        c16 unit = mal_string_segment_code_unit_at(&cursor->segment, index);
        cursor->local++;
        if (cursor->reverse) cursor->position--;
        else cursor->position++;
        while (matched != 0 && unit != cursor->needle[matched]) {
            MAL_PERF_COUNT(string_search_linear_comparisons);
            matched = cursor->prefix[matched - 1];
        }
        MAL_PERF_COUNT(string_search_linear_comparisons);
        if (unit == cursor->needle[matched]) matched++;
        if (matched == cursor->length) {
            return (i64) (cursor->reverse ? cursor->position : cursor->position - cursor->length);
        }
    }
}

static void mal_builtin_string_search_cursor_dispose(MalBuiltinStringSearch *cursor) {
    mal_string_iterator_dispose(&cursor->iterator);
    if (cursor->prefix != cursor->inline_prefix) free(cursor->prefix);
}

typedef struct MalBuiltinStringCopyCursor {
    MalStringIterator iterator;
    MalStringSegment segment;
    usize local;
    usize position;
} MalBuiltinStringCopyCursor;

static void mal_builtin_string_copy_cursor_init(
    MalBuiltinStringCopyCursor *cursor, const MalString *string, usize start, usize length
) {
    mal_string_iterator_init(&cursor->iterator, string, start, length);
    cursor->segment.length = 0;
    cursor->local = 0;
    cursor->position = 0;
}

static void mal_builtin_string_copy_cursor_advance(
    MalBuiltinStringCopyCursor *cursor, usize end, MalTextBuffer *output
) {
    while (cursor->position < end) {
        if (cursor->local == cursor->segment.length) {
            if (!mal_string_iterator_next(&cursor->iterator, &cursor->segment)) abort();
            cursor->local = 0;
        }
        usize count = cursor->segment.length - cursor->local;
        if (count > end - cursor->position) count = end - cursor->position;
        if (output != nullptr) {
            if (cursor->segment.latin1) {
                mal_text_buffer_append_latin1(output, cursor->segment.latin1_units + cursor->local, count);
            } else {
                mal_text_buffer_append_units(output, cursor->segment.utf16_units + cursor->local, count);
            }
        }
        cursor->local += count;
        cursor->position += count;
    }
}

static c16 mal_builtin_string_copy_cursor_read(MalBuiltinStringCopyCursor *cursor) {
    if (cursor->local == cursor->segment.length) {
        if (!mal_string_iterator_next(&cursor->iterator, &cursor->segment)) abort();
        cursor->local = 0;
    }
    cursor->position++;
    return mal_string_segment_code_unit_at(&cursor->segment, cursor->local++);
}

/**
 * Finds a needle of fewer than `MAL_STRING_SEARCH_INLINE_UNITS` units that starts at or after
 * `from`, where it still fits. Comparing the first and the last unit of eight starts at a time
 * leaves few to verify, however common the first unit is.
 */
static i64 mal_builtin_string_find_latin1(
    const u8 *units, usize from, usize length, const u8 *needle, usize needle_length
) {
    const u64 ones = UINT64_C(0x0101010101010101), tops = UINT64_C(0x8080808080808080);
    const u64 first = ones * needle[0], last = ones * needle[needle_length - 1];
    const u8 *ends = units + needle_length - 1;
    usize starts = length - needle_length + 1;
    usize position = from;
    if (needle_length == 1 && starts - from > 32) {
        const u8 *match = memchr(units + from, needle[0], starts - from);
        return match == nullptr ? -1 : match - units;
    }
    while (position < starts && starts - from >= 8) {
        // The last word looks at some starts again, which didn't match, and at none before `from`.
        if (position + 8 > starts) position = starts - 8;
        u64 head, tail;
        memcpy(&head, units + position, sizeof(head));
        memcpy(&tail, ends + position, sizeof(tail));
        u64 difference = (head ^ first) | (tail ^ last);
        // A borrow can flag a unit above a real match, so each one is verified in full.
        for (u64 found = (difference - ones) & ~difference & tops; found != 0; found &= found - 1) {
            usize start = position + ((usize) __builtin_ctzll(found) >> 3);
            if (needle_length <= 16 ? mal_string_short_latin1_equal(units + start, needle, needle_length)
                    : memcmp(units + start, needle, needle_length) == 0) return (i64) start;
        }
        position += 8;
    }
    for (; position < starts; position++) {
        if (units[position] == needle[0] && ends[position] == needle[needle_length - 1] &&
            memcmp(units + position, needle, needle_length) == 0) return (i64) position;
    }
    return -1;
}

// A nonempty needle that fits, where either string is UTF-16, a rope, or a long needle.
static __attribute__((noinline)) i64 mal_builtin_string_find_leaves(
    const MalString *string, const MalString *search, usize from, usize length
) {
    usize search_length = mal_string_length(search);
    if (search_length == 1 && string->storage != MAL_STRING_STORAGE_CONS) {
        MalStringSegment segment = mal_string_flat_segment((MalString *) string);
        segment.length = length;
        usize candidate = mal_builtin_string_segment_find_unit(
            &segment, from, mal_string_code_unit_at((MalString *) search, 0));
        return candidate == length ? -1 : (i64) candidate;
    }

    if (search_length >= MAL_STRING_SEARCH_INLINE_UNITS) {
        MalBuiltinStringSearch cursor;
        mal_builtin_string_search_cursor_init(&cursor, string, search, from, false, 0, length);
        i64 result = mal_builtin_string_search_cursor_next(&cursor);
        mal_builtin_string_search_cursor_dispose(&cursor);
        return result;
    }
    MalStringSegment needle;
    bool contiguous_needle = mal_string_try_get_segment(search, 0, search_length, &needle);
    c16 first = contiguous_needle ? mal_string_segment_code_unit_at(&needle, 0)
        : mal_string_code_unit_at((MalString *) search, 0);
    c16 last = contiguous_needle ? mal_string_segment_code_unit_at(&needle, search_length - 1)
        : mal_string_code_unit_at((MalString *) search, search_length - 1);
    usize end = length - search_length + 1;
    MalStringSegment segment;
    bool contiguous = mal_string_try_get_segment(string, from, length - from, &segment);
    MalStringIterator iterator;
    if (!contiguous) mal_string_iterator_init(&iterator, string, from, length - from);
    usize offset = from;
    i64 result = -1;
    while (offset < end && (contiguous || mal_string_iterator_next(&iterator, &segment))) {
        // Keep the complete leaf for match verification, limiting only candidate starts.
        MalStringSegment candidates = segment;
        if (candidates.length > end - offset) candidates.length = end - offset;
        usize local = 0;
        while (local < candidates.length) {
            usize candidate = mal_builtin_string_segment_find_unit(&candidates, local, first);
            if (candidate == candidates.length) break;
            usize position = offset + candidate;
            if (search_length == 1) {
                result = (i64) position;
                goto done;
            }
            bool contained = search_length <= segment.length - candidate;
            if (!contained || !contiguous_needle) {
                // Switch once before verification would restart at a rope root.
                MalBuiltinStringSearch cursor;
                mal_builtin_string_search_cursor_init(&cursor, string, search, position, false, 0, length);
                result = mal_builtin_string_search_cursor_next(&cursor);
                mal_builtin_string_search_cursor_dispose(&cursor);
                goto done;
            }
            c16 actual_last = mal_string_segment_code_unit_at(
                &segment, candidate + search_length - 1);
            if (actual_last == last) {
                usize interior_length = search_length - 2;
                bool equal = interior_length == 0;
                if (!equal) {
                    MAL_PERF_ADD(string_search_memcmp_code_units, interior_length);
                    equal = mal_builtin_string_segments_equal(
                        &segment, candidate + 1, &needle, 1, interior_length);
                }
                if (equal) {
                    result = (i64) position;
                    goto done;
                }
            }
            local = candidate + 1;
        }
        offset += segment.length;
    }
done:
    if (!contiguous) mal_string_iterator_dispose(&iterator);
    return result;
}

static i64 mal_builtin_string_find(const MalString *string, const MalString *search, usize from, usize length) {
    usize search_length = mal_string_length(search);
    if (search_length > length || from > length - search_length) return -1;
    if (search_length == 0) return (i64) from;
    if (string == search) return 0;
    if (search_length < MAL_STRING_SEARCH_INLINE_UNITS) {
        const u8 *units = mal_string_contiguous_latin1(string);
        const u8 *needle_units = mal_string_contiguous_latin1(search);
        if (units != nullptr && needle_units != nullptr) {
            return mal_builtin_string_find_latin1(units, from, length, needle_units, search_length);
        }
    }
    return mal_builtin_string_find_leaves(string, search, from, length);
}

static i64 mal_builtin_string_reverse_find(
    const MalString *string, const MalString *search, usize from, usize start
) {
    MAL_PERF_COUNT(string_reverse_search_calls);
    usize search_length = mal_string_length(search);
    if (search_length == 0) return (i64) from;
    if (string == search) return 0;
    if (search_length >= MAL_STRING_SEARCH_INLINE_UNITS) {
        MalBuiltinStringSearch cursor;
        mal_builtin_string_search_cursor_init(&cursor, string, search, from, true, start, SIZE_MAX);
        i64 result = mal_builtin_string_search_cursor_next(&cursor);
        mal_builtin_string_search_cursor_dispose(&cursor);
        return result;
    }
    MalStringSegment needle;
    bool contiguous_needle = search_length > 1 &&
        mal_string_try_get_segment(search, 0, search_length, &needle);
    c16 first = contiguous_needle ? mal_string_segment_code_unit_at(&needle, 0)
        : mal_string_code_unit_at((MalString *) search, 0);
    MalStringIterator iterator;
    // Expose trailing units for local verification; candidate starts remain bounded by from.
    mal_string_iterator_init_reverse(&iterator, string, start, from + search_length - start);
    MalStringSegment segment;
    usize offset = from + search_length;
    i64 result = -1;
    while (mal_string_iterator_next(&iterator, &segment)) {
        offset -= segment.length;
        if (offset > from) continue;
        usize end = segment.length;
        if (end > from - offset + 1) end = from - offset + 1;
        while (end != 0) {
            usize position = mal_builtin_string_segment_reverse_find_unit(&segment, end, first);
            if (position == MAL_STRING_UNIT_NOT_FOUND) {
                MAL_PERF_ADD(string_reverse_search_first_unit_rejects, end);
                break;
            }
            MAL_PERF_ADD(string_reverse_search_first_unit_rejects, end - position - 1);
            MAL_PERF_COUNT(string_reverse_search_candidates);
            if (search_length == 1) {
                result = (i64) (offset + position);
                goto done;
            }
            if (search_length > segment.length - position || !contiguous_needle) {
                MalBuiltinStringSearch cursor;
                mal_builtin_string_search_cursor_init(
                    &cursor, string, search, offset + position, true, start, SIZE_MAX);
                result = mal_builtin_string_search_cursor_next(&cursor);
                mal_builtin_string_search_cursor_dispose(&cursor);
                goto done;
            }
            MAL_PERF_COUNT(string_reverse_search_memcmp_calls);
            if (mal_builtin_string_segments_equal(
                    &segment, position + 1, &needle, 1, search_length - 1)) {
                result = (i64) (offset + position);
                goto done;
            }
            end = position;
        }
    }
done:
    mal_string_iterator_dispose(&iterator);
    return result;
}

static MalValue mal_builtin_string_search_impl(
    MalString *string, usize range_start, usize range_end, MalString *search, f64 position, MalStringSearchOp operation
) {
    MalValue result;
    usize length = range_end - range_start;
    usize search_length = mal_string_length(search);
    if (operation == MAL_STRING_SEARCH_LAST_INDEX_OF) {
        if (search_length > length) {
            result = mal_value_from_i32(-1);
            return result;
        }
        usize max_start = length - search_length;
        position = isnan(position) ? INFINITY : mal_ops_number_to_integer_or_infinity(position);
        usize start = position <= 0 ? 0 : position >= (f64) max_start ? max_start : (usize) position;
        i64 match = mal_builtin_string_reverse_find(string, search, range_start + start, range_start);
        result = mal_value_from_i32(match < (i64) range_start ? -1 : (i32) (match - range_start));
        return result;
    }
    position = mal_ops_number_to_length(position);
    usize start = position >= (f64) length ? length : (usize) position;
    switch (operation) {
        case MAL_STRING_SEARCH_INDEX_OF:
            {
                i64 match = mal_builtin_string_find(string, search, range_start + start, range_end);
                result = mal_value_from_i32(match < 0 ? -1 : (i32) (match - range_start));
            }
            break;
        case MAL_STRING_SEARCH_INCLUDES:
            result = mal_value_new_boolean(mal_builtin_string_find(string, search, range_start + start, range_end) >= 0);
            break;
        case MAL_STRING_SEARCH_STARTS_WITH:
            result = mal_value_new_boolean(search_length <= length - start &&
                mal_builtin_string_matches_at(string, search, range_start + start));
            break;
        case MAL_STRING_SEARCH_ENDS_WITH:
            result = mal_value_new_boolean(search_length <= start &&
                mal_builtin_string_matches_at(string, search, range_start + start - search_length));
            break;
        default:
            abort();
    }
    return result;
}

bool mal_builtin_string_search_direct(
    MalValue receiver, MalValue needle, f64 position,
    MalStringSearchOp operation, MalValue *result
) {
    if (!mal_value_is_string(receiver) || !mal_value_is_string(needle)) {
        return false;
    }
    *result = mal_builtin_string_search_impl(
        mal_value_to_string(receiver), 0, mal_string_length(mal_value_to_string(receiver)),
        mal_value_to_string(needle), position, operation);
    return true;
}

MalValue mal_builtin_string_search_strings(
    MalString *string, usize start, usize end, MalString *search, f64 position, MalStringSearchOp operation
) {
    return mal_builtin_string_search_impl(string, start, end, search, position, operation);
}

static MalValue mal_builtin_string_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) callee;

    MalString *string;
    if (arg_count == 0) {
        string = mal_intrinsic_ascii(vm, "");
    } else if (mal_value_is_symbol(args[0]) && mal_value_is_undefined(new_target)) {
        // String(symbol) (call, not construct) yields SymbolDescriptiveString.
        return mal_builtin_symbol_descriptive_string(vm, args[0]);
    } else {
        string = mal_builtin_string_coerce(vm, args[0]);
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }

    if (mal_value_is_undefined(new_target)) {
        return mal_value_from_string(string);
    }

    // %String%.prototype is non-writable and non-configurable, so the intrinsic
    // constructor as new.target names the intrinsic prototype without a lookup.
    if (new_target == vm->intrinsics[MAL_INTRINSIC_STRING_CONSTRUCTOR]) {
        MalValue root_value = mal_value_from_string(string);
        MalRootSpan root_span;
        mal_gc_root(&root_span, &root_value, 1);
        MalValue result = mal_value_from_primitive_wrapper(mal_primitive_wrapper_object_new(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_STRING_PROTOTYPE]),
            MAL_PRIMITIVE_WRAPPER_STRING,
            root_value
        ));
        mal_gc_unroot(&root_span);
        return result;
    }

    MalValue roots[2] = {
        mal_value_from_string(string),
        mal_value_new_undefined(),
    };
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, 2);
    MalObject *prototype;
    if (!mal_vm_get_prototype_from_constructor(
            vm, new_target, MAL_INTRINSIC_STRING_PROTOTYPE, &prototype)) {
        mal_gc_unroot(&root_span);
        return mal_value_new_undefined();
    }
    roots[1] = mal_value_from_object(prototype);

    MalValue result = mal_value_from_primitive_wrapper(mal_primitive_wrapper_object_new(
        &vm->heap,
        mal_value_to_object(roots[1]),
        MAL_PRIMITIVE_WRAPPER_STRING,
        roots[0]
    ));
    mal_gc_unroot(&root_span);
    return result;
}

static bool mal_builtin_string_code_input(
    MalVm *vm, const MalValue *values, const f64 *numbers, i32 index,
    bool code_points, u32 *code_out
) {
    f64 raw = numbers != nullptr ? numbers[index] : mal_builtin_string_arg_to_number(vm, values[index]);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    if (!code_points) {
        *code_out = mal_ops_number_to_uint_width(raw, 16);
        return true;
    }
    if (isnan(raw) || raw < 0 || raw > 0x10FFFF || raw != trunc(raw)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid code point");
        return false;
    }
    *code_out = (u32) raw;
    return true;
}

static MalValue mal_builtin_string_from_codes(
    MalVm *vm, const MalValue *values, const f64 *numbers, i32 count, bool code_points
) {
    usize input_count = (usize) count;
    if (input_count == 0) return mal_builtin_string_empty(vm);
    if (input_count == 1) {
        u32 code;
        if (!mal_builtin_string_code_input(vm, values, numbers, 0, code_points, &code)) return mal_value_new_undefined();
        if (code <= 0xFFFF) return mal_value_from_string(mal_intrinsic_code_unit(vm, (c16) code));
        c16 pair[2];
        mal_utf16_emit_pair(code, pair);
        return mal_builtin_string_from_units(vm, pair, 2);
    }
    if (input_count > MAL_STRING_MAX_CODE_UNITS) {
        mal_builtin_string_throw_length(vm);
        return mal_value_new_undefined();
    }
    usize capacity = code_points
        ? (input_count > MAL_STRING_MAX_CODE_UNITS / 2 ? MAL_STRING_MAX_CODE_UNITS : input_count * 2)
        : input_count;
    usize bytes;
    if (!mal_checked_size_multiply(sizeof(c16), capacity, SIZE_MAX, &bytes)) {
        mal_builtin_string_throw_length(vm);
        return mal_value_new_undefined();
    }
    c16 inline_code_units[MAL_STRING_INLINE_CODE_UNITS];
    bool inline_buffer = input_count <= MAL_STRING_INLINE_CODE_UNITS;
    c16 *code_units = inline_buffer ? inline_code_units : mal_heap_alloc_raw_profiled(
        &vm->heap, bytes, MAL_PROFILE_ALLOCATION_FAMILY_STRING);
    usize length = 0;
    for (i32 i = 0; i < count; i++) {
        u32 code;
        if (!mal_builtin_string_code_input(vm, values, numbers, i, code_points, &code)) {
            if (!inline_buffer) gc_free_raw(&vm->heap, code_units);
            return mal_value_new_undefined();
        }
        usize width = code <= 0xFFFF ? 1 : 2;
        if (length > MAL_STRING_MAX_CODE_UNITS - width) {
            if (!inline_buffer) gc_free_raw(&vm->heap, code_units);
            mal_builtin_string_throw_length(vm);
            return mal_value_new_undefined();
        }
        if (inline_buffer && length + width > MAL_STRING_INLINE_CODE_UNITS) {
            c16 *grown = mal_heap_alloc_raw_profiled(&vm->heap, bytes, MAL_PROFILE_ALLOCATION_FAMILY_STRING);
            memcpy(grown, inline_code_units, sizeof(c16) * length);
            code_units = grown;
            inline_buffer = false;
        }
        if (width == 1) code_units[length++] = (c16) code;
        else {
            mal_utf16_emit_pair(code, code_units + length);
            length += 2;
        }
    }
    if (inline_buffer) return mal_builtin_string_from_units(vm, inline_code_units, length);
    return mal_value_from_string(mal_string_new_owned(&vm->heap, code_units, length));
}

MalValue mal_builtin_string_from_codes_numbers(MalVm *vm, const f64 *numbers, i32 count, bool code_points) {
    return mal_builtin_string_from_codes(vm, nullptr, numbers, count, code_points);
}

static MalValue mal_builtin_string_from_char_code(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    return mal_builtin_string_from_codes(vm, args, nullptr, arg_count, false);
}

static MalValue mal_builtin_string_from_code_point(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    return mal_builtin_string_from_codes(vm, args, nullptr, arg_count, true);
}

static bool mal_builtin_string_raw_index_key(
    MalVm *vm, u64 index, MalKey *key_out
) {
    if (index < UINT32_MAX) {
        *key_out = mal_key_index(index);
        return true;
    }
    // 2^32-1 and larger integer names are ordinary string keys, not array
    // indices. The ToLength domain is exactly representable through 2^53-1.
    return mal_vm_value_to_property_key(
        vm, mal_value_from_f64((f64) index), key_out);
}

static bool mal_builtin_string_raw_append(
    MalVm *vm, MalRootedValueList *parts, usize *total_length,
    MalValue value
) {
    MalString *string;
    if (!mal_vm_to_string(vm, value, &string)) {
        return false;
    }
    usize length = mal_string_length(string);
    if (!mal_checked_size_add(
            *total_length, length, MAL_STRING_MAX_CODE_UNITS,
            total_length)) {
        return mal_builtin_string_throw_length(vm);
    }
    if (length != 0) {
        // The root list uses native malloc only while growing, so the freshly
        // coerced string cannot be collected before this append publishes it.
        mal_rooted_value_list_append(
            parts, mal_value_from_string(string));
    }
    return true;
}

static MalValue mal_builtin_string_finish_text(MalVm *vm, MalTextBuffer *buffer) {
    if (buffer->status == MAL_TEXT_BUFFER_OK) {
        return mal_value_from_string(mal_text_buffer_finish(&vm->heap, buffer));
    }
    if (buffer->status == MAL_TEXT_BUFFER_LENGTH_OVERFLOW) mal_builtin_string_throw_length(vm);
    else mal_vm_throw_allocation_error(vm);
    mal_text_buffer_dispose(buffer);
    return mal_value_new_undefined();
}

static MalValue mal_builtin_string_raw_flatten(
    MalVm *vm, const MalRootedValueList *parts, usize total_length
) {
    if (total_length == 0) {
        return mal_builtin_string_empty(vm);
    }
    if (parts->count == 1) {
        return parts->values[0];
    }

    MalTextBuffer buffer = {.heap = &vm->heap};
    mal_text_buffer_reserve(&buffer, total_length);
    for (usize i = 0; i < parts->count && buffer.status == MAL_TEXT_BUFFER_OK; i++) {
        mal_text_buffer_append_string(&buffer, mal_value_to_string(parts->values[i]));
    }
    return mal_builtin_string_finish_text(vm, &buffer);
}

static MalValue mal_builtin_string_raw(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;

    // Get(template, "raw"), then LengthOfArrayLike(raw). The raw object and
    // every coerced non-empty part remain rooted across later getters and user
    // coercions; the final exact managed buffer is adopted without another copy.
    MalValue raw;
    if (!mal_vm_get_property(
            vm,
            arg_count >= 1 ? args[0] : mal_value_new_undefined(),
            mal_intrinsic_string_key(vm, "raw"), &raw)) {
        return mal_value_new_undefined();
    }
    MalValue raw_roots[2] = {
        raw,
        mal_value_new_undefined(),
    };
    MalRootSpan raw_span;
    mal_gc_root(&raw_span, raw_roots, 2);
    MalRootedValueList parts;
    mal_rooted_value_list_init(&parts);
    mal_gc_native_rooted_begin(vm);
    MalValue result = mal_value_new_undefined();

    MalValue length_value;
    if (!mal_vm_get_property(
            vm, raw_roots[0], mal_intrinsic_string_key(vm, "length"),
            &length_value)) {
        goto done;
    }
    raw_roots[1] = length_value;
    f64 length_number;
    if (!mal_vm_to_number(vm, raw_roots[1], &length_number)) {
        goto done;
    }
    raw_roots[1] = mal_value_new_undefined();
    f64 safe_length = mal_ops_number_to_length(length_number);
    if (!(safe_length > 0)) {
        result = mal_builtin_string_empty(vm);
        goto done;
    }

    u64 literal_count = (u64) safe_length;
    u64 substitution_count = (u64) (arg_count - 1);
    usize total_length = 0;
    for (u64 index = 0;; index++) {
        MalKey key;
        if (!mal_builtin_string_raw_index_key(vm, index, &key)) {
            goto done;
        }
        MalValue segment;
        if (!mal_vm_get_property(vm, raw_roots[0], key, &segment)) {
            goto done;
        }
        raw_roots[1] = segment;
        if (
            !mal_builtin_string_raw_append(
                vm, &parts, &total_length, raw_roots[1])) {
            goto done;
        }
        raw_roots[1] = mal_value_new_undefined();

        if (index + 1 == literal_count) {
            break;
        }
        if (index < substitution_count) {
            raw_roots[1] = args[index + 1];
            if (!mal_builtin_string_raw_append(
                    vm, &parts, &total_length, raw_roots[1])) {
                goto done;
            }
            raw_roots[1] = mal_value_new_undefined();
        }
    }

    result = mal_builtin_string_raw_flatten(vm, &parts, total_length);

done:
    mal_gc_native_rooted_end(vm);
    mal_rooted_value_list_dispose(&parts);
    mal_gc_unroot(&raw_span);
    return result;
}

bool mal_builtin_string_character_direct(
    MalVm *vm, MalValue receiver, f64 position,
    MalStringCharacterOp operation, MalValue *result
) {
    if (!mal_builtin_string_is_flat_value(receiver)) return false;
    *result = mal_builtin_string_character_numeric(
        vm, mal_value_to_string(receiver), 0, mal_string_length(mal_value_to_string(receiver)), position, operation);
    return true;
}

static MalValue mal_builtin_string_prototype_code_point_at(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    f64 primitive_position;
    MalValue primitive_result;
    if (mal_builtin_string_primitive_number_arg(args, arg_count, 0, 0.0, &primitive_position) &&
        mal_builtin_string_character_direct(vm, this_value, primitive_position,
            MAL_STRING_CHARACTER_CODE_POINT_AT, &primitive_result)) {
        return primitive_result;
    }

    MalString *string = mal_builtin_string_this_to_string(vm, this_value);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    MalBuiltinRootedString string_root;
    mal_builtin_string_root_init(&string_root, string);
    // ToIntegerOrInfinity(pos): NaN → 0, else truncate (runs a user valueOf).
    f64 position = arg_count >= 1 ? mal_builtin_string_arg_to_number(vm, args[0]) : 0;
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_builtin_string_root_dispose(&string_root);
        return mal_value_new_undefined();
    }
    position = mal_ops_number_to_integer_or_infinity(position);
    string = mal_builtin_string_root_get(&string_root);
    if (position < 0 || position >= (f64) mal_string_length(string)) {
        mal_builtin_string_root_dispose(&string_root);
        return mal_value_new_undefined();
    }

    // Repeated reads of a rope receiver would each descend it; flatten once.
    if (string->storage == MAL_STRING_STORAGE_CONS) mal_string_flat_segment(string);
    MalValue result = mal_value_from_i32((i32) mal_builtin_string_code_point_in_range(
        string, (usize) position, mal_string_length(string)));
    mal_builtin_string_root_dispose(&string_root);
    return result;
}

static MalValue mal_builtin_string_prototype_char_at(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    f64 primitive_position;
    MalValue primitive_result;
    if (mal_builtin_string_primitive_number_arg(args, arg_count, 0, 0.0, &primitive_position) &&
        mal_builtin_string_character_direct(vm, this_value, primitive_position,
            MAL_STRING_CHARACTER_CHAR_AT, &primitive_result)) {
        return primitive_result;
    }

    MalString *string = mal_builtin_string_this_to_string(vm, this_value);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    MalBuiltinRootedString string_root;
    mal_builtin_string_root_init(&string_root, string);
    // ToIntegerOrInfinity(pos): NaN → 0, else truncate (a Symbol throws via the
    // VM ToNumber, surfaced at the call boundary).
    f64 position = arg_count >= 1 ? mal_builtin_string_arg_to_number(vm, args[0]) : 0;
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_builtin_string_root_dispose(&string_root);
        return mal_value_new_undefined();
    }
    position = mal_ops_number_to_integer_or_infinity(position);
    string = mal_builtin_string_root_get(&string_root);
    if (position < 0 || position >= (f64) mal_string_length(string)) {
        mal_builtin_string_root_dispose(&string_root);
        return mal_builtin_string_empty(vm);
    }

    MalValue result = mal_builtin_string_slice(vm, string, (usize) position, 1);
    mal_builtin_string_root_dispose(&string_root);
    return result;
}

static MalValue mal_builtin_string_prototype_char_code_at(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    f64 primitive_position;
    if (mal_builtin_string_is_flat_value(this_value) &&
        mal_builtin_string_primitive_number_arg(
            args, arg_count, 0, 0.0, &primitive_position)) {
        return mal_builtin_string_char_code_at_number(this_value, primitive_position);
    }

    MalString *string = mal_builtin_string_this_to_string(vm, this_value);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    MalBuiltinRootedString string_root;
    mal_builtin_string_root_init(&string_root, string);
    // ToIntegerOrInfinity(pos): NaN → 0, else truncate.
    f64 position = arg_count >= 1 ? mal_builtin_string_arg_to_number(vm, args[0]) : 0;
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_builtin_string_root_dispose(&string_root);
        return mal_value_new_undefined();
    }
    position = mal_ops_number_to_integer_or_infinity(position);
    string = mal_builtin_string_root_get(&string_root);
    if (position < 0 || position >= (f64) mal_string_length(string)) {
        mal_builtin_string_root_dispose(&string_root);
        return mal_value_new_nan();
    }

    MalValue result = mal_value_from_i32(
        mal_string_code_unit_at(string, (usize) position));
    mal_builtin_string_root_dispose(&string_root);
    return result;
}

const MalNativeFunctionCallback mal_builtin_string_char_code_at_callback =
    mal_builtin_string_prototype_char_code_at;

bool mal_builtin_string_char_code_at_try(
    MalVm *vm, MalValue callee, MalValue this_value,
    const MalValue *args, i32 arg_count,
    MalStringLeafReadCache *leaf_cache, MalValue *out
) {
    if (arg_count >= 0 && mal_value_is_string(this_value) &&
        mal_value_is_native_function_object(callee) &&
        mal_native_function_object_callback(mal_value_to_native_function_object(callee)) ==
            mal_builtin_string_prototype_char_code_at &&
        (arg_count == 0 || mal_ops_is_number(args[0]))) {
        f64 position = arg_count == 0
            ? 0
            : mal_ops_number_as_f64(args[0]);
        position = mal_ops_number_to_integer_or_infinity(position);
        MalValue result;
        if (position < 0 || position >= (f64) mal_string_length(mal_value_to_string(this_value))) {
            result = mal_value_new_nan();
        } else {
            result = mal_builtin_string_char_code_at_cached_in_bounds(
                vm, leaf_cache, this_value, (usize) position);
        }
        *out = result;
        return true;
    }

    return false;
}

MalCompletion mal_builtin_string_char_code_at_direct_slow(
    MalVm *vm, MalValue callee,
    MalValue this_value, const MalValue *args, i32 arg_count,
    MalStringLeafReadCache *leaf_cache
) {
    MalValue result;
    if (mal_builtin_string_char_code_at_try(
            vm, callee, this_value, args, arg_count, leaf_cache, &result)) {
        return (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = result};
    }
    return mal_vm_call_cached_checked(vm, callee, this_value, args, arg_count);
}

MalCompletion mal_builtin_string_char_code_at_direct_in_bounds(
    MalVm *vm,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count,
    f64 position,
    MalStringLeafReadCache *leaf_cache
) {
    if (arg_count == 1 && mal_value_is_string(this_value) &&
        mal_value_is_native_function_object(callee) &&
        mal_native_function_object_callback(mal_value_to_native_function_object(callee)) ==
            mal_builtin_string_prototype_char_code_at) {
        assert(position >= 0 &&
               position < (f64) mal_string_length(mal_value_to_string(this_value)) &&
               trunc(position) == position);
        MalValue result = mal_builtin_string_char_code_at_cached_in_bounds(
            vm, leaf_cache, this_value, (usize) position);
        return (MalCompletion) {
            .kind = MAL_COMPLETION_NORMAL,
            .value = result,
        };
    }

    return mal_vm_call_cached_checked(
        vm, callee, this_value, args, arg_count);
}

bool mal_string_unit_span_rope(MalString *string, MalStringUnitSpan *span) {
    if (string->storage != MAL_STRING_STORAGE_CONS ||
        string->length > MAL_STRING_UNIT_SPAN_FLATTEN_CODE_UNITS) {
        return false;
    }
    MalStringSegment segment = mal_string_flat_segment(string);
    *span = (MalStringUnitSpan) {
        .latin1 = segment.latin1 ? segment.latin1_units : nullptr,
        .units = segment.latin1 ? nullptr : segment.utf16_units,
        .length = string->length,
    };
    return true;
}

MalValue mal_builtin_string_char_code_at_rope_in_bounds(
    MalVm *vm, MalStringLeafReadCache *cache, MalValue this_value, usize position
) {
    MalString *string = mal_value_to_string(this_value);
    if (string->storage != MAL_STRING_STORAGE_CONS) {
        return mal_builtin_string_char_code_at_in_bounds(this_value, position);
    }
    if (cache->heap_epoch != vm->heap.epoch || cache->source != string) {
        // One-off reads need no leaf range; resolve it only after this rope is read again.
        cache->source = string;
        cache->heap_epoch = vm->heap.epoch;
        cache->end = 0;
        cache->misses = 0;
        return mal_builtin_string_char_code_at_in_bounds(this_value, position);
    }
    // Sweep epochs protect unrooted leaf identities; payload addresses are reacquired each read.
    if (position < cache->start || position >= cache->end) {
        // Repeated misses on one rope mean a scan across its leaves: flatten it
        // once in its compact encoding. Append loops read a new rope each time,
        // which resets the count, so they never recopy. Allocation only requests
        // a later safepoint, so this read still cannot collect.
        cache->misses++;
        if (cache->misses >= MAL_STRING_LEAF_READ_FLATTEN_MISSES &&
            string->length <= MAL_STRING_LEAF_READ_FLATTEN_CODE_UNITS) {
            mal_string_flat_segment(string);
            cache->source = nullptr;
            cache->misses = 0;
            return mal_builtin_string_char_code_at_in_bounds(this_value, position);
        }
        usize available;
        mal_string_get_leaf_range(string, position, &cache->leaf, &cache->leaf_offset, &available);
        cache->source = string;
        cache->start = position;
        cache->end = position + available;
        cache->heap_epoch = vm->heap.epoch;
    }
    MalValue result = mal_value_from_i32(mal_string_flat_code_unit_at(
        cache->leaf, cache->leaf_offset + position - cache->start));
    return result;
}

MalValue mal_builtin_string_char_code_at_cached_number_slow(
    MalVm *vm, MalStringLeafReadCache *cache, MalValue this_value, f64 position
) {
    position = mal_ops_number_to_integer_or_infinity(position);
    if (position < 0 || position >= (f64) mal_string_length(mal_value_to_string(this_value))) {
        return mal_value_new_nan();
    }
    return mal_builtin_string_char_code_at_rope_in_bounds(vm, cache, this_value, (usize) position);
}

MalValue mal_builtin_string_char_code_at_known_generic(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count
) {
    return mal_builtin_string_prototype_char_code_at(
        vm, this_value, args, arg_count, MAL_VALUE_UNDEFINED,
        MAL_VALUE_UNDEFINED);
}

static MalValue mal_builtin_string_prototype_at(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    f64 primitive_position;
    MalValue primitive_result;
    if (mal_builtin_string_primitive_number_arg(args, arg_count, 0, 0.0, &primitive_position) &&
        mal_builtin_string_character_direct(vm, this_value, primitive_position,
            MAL_STRING_CHARACTER_AT, &primitive_result)) {
        return primitive_result;
    }

    MalString *string = mal_builtin_string_this_to_string(vm, this_value);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    MalBuiltinRootedString string_root;
    mal_builtin_string_root_init(&string_root, string);
    f64 relative = arg_count >= 1 ? mal_builtin_string_arg_to_number(vm, args[0]) : 0;
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_builtin_string_root_dispose(&string_root);
        return mal_value_new_undefined();
    }
    relative = mal_ops_number_to_integer_or_infinity(relative);
    string = mal_builtin_string_root_get(&string_root);
    if (relative < 0) {
        relative += (f64) mal_string_length(string);
    }
    if (relative < 0 || relative >= (f64) mal_string_length(string)) {
        mal_builtin_string_root_dispose(&string_root);
        return mal_value_new_undefined();
    }

    MalValue result = mal_builtin_string_slice(vm, string, (usize) relative, 1);
    mal_builtin_string_root_dispose(&string_root);
    return result;
}

static MalValue mal_builtin_string_prototype_index_of(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    f64 primitive_position = 0.0;
    MalValue primitive_result;
    if (arg_count >= 1 && mal_builtin_string_primitive_number_arg(
            args, arg_count, 1, 0.0, &primitive_position) &&
        mal_builtin_string_search_direct(this_value, args[0], primitive_position,
            MAL_STRING_SEARCH_INDEX_OF, &primitive_result)) {
        return primitive_result;
    }

    MalString *string = mal_builtin_string_this_to_string(vm, this_value);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    MalBuiltinRootedString string_root;
    mal_builtin_string_root_init(&string_root, string);
    MalString *search = mal_builtin_string_coerce(
        vm, arg_count >= 1 ? args[0] : mal_value_new_undefined());
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_builtin_string_root_dispose(&string_root);
        return mal_value_new_undefined();
    }
    MalBuiltinRootedString search_root;
    mal_builtin_string_root_init(&search_root, search);
    usize from = 0;
    if (arg_count >= 2) {
        f64 position = mal_builtin_string_arg_to_number(vm, args[1]);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            mal_builtin_string_root_dispose(&search_root);
            mal_builtin_string_root_dispose(&string_root);
            return mal_value_new_undefined();
        }
        string = mal_builtin_string_root_get(&string_root);
        f64 length = (f64) mal_string_length(string);
        position = mal_ops_number_to_length(position);
        from = (usize) (position > length ? length : position);
    }

    string = mal_builtin_string_root_get(&string_root);
    search = mal_builtin_string_root_get(&search_root);
    MalValue result = mal_value_from_i32(
        (i32) mal_builtin_string_find(string, search, from, mal_string_length(string)));
    mal_builtin_string_root_dispose(&search_root);
    mal_builtin_string_root_dispose(&string_root);
    return result;
}

static MalValue mal_builtin_string_prototype_last_index_of(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    f64 primitive_position = NAN;
    MalValue primitive_result;
    if (arg_count >= 1 && mal_builtin_string_primitive_number_arg(
            args, arg_count, 1, NAN, &primitive_position) &&
        mal_builtin_string_search_direct(this_value, args[0], primitive_position,
            MAL_STRING_SEARCH_LAST_INDEX_OF, &primitive_result)) {
        return primitive_result;
    }

    MalString *string = mal_builtin_string_this_to_string(vm, this_value);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    MalBuiltinRootedString string_root;
    mal_builtin_string_root_init(&string_root, string);
    MalString *search = mal_builtin_string_coerce(
        vm, arg_count >= 1 ? args[0] : mal_value_new_undefined());
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_builtin_string_root_dispose(&string_root);
        return mal_value_new_undefined();
    }
    MalBuiltinRootedString search_root;
    mal_builtin_string_root_init(&search_root, search);
    f64 raw_position = arg_count >= 2
        ? mal_builtin_string_arg_to_number(vm, args[1])
        : NAN;
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_builtin_string_root_dispose(&search_root);
        mal_builtin_string_root_dispose(&string_root);
        return mal_value_new_undefined();
    }
    string = mal_builtin_string_root_get(&string_root);
    search = mal_builtin_string_root_get(&search_root);
    MalValue result = mal_builtin_string_search_impl(string, 0, mal_string_length(string),
        search, raw_position, MAL_STRING_SEARCH_LAST_INDEX_OF);
    mal_builtin_string_root_dispose(&search_root);
    mal_builtin_string_root_dispose(&string_root);
    return result;
}

// Defined later (near the @@-protocol dispatch); forward-declared so the
// regexp-rejecting methods below can use it.
static bool mal_builtin_string_is_regexp(MalVm *vm, MalValue arg);

// Spec guard shared by includes/startsWith/endsWith after the caller has already
// run RequireObjectCoercible + ToString(this): reject a RegExp first argument
// before ToString(searchString), so these methods cannot be used as matchers.
static bool mal_builtin_string_reject_regexp(
    MalVm *vm, const MalValue *args, i32 arg_count
) {
    bool is_regexp = mal_builtin_string_is_regexp(vm, arg_count >= 1 ? args[0] : mal_value_new_undefined());
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return true;
    }
    if (is_regexp) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "First argument must not be a regular expression");
        return true;
    }
    return false;
}

static MalValue mal_builtin_string_prototype_includes(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    f64 primitive_position = 0.0;
    MalValue primitive_result;
    if (arg_count >= 1 && mal_builtin_string_primitive_number_arg(
            args, arg_count, 1, 0.0, &primitive_position) &&
        mal_builtin_string_search_direct(this_value, args[0], primitive_position,
            MAL_STRING_SEARCH_INCLUDES, &primitive_result)) {
        return primitive_result;
    }

    MalString *string = mal_builtin_string_this_to_string(vm, this_value);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    MalBuiltinRootedString string_root;
    mal_builtin_string_root_init(&string_root, string);
    if (mal_builtin_string_reject_regexp(vm, args, arg_count)) {
        mal_builtin_string_root_dispose(&string_root);
        return mal_value_new_undefined();
    }
    MalString *search = mal_builtin_string_coerce(
        vm, arg_count >= 1 ? args[0] : mal_value_new_undefined());
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_builtin_string_root_dispose(&string_root);
        return mal_value_new_undefined();
    }
    MalBuiltinRootedString search_root;
    mal_builtin_string_root_init(&search_root, search);
    // ToIntegerOrInfinity(position) clamped to [0, len] (no count-from-end).
    usize start = 0;
    if (arg_count >= 2 && !mal_value_is_undefined(args[1])) {
        f64 pos = mal_builtin_string_arg_to_number(vm, args[1]);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            mal_builtin_string_root_dispose(&search_root);
            mal_builtin_string_root_dispose(&string_root);
            return mal_value_new_undefined();
        }
        string = mal_builtin_string_root_get(&string_root);
        u32 length = mal_string_length(string);
        pos = mal_ops_number_to_length(pos);
        start = pos > (f64) length ? length : (usize) pos;
    }
    string = mal_builtin_string_root_get(&string_root);
    search = mal_builtin_string_root_get(&search_root);
    MalValue result = mal_value_new_boolean(
        mal_builtin_string_find(string, search, start, mal_string_length(string)) >= 0);
    mal_builtin_string_root_dispose(&search_root);
    mal_builtin_string_root_dispose(&string_root);
    return result;
}

static MalValue mal_builtin_string_prototype_starts_with(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    f64 primitive_position = 0.0;
    MalValue primitive_result;
    if (arg_count >= 1 && mal_builtin_string_primitive_number_arg(
            args, arg_count, 1, 0.0, &primitive_position) &&
        mal_builtin_string_search_direct(this_value, args[0], primitive_position,
            MAL_STRING_SEARCH_STARTS_WITH, &primitive_result)) {
        return primitive_result;
    }

    MalString *string = mal_builtin_string_this_to_string(vm, this_value);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    MalBuiltinRootedString string_root;
    mal_builtin_string_root_init(&string_root, string);
    if (mal_builtin_string_reject_regexp(vm, args, arg_count)) {
        mal_builtin_string_root_dispose(&string_root);
        return mal_value_new_undefined();
    }
    MalString *search = mal_builtin_string_coerce(
        vm, arg_count >= 1 ? args[0] : mal_value_new_undefined());
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_builtin_string_root_dispose(&string_root);
        return mal_value_new_undefined();
    }
    MalBuiltinRootedString search_root;
    mal_builtin_string_root_init(&search_root, search);
    usize position = 0;
    if (arg_count >= 2) {
        f64 raw = mal_builtin_string_arg_to_number(vm, args[1]);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            mal_builtin_string_root_dispose(&search_root);
            mal_builtin_string_root_dispose(&string_root);
            return mal_value_new_undefined();
        }
        string = mal_builtin_string_root_get(&string_root);
        f64 length = (f64) mal_string_length(string);
        raw = mal_ops_number_to_length(raw);
        position = (usize) (raw > length ? length : raw);
    }
    string = mal_builtin_string_root_get(&string_root);
    search = mal_builtin_string_root_get(&search_root);
    MalValue result = mal_value_new_boolean(
        mal_builtin_string_matches_at(string, search, position));
    mal_builtin_string_root_dispose(&search_root);
    mal_builtin_string_root_dispose(&string_root);
    return result;
}

static MalValue mal_builtin_string_prototype_ends_with(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    f64 primitive_position = INFINITY;
    MalValue primitive_result;
    if (arg_count >= 1 && (arg_count < 2 || mal_value_is_undefined(args[1]) ||
            mal_ops_try_primitive_to_number(args[1], &primitive_position)) &&
        mal_builtin_string_search_direct(this_value, args[0], primitive_position,
            MAL_STRING_SEARCH_ENDS_WITH, &primitive_result)) {
        return primitive_result;
    }

    MalString *string = mal_builtin_string_this_to_string(vm, this_value);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    MalBuiltinRootedString string_root;
    mal_builtin_string_root_init(&string_root, string);
    if (mal_builtin_string_reject_regexp(vm, args, arg_count)) {
        mal_builtin_string_root_dispose(&string_root);
        return mal_value_new_undefined();
    }
    MalString *search = mal_builtin_string_coerce(
        vm, arg_count >= 1 ? args[0] : mal_value_new_undefined());
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_builtin_string_root_dispose(&string_root);
        return mal_value_new_undefined();
    }
    MalBuiltinRootedString search_root;
    mal_builtin_string_root_init(&search_root, search);
    string = mal_builtin_string_root_get(&string_root);
    usize end = mal_string_length(string);
    if (arg_count >= 2 && !mal_value_is_undefined(args[1])) {
        f64 raw = mal_builtin_string_arg_to_number(vm, args[1]);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            mal_builtin_string_root_dispose(&search_root);
            mal_builtin_string_root_dispose(&string_root);
            return mal_value_new_undefined();
        }
        raw = mal_ops_number_to_length(raw);
        end = (usize) (raw > (f64) end ? (f64) end : raw);
    }
    search = mal_builtin_string_root_get(&search_root);
    usize search_length = mal_string_length(search);
    if (search_length > end) {
        mal_builtin_string_root_dispose(&search_root);
        mal_builtin_string_root_dispose(&string_root);
        return mal_value_new_boolean(false);
    }

    string = mal_builtin_string_root_get(&string_root);
    MalValue result = mal_value_new_boolean(
        mal_builtin_string_matches_at(string, search, end - search_length));
    mal_builtin_string_root_dispose(&search_root);
    mal_builtin_string_root_dispose(&string_root);
    return result;
}

static void mal_builtin_string_range_bounds(
    usize length, f64 raw_start, f64 raw_end, MalStringRangeOp operation,
    usize *start_out, usize *end_out
) {
    assert(operation == MAL_STRING_RANGE_SLICE || operation == MAL_STRING_RANGE_SUBSTRING || operation == MAL_STRING_RANGE_SUBSTR);
    i64 limit = (i64) length;
    i64 start;
    i64 end;
    if (operation == MAL_STRING_RANGE_SUBSTRING) {
        start = mal_ops_number_clamp_index(raw_start, limit);
        end = mal_ops_number_clamp_index(raw_end, limit);
        if (start > end) {
            i64 swap = start;
            start = end;
            end = swap;
        }
    } else {
        start = mal_ops_number_clamp_relative(raw_start, limit);
        if (operation == MAL_STRING_RANGE_SUBSTR) {
            end = start + mal_ops_number_clamp_index(raw_end, limit - start);
        } else {
            end = mal_ops_number_clamp_relative(raw_end, limit);
            if (end < start) end = start;
        }
    }
    *start_out = (usize) start;
    *end_out = (usize) end;
}

// Index arguments are almost always Numbers already, which the inline test reads
// without a call to the general primitive conversion.
static inline bool mal_builtin_string_primitive_range_operand(MalValue value, f64 *number) {
    if (mal_ops_is_number(value)) {
        *number = mal_ops_number_as_f64(value);
        return true;
    }
    return mal_ops_try_primitive_to_number(value, number);
}

// An omitted or undefined end runs to the end of the string for all three range methods.
static bool mal_builtin_string_primitive_range_bounds(
    MalValue first, MalValue second, f64 *start, f64 *end
) {
    if (!mal_builtin_string_primitive_range_operand(first, start)) return false;
    *end = INFINITY;
    return mal_value_is_undefined(second) || mal_builtin_string_primitive_range_operand(second, end);
}

MalValue mal_builtin_string_range_numeric(
    MalVm *vm, MalString *string, f64 raw_start, f64 raw_end, MalStringRangeOp operation
) {
    usize start, end;
    mal_builtin_string_range_bounds(mal_string_length(string), raw_start, raw_end, operation, &start, &end);
    if (start == end) return mal_builtin_string_empty(vm);
    if (start == 0 && end == mal_string_length(string)) return mal_value_from_string(string);
    MalBuiltinRootedString root;
    mal_builtin_string_root_init(&root, string);
    MalValue result = mal_builtin_string_slice(vm, mal_builtin_string_root_get(&root), start, end - start);
    mal_builtin_string_root_dispose(&root);
    return result;
}

static __attribute__((noinline)) MalValue mal_builtin_string_range_coerced(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalStringRangeOp operation
) {
    MalString *string = mal_builtin_string_this_to_string(vm, receiver);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    MalBuiltinRootedString root;
    mal_builtin_string_root_init(&root, string);
    MalValue result = mal_value_new_undefined();
    f64 start = count > 0 ? mal_builtin_string_arg_to_number(vm, args[0]) : 0.0;
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    f64 end = count > 1 && !mal_value_is_undefined(args[1])
        ? mal_builtin_string_arg_to_number(vm, args[1]) : INFINITY;
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    result = mal_builtin_string_range_numeric(vm, mal_builtin_string_root_get(&root), start, end, operation);
done:
    mal_builtin_string_root_dispose(&root);
    return result;
}

static MalValue mal_builtin_string_range(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalStringRangeOp operation
) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    f64 start, end;
    if (mal_value_is_string(receiver) && mal_builtin_string_primitive_range_bounds(
            count > 0 ? args[0] : MAL_VALUE_UNDEFINED, count > 1 ? args[1] : MAL_VALUE_UNDEFINED,
            &start, &end)) {
        return mal_builtin_string_range_numeric(vm, mal_value_to_string(receiver), start, end, operation);
    }
    return mal_builtin_string_range_coerced(vm, receiver, args, count, operation);
}

static MalValue mal_builtin_string_prototype_slice(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    return mal_builtin_string_range(vm, this_value, args, arg_count, MAL_STRING_RANGE_SLICE);
}

static MalValue mal_builtin_string_prototype_substring(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    return mal_builtin_string_range(vm, this_value, args, arg_count, MAL_STRING_RANGE_SUBSTRING);
}


bool mal_builtin_string_span_character(
    MalVm *vm, MalValue callee, bool locked, MalValue subject, usize start, usize end,
    MalValue position, MalStringCharacterOp operation, MalValue *out
) {
    MalNativeFunctionCallback expected;
    switch (operation) {
        case MAL_STRING_CHARACTER_AT: expected = mal_builtin_string_prototype_at; break;
        case MAL_STRING_CHARACTER_CHAR_AT: expected = mal_builtin_string_prototype_char_at; break;
        case MAL_STRING_CHARACTER_CHAR_CODE_AT: expected = mal_builtin_string_prototype_char_code_at; break;
        case MAL_STRING_CHARACTER_CODE_POINT_AT: expected = mal_builtin_string_prototype_code_point_at; break;
        default: return false;
    }
    f64 offset;
    if ((!locked && (!mal_value_is_native_function_object(callee) ||
         mal_native_function_object_callback(mal_value_to_native_function_object(callee)) != expected)) ||
        !mal_ops_try_primitive_to_number(position, &offset)) return false;
    *out = mal_builtin_string_character_numeric(vm, mal_value_to_string(subject), start, end,
        offset, operation);
    return true;
}

static inline f64 mal_builtin_string_search_offset(MalValue position, MalStringSearchOp operation) {
    if (!mal_value_is_undefined(position)) return mal_ops_to_number(position);
    return operation == MAL_STRING_SEARCH_ENDS_WITH || operation == MAL_STRING_SEARCH_LAST_INDEX_OF
        ? INFINITY : 0;
}

/**
 * The search for a primitive needle other than a string, which converts and may allocate.
 * Out of line so a string needle's search keeps no rooted operands. Returns false with
 * `out` undefined when the conversion threw.
 */
static __attribute__((noinline)) bool mal_builtin_string_span_search_coerced(
    MalVm *vm, MalValue subject, usize start, usize end, MalValue needle, MalValue position,
    MalStringSearchOp operation, MalValue *out
) {
    MalValue roots[3] = {subject, needle, position};
    MalRootSpan span;
    mal_gc_root(&span, roots, 3);
    *out = MAL_VALUE_UNDEFINED;
    MalString *search = mal_builtin_string_coerce(vm, roots[1]);
    bool converted = vm->completion.kind != MAL_COMPLETION_THROW;
    if (converted) {
        roots[1] = mal_value_from_string(search);
        // Primitive needle conversion precedes position conversion even when it allocates.
        *out = mal_builtin_string_search_impl(mal_value_to_string(roots[0]), start, end,
            mal_value_to_string(roots[1]), mal_builtin_string_search_offset(roots[2], operation),
            operation);
    }
    mal_gc_unroot(&span);
    return converted;
}

bool mal_builtin_string_span_search(
    MalVm *vm, MalValue callee, bool locked, MalValue subject, usize start, usize end,
    MalValue needle, MalValue position, MalStringSearchOp operation, MalValue *out
) {
    MalNativeFunctionCallback expected;
    switch (operation) {
        case MAL_STRING_SEARCH_INDEX_OF: expected = mal_builtin_string_prototype_index_of; break;
        case MAL_STRING_SEARCH_LAST_INDEX_OF: expected = mal_builtin_string_prototype_last_index_of; break;
        case MAL_STRING_SEARCH_INCLUDES: expected = mal_builtin_string_prototype_includes; break;
        case MAL_STRING_SEARCH_STARTS_WITH: expected = mal_builtin_string_prototype_starts_with; break;
        case MAL_STRING_SEARCH_ENDS_WITH: expected = mal_builtin_string_prototype_ends_with; break;
        default: return false;
    }
    if (!locked && (!mal_value_is_native_function_object(callee) ||
        mal_native_function_object_callback(mal_value_to_native_function_object(callee)) != expected)) return false;
#if MAL_REALMS
    if (!locked && mal_vm_callee_realm(vm, callee) != vm->current_realm) return false;
#endif
    if (!mal_value_is_string(subject) || start > end ||
        end > mal_string_length(mal_value_to_string(subject)) ||
        mal_value_is_object(needle) || mal_value_is_symbol(needle) ||
        mal_value_is_object(position) || mal_value_is_symbol(position) || mal_value_is_bigint(position)) return false;
    if (mal_value_is_string(needle)) {
        *out = mal_builtin_string_search_impl(mal_value_to_string(subject), start, end,
            mal_value_to_string(needle), mal_builtin_string_search_offset(position, operation),
            operation);
    } else if (!mal_builtin_string_span_search_coerced(
                   vm, subject, start, end, needle, position, operation, out)) {
        return true;
    }
    return true;
}

bool mal_builtin_string_span_equal(MalValue subject_value, usize start, usize end, MalValue other_value) {
    if (!mal_value_is_string(other_value)) return false;
    MalString *other = mal_value_to_string(other_value);
    usize length = end - start;
    if (mal_string_length(other) != length) return false;
    MalStringIterator left_iterator, right_iterator;
    mal_string_iterator_init(&left_iterator, mal_value_to_string(subject_value), start, length);
    mal_string_iterator_init(&right_iterator, other, 0, length);
    MalStringSegment left = {0}, right = {0};
    usize left_index = 0, right_index = 0;
    bool equal = true;
    for (usize index = 0; index < length; index++) {
        if (left_index == left.length) {
            if (!mal_string_iterator_next(&left_iterator, &left)) { equal = false; break; }
            left_index = 0;
        }
        if (right_index == right.length) {
            if (!mal_string_iterator_next(&right_iterator, &right)) { equal = false; break; }
            right_index = 0;
        }
        if (mal_string_segment_code_unit_at(&left, left_index++) != mal_string_segment_code_unit_at(&right, right_index++)) {
            equal = false;
            break;
        }
    }
    mal_string_iterator_dispose(&left_iterator);
    mal_string_iterator_dispose(&right_iterator);
    return equal;
}

static MalValue mal_builtin_string_prototype_substr(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    return mal_builtin_string_range(vm, this_value, args, arg_count, MAL_STRING_RANGE_SUBSTR);
}

static MalValue mal_builtin_string_prototype_locale_compare(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalString *string = mal_builtin_string_this_to_string(vm, this_value);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    MalValue that = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    MalValue locales = arg_count >= 2 ? args[1] : mal_value_new_undefined();
    MalValue options = arg_count >= 3 ? args[2] : mal_value_new_undefined();
    MalValue string_value = mal_value_from_string(string);
    return mal_intl_locale_compare_range(
        vm, string_value, 0, mal_string_length(string), that, locales, options);
}

MalValue mal_builtin_string_locale_compare_prepared(MalVm *vm, MalValue receiver, MalValue that, const byte *locale, usize locale_length, u8 options) {
    MalValue roots[2] = {receiver, that};
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, 2);
    MalString *string = mal_builtin_string_this_to_string(vm, roots[0]);
    MalValue result = vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined()
        : mal_intl_locale_compare_prepared(vm, mal_value_from_string(string), roots[1], locale, locale_length, options);
    mal_gc_unroot(&root_span);
    return result;
}

MalValue mal_builtin_string_locale_compare_prepared_tag(MalVm *vm, MalValue receiver, MalValue that, MalString *locale, u8 options) {
    MalValue roots[2] = {receiver, that};
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, 2);
    MalString *string = mal_builtin_string_this_to_string(vm, roots[0]);
    MalValue result = vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined()
        : mal_intl_locale_compare_prepared_tag(vm, mal_value_from_string(string), roots[1], locale, options);
    mal_gc_unroot(&root_span);
    return result;
}

bool mal_builtin_string_span_locale_compare(
    MalVm *vm, MalValue callee, bool locked, MalValue subject, usize start, usize end,
    MalValue that, MalValue locales, MalValue options, MalValue *out) {
    if (!locked && (!mal_value_is_native_function_object(callee) ||
        mal_native_function_object_callback(mal_value_to_native_function_object(callee)) != mal_builtin_string_prototype_locale_compare)) return false;
#if MAL_REALMS
    if (!locked && mal_vm_callee_realm(vm, callee) != vm->current_realm) return false;
#endif
    if (!mal_value_is_string(subject) || start > end || end > mal_string_length(mal_value_to_string(subject))) return false;
    *out = mal_intl_locale_compare_range(vm, subject, start, end - start, that, locales, options);
    return true;
}

bool mal_builtin_string_span_locale_compare_prepared(
    MalVm *vm, MalValue subject, usize start, usize end, MalValue that,
    const byte *locale, usize locale_length, u8 options, MalValue *out) {
    if (!mal_value_is_string(subject) || start > end || end > mal_string_length(mal_value_to_string(subject))) return false;
    *out = mal_intl_locale_compare_prepared_range(vm, subject, start, end - start, that, locale, locale_length, options);
    return true;
}

static bool mal_builtin_string_ascii_units(const c16 *source, usize length) {
    usize index = 0;
    while (length - index >= 4) {
        u64 word;
        memcpy(&word, source + index, sizeof(word));
        if ((word & 0xff80ff80ff80ff80ULL) != 0) return false;
        index += 4;
    }
    while (index < length) if (source[index++] > 0x7f) return false;
    return true;
}

static bool mal_builtin_string_segment_equals_units(
    const MalStringSegment *segment, const c16 *units, usize length
) {
    if (segment->length != length) return false;
    if (!segment->latin1) return length == 0 || memcmp(units, segment->utf16_units, length * sizeof(c16)) == 0;
    for (usize i = 0; i < length; i++) {
        if (units[i] != segment->latin1_units[i]) return false;
    }
    return true;
}

static MalValue mal_builtin_string_normalize_result(MalVm *vm, MalString *source, usize source_start, const MalStringSegment *source_units, MalUnicodeStatus status, c16 *units, usize length) {
    if (status != MAL_UNICODE_OK) {
        free(units);
        if (status == MAL_UNICODE_LENGTH_OVERFLOW) mal_builtin_string_throw_length(vm);
        else mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    bool unchanged = mal_builtin_string_segment_equals_units(source_units, units, length);
    MalValue result = unchanged ? mal_builtin_string_slice(vm, source, source_start, source_units->length) : mal_builtin_string_from_units(vm, units, length);
    free(units);
    return result;
}

_Atomic(MalUnicodeNormalizer *) mal_unicode_normalizer;

static MalValue mal_builtin_string_normalize_range_impl(
    MalVm *vm, MalString *string, usize start, usize length, bool compatibility, bool compose
) {
    MalUnicodeNormalizer *normalize = atomic_load_explicit(&mal_unicode_normalizer, memory_order_relaxed);
    if (__builtin_expect(normalize == nullptr, 0)) {
        fputs("Maligator internal error: Unicode normalization was not retained\n", stderr);
        abort();
    }
    // Latin-1 has no canonical decomposition that NFC retains.
    if (string->latin1 && compose && !compatibility)
        return mal_builtin_string_slice(vm, string, start, length);
    c16 stack[MAL_STRING_UTF16_SCRATCH_UNITS];
    c16 *range_scratch;
    MalStringSegment segment = mal_string_range_segment(string, start, length, stack, &range_scratch);
    bool ascii;
    if (segment.latin1) {
        u8 aggregate = 0;
        for (usize i = 0; i < segment.length; i++) aggregate |= segment.latin1_units[i];
        ascii = aggregate <= 0x7f;
    } else {
        ascii = mal_builtin_string_ascii_units(segment.utf16_units, segment.length);
    }
    if (ascii || (segment.latin1 && compose && !compatibility)) {
        free(range_scratch);
        return mal_builtin_string_slice(vm, string, start, length);
    }
    c16 *wide_scratch;
    const c16 *source = mal_string_segment_utf16(&segment, stack, &wide_scratch);
    c16 *output = nullptr;
    usize output_length = 0;
    MalUnicodeStatus status = normalize(source, length, compatibility, compose, &output, &output_length);
    MalValue result = mal_builtin_string_normalize_result(vm, string, start, &segment, status, output, output_length);
    free(wide_scratch);
    free(range_scratch);
    return result;
}

MalValue mal_builtin_string_normalize_known(MalVm *vm, MalString *string, bool compatibility, bool compose) {
    MalBuiltinRootedString root;
    mal_builtin_string_root_init(&root, string);
    MalValue result = mal_builtin_string_normalize_range_impl(vm, string, 0, mal_string_length(string), compatibility, compose);
    mal_builtin_string_root_dispose(&root);
    return result;
}

static bool mal_builtin_string_normalize_form(MalVm *vm, MalValue value, bool *compatibility, bool *compose) {
    *compatibility = false;
    *compose = true;
    if (mal_value_is_undefined(value)) return true;
    MalString *form;
    if (!mal_vm_to_string(vm, value, &form)) return false;
    usize length = mal_string_length(form);
    c16 units[4] = {0};
    if (length == 3 || length == 4) mal_string_copy_range_to(form, 0, length, units);
    bool valid = (length == 3 && units[0] == 'N' && units[1] == 'F' && (units[2] == 'C' || units[2] == 'D')) ||
        (length == 4 && units[0] == 'N' && units[1] == 'F' && units[2] == 'K' && (units[3] == 'C' || units[3] == 'D'));
    if (!valid) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "The normalization form should be one of NFC, NFD, NFKC, NFKD");
        return false;
    }
    *compatibility = length == 4;
    *compose = units[length - 1] == 'C';
    return true;
}

static MalValue mal_builtin_string_normalize_range(
    MalVm *vm, MalString *string, usize start, usize length, MalValue form
) {
    MalValue roots[2] = {mal_value_from_string(string), form};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    bool compatibility, compose;
    MalValue result = MAL_VALUE_UNDEFINED;
    if (mal_builtin_string_normalize_form(vm, roots[1], &compatibility, &compose))
        result = mal_builtin_string_normalize_range_impl(vm, mal_value_to_string(roots[0]), start, length, compatibility, compose);
    mal_gc_unroot(&span);
    return result;
}

static MalValue mal_builtin_string_prototype_normalize(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    MalString *string = mal_builtin_string_this_to_string(vm, this_value);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    return mal_builtin_string_normalize_range(vm, string, 0, mal_string_length(string), arg_count > 0 ? args[0] : MAL_VALUE_UNDEFINED);
}

bool mal_builtin_string_span_normalize(
    MalVm *vm, MalValue callee, bool locked, MalValue subject, usize start, usize end,
    MalValue form, MalValue *out
) {
    if (!locked && (!mal_value_is_native_function_object(callee) ||
        mal_native_function_object_callback(mal_value_to_native_function_object(callee)) != mal_builtin_string_prototype_normalize)) return false;
#if MAL_REALMS
    if (!locked && mal_vm_callee_realm(vm, callee) != vm->current_realm) return false;
#endif
    if (!mal_value_is_string(subject) || start > end ||
        end > mal_string_length(mal_value_to_string(subject))) return false;
    *out = mal_builtin_string_normalize_range(vm, mal_value_to_string(subject), start, end - start, form);
    return true;
}

static bool mal_builtin_string_concat_range_direct(
    MalVm *vm, MalString *source, usize start, usize length,
    const MalValue *args, i32 arg_count, MalValue *result
) {
    MalValue this_value = mal_value_from_string(source);
    usize total_length = length;
    MalValue nonempty = MAL_VALUE_UNDEFINED;
    usize nonempty_count = total_length != 0;
    for (i32 i = 0; i < arg_count; i++) {
        if (!mal_value_is_string(args[i])) return false;
        usize length = mal_string_length(mal_value_to_string(args[i]));
        if (!mal_checked_size_add(total_length, length, MAL_STRING_MAX_CODE_UNITS, &total_length)) return false;
        if (length != 0) {
            nonempty = args[i];
            nonempty_count++;
        }
    }
    if (nonempty_count <= 1) {
        *result = mal_value_is_undefined(nonempty)
            ? mal_builtin_string_slice(vm, source, start, length) : nonempty;
        return true;
    }
    if (total_length <= MAL_STRING_INLINE_LATIN1_CODE_UNITS) {
        c16 units[MAL_STRING_INLINE_LATIN1_CODE_UNITS];
        MalString *part;
        usize offset = length;
        mal_string_copy_range_to(source, start, offset, units);
        for (i32 i = 0; i < arg_count; i++) {
            part = mal_value_to_string(args[i]);
            usize length = mal_string_length(part);
            mal_string_copy_range_to(part, 0, length, units + offset);
            offset += length;
        }
        *result = mal_builtin_string_from_units(vm, units, total_length);
        return true;
    }
    if (arg_count == 1 && start == 0 && length == mal_string_length(source)) {
        MalString *concatenated;
        if (!mal_string_append_checked(&vm->heap, mal_value_to_string(this_value),
                mal_value_to_string(args[0]), &concatenated)) abort();
        *result = mal_value_from_string(concatenated);
        return true;
    }
    MalTextBuffer output = {.heap = &vm->heap};
    mal_text_buffer_hint_capacity(&output, total_length);
    mal_text_buffer_append_range(&output, source, start, length);
    for (i32 i = 0; i < arg_count; i++) {
        mal_text_buffer_append_string(&output, mal_value_to_string(args[i]));
    }
    *result = mal_builtin_string_finish_text(vm, &output);
    return true;
}

bool mal_builtin_string_concat_direct(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue *result) {
    if (!mal_value_is_string(this_value)) return false;
    MalRootSpan source_root, args_root;
    mal_gc_root(&source_root, &this_value, 1);
    mal_gc_root(&args_root, (MalValue *) args, arg_count);
    MalString *source = mal_value_to_string(this_value);
    bool admitted = mal_builtin_string_concat_range_direct(vm, source, 0, mal_string_length(source), args, arg_count, result);
    mal_gc_unroot(&args_root);
    mal_gc_unroot(&source_root);
    return admitted;
}

static MalValue mal_builtin_string_prototype_concat(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    if (arg_count == 0) {
        MalString *string = mal_builtin_string_this_to_string(vm, this_value);
        return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : mal_value_from_string(string);
    }
    MalValue primitive_result;
    if (mal_builtin_string_concat_direct(vm, this_value, args, arg_count, &primitive_result)) return primitive_result;

    usize part_count;
    if (!mal_checked_size_add((usize) arg_count, 1, INT32_MAX, &part_count)) {
        mal_builtin_string_throw_length(vm);
        return mal_value_new_undefined();
    }
    MalRootedStringParts parts;
    if (!mal_rooted_string_parts_init(
            &parts, mal_intrinsic_ascii(vm, ""), part_count)) {
        mal_builtin_string_throw_length(vm);
        return mal_value_new_undefined();
    }
    mal_gc_native_rooted_begin(vm);
    MalValue result = mal_value_new_undefined();

    MalString *part = mal_builtin_string_this_to_string(vm, this_value);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        goto done;
    }
    if (!mal_rooted_string_parts_append(&parts, part)) {
        mal_builtin_string_throw_length(vm);
        goto done;
    }
    for (i32 i = 0; i < arg_count; i++) {
        part = mal_builtin_string_coerce(vm, args[i]);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            goto done;
        }
        if (!mal_rooted_string_parts_append(&parts, part)) {
            mal_builtin_string_throw_length(vm);
            goto done;
        }
    }

    if (arg_count == 1 && mal_builtin_string_concat_direct(vm, parts.roots[0], parts.roots + 1, 1, &result)) {
        goto done;
    }
    MalString *flattened;
    if (!mal_rooted_string_parts_flatten(vm, &parts, &flattened)) {
        mal_builtin_string_throw_length(vm);
        goto done;
    }
    result = mal_value_from_string(flattened);

done:
    mal_gc_native_rooted_end(vm);
    mal_rooted_string_parts_dispose(&parts);
    return result;
}

#define MAL_STRING_SPAN_CONCAT_MAX_ARGUMENTS 32

bool mal_builtin_string_span_concat(
    MalVm *vm, MalValue callee, bool locked, MalValue subject, usize start, usize end,
    const MalValue *args, i32 arg_count, MalValue *out
) {
    if (!locked && (!mal_value_is_native_function_object(callee) ||
        mal_native_function_object_callback(mal_value_to_native_function_object(callee)) != mal_builtin_string_prototype_concat)) return false;
#if MAL_REALMS
    if (!locked && mal_vm_callee_realm(vm, callee) != vm->current_realm) return false;
#endif
    if (!mal_value_is_string(subject) || start > end ||
        end > mal_string_length(mal_value_to_string(subject)) ||
        arg_count < 0 || arg_count > MAL_STRING_SPAN_CONCAT_MAX_ARGUMENTS) return false;
    for (i32 i = 0; i < arg_count; i++) {
        if (mal_value_is_object(args[i]) || mal_value_is_symbol(args[i])) return false;
    }
    MalValue roots[MAL_STRING_SPAN_CONCAT_MAX_ARGUMENTS + 1];
    roots[0] = subject;
    for (i32 i = 0; i < arg_count; i++) roots[i + 1] = args[i];
    MalRootSpan span;
    mal_gc_root(&span, roots, arg_count + 1);
    *out = MAL_VALUE_UNDEFINED;
    usize total = end - start;
    for (i32 i = 0; i < arg_count; i++) {
        MalString *part = mal_builtin_string_coerce(vm, roots[i + 1]);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        roots[i + 1] = mal_value_from_string(part);
        if (!mal_checked_size_add(total, mal_string_length(part), MAL_STRING_MAX_CODE_UNITS, &total)) {
            mal_builtin_string_throw_length(vm);
            goto done;
        }
    }
    if (!mal_builtin_string_concat_range_direct(vm, mal_value_to_string(roots[0]), start, end - start, roots + 1, arg_count, out))
        mal_builtin_string_throw_length(vm);
done:
    mal_gc_unroot(&span);
    return true;
}

MalValue mal_builtin_string_html_known(
    MalVm *vm, MalString *string, MalValue attribute_value_input,
    const byte *tag, const byte *attribute
) {
    MalValue roots[2] = {
        mal_value_from_string(string),
        mal_value_new_undefined(),
    };
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, 2);

    MalString *attribute_value = nullptr;
    usize attribute_value_length = 0;
    usize quote_count = 0;
    if (attribute != nullptr) {
        attribute_value = mal_builtin_string_coerce(
            vm, attribute_value_input);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            mal_gc_unroot(&root_span);
            return mal_value_new_undefined();
        }
        roots[1] = mal_value_from_string(attribute_value);
        attribute_value_length = mal_string_length(attribute_value);
        const c16 *source = mal_string_code_units(attribute_value);
        for (usize i = 0; i < attribute_value_length; i++) {
            quote_count += source[i] == '"';
        }
    }

    // Attribute coercion can run user code and collect. Keep the converted
    // receiver rooted above and reacquire it before reading its metadata.
    string = mal_value_to_string(roots[0]);
    usize tag_length = strlen((const char *) tag);
    usize body_length = mal_string_length(string);
    usize tag_framing;
    usize total_length;
    if (!mal_checked_size_multiply(
            tag_length, 2, MAL_STRING_MAX_CODE_UNITS, &tag_framing) ||
        !mal_checked_size_add(
            body_length, tag_framing, MAL_STRING_MAX_CODE_UNITS,
            &total_length) ||
        !mal_checked_size_add(
            total_length, attribute == nullptr ? 5 : 9,
            MAL_STRING_MAX_CODE_UNITS, &total_length)) {
        mal_builtin_string_throw_length(vm);
        mal_gc_unroot(&root_span);
        return mal_value_new_undefined();
    }
    if (attribute != nullptr) {
        usize escaped_extra;
        usize escaped_length;
        usize attribute_name_length = strlen((const char *) attribute);
        if (!mal_checked_size_multiply(
                quote_count, 5, MAL_STRING_MAX_CODE_UNITS,
                &escaped_extra) ||
            !mal_checked_size_add(
                attribute_value_length, escaped_extra,
                MAL_STRING_MAX_CODE_UNITS, &escaped_length) ||
            !mal_checked_size_add(
                total_length, attribute_name_length,
                MAL_STRING_MAX_CODE_UNITS, &total_length) ||
            !mal_checked_size_add(
                total_length, escaped_length,
                MAL_STRING_MAX_CODE_UNITS, &total_length)) {
            mal_builtin_string_throw_length(vm);
            mal_gc_unroot(&root_span);
            return mal_value_new_undefined();
        }
    }

    usize bytes;
    if (!mal_checked_size_multiply(
            total_length, sizeof(c16), SIZE_MAX, &bytes)) {
        mal_builtin_string_throw_length(vm);
        mal_gc_unroot(&root_span);
        return mal_value_new_undefined();
    }
    c16 *code_units = mal_heap_alloc_raw_profiled(
        &vm->heap, bytes, MAL_PROFILE_ALLOCATION_FAMILY_STRING);
    string = mal_value_to_string(roots[0]);
    if (attribute != nullptr) {
        attribute_value = mal_value_to_string(roots[1]);
    }

    usize out = 0;
#define MAL_APPEND_HTML_ASCII(text)                                                       \
    do {                                                                                  \
        const byte *ascii = (const byte *) (text);                                        \
        for (usize i = 0; ascii[i] != '\0'; i++) code_units[out++] = ascii[i];           \
    } while (0)

    MAL_APPEND_HTML_ASCII("<");
    MAL_APPEND_HTML_ASCII(tag);
    if (attribute != nullptr) {
        MAL_APPEND_HTML_ASCII(" ");
        MAL_APPEND_HTML_ASCII(attribute);
        MAL_APPEND_HTML_ASCII("=\"");
        const c16 *source = mal_string_code_units(attribute_value);
        static const c16 replacement[] = {'&', 'q', 'u', 'o', 't', ';'};
        for (usize i = 0; i < attribute_value_length; i++) {
            if (source[i] == '"') {
                memcpy(code_units + out, replacement, sizeof(replacement));
                out += sizeof(replacement) / sizeof(replacement[0]);
            } else {
                code_units[out++] = source[i];
            }
        }
        MAL_APPEND_HTML_ASCII("\"");
    }
    MAL_APPEND_HTML_ASCII(">");
    if (body_length != 0) {
        memcpy(
            code_units + out, mal_string_code_units(string),
            sizeof(c16) * body_length);
        out += body_length;
    }
    MAL_APPEND_HTML_ASCII("</");
    MAL_APPEND_HTML_ASCII(tag);
    MAL_APPEND_HTML_ASCII(">");

#undef MAL_APPEND_HTML_ASCII

    assert(out == total_length);
    MalValue result = mal_value_from_string(
        mal_string_new_owned(&vm->heap, code_units, total_length));
    mal_gc_unroot(&root_span);
    return result;
}

#define MAL_DEFINE_CREATE_HTML_METHOD(name, tag, attribute)                              \
    static MalValue mal_builtin_string_prototype_##name(                                 \
        MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count,              \
        MalValue new_target, MalValue callee                                               \
    ) {                                                                                   \
        MalString *string = mal_builtin_string_this_to_string(vm, this_value);             \
        if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined(); \
        return mal_builtin_string_html_known(vm, string,                                  \
            arg_count > 0 ? args[0] : mal_value_new_undefined(), tag, attribute);            \
    }

MAL_DEFINE_CREATE_HTML_METHOD(anchor, "a", "name")
MAL_DEFINE_CREATE_HTML_METHOD(big, "big", nullptr)
MAL_DEFINE_CREATE_HTML_METHOD(blink, "blink", nullptr)
MAL_DEFINE_CREATE_HTML_METHOD(bold, "b", nullptr)
MAL_DEFINE_CREATE_HTML_METHOD(fixed, "tt", nullptr)
MAL_DEFINE_CREATE_HTML_METHOD(fontcolor, "font", "color")
MAL_DEFINE_CREATE_HTML_METHOD(fontsize, "font", "size")
MAL_DEFINE_CREATE_HTML_METHOD(italics, "i", nullptr)
MAL_DEFINE_CREATE_HTML_METHOD(link, "a", "href")
MAL_DEFINE_CREATE_HTML_METHOD(small, "small", nullptr)
MAL_DEFINE_CREATE_HTML_METHOD(strike, "strike", nullptr)
MAL_DEFINE_CREATE_HTML_METHOD(sub, "sub", nullptr)
MAL_DEFINE_CREATE_HTML_METHOD(sup, "sup", nullptr)

#undef MAL_DEFINE_CREATE_HTML_METHOD

// Repeat an initialized prefix without expanding its physical encoding. Reacquire
// both addresses after reserve because RAW growth may move the output buffer.
static void mal_builtin_string_repeat_buffer(
    MalTextBuffer *buffer, usize start, usize target
) {
    while (buffer->length < target && buffer->status == MAL_TEXT_BUFFER_OK) {
        usize count = buffer->length - start;
        if (count > target - buffer->length) count = target - buffer->length;
        assert(count != 0);
        if (mal_text_buffer_reserve(buffer, count) != MAL_TEXT_BUFFER_OK) break;
        usize width = buffer->utf16 ? sizeof(c16) : sizeof(u8);
        memcpy((u8 *) buffer->data + buffer->length * width,
            (u8 *) buffer->data + start * width, count * width);
        buffer->length += count;
    }
}

#define MAL_STRING_REPEAT_LAZY_MIN_CODE_UNITS ((usize) 65536)

static MalValue mal_builtin_string_prototype_repeat(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    MalString *string = mal_builtin_string_this_to_string(vm, this_value);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    MalBuiltinRootedString root;
    mal_builtin_string_root_init(&root, string);
    f64 count = arg_count > 0 ? mal_builtin_string_arg_to_number(vm, args[0]) : 0;
    MalValue result = mal_value_new_undefined();
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        // Only this native entry owns a suppression contribution; compiled helpers do not.
        mal_gc_native_rooted_begin(vm);
        result = mal_builtin_string_repeat_numeric(vm, mal_builtin_string_root_get(&root), count);
        mal_gc_native_rooted_end(vm);
    }
    mal_builtin_string_root_dispose(&root);
    return result;
}

static MalValue mal_builtin_string_repeat_range_numeric(
    MalVm *vm, MalString *string, usize start, usize end, f64 count
) {
    MalValue string_root = mal_value_from_string(string);
    MalRootSpan string_span;
    mal_gc_root(&string_span, &string_root, 1);
    MalValue result_value = mal_value_new_undefined();
    f64 given = count;
    count = mal_ops_number_to_integer_or_infinity(count);
    if (count < 0 || isinf(count)) {
        MalValue printed = mal_value_from_f64(given);
        mal_error_throw_words(
            vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid count value: %1", printed, printed);
        goto done;
    }
    string = mal_value_to_string(string_root);
    usize length = end - start;
    // Repeating an empty string (or zero times) is empty regardless of count;
    // short-circuit so a huge count can't spin a multi-billion-iteration loop.
    if (length == 0 || count < 1) {
        result_value = mal_builtin_string_empty(vm);
        goto done;
    }
    if (count > (f64) (MAL_STRING_MAX_CODE_UNITS / length)) {
        mal_builtin_string_throw_length(vm);
        goto done;
    }
    usize repeat = (usize) count;
    usize result_length;
    if (!mal_checked_size_multiply(length, repeat, MAL_STRING_MAX_CODE_UNITS, &result_length)) {
        mal_builtin_string_throw_length(vm);
        goto done;
    }
    if (repeat == 1) {
        result_value = mal_builtin_string_slice(vm, string, start, length);
        goto done;
    }

    MalStringStorage storage = mal_string_storage(string);
    if (result_length >= MAL_STRING_REPEAT_LAZY_MIN_CODE_UNITS &&
        (storage == MAL_STRING_STORAGE_OWNED ||
         storage == MAL_STRING_STORAGE_PREPARED_UTF8 ||
         storage == MAL_STRING_STORAGE_INLINE ||
         storage == MAL_STRING_STORAGE_EXTERNAL)) {
        if (start != 0 || end != mal_string_length(string)) {
            string_root = mal_builtin_string_slice(vm, string, start, length);
            string = mal_value_to_string(string_root);
        }
        MalValue result_root = string_root;
        MalRootSpan result_span;
        mal_gc_root(&result_span, &result_root, 1);

        // Consume the count below its highest bit, doubling the completed prefix
        // and appending one source copy for each set bit.
        usize bit = 1;
        while (bit <= repeat / 2) bit <<= 1;

        MalString *result = string;
        while ((bit >>= 1) != 0) {
            if (!mal_string_new_cons_checked(&vm->heap, result, result, &result)) {
                mal_builtin_string_throw_length(vm);
                goto lazy_done;
            }
            result_root = mal_value_from_string(result);

            if ((repeat & bit) != 0) {
                string = mal_value_to_string(string_root);
                if (!mal_string_new_cons_checked(&vm->heap, result, string, &result)) {
                    mal_builtin_string_throw_length(vm);
                    goto lazy_done;
                }
                result_root = mal_value_from_string(result);
            }
            // A completed prefix is rooted before collection or fiber preemption.
            mal_gc_safepoint(vm);
            result = mal_value_to_string(result_root);
        }
        result_value = result_root;

lazy_done:
        mal_gc_unroot(&result_span);
        goto done;
    }

    MalTextBuffer output = {.heap = &vm->heap};
    mal_text_buffer_hint_capacity(&output, result_length);
    mal_text_buffer_append_range(&output, mal_value_to_string(string_root), start, length);
    mal_builtin_string_repeat_buffer(&output, 0, result_length);
    result_value = mal_builtin_string_finish_text(vm, &output);

done:
    mal_gc_unroot(&string_span);
    return result_value;
}

MalValue mal_builtin_string_repeat_numeric(MalVm *vm, MalString *string, f64 count) {
    return mal_builtin_string_repeat_range_numeric(vm, string, 0, mal_string_length(string), count);
}

bool mal_builtin_string_span_repeat(
    MalVm *vm, MalValue callee, bool locked, MalValue subject, usize start, usize end,
    MalValue count_value, MalValue *out
) {
    if (!locked && (!mal_value_is_native_function_object(callee) ||
        mal_native_function_object_callback(mal_value_to_native_function_object(callee)) !=
            mal_builtin_string_prototype_repeat)) return false;
#if MAL_REALMS
    if (!locked && mal_vm_callee_realm(vm, callee) != vm->current_realm) return false;
#endif
    f64 count;
    if (!mal_value_is_string(subject) || start > end ||
        end > mal_string_length(mal_value_to_string(subject)) ||
        !mal_ops_try_primitive_to_number(count_value, &count)) return false;
    *out = mal_builtin_string_repeat_range_numeric(vm, mal_value_to_string(subject), start, end, count);
    return true;
}

static usize mal_builtin_string_edge_whitespace(
    const MalString *string, usize offset, usize length, bool reverse
) {
    // A range in one leaf, which every flat string is, scans its units directly.
    MalStringSegment flat;
    if (mal_string_try_get_segment(string, offset, length, &flat)) {
        usize count = 0;
        while (count < length) {
            usize index = reverse ? length - count - 1 : count;
            if (!mal_ecma_is_string_whitespace(mal_string_segment_code_unit_at(&flat, index))) break;
            count++;
        }
        return count;
    }
    MalStringIterator iterator;
    if (reverse) mal_string_iterator_init_reverse(&iterator, string, offset, length);
    else mal_string_iterator_init(&iterator, string, offset, length);
    MalStringSegment segment;
    usize count = 0;
    while (mal_string_iterator_next(&iterator, &segment)) {
        usize local = 0;
        while (local < segment.length) {
            usize index = reverse ? segment.length - local - 1 : local;
            if (!mal_ecma_is_string_whitespace(mal_string_segment_code_unit_at(&segment, index))) break;
            local++;
        }
        count += local;
        if (local != segment.length) break;
    }
    mal_string_iterator_dispose(&iterator);
    return count;
}

static void mal_builtin_string_trim_bounds(
    MalString *string, usize start, usize end, bool trim_start, bool trim_end,
    usize *start_out, usize *end_out
) {
    if (trim_start) start += mal_builtin_string_edge_whitespace(string, start, end - start, false);
    if (trim_end) end -= mal_builtin_string_edge_whitespace(string, start, end - start, true);
    *start_out = start;
    *end_out = end;
}

MalValue mal_builtin_string_trim_known(MalVm *vm, MalString *string, bool trim_start, bool trim_end) {
    usize start, end;
    mal_builtin_string_trim_bounds(string, 0, mal_string_length(string), trim_start, trim_end, &start, &end);
    if (start == 0 && end == mal_string_length(string)) return mal_value_from_string(string);

    MalBuiltinRootedString string_root;
    mal_builtin_string_root_init(&string_root, string);
    MalValue result = mal_builtin_string_slice(
        vm, mal_builtin_string_root_get(&string_root), start, end - start);
    mal_builtin_string_root_dispose(&string_root);
    return result;
}

static MalValue mal_builtin_string_trim_impl(MalVm *vm, MalValue receiver, bool start, bool end) {
    MalString *string = mal_builtin_string_this_to_string(vm, receiver);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    return mal_builtin_string_trim_known(vm, string, start, end);
}

static MalValue mal_builtin_string_prototype_trim(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    return mal_builtin_string_trim_impl(vm, this_value, true, true);
}

static MalValue mal_builtin_string_prototype_trim_start(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    return mal_builtin_string_trim_impl(vm, this_value, true, false);
}

static MalValue mal_builtin_string_prototype_trim_end(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    return mal_builtin_string_trim_impl(vm, this_value, false, true);
}

// These methods unwrap only String values; they never coerce other receivers.
static MalValue mal_builtin_string_prototype_to_string(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    if (mal_value_is_string(this_value)) {
        return this_value;
    }
    MalValue primitive;
    if (!mal_value_this_string_value(this_value, &primitive)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "String.prototype.toString called on incompatible receiver");
        return mal_value_new_undefined();
    }
    return primitive;
}

bool mal_builtin_string_range_span_init(
    MalValue callee, MalValue receiver, usize source_start, usize source_end,
    MalValue start_value, MalValue end_value, MalStringRangeOp operation, bool identity_locked,
    MalValue *subject_out, usize *start_out, usize *end_out
) {
    MalNativeFunctionCallback expected;
    bool trim = false;
    switch (operation) {
        case MAL_STRING_RANGE_SLICE: expected = mal_builtin_string_prototype_slice; break;
        case MAL_STRING_RANGE_SUBSTRING: expected = mal_builtin_string_prototype_substring; break;
        case MAL_STRING_RANGE_SUBSTR: expected = mal_builtin_string_prototype_substr; break;
        case MAL_STRING_RANGE_TRIM: expected = mal_builtin_string_prototype_trim; trim = true; break;
        case MAL_STRING_RANGE_TRIM_START: expected = mal_builtin_string_prototype_trim_start; trim = true; break;
        case MAL_STRING_RANGE_TRIM_END: expected = mal_builtin_string_prototype_trim_end; trim = true; break;
        case MAL_STRING_RANGE_TO_STRING:
        case MAL_STRING_RANGE_VALUE_OF: expected = mal_builtin_string_prototype_to_string; break;
        default: return false;
    }
    if (!mal_value_is_string(receiver) ||
        (!identity_locked && (!mal_value_is_native_function_object(callee) ||
         mal_native_function_object_callback(mal_value_to_native_function_object(callee)) != expected))) return false;
    MalString *subject = mal_value_to_string(receiver);
    usize source_length = mal_string_length(subject);
    bool nested = source_end != SIZE_MAX;
    if (!nested) source_end = source_length;
    if (source_start > source_end || source_end > source_length) return false;
    if (operation == MAL_STRING_RANGE_TO_STRING || operation == MAL_STRING_RANGE_VALUE_OF) {
        *start_out = source_start;
        *end_out = source_end;
    } else if (trim) {
        mal_builtin_string_trim_bounds(subject, source_start, source_end,
            operation != MAL_STRING_RANGE_TRIM_END, operation != MAL_STRING_RANGE_TRIM_START,
            start_out, end_out);
    } else {
        usize length = source_end - source_start;
        f64 start_number, end_number;
        if (!mal_builtin_string_primitive_range_bounds(start_value, end_value, &start_number, &end_number)) return false;
        mal_builtin_string_range_bounds(length, start_number, end_number, operation, start_out, end_out);
        *start_out += source_start;
        *end_out += source_start;
    }
    *subject_out = receiver;
    return true;
}

// Root-locale case mapping of U+0000..U+00FF is context-free and stays in
// Latin-1, except that uppercase maps U+00B5 to U+039C, U+00DF to "SS" and
// U+00FF to U+0178.
static inline u8 mal_builtin_string_latin1_to_lower(u8 unit) {
    return (unit >= 'A' && unit <= 'Z') || (unit >= 0xc0 && unit <= 0xde && unit != 0xd7)
        ? (u8) (unit + 0x20) : unit;
}

static inline u8 mal_builtin_string_latin1_to_upper(u8 unit) {
    return (unit >= 'a' && unit <= 'z') || (unit >= 0xe0 && unit <= 0xfe && unit != 0xf7)
        ? (u8) (unit - 0x20) : unit;
}

static inline bool mal_builtin_string_latin1_case_unit(c16 unit, bool to_upper) {
    return unit <= 0xff && (!to_upper || (unit != 0xb5 && unit != 0xdf && unit != 0xff));
}

static inline u8 mal_builtin_string_latin1_case(c16 unit, bool to_upper) {
    return to_upper ? mal_builtin_string_latin1_to_upper((u8) unit)
        : mal_builtin_string_latin1_to_lower((u8) unit);
}

// Stop at the first unmappable leaf; the expanding path rechecks the full range.
static bool mal_builtin_string_latin1_case_scan(
    const MalString *string, usize start, usize length, bool to_upper, bool *changed, bool *exceeds_latin1
) {
    MalStringIterator iterator;
    mal_string_iterator_init(&iterator, string, start, length);
    MalStringSegment segment;
    *changed = false;
    *exceeds_latin1 = false;
    bool mappable = true;
    while (mappable && mal_string_iterator_next(&iterator, &segment)) {
        bool mapped_any = false;
        if (segment.latin1) {
            for (usize i = 0; i < segment.length; i++) {
                u8 unit = segment.latin1_units[i];
                mappable &= mal_builtin_string_latin1_case_unit(unit, to_upper);
                mapped_any |= mal_builtin_string_latin1_case(unit, to_upper) != unit;
            }
        } else {
            c16 aggregate = 0;
            for (usize i = 0; i < segment.length; i++) {
                c16 unit = segment.utf16_units[i];
                aggregate |= unit;
                mappable &= mal_builtin_string_latin1_case_unit(unit, to_upper);
                mapped_any |= mal_builtin_string_latin1_case(unit, to_upper) != unit;
            }
            *exceeds_latin1 |= aggregate > 0xff;
        }
        *changed |= mapped_any;
    }
    mal_string_iterator_dispose(&iterator);
    return mappable;
}

// Expanding Latin-1 uppercase avoids the general Unicode scratch buffer.
static bool mal_builtin_string_latin1_upper_expanding(MalVm *vm, MalString *string, usize start, usize length, MalValue *out) {
    usize sharp = 0;
    bool wide = false;
    MalStringIterator iterator;
    MalStringSegment segment;
    mal_string_iterator_init(&iterator, string, start, length);
    bool fits = true;
    while (fits && mal_string_iterator_next(&iterator, &segment)) {
        for (usize i = 0; i < segment.length; i++) {
            c16 unit = mal_string_segment_code_unit_at(&segment, i);
            fits &= unit <= 0xff;
            sharp += unit == 0xdf;
            wide |= unit == 0xb5 || unit == 0xff;
        }
    }
    mal_string_iterator_dispose(&iterator);
    if (!fits) return false;
    usize output_length;
    if (!mal_checked_size_add(length, sharp, MAL_STRING_MAX_CODE_UNITS, &output_length)) {
        mal_builtin_string_throw_length(vm);
        *out = mal_value_new_undefined();
        return true;
    }
    MAL_PERF_COUNT(string_case_changed_allocations);
    MAL_PERF_ADD(string_case_changed_code_units, output_length);
    void *units = mal_heap_alloc_raw_profiled(&vm->heap,
        output_length * (wide ? sizeof(c16) : sizeof(u8)), MAL_PROFILE_ALLOCATION_FAMILY_STRING);
    u8 *bytes = units;
    c16 *wide_units = units;
    usize position = 0;
    mal_string_iterator_init(&iterator, string, start, length);
    while (mal_string_iterator_next(&iterator, &segment)) {
        for (usize i = 0; i < segment.length; i++) {
            c16 unit = mal_string_segment_code_unit_at(&segment, i);
            if (unit == 0xdf) {
                if (wide) {
                    wide_units[position++] = 'S';
                    wide_units[position++] = 'S';
                } else {
                    bytes[position++] = 'S';
                    bytes[position++] = 'S';
                }
                continue;
            }
            c16 mapped = unit == 0xb5 ? 0x39c : unit == 0xff ? 0x178
                : mal_builtin_string_latin1_to_upper((u8) unit);
            if (wide) wide_units[position++] = mapped;
            else bytes[position++] = (u8) mapped;
        }
    }
    mal_string_iterator_dispose(&iterator);
    if (position != output_length) abort();
    *out = mal_value_from_string(wide
        ? mal_string_new_utf16_owned(&vm->heap, wide_units, output_length)
        : mal_string_new_latin1_owned(&vm->heap, bytes, output_length));
    return true;
}

// Flips the case bit of every ASCII letter of the other case in eight ASCII bytes at once;
// returns false when a byte is outside ASCII.
static inline bool mal_builtin_string_ascii_case_word(u64 *word, bool to_upper, bool *changed) {
    const u64 ones = 0x0101010101010101ull;
    const u64 highs = 0x8080808080808080ull;
    if ((*word & highs) != 0) return false;
    u8 first = to_upper ? 'a' : 'A';
    u64 at_least_first = *word + ones * (u8) (0x80 - first);
    u64 beyond_last = *word + ones * (u8) (0x80 - (first + 25) - 1);
    u64 letters = at_least_first & ~beyond_last & highs;
    *word ^= letters >> 2;
    *changed |= letters != 0;
    return true;
}

static MalValue mal_builtin_string_unicode_case(
    MalVm *vm, MalString *string, usize start, const c16 *source, usize length,
    bool upper, MalUnicodeLocale locale
) {
    MalTextBuffer output = {.heap = &vm->heap};
    bool changed;
    MalTextBufferStatus status = mal_unicode_case(source, length, upper, locale, &output, &changed);
    if (status != MAL_TEXT_BUFFER_OK) return mal_builtin_string_finish_text(vm, &output);
    if (!changed) {
        mal_text_buffer_dispose(&output);
        MAL_PERF_COUNT(string_case_reuses);
        return mal_builtin_string_slice(vm, string, start, length);
    }
    MAL_PERF_COUNT(string_case_changed_allocations);
    MAL_PERF_ADD(string_case_changed_code_units, output.length);
    return mal_builtin_string_finish_text(vm, &output);
}

static MalValue mal_builtin_string_allocation_failure(MalVm *vm) {
    mal_vm_throw_allocation_error(vm);
    return mal_value_new_undefined();
}

// Allocates the result once, Latin-1 whenever every mapped unit fits; only expanding
// mappings take the growing text buffer. A string longer than a cell converts into the
// RAW buffer it adopts, even if the text turns out unchanged.
static MalValue mal_builtin_string_root_case_utf16(
    MalVm *vm, MalString *string, usize start, const c16 *source, usize length, bool upper
) {
    c16 stack[MAL_STRING_CELL_CODE_UNITS];
    c16 *units = length <= countof(stack) ? stack
        : mal_heap_try_alloc_raw_profiled(&vm->heap, length * sizeof(c16), MAL_PROFILE_ALLOCATION_FAMILY_STRING);
    if (units == nullptr) return mal_builtin_string_allocation_failure(vm);
    bool changed = false;
    c16 aggregate;
    bool fixed = mal_unicode_case_fixed(source, length, upper, units, &changed, &aggregate);
    if (!fixed || !changed) {
        if (units != stack) gc_free_raw(&vm->heap, units);
        if (!fixed) {
            return mal_builtin_string_unicode_case(
                vm, string, start, source, length, upper, MAL_UNICODE_LOCALE_ROOT);
        }
        MAL_PERF_COUNT(string_case_reuses);
        return mal_builtin_string_slice(vm, string, start, length);
    }
    MAL_PERF_COUNT(string_case_changed_allocations);
    MAL_PERF_ADD(string_case_changed_code_units, length);
    if (aggregate > 0xff) {
        return mal_value_from_string(units == stack
            ? mal_string_new_copy(&vm->heap, units, length)
            : mal_string_new_utf16_owned(&vm->heap, units, length));
    }
    MalString *result;
    u8 *narrow;
    if (length <= MAL_STRING_CELL_LATIN1_CODE_UNITS) {
        result = mal_string_new_latin1_cell(&vm->heap, length);
        narrow = mal_string_inline_latin1(result);
    } else {
        narrow = mal_heap_try_alloc_raw_profiled(&vm->heap, length, MAL_PROFILE_ALLOCATION_FAMILY_STRING);
        result = nullptr;
        if (narrow == nullptr) {
            gc_free_raw(&vm->heap, units);
            return mal_builtin_string_allocation_failure(vm);
        }
    }
    for (usize i = 0; i < length; i++) narrow[i] = (u8) units[i];
    if (units != stack) gc_free_raw(&vm->heap, units);
    return mal_value_from_string(result != nullptr ? result
        : mal_string_new_latin1_owned(&vm->heap, narrow, length));
}

// The general path's Unicode scratch would make every short ASCII conversion save and
// restore every callee-saved register and guard the stack.
static __attribute__((noinline)) MalValue mal_builtin_string_case_range_general(MalVm *vm, MalString *string, usize start, usize length, bool to_upper, MalUnicodeLocale locale) {
    MalStringSegment flat;
    bool contiguous = mal_string_try_get_segment(string, start, length, &flat);
    if (locale == MAL_UNICODE_LOCALE_ROOT && contiguous && !flat.latin1) {
        return mal_builtin_string_root_case_utf16(vm, string, start, flat.utf16_units, length, to_upper);
    }
    u8 ascii_units[256];
    if (locale == MAL_UNICODE_LOCALE_ROOT && length <= sizeof(ascii_units) && contiguous && flat.latin1) {
        bool ascii = true;
        bool changed = false;
        usize i = 0;
        for (; ascii && i + sizeof(u64) <= length; i += sizeof(u64)) {
            u64 word;
            memcpy(&word, flat.latin1_units + i, sizeof(word));
            ascii = mal_builtin_string_ascii_case_word(&word, to_upper, &changed);
            memcpy(ascii_units + i, &word, sizeof(word));
        }
        if (ascii && i < length) {
            u64 word = 0;
            for (usize k = i; k < length; k++) word |= (u64) flat.latin1_units[k] << (8 * (k - i));
            ascii = mal_builtin_string_ascii_case_word(&word, to_upper, &changed);
            for (usize k = i; k < length; k++) ascii_units[k] = (u8) (word >> (8 * (k - i)));
        }
        if (ascii) {
            if (!changed) {
                MAL_PERF_COUNT(string_case_reuses);
                return mal_builtin_string_slice(vm, string, start, length);
            }
            MAL_PERF_COUNT(string_case_changed_allocations);
            MAL_PERF_ADD(string_case_changed_code_units, length);
            return mal_value_from_string(mal_string_new_latin1_copy(&vm->heap, ascii_units, length));
        }
    }
    if (locale == MAL_UNICODE_LOCALE_ROOT && length <= MAL_STRING_INLINE_LATIN1_CODE_UNITS) {
        MalStringSegment segment;
        if (mal_string_try_get_segment(string, start, length, &segment)) {
            u8 units[MAL_STRING_INLINE_LATIN1_CODE_UNITS];
            bool mappable = true;
            bool changed = false;
            for (usize i = 0; i < length; i++) {
                c16 unit = mal_string_segment_code_unit_at(&segment, i);
                if (!mal_builtin_string_latin1_case_unit(unit, to_upper)) {
                    mappable = false;
                    break;
                }
                u8 mapped = mal_builtin_string_latin1_case(unit, to_upper);
                units[i] = mapped;
                changed |= mapped != unit;
            }
            if (mappable) {
                if (!changed) {
                    MAL_PERF_COUNT(string_case_reuses);
                    return mal_builtin_string_slice(vm, string, start, length);
                }
                MAL_PERF_COUNT(string_case_changed_allocations);
                MAL_PERF_ADD(string_case_changed_code_units, length);
                return mal_value_from_string(mal_string_new_latin1_copy(&vm->heap, units, length));
            }
        }
    }
    bool changed;
    bool exceeds_latin1 = false;
    bool mappable = locale == MAL_UNICODE_LOCALE_ROOT &&
        mal_builtin_string_latin1_case_scan(string, start, length, to_upper, &changed, &exceeds_latin1);
    if (!mappable && !exceeds_latin1 && locale == MAL_UNICODE_LOCALE_ROOT && to_upper) {
        MalValue expanded;
        if (mal_builtin_string_latin1_upper_expanding(vm, string, start, length, &expanded)) return expanded;
    }
    if (!mappable) {
        c16 stack[MAL_STRING_UTF16_SCRATCH_UNITS];
        c16 *range_scratch, *wide_scratch;
        MalStringSegment segment = mal_string_range_segment(string, start, length, stack, &range_scratch);
        const c16 *source = mal_string_segment_utf16(&segment, stack, &wide_scratch);
        MalValue result = locale == MAL_UNICODE_LOCALE_ROOT
            ? mal_builtin_string_root_case_utf16(vm, string, start, source, length, to_upper)
            : mal_builtin_string_unicode_case(vm, string, start, source, length, to_upper, locale);
        free(wide_scratch);
        free(range_scratch);
        return result;
    }
    if (!changed) {
        MAL_PERF_COUNT(string_case_reuses);
        return mal_builtin_string_slice(vm, string, start, length);
    }

    MAL_PERF_COUNT(string_case_changed_allocations);
    MAL_PERF_ADD(string_case_changed_code_units, length);
    u8 inline_units[MAL_STRING_INLINE_LATIN1_CODE_UNITS];
    u8 *units = length <= sizeof(inline_units) ? inline_units
        : mal_heap_alloc_raw_profiled(&vm->heap, length, MAL_PROFILE_ALLOCATION_FAMILY_STRING);
    MalStringIterator iterator;
    mal_string_iterator_init(&iterator, string, start, length);
    MalStringSegment segment;
    usize position = 0;
    while (mal_string_iterator_next(&iterator, &segment)) {
        if (segment.latin1) {
            for (usize i = 0; i < segment.length; i++) {
                units[position++] = mal_builtin_string_latin1_case(segment.latin1_units[i], to_upper);
            }
        } else {
            for (usize i = 0; i < segment.length; i++) {
                units[position++] = mal_builtin_string_latin1_case(segment.utf16_units[i], to_upper);
            }
        }
    }
    mal_string_iterator_dispose(&iterator);
    MalValue result = mal_value_from_string(units == inline_units
        ? mal_string_new_latin1_copy(&vm->heap, units, length)
        : mal_string_new_latin1_owned(&vm->heap, units, length));
    return result;
}

static MalValue mal_builtin_string_case_range_impl(MalVm *vm, MalString *string, usize start, usize length, bool to_upper, MalUnicodeLocale locale) {
    MAL_PERF_COUNT(string_case_calls);
    MAL_PERF_ADD(string_case_input_code_units, length);
    MalStringSegment segment;
    if (locale == MAL_UNICODE_LOCALE_ROOT && length <= MAL_STRING_INLINE_LATIN1_CODE_UNITS &&
        mal_string_try_get_segment(string, start, length, &segment) && segment.latin1) {
        u64 words[2] = {0, 0};
        mal_string_copy_inline_latin1((u8 *) words, segment.latin1_units, length);
        bool changed = false;
        if (mal_builtin_string_ascii_case_word(&words[0], to_upper, &changed) &&
            mal_builtin_string_ascii_case_word(&words[1], to_upper, &changed)) {
            if (!changed) {
                MAL_PERF_COUNT(string_case_reuses);
                return mal_builtin_string_slice(vm, string, start, length);
            }
            MAL_PERF_COUNT(string_case_changed_allocations);
            MAL_PERF_ADD(string_case_changed_code_units, length);
            return mal_value_from_string(
                mal_string_new_latin1_copy(&vm->heap, (const u8 *) words, length));
        }
    }
    return mal_builtin_string_case_range_general(vm, string, start, length, to_upper, locale);
}

static MalValue mal_builtin_string_case_range(MalVm *vm, MalString *string, usize start, usize length, bool upper, MalUnicodeLocale locale) {
    MalBuiltinRootedString root;
    mal_builtin_string_root_init(&root, string);
    MalValue result = mal_builtin_string_case_range_impl(vm, string, start, length, upper, locale);
    mal_builtin_string_root_dispose(&root);
    return result;
}

// Programs convert the same header and property names again and again. Atoms live as
// long as the VM, so one atom's conversion can be remembered as another without tracing.
static inline usize mal_builtin_string_case_slot(const MalVm *vm, const MalString *atom, bool upper) {
    return (((uptr) atom >> 4) ^ (uptr) upper) % countof(vm->string_case_cache);
}

static __attribute__((noinline)) MalValue mal_builtin_string_case_known_convert(
    MalVm *vm, MalString *string, bool upper, MalUnicodeLocale locale
) {
    // Conversion may collect; only an atom, which lives as long as the VM, is read after it.
    bool cacheable = string->property_atom && locale == MAL_UNICODE_LOCALE_ROOT;
    MalValue converted =
        mal_builtin_string_case_range(vm, string, 0, mal_string_length(string), upper, locale);
    if (!cacheable || !mal_value_is_string(converted)) return converted;
    MalString *atom = mal_property_atomize_string(vm, mal_value_to_string(converted));
    typeof(vm->string_case_cache[0]) *entry =
        &vm->string_case_cache[mal_builtin_string_case_slot(vm, string, upper)];
    entry->input = string;
    entry->result = atom;
    entry->upper = upper;
    return mal_value_from_string(atom);
}

// The cache hit needs no frame, so the conversion and its rooted string stay out of line.
MalValue mal_builtin_string_case_known(MalVm *vm, MalString *string, bool upper, MalUnicodeLocale locale) {
    if (string->property_atom && locale == MAL_UNICODE_LOCALE_ROOT) {
        typeof(vm->string_case_cache[0]) *entry =
            &vm->string_case_cache[mal_builtin_string_case_slot(vm, string, upper)];
        if (entry->input == string && entry->upper == upper) {
            return mal_value_from_string(entry->result);
        }
    }
    return mal_builtin_string_case_known_convert(vm, string, upper, locale);
}

static MalValue mal_builtin_string_locale_case_range(
    MalVm *vm, MalString *string, usize start, usize length, bool upper, MalValue locales
) {
    MalValue roots[2] = {mal_value_from_string(string), locales};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    MalUnicodeLocale locale;
    // Locale resolution retains temporary tags under the native builtin's GC suppression.
    vm->gc_native_frames++;
    bool resolved = mal_intl_case_locale(vm, roots[1], &locale);
    vm->gc_native_frames--;
    MalValue result = resolved
        ? mal_builtin_string_case_range_impl(vm, mal_value_to_string(roots[0]), start, length, upper, locale)
        : MAL_VALUE_UNDEFINED;
    mal_gc_unroot(&span);
    return result;
}

static MalValue mal_builtin_string_case_impl(MalVm *vm, MalValue receiver, bool upper, bool localized, MalValue locales) {
    MalString *string = mal_builtin_string_this_to_string(vm, receiver);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    return localized
        ? mal_builtin_string_locale_case_range(vm, string, 0, mal_string_length(string), upper, locales)
        : mal_builtin_string_case_known(vm, string, upper, MAL_UNICODE_LOCALE_ROOT);
}

static MalValue mal_builtin_string_prototype_to_locale_upper_case(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    return mal_builtin_string_case_impl(vm, this_value, true, true, arg_count > 0 ? args[0] : MAL_VALUE_UNDEFINED);
}

static MalValue mal_builtin_string_prototype_to_locale_lower_case(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    return mal_builtin_string_case_impl(vm, this_value, false, true, arg_count > 0 ? args[0] : MAL_VALUE_UNDEFINED);
}

static MalValue mal_builtin_string_prototype_to_upper_case(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    return mal_builtin_string_case_impl(vm, this_value, true, false, MAL_VALUE_UNDEFINED);
}

static MalValue mal_builtin_string_prototype_to_lower_case(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    return mal_builtin_string_case_impl(vm, this_value, false, false, MAL_VALUE_UNDEFINED);
}

bool mal_builtin_string_span_case(
    MalVm *vm, MalValue callee, bool locked, MalValue subject, usize start, usize end,
    bool upper, MalValue *out
) {
    MalNativeFunctionCallback expected = upper
        ? mal_builtin_string_prototype_to_upper_case : mal_builtin_string_prototype_to_lower_case;
    if (!locked && (!mal_value_is_native_function_object(callee) ||
        mal_native_function_object_callback(mal_value_to_native_function_object(callee)) != expected)) return false;
#if MAL_REALMS
    if (!locked && mal_vm_callee_realm(vm, callee) != vm->current_realm) return false;
#endif
    if (!mal_value_is_string(subject) || start > end ||
        end > mal_string_length(mal_value_to_string(subject))) return false;
    *out = mal_builtin_string_case_range(vm, mal_value_to_string(subject), start, end - start, upper, MAL_UNICODE_LOCALE_ROOT);
    return true;
}

static inline MalValue string_guarded_method_fallback(
    MalVm *vm, MalValue callee, MalValue receiver, const MalValue *args, i32 arg_count
) {
    return mal_vm_call_cached_value(vm, callee, receiver, args, arg_count);
}

static __attribute__((noinline)) MalValue string_guarded_search_call(
    MalVm *vm, MalStringGuardedMethod method, MalValue callee, MalValue receiver,
    const MalValue *args, i32 arg_count
) {
    MalValue result;
    if (mal_builtin_string_span_search(
            vm, callee, true, receiver, 0, mal_string_length(mal_value_to_string(receiver)),
            arg_count > 0 ? args[0] : MAL_VALUE_UNDEFINED,
            arg_count > 1 ? args[1] : MAL_VALUE_UNDEFINED,
            (MalStringSearchOp) (method - MAL_STRING_GUARDED_INDEX_OF), &result)) {
        return result;
    }
    return string_guarded_method_fallback(vm, callee, receiver, args, arg_count);
}

static __attribute__((noinline)) MalValue string_guarded_range_call(
    MalVm *vm, MalStringGuardedMethod method, MalValue callee, MalValue receiver,
    const MalValue *args, i32 arg_count
) {
    MalValue first = arg_count > 0 ? args[0] : MAL_VALUE_UNDEFINED;
    MalValue second = arg_count > 1 ? args[1] : MAL_VALUE_UNDEFINED;
    f64 start, end;
    if (!mal_builtin_string_primitive_range_bounds(first, second, &start, &end)) {
        return string_guarded_method_fallback(vm, callee, receiver, args, arg_count);
    }
    return mal_builtin_string_range_numeric(vm, mal_value_to_string(receiver), start, end,
        method == MAL_STRING_GUARDED_SLICE ? MAL_STRING_RANGE_SLICE
        : method == MAL_STRING_GUARDED_SUBSTRING ? MAL_STRING_RANGE_SUBSTRING
        : MAL_STRING_RANGE_SUBSTR);
}

// A position other than a number would run ToNumber, and the builtin flattens a rope once
// for later reads, so both take the ordinary call with no observable step taken here.
static __attribute__((noinline)) MalValue string_guarded_character_call(
    MalVm *vm, MalStringGuardedMethod method, MalValue callee, MalValue receiver,
    const MalValue *args, i32 arg_count
) {
    MalValue position = arg_count > 0 ? args[0] : MAL_VALUE_UNDEFINED;
    MalValue result;
    if ((mal_value_is_undefined(position) || mal_ops_is_number(position)) &&
        mal_builtin_string_character_direct(
            vm, receiver, mal_value_is_undefined(position) ? 0.0 : mal_ops_number_as_f64(position),
            method == MAL_STRING_GUARDED_CODE_POINT_AT ? MAL_STRING_CHARACTER_CODE_POINT_AT
                                                       : MAL_STRING_CHARACTER_CHAR_AT,
            &result)) {
        return result;
    }
    return string_guarded_method_fallback(vm, callee, receiver, args, arg_count);
}

static MalValue mal_builtin_string_prototype_pad_start(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee);
static MalValue mal_builtin_string_prototype_pad_end(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee);

// A maximum length whose ToNumber could run user code or throw takes the ordinary call
// with no observable step taken here. The filler converts inside the kernel, after
// ToLength, exactly where the builtin converts it.
static __attribute__((noinline)) MalValue string_guarded_pad_call(
    MalVm *vm, MalStringGuardedMethod method, MalValue callee, MalValue receiver,
    const MalValue *args, i32 arg_count
) {
    f64 target;
    if (!mal_ops_try_primitive_to_number(arg_count > 0 ? args[0] : MAL_VALUE_UNDEFINED, &target)) {
        return string_guarded_method_fallback(vm, callee, receiver, args, arg_count);
    }
    return mal_builtin_string_pad_numeric(vm, mal_value_to_string(receiver), target,
        arg_count > 1 ? args[1] : MAL_VALUE_UNDEFINED, method == MAL_STRING_GUARDED_PAD_START);
}

// Every path leaves through a tail call, so this dispatch runs without a frame: a case
// conversion that hits the atom cache never pays for the search and range paths' roots.
MalValue mal_builtin_string_method_call(
    MalVm *vm, MalStringGuardedMethod method, MalValue callee, MalValue receiver,
    const MalValue *args, i32 arg_count
) {
    static const MalNativeFunctionCallback expected[] = {
        [MAL_STRING_GUARDED_TO_LOWER_CASE] = mal_builtin_string_prototype_to_lower_case,
        [MAL_STRING_GUARDED_TO_UPPER_CASE] = mal_builtin_string_prototype_to_upper_case,
        [MAL_STRING_GUARDED_INDEX_OF] = mal_builtin_string_prototype_index_of,
        [MAL_STRING_GUARDED_LAST_INDEX_OF] = mal_builtin_string_prototype_last_index_of,
        [MAL_STRING_GUARDED_INCLUDES] = mal_builtin_string_prototype_includes,
        [MAL_STRING_GUARDED_STARTS_WITH] = mal_builtin_string_prototype_starts_with,
        [MAL_STRING_GUARDED_ENDS_WITH] = mal_builtin_string_prototype_ends_with,
        [MAL_STRING_GUARDED_SLICE] = mal_builtin_string_prototype_slice,
        [MAL_STRING_GUARDED_SUBSTRING] = mal_builtin_string_prototype_substring,
        [MAL_STRING_GUARDED_SUBSTR] = mal_builtin_string_prototype_substr,
        [MAL_STRING_GUARDED_CODE_POINT_AT] = mal_builtin_string_prototype_code_point_at,
        [MAL_STRING_GUARDED_CHAR_AT] = mal_builtin_string_prototype_char_at,
        [MAL_STRING_GUARDED_PAD_START] = mal_builtin_string_prototype_pad_start,
        [MAL_STRING_GUARDED_PAD_END] = mal_builtin_string_prototype_pad_end,
    };
    if (!mal_value_is_string(receiver) || !mal_value_is_native_function_object(callee) ||
        mal_native_function_object_callback(mal_value_to_native_function_object(callee)) !=
            expected[method]
#if MAL_REALMS
        // Another realm's builtin creates its errors and results in that realm.
        || mal_vm_callee_realm(vm, callee) != vm->current_realm
#endif
    ) {
        return string_guarded_method_fallback(vm, callee, receiver, args, arg_count);
    }
    switch (method) {
        case MAL_STRING_GUARDED_TO_LOWER_CASE:
        case MAL_STRING_GUARDED_TO_UPPER_CASE:
            return mal_builtin_string_case_known(
                vm, mal_value_to_string(receiver), method == MAL_STRING_GUARDED_TO_UPPER_CASE,
                MAL_UNICODE_LOCALE_ROOT);
        case MAL_STRING_GUARDED_INDEX_OF:
        case MAL_STRING_GUARDED_LAST_INDEX_OF:
        case MAL_STRING_GUARDED_INCLUDES:
        case MAL_STRING_GUARDED_STARTS_WITH:
        case MAL_STRING_GUARDED_ENDS_WITH:
            return string_guarded_search_call(vm, method, callee, receiver, args, arg_count);
        case MAL_STRING_GUARDED_SLICE:
        case MAL_STRING_GUARDED_SUBSTRING:
        case MAL_STRING_GUARDED_SUBSTR:
            return string_guarded_range_call(vm, method, callee, receiver, args, arg_count);
        case MAL_STRING_GUARDED_CODE_POINT_AT:
        case MAL_STRING_GUARDED_CHAR_AT:
            return string_guarded_character_call(vm, method, callee, receiver, args, arg_count);
        case MAL_STRING_GUARDED_PAD_START:
        case MAL_STRING_GUARDED_PAD_END:
            return string_guarded_pad_call(vm, method, callee, receiver, args, arg_count);
    }
    return string_guarded_method_fallback(vm, callee, receiver, args, arg_count);
}

bool mal_builtin_string_span_locale_case(
    MalVm *vm, MalValue callee, bool locked, MalValue subject, usize start, usize end,
    MalValue locales, bool upper, MalValue *out
) {
    MalNativeFunctionCallback expected = upper
        ? mal_builtin_string_prototype_to_locale_upper_case : mal_builtin_string_prototype_to_locale_lower_case;
    if (!locked && (!mal_value_is_native_function_object(callee) ||
        mal_native_function_object_callback(mal_value_to_native_function_object(callee)) != expected)) return false;
#if MAL_REALMS
    if (!locked && mal_vm_callee_realm(vm, callee) != vm->current_realm) return false;
#endif
    if (!mal_value_is_string(subject) || start > end ||
        end > mal_string_length(mal_value_to_string(subject))) return false;
    *out = mal_builtin_string_locale_case_range(vm, mal_value_to_string(subject), start, end - start, upper, locales);
    return true;
}

static bool mal_builtin_string_ascii_case_chain_length_span_impl(
    MalVm *vm,
    MalValue upper_callee,
    MalValue lower_callee,
    MalValue subject,
    i32 start,
    i32 end,
    u32 *length_out,
    bool authority_invariant
) {
    if ((!authority_invariant &&
         (!mal_value_is_native_function_object(upper_callee) ||
          !mal_value_is_native_function_object(lower_callee) ||
          mal_native_function_object_callback(
              mal_value_to_native_function_object(upper_callee)) !=
              mal_builtin_string_prototype_to_upper_case ||
          mal_native_function_object_callback(
              mal_value_to_native_function_object(lower_callee)) !=
              mal_builtin_string_prototype_to_lower_case)) ||
        !mal_value_is_string(subject) || start < 0 || end < start || end - start > 64) {
        return false;
    }
#if MAL_REALMS
    if (!authority_invariant &&
        (mal_vm_callee_realm(vm, upper_callee) != vm->current_realm ||
         mal_vm_callee_realm(vm, lower_callee) != vm->current_realm)) {
        return false;
    }
#else
    (void) vm;
#endif
    MalString *string = mal_value_to_string(subject);
    if (mal_string_storage(string) == MAL_STRING_STORAGE_CONS ||
        (usize) end > mal_string_length(string)) {
        return false;
    }
    MalStringSegment segment;
    if (!mal_string_try_get_segment(string, (usize) start, (usize) (end - start), &segment)) abort();
    if (segment.latin1) {
        u8 aggregate = 0;
        for (usize i = 0; i < segment.length; i++) aggregate |= segment.latin1_units[i];
        if (aggregate > 0x7f) return false;
    } else if (!mal_builtin_string_ascii_units(segment.utf16_units, segment.length)) {
        return false;
    }
    *length_out = (u32) (end - start);
    return true;
}

bool mal_builtin_string_ascii_case_chain_length_span(
    MalVm *vm,
    MalValue upper_callee,
    MalValue lower_callee,
    MalValue subject,
    i32 start,
    i32 end,
    u32 *length_out
) {
    return mal_builtin_string_ascii_case_chain_length_span_impl(
        vm, upper_callee, lower_callee, subject, start, end, length_out, false);
}

bool mal_builtin_string_ascii_case_chain_length_span_locked(
    MalVm *vm,
    MalValue subject,
    i32 start,
    i32 end,
    u32 *length_out
) {
    return mal_builtin_string_ascii_case_chain_length_span_impl(
        vm,
        MAL_VALUE_UNDEFINED,
        MAL_VALUE_UNDEFINED,
        subject,
        start,
        end,
        length_out,
        true);
}

static usize mal_builtin_string_find_invalid_utf16(const MalString *string, usize start, usize length) {
    // One byte per unit cannot encode a surrogate. The flag may be clear on compact
    // ropes and slices, which the scan still answers.
    if (string->latin1) return length;
    MalStringIterator iterator;
    mal_string_iterator_init(&iterator, string, start, length);
    MalStringSegment segment;
    usize position = 0, invalid = length;
    bool pending_lead = false;
    while (mal_string_iterator_next(&iterator, &segment)) {
        if (segment.latin1) {
            if (pending_lead) {
                invalid = position - 1;
                break;
            }
            position += segment.length;
            continue;
        }
        for (usize i = 0; i < segment.length; i++, position++) {
            c16 unit = segment.utf16_units[i];
            if (pending_lead) {
                if (!mal_utf16_is_trail_surrogate(unit)) {
                    invalid = position - 1;
                    goto done;
                }
                pending_lead = false;
            } else if (mal_utf16_is_lead_surrogate(unit)) {
                pending_lead = true;
            } else if (mal_utf16_is_trail_surrogate(unit)) {
                invalid = position;
                goto done;
            }
        }
    }
    if (invalid == length && pending_lead) invalid = length - 1;
done:
    mal_string_iterator_dispose(&iterator);
    return invalid;
}

MalValue mal_builtin_string_is_well_formed_known(MalString *string) {
    return mal_value_new_boolean(
        mal_builtin_string_find_invalid_utf16(string, 0, mal_string_length(string)) == mal_string_length(string));
}

static MalValue mal_builtin_string_to_well_formed_range(MalVm *vm, MalString *string, usize start, usize length) {
    // The scan neither allocates nor collects; only building a result needs the root.
    usize first_invalid = mal_builtin_string_find_invalid_utf16(string, start, length);
    if (first_invalid == length && start == 0 && length == mal_string_length(string))
        return mal_value_from_string(string);
    MalBuiltinRootedString root;
    mal_builtin_string_root_init(&root, string);
    if (first_invalid == length) {
        MalValue result = mal_builtin_string_slice(vm, string, start, length);
        mal_builtin_string_root_dispose(&root);
        return result;
    }
    c16 *units = mal_heap_alloc_raw_profiled(
        &vm->heap, sizeof(c16) * length, MAL_PROFILE_ALLOCATION_FAMILY_STRING);
    mal_string_copy_range_to(mal_builtin_string_root_get(&root), start, length, units);
    for (usize i = first_invalid; i < length;) {
        usize width;
        if (!mal_utf16_read_scalar(units, length, i, nullptr, &width)) units[i] = 0xfffd;
        i += width;
    }
    MalValue result = mal_value_from_string(mal_string_new_owned(&vm->heap, units, length));
    mal_builtin_string_root_dispose(&root);
    return result;
}

MalValue mal_builtin_string_to_well_formed_known(MalVm *vm, MalString *string) {
    return mal_builtin_string_to_well_formed_range(vm, string, 0, mal_string_length(string));
}

static MalValue mal_builtin_string_prototype_is_well_formed(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    MalString *string = mal_builtin_string_this_to_string(vm, this_value);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    return mal_builtin_string_is_well_formed_known(string);
}

static MalValue mal_builtin_string_prototype_to_well_formed(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    MalString *string = mal_builtin_string_this_to_string(vm, this_value);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    return mal_builtin_string_to_well_formed_known(vm, string);
}

bool mal_builtin_string_span_well_formed(
    MalVm *vm, MalValue callee, bool locked, MalValue subject, usize start, usize end,
    bool repair, MalValue *out
) {
    if (!locked && (!mal_value_is_native_function_object(callee) ||
        mal_native_function_object_callback(mal_value_to_native_function_object(callee)) !=
            (repair ? mal_builtin_string_prototype_to_well_formed : mal_builtin_string_prototype_is_well_formed))) return false;
#if MAL_REALMS
    if (!locked && mal_vm_callee_realm(vm, callee) != vm->current_realm) return false;
#endif
    if (!mal_value_is_string(subject) || start > end ||
        end > mal_string_length(mal_value_to_string(subject))) return false;
    MalString *string = mal_value_to_string(subject);
    if (repair) {
        *out = mal_builtin_string_to_well_formed_range(vm, string, start, end - start);
    } else {
        *out = mal_value_new_boolean(mal_builtin_string_find_invalid_utf16(string, start, end - start) == end - start);
    }
    return true;
}

// For an Object argument, GetMethod(arg, @@symbol) and, when present,
// Call(method, arg, [this, ...extra]). Primitive arguments do not dispatch.
// Returns 1 when dispatched (result in *out; a throw is left on the completion),
// 0 when there is no method (caller runs the string fallback), -1 on a throw.
static int mal_builtin_string_regex_dispatch(
    MalVm *vm, MalValue this_value, MalValue arg, MalIntrinsic symbol_slot, const MalValue *extra, i32 extra_count, MalValue *out
) {
    if (!mal_value_is_object(arg)) {
        return 0;
    }
    if (mal_value_is_regexp_object(arg) && mal_regexp_require_engine()->exact_string_dispatch(
            vm, arg, symbol_slot, this_value, extra, extra_count, out)) {
        return 1;
    }
    MalValue method;
    if (!mal_vm_get_property(vm, arg, mal_intrinsic_symbol_key(vm, symbol_slot), &method)) {
        *out = mal_value_new_undefined();
        return -1;
    }
    if (mal_value_is_nil(method)) {
        return 0;
    }
    if (!mal_value_is_callable(method)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Symbol method is not callable");
        *out = mal_value_new_undefined();
        return -1;
    }
    MalValue call_args[3];
    i32 n = 0;
    call_args[n++] = this_value;
    for (i32 i = 0; i < extra_count && n < 3; i++) {
        call_args[n++] = extra[i];
    }
    MalCompletion completion = mal_vm_call_value(vm, method, arg, call_args, n);
    *out = completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : completion.value;
    return 1;
}

// IsRegExp(arg): @@match overrides the [[RegExpMatcher]] brand. Returns false on
// a pending throw (which the caller propagates).
static bool mal_builtin_string_is_regexp(MalVm *vm, MalValue arg) {
    if (!mal_value_is_object(arg)) {
        return false;
    }
    MalValue matcher;
    if (!mal_vm_get_property(vm, arg, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_MATCH), &matcher)) {
        return false;
    }
    if (!mal_value_is_undefined(matcher)) {
        return mal_value_is_truthy(matcher);
    }
    return mal_value_is_regexp_object(arg);
}

/** ToString(flags) and scan it while both the source value and converted String
 * remain rooted. A flags getter may return a fresh object whose coercion runs
 * arbitrary user code, and flattening the resulting String may allocate. */
static bool mal_builtin_string_flags_have_global(
    MalVm *vm, MalValue flags_value, bool *has_global_out
) {
    MalValue roots[2] = {flags_value, mal_value_new_undefined()};
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, 2);

    MalString *flags_string;
    if (!mal_vm_to_string(vm, roots[0], &flags_string)) {
        mal_gc_unroot(&root_span);
        return false;
    }
    roots[1] = mal_value_from_string(flags_string);
    flags_string = mal_value_to_string(roots[1]);
    usize length = mal_string_length(flags_string);
    bool has_global = false;
    for (usize i = 0; i < length; i++) {
        if (mal_string_code_unit_at(flags_string, i) == 'g') {
            has_global = true;
            break;
        }
    }

    *has_global_out = has_global;
    mal_gc_unroot(&root_span);
    return true;
}

// String.prototype.match / .search: dispatch to the argument's @@match/@@search;
// otherwise coerce the argument to a fresh RegExp and invoke that.
static MalValue mal_builtin_string_match_like(MalVm *vm, MalValue this_value, MalValue regexp, MalIntrinsic symbol_slot) {
    if (mal_value_is_nil(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "String.prototype method called on null or undefined");
        return mal_value_new_undefined();
    }
    MalValue out;
    int dispatched = mal_builtin_string_regex_dispatch(vm, this_value, regexp, symbol_slot, nullptr, 0, &out);
    if (dispatched != 0) {
        return out;
    }
    // No @@match/@@search on the argument, so the spec coerces it to a fresh RegExp
    // (new RegExp(arg)) and dispatches to that, which engine.regexp:false refuses.
    if ((vm->engine_policy & MAL_ENGINE_POLICY_NO_REGEXP) != 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "String.prototype.match/matchAll/search requires RegExp, which is disabled (engine.regexp is false)");
        return mal_value_new_undefined();
    }
    MalString *s = mal_builtin_string_this_to_string(vm, this_value);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    MalValue roots[3] = {
        mal_value_from_string(s),
        mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, 3);
    MalValue result = mal_value_new_undefined();
    MalString *pattern;
    if (mal_value_is_undefined(regexp)) {
        pattern = mal_intrinsic_ascii(vm, "");
    } else if (!mal_vm_to_string(vm, regexp, &pattern)) {
        goto match_like_done;
    }
    roots[1] = mal_value_from_string(pattern);
    MalString *flags = mal_intrinsic_ascii(vm, "");
    pattern = mal_value_to_string(roots[1]);
    const MalRegExpEngine *engine = mal_regexp_require_engine();
    MalValue rx = engine->create(vm, pattern, flags);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        goto match_like_done;
    }
    roots[2] = rx;
    MalValue s_value = roots[0];
    rx = roots[2];
    if (engine->exact_string_dispatch(
            vm, rx, symbol_slot, s_value, nullptr, 0, &out)) {
        result = out;
        goto match_like_done;
    }
    MalValue method;
    if (!mal_vm_get_property(vm, rx, mal_intrinsic_symbol_key(vm, symbol_slot), &method)) {
        goto match_like_done;
    }
    MalCompletion completion = mal_vm_call_value(vm, method, rx, &s_value, 1);
    if (completion.kind != MAL_COMPLETION_THROW) {
        result = completion.value;
    }

match_like_done:
    mal_gc_unroot(&root_span);
    return result;
}

static MalValue mal_builtin_string_prototype_match(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    return mal_builtin_string_match_like(vm, this_value, arg_count >= 1 ? args[0] : mal_value_new_undefined(), MAL_INTRINSIC_SYMBOL_MATCH);
}

const MalNativeFunctionCallback mal_builtin_string_match_callback = mal_builtin_string_prototype_match;

static MalValue mal_builtin_string_prototype_search(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    return mal_builtin_string_match_like(vm, this_value, arg_count >= 1 ? args[0] : mal_value_new_undefined(), MAL_INTRINSIC_SYMBOL_SEARCH);
}

static MalValue mal_builtin_string_prototype_match_all(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    if (mal_value_is_nil(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "String.prototype.matchAll called on null or undefined");
        return mal_value_new_undefined();
    }
    MalValue regexp = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    if (mal_value_is_object(regexp)) {
        MalValue out;
        if (mal_value_is_regexp_object(regexp) &&
            mal_regexp_require_engine()->canonical_match_all(vm, regexp, this_value, &out)) {
            return out;
        }
        // A non-global RegExp argument is a TypeError (matchAll iterates globally).
        bool is_regexp = mal_builtin_string_is_regexp(vm, regexp);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            return mal_value_new_undefined();
        }
        if (is_regexp) {
            MalValue flags_value;
            if (!mal_vm_get_property(vm, regexp, mal_intrinsic_string_key(vm, "flags"), &flags_value)) {
                return mal_value_new_undefined();
            }
            if (mal_value_is_nil(flags_value)) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "RegExp flags is null or undefined");
                return mal_value_new_undefined();
            }
            bool has_global;
            if (!mal_builtin_string_flags_have_global(
                    vm, flags_value, &has_global)) {
                return mal_value_new_undefined();
            }
            if (!has_global) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "matchAll must be called with a global RegExp");
                return mal_value_new_undefined();
            }
        }
        int dispatched = mal_builtin_string_regex_dispatch(vm, this_value, regexp, MAL_INTRINSIC_SYMBOL_MATCH_ALL, nullptr, 0, &out);
        if (dispatched != 0) {
            return out;
        }
    }
    // Coerce the argument to a fresh global RegExp, which engine.regexp:false refuses.
    if ((vm->engine_policy & MAL_ENGINE_POLICY_NO_REGEXP) != 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "String.prototype.matchAll requires RegExp, which is disabled (engine.regexp is false)");
        return mal_value_new_undefined();
    }
    MalString *s = mal_builtin_string_this_to_string(vm, this_value);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    MalValue roots[3] = {
        mal_value_from_string(s),
        mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, 3);
    MalValue result = mal_value_new_undefined();
    MalString *pattern;
    if (mal_value_is_undefined(regexp)) {
        pattern = mal_intrinsic_ascii(vm, "");
    } else if (!mal_vm_to_string(vm, regexp, &pattern)) {
        goto match_all_done;
    }
    roots[1] = mal_value_from_string(pattern);
    MalString *flags = mal_intrinsic_ascii(vm, "g");
    pattern = mal_value_to_string(roots[1]);
    const MalRegExpEngine *engine = mal_regexp_require_engine();
    MalValue rx = engine->create(vm, pattern, flags);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        goto match_all_done;
    }
    roots[2] = rx;
    MalValue s_value = roots[0];
    rx = roots[2];
    MalValue out;
    if (engine->exact_string_dispatch(
            vm, rx, MAL_INTRINSIC_SYMBOL_MATCH_ALL, s_value, nullptr, 0, &out)) {
        result = out;
        goto match_all_done;
    }
    MalValue method;
    if (!mal_vm_get_property(vm, rx, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_MATCH_ALL), &method)) {
        goto match_all_done;
    }
    MalCompletion completion = mal_vm_call_value(vm, method, rx, &s_value, 1);
    if (completion.kind != MAL_COMPLETION_THROW) {
        result = completion.value;
    }

match_all_done:
    mal_gc_unroot(&root_span);
    return result;
}

static void mal_builtin_string_split_append(MalArrayObject *result, MalValue value) {
    if (!mal_array_object_fresh_dense_append(result, value)) {
        mal_array_object_store(result, mal_key_index(mal_array_object_length(result)), value);
    }
}

#define MAL_STRING_SPLIT_MATCH_PLAN_CAPACITY 64u

// Short pieces of a flat Latin-1 subject copy straight from its payload; the whole string,
// empty pieces, and longer ones keep the slice rules.
static inline MalValue mal_builtin_string_split_piece(
    MalVm *vm, MalString *string, const MalStringSegment *flat, usize start, usize length
) {
    if (flat != nullptr && length != 0 && length < string->length &&
        length <= MAL_STRING_INLINE_LATIN1_CODE_UNITS) {
        return mal_value_from_string(
            mal_string_new_latin1_copy(&vm->heap, flat->latin1_units + start, length));
    }
    return mal_builtin_string_slice(vm, string, start, length);
}

static bool mal_builtin_string_split_plan_matches(
    MalString *string, MalString *separator, u32 limit,
    usize *match_offsets, u32 *match_count, usize *overflow_match_position
) {
    usize length = mal_string_length(string);
    usize separator_length = mal_string_length(separator);
    *match_count = 0;
    *overflow_match_position = length;

    if (separator_length > length) return true;
    if (separator_length > 0 && separator_length == length && string == separator) {
        match_offsets[0] = 0;
        *match_count = 1;
        return true;
    }

    if (separator_length == 1 && string->storage != MAL_STRING_STORAGE_CONS) {
        MalStringSegment segment;
        if (mal_string_try_get_segment(string, 0, length, &segment)) {
            c16 unit = mal_string_code_unit_at(separator, 0);
            usize from = 0;
            for (;;) {
                usize match = mal_builtin_string_segment_find_unit(&segment, from, unit);
                if (match == segment.length) return true;
                if (*match_count == MAL_STRING_SPLIT_MATCH_PLAN_CAPACITY) {
                    *overflow_match_position = match;
                    return false;
                }
                match_offsets[(*match_count)++] = match;
                if (*match_count == limit) return true;
                from = match + 1;
            }
        }
    }

    MalBuiltinStringSearch cursor;
    mal_builtin_string_search_cursor_init(&cursor, string, separator, 0, false, 0, SIZE_MAX);
    bool complete = true;
    for (;;) {
        i64 match_position = mal_builtin_string_search_cursor_next(&cursor);
        if (match_position < 0) break;
        if (*match_count == MAL_STRING_SPLIT_MATCH_PLAN_CAPACITY) {
            *overflow_match_position = (usize) match_position;
            complete = false;
            break;
        }
        match_offsets[(*match_count)++] = (usize) match_position;
        if (*match_count == limit) break;
    }
    mal_builtin_string_search_cursor_dispose(&cursor);
    return complete;
}

// Pieces up to the inline length copy from the leaf, narrowed when they fit Latin-1;
// longer pieces keep the slice rules.
static inline MalValue mal_builtin_string_split_flat_piece(
    MalVm *vm, MalString *string, const MalStringSegment *subject, usize start, usize length
) {
    if (length == 0) return mal_builtin_string_empty(vm);
    if (length > MAL_STRING_INLINE_LATIN1_CODE_UNITS || length == subject->length) {
        return mal_builtin_string_slice(vm, string, start, length);
    }
    if (length == 1) {
        c16 unit = subject->latin1 ? subject->latin1_units[start] : subject->utf16_units[start];
        return mal_value_from_string(mal_intrinsic_code_unit(vm, unit));
    }
    if (subject->latin1) {
        return mal_value_from_string(
            mal_string_new_inline_latin1(&vm->heap, subject->latin1_units + start, length));
    }
    const c16 *units = subject->utf16_units + start;
    u8 narrow[MAL_STRING_INLINE_LATIN1_CODE_UNITS];
    c16 aggregate = 0;
    for (usize i = 0; i < length; i++) {
        aggregate |= units[i];
        narrow[i] = (u8) units[i];
    }
    return mal_value_from_string(aggregate <= 0xff
        ? mal_string_new_inline_latin1(&vm->heap, narrow, length)
        : mal_string_new_copy(&vm->heap, units, length));
}

/**
 * Record positions of `unit` from `*cursor` until `room` are found or the segment ends,
 * leaving `*cursor` after the last recorded position or at the end. Fixed-width blocks
 * build a match mask the compiler vectorizes; separators are usually a few units apart.
 */
static usize mal_builtin_string_segment_unit_positions(
    const MalStringSegment *segment, usize *cursor, c16 unit, u32 *positions, usize room
) {
    usize length = segment->length, index = *cursor, count = 0;
    if (segment->latin1 && unit > 0xff) index = length;
    else if (segment->latin1) {
        const u8 *units = segment->latin1_units;
        for (; length - index >= 16; index += 16) {
            u32 mask = 0;
            for (u32 lane = 0; lane < 16; lane++) mask |= (u32) (units[index + lane] == unit) << lane;
            for (; mask != 0; mask &= mask - 1) {
                positions[count] = (u32) (index + (usize) __builtin_ctz(mask));
                if (++count == room) goto full;
            }
        }
        for (; index < length; index++) {
            if (units[index] != unit) continue;
            positions[count] = (u32) index;
            if (++count == room) goto full;
        }
    } else {
        const c16 *units = segment->utf16_units;
        for (; length - index >= 8; index += 8) {
            u32 mask = 0;
            for (u32 lane = 0; lane < 8; lane++) mask |= (u32) (units[index + lane] == unit) << lane;
            for (; mask != 0; mask &= mask - 1) {
                positions[count] = (u32) (index + (usize) __builtin_ctz(mask));
                if (++count == room) goto full;
            }
        }
        for (; index < length; index++) {
            if (units[index] != unit) continue;
            positions[count] = (u32) index;
            if (++count == room) goto full;
        }
    }
    *cursor = length;
    return count;
full:
    *cursor = positions[count - 1] + 1u;
    return count;
}

#define MAL_STRING_SPLIT_FLAT_INLINE_PIECES 64u

// Splits one leaf by a nonempty separator: one search pass records the piece ends, then
// the pieces are created and the result array is allocated once at its exact length.
static MalValue mal_builtin_string_split_flat(
    MalVm *vm, MalString *string, const MalStringSegment *subject,
    const MalStringSegment *separator, u32 limit
) {
    usize length = subject->length;
    usize separator_length = separator->length;
    u32 inline_ends[MAL_STRING_SPLIT_FLAT_INLINE_PIECES];
    MalValue inline_pieces[MAL_STRING_SPLIT_FLAT_INLINE_PIECES];
    u32 *ends = inline_ends;
    MalValue *pieces = inline_pieces;
    usize capacity = MAL_STRING_SPLIT_FLAT_INLINE_PIECES;
    usize match_count = 0;
    MalValue result = MAL_VALUE_UNDEFINED;
    c16 unit = mal_string_segment_code_unit_at(separator, 0);
    for (usize from = 0; match_count < limit;) {
        if (match_count == capacity) {
            capacity *= 2;
            u32 *grown = ends == inline_ends ? malloc(capacity * sizeof(u32))
                : realloc(ends, capacity * sizeof(u32));
            if (grown == nullptr) {
                mal_vm_throw_allocation_error(vm);
                goto done;
            }
            if (ends == inline_ends) memcpy(grown, inline_ends, sizeof(inline_ends));
            ends = grown;
        }
        if (separator_length == 1) {
            usize room = capacity - match_count;
            if (room > limit - match_count) room = limit - match_count;
            match_count += mal_builtin_string_segment_unit_positions(
                subject, &from, unit, ends + match_count, room);
            if (from == length) break;
            continue;
        }
        usize match = mal_builtin_string_segment_find(subject, from, separator);
        if (match == length) break;
        ends[match_count++] = (u32) match;
        from = match + separator_length;
    }
    usize piece_count = match_count == limit ? limit : match_count + 1;
    if (piece_count > MAL_STRING_SPLIT_FLAT_INLINE_PIECES) {
        pieces = malloc(piece_count * sizeof(MalValue));
        if (pieces == nullptr) {
            mal_vm_throw_allocation_error(vm);
            goto done;
        }
    }
    // Allocation only requests a collection; none runs before the array holds the pieces.
    for (usize i = 0, start = 0; i < piece_count; i++) {
        usize end = i < match_count ? ends[i] : length;
        pieces[i] = mal_builtin_string_split_flat_piece(vm, string, subject, start, end - start);
        start = end + separator_length;
    }
    result = mal_value_from_array_object(mal_array_object_new_from_values(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), pieces, (u32) piece_count));
done:
    if (ends != inline_ends) free(ends);
    if (pieces != inline_pieces) free(pieces);
    return result;
}

static MalValue mal_builtin_string_prototype_split(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    // @@split dispatch — only when the separator is an Object (the spec accesses
    // @@split solely "if separator is an Object", never on a string primitive).
    // RequireObjectCoercible(this) first, before any property access.
    if (mal_value_is_nil(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "String.prototype.split called on null or undefined");
        return mal_value_new_undefined();
    }
    MalValue separator_value = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    if (mal_value_is_object(separator_value)) {
        MalValue extra[1] = {arg_count >= 2 ? args[1] : mal_value_new_undefined()};
        MalValue out;
        int dispatched = mal_builtin_string_regex_dispatch(vm, this_value, separator_value, MAL_INTRINSIC_SYMBOL_SPLIT, extra, 1, &out);
        if (dispatched != 0) {
            return out;
        }
    }
    // String operands and a primitive limit have no observable coercions to order.
    f64 limit_number = (f64) UINT32_MAX;
    MalStringSegment subject_units, separator_units;
    if (mal_value_is_string(this_value) && mal_value_is_string(separator_value) &&
        (arg_count < 2 || mal_value_is_undefined(args[1]) ||
            mal_ops_try_primitive_to_number(args[1], &limit_number))) {
        u32 limit = mal_ops_number_to_uint32(limit_number);
        if (limit == 0) {
            return mal_value_from_array_object(mal_array_object_new_with_length(
                &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), 0));
        }
        MalString *subject = mal_value_to_string(this_value);
        MalString *separator = mal_value_to_string(separator_value);
        if (mal_string_length(separator) != 0 &&
            mal_string_try_get_segment(subject, 0, mal_string_length(subject), &subject_units) &&
            mal_string_try_get_segment(separator, 0, mal_string_length(separator), &separator_units)) {
            return mal_builtin_string_split_flat(vm, subject, &subject_units, &separator_units, limit);
        }
    }
    MalString *string = mal_builtin_string_this_to_string(vm, this_value);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    MalValue roots[3] = {
        mal_value_from_string(string),
        mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, 3);

    // lim = ToUint32(limit) (spec step 6, after ToString(this) at step 3). Skip
    // it if ToString(this) already threw so that first completion is preserved
    // (native builtins compute through a pending throw and it is detected at the
    // call boundary). An absent/undefined limit is 2^32-1.
    u32 lim = UINT32_MAX;
    if (arg_count >= 2 && !mal_value_is_undefined(args[1])) {
        f64 lim_number;
        if (mal_vm_to_number(vm, args[1], &lim_number)) {
            lim = mal_ops_number_to_uint32(lim_number);
        }
    }

    // R = ToString(separator) (spec step 7) runs BEFORE the lim = 0 check
    // (step 8), so an observable/throwing separator.toString is exercised even
    // when the limit is 0. (coerce is a no-op when a throw is already pending.)
    bool separator_undefined = arg_count == 0 || mal_value_is_undefined(args[0]);
    MalString *separator = separator_undefined ? nullptr : mal_builtin_string_coerce(vm, args[0]);
    if (!separator_undefined && vm->completion.kind != MAL_COMPLETION_THROW) {
        roots[1] = mal_value_from_string(separator);
    }

    // Any coercion above (this / limit / separator) may have thrown. Result creation
    // follows all observable coercions in this fallback.
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_gc_unroot(&root_span);
        return mal_value_new_undefined();
    }

    MalArrayObject *result = mal_intrinsic_new_array(vm, 0);
    roots[2] = mal_value_from_array_object(result);
    u32 result_length = 0;

    // Spec step 8: a zero limit yields the empty array.
    if (lim == 0) {
        MalValue empty_result = roots[2];
        mal_gc_unroot(&root_span);
        return empty_result;
    }

    string = mal_value_to_string(roots[0]);
    if (!separator_undefined) {
        separator = mal_value_to_string(roots[1]);
    }
    mal_gc_native_rooted_begin(vm);

    // Spec step 9: an undefined separator yields the whole string.
    if (separator_undefined) {
        (void) mal_array_object_fresh_dense_reserve_exact(result, 1);
        mal_builtin_string_split_append(result, mal_value_from_string(string));
        goto split_done;
    }

    usize length = mal_string_length(string);
    usize separator_length = mal_string_length(separator);

    if (separator_length == 0) {
        u32 exact_count = length < (usize) lim ? (u32) length : lim;
        (void) mal_array_object_fresh_dense_reserve_exact(result, exact_count);
        MalStringIterator iterator;
        mal_string_iterator_init(&iterator, string, 0, exact_count);
        MalStringSegment units;
        while (mal_string_iterator_next(&iterator, &units)) {
            for (usize i = 0; i < units.length; i++) {
                MalValue unit = mal_value_from_string(mal_intrinsic_code_unit(
                    vm, mal_string_segment_code_unit_at(&units, i)));
                mal_builtin_string_split_append(result, unit);
            }
        }
        mal_string_iterator_dispose(&iterator);
        goto split_done;
    }

    // 64 offsets use 512 bytes on 64-bit targets and cover common structured-text
    // splits while keeping worst-case native stack use fixed. A larger split keeps
    // the staged offsets and resumes at the first unplanned match.
    usize match_offsets[MAL_STRING_SPLIT_MATCH_PLAN_CAPACITY];
    u32 match_count;
    usize overflow_match_position;
    bool plan_complete = mal_builtin_string_split_plan_matches(
        string, separator, lim, match_offsets, &match_count, &overflow_match_position);
    if (plan_complete) {
        u32 exact_count = match_count == lim ? lim : match_count + 1;
        (void) mal_array_object_fresh_dense_reserve_exact(result, exact_count);
    } else {
        // This is an exact lower bound: the staged segments plus the first match
        // that did not fit. Remaining elements continue through geometric growth.
        (void) mal_array_object_fresh_dense_reserve_exact(result, match_count + 1);
    }

    // A flat Latin-1 subject keeps its payload for the whole split: no piece widens it.
    bool flat_latin1 = string->storage < MAL_STRING_STORAGE_DEPENDENT && string->latin1;
    MalStringSegment flat = flat_latin1 ? mal_string_flat_segment(string) : (MalStringSegment) {0};
    usize segment_start = 0;
    for (u32 i = 0; i < match_count; i++) {
        usize match_position = match_offsets[i];
        MalValue segment = mal_builtin_string_split_piece(
            vm, string, flat_latin1 ? &flat : nullptr, segment_start, match_position - segment_start);
        mal_builtin_string_split_append(result, segment);
        result_length++;
        if (result_length == lim) goto split_done;
        segment_start = match_position + separator_length;
    }

    if (plan_complete) {
        MalValue segment = mal_builtin_string_split_piece(
            vm, string, flat_latin1 ? &flat : nullptr, segment_start, length - segment_start);
        mal_builtin_string_split_append(result, segment);
        goto split_done;
    }

    usize position = overflow_match_position;
    if (flat_latin1) {
        while (true) {
            mal_builtin_string_split_append(result, mal_builtin_string_split_piece(
                vm, string, &flat, segment_start, position - segment_start));
            result_length++;
            if (result_length == lim) goto split_done;
            segment_start = position + separator_length;
            i64 match_position = mal_builtin_string_find(string, separator, segment_start, length);
            if (match_position < 0) break;
            position = (usize) match_position;
        }
        mal_builtin_string_split_append(result, mal_builtin_string_split_piece(
            vm, string, &flat, segment_start, length - segment_start));
        goto split_done;
    }
    MalBuiltinStringSearch cursor;
    mal_builtin_string_search_cursor_init(
        &cursor, string, separator, position + separator_length, false, 0, SIZE_MAX);
    while (true) {
        MalValue segment =
            mal_builtin_string_slice(vm, string, segment_start, position - segment_start);
        mal_builtin_string_split_append(result, segment);
        result_length++;
        if (result_length == lim) {
            mal_builtin_string_search_cursor_dispose(&cursor);
            goto split_done;
        }
        position += separator_length;
        segment_start = position;
        if (position + separator_length > length) break;
        i64 match_position = mal_builtin_string_search_cursor_next(&cursor);
        if (match_position < 0) break;
        position = (usize) match_position;
    }
    mal_builtin_string_search_cursor_dispose(&cursor);

    MalValue segment =
        mal_builtin_string_slice(vm, string, segment_start, length - segment_start);
    mal_builtin_string_split_append(result, segment);

split_done:
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&root_span);
    return roots[2];
}

MalValue mal_builtin_string_split_direct(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 arg_count
) {
    return mal_builtin_string_prototype_split(
        vm, receiver, args, arg_count, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED);
}

static bool mal_builtin_string_split_projection_impl(
    MalVm *vm,
    MalValue callee,
    MalValue receiver,
    MalValue separator_value,
    const u32 *indices,
    usize *starts,
    usize *ends,
    u32 output_count,
    u32 *length_out,
    bool identity_locked
) {
    // Primitive separators bypass the Symbol.split protocol in the builtin.
    if (output_count > MAL_STRING_SPLIT_PROJECTION_MAX_OUTPUTS ||
        !mal_value_is_string(receiver) || !mal_value_is_string(separator_value) ||
        (!identity_locked &&
         (!mal_value_is_native_function_object(callee) ||
          mal_native_function_object_callback(mal_value_to_native_function_object(callee)) !=
              mal_builtin_string_prototype_split))) {
        return false;
    }
    for (u32 i = 1; i < output_count; i++) {
        if (indices[i - 1] >= indices[i]) return false;
    }

    MalString *string = mal_value_to_string(receiver);
    MalString *separator = mal_value_to_string(separator_value);
    usize separator_length = mal_string_length(separator);
    if (separator_length == 0) return false;

    MalValue roots[2];
    roots[0] = receiver;
    roots[1] = separator_value;
    for (u32 i = 0; i < output_count; i++) { starts[i] = SIZE_MAX; ends[i] = SIZE_MAX; }
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, 2);
    mal_gc_native_rooted_begin(vm);

    usize match_offsets[MAL_STRING_SPLIT_MATCH_PLAN_CAPACITY];
    u32 match_count;
    usize overflow_match_position;
    bool plan_complete = mal_builtin_string_split_plan_matches(
        string, separator, UINT32_MAX, match_offsets, &match_count,
        &overflow_match_position);

    usize length = mal_string_length(string);
    usize segment_start = 0;
    u32 total_match_count = 0;
    u32 next_output = 0;
    for (u32 i = 0; i < match_count; i++) {
        usize match_position = match_offsets[i];
        if (next_output < output_count && indices[next_output] == total_match_count) {
            starts[next_output] = segment_start;
            ends[next_output] = match_position;
            next_output++;
        }
        total_match_count++;
        segment_start = match_position + separator_length;
    }

    if (!plan_complete && string->storage < MAL_STRING_STORAGE_DEPENDENT) {
        // A leaf finds each later match with a word scan; ropes keep one cursor.
        usize match_position = overflow_match_position;
        while (true) {
            if (next_output < output_count && indices[next_output] == total_match_count) {
                starts[next_output] = segment_start;
                ends[next_output] = match_position;
                next_output++;
            }
            total_match_count++;
            segment_start = match_position + separator_length;
            i64 next_match = mal_builtin_string_find(string, separator, segment_start, length);
            if (next_match < 0) break;
            match_position = (usize) next_match;
        }
    } else if (!plan_complete) {
        usize match_position = overflow_match_position;
        MalBuiltinStringSearch cursor;
        mal_builtin_string_search_cursor_init(
            &cursor, string, separator, match_position + separator_length, false, 0, SIZE_MAX);
        while (true) {
            if (next_output < output_count && indices[next_output] == total_match_count) {
                starts[next_output] = segment_start;
                ends[next_output] = match_position;
                next_output++;
            }
            total_match_count++;
            segment_start = match_position + separator_length;
            if (segment_start + separator_length > length) break;
            i64 next_match = mal_builtin_string_search_cursor_next(&cursor);
            if (next_match < 0) break;
            match_position = (usize) next_match;
        }
        mal_builtin_string_search_cursor_dispose(&cursor);
    }

    if (next_output < output_count && indices[next_output] == total_match_count) {
        starts[next_output] = segment_start;
        ends[next_output] = length;
    }
    *length_out = total_match_count + 1;

    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&root_span);
    return true;
}

bool mal_builtin_string_split_projection(
    MalVm *vm,
    MalValue callee,
    MalValue receiver,
    MalValue separator_value,
    const u32 *indices,
    usize *starts,
    usize *ends,
    u32 output_count,
    u32 *length_out
) {
    return mal_builtin_string_split_projection_impl(
        vm, callee, receiver, separator_value, indices, starts, ends, output_count, length_out, false);
}

bool mal_builtin_string_split_projection_locked(
    MalVm *vm,
    MalValue receiver,
    MalValue separator_value,
    const u32 *indices,
    usize *starts,
    usize *ends,
    u32 output_count,
    u32 *length_out
) {
    return mal_builtin_string_split_projection_impl(
        vm, MAL_VALUE_UNDEFINED, receiver, separator_value, indices, starts, ends, output_count,
        length_out, true);
}

typedef MalTextBuffer StrBuf;

static bool strbuf_range(
    MalVm *vm, StrBuf *buffer, const MalString *string, usize offset, usize length
) {
    MalTextBufferStatus status = mal_text_buffer_append_range(buffer, string, offset, length);
    if (status == MAL_TEXT_BUFFER_OK) return true;
    if (status == MAL_TEXT_BUFFER_LENGTH_OVERFLOW) return mal_builtin_string_throw_length(vm);
    mal_vm_throw_allocation_error(vm);
    return false;
}

// String searches have no captures, so only $$, $&, $` and $' substitute.
static bool mal_builtin_string_append_substitution(
    MalVm *vm, StrBuf *out, MalString *replacement, MalString *matched, MalString *string,
    usize source_start, usize source_length, usize match_start, usize match_end
) {
    usize length = mal_string_length(replacement);
    MalBuiltinStringCopyCursor scan, copy;
    mal_builtin_string_copy_cursor_init(&scan, replacement, 0, length);
    mal_builtin_string_copy_cursor_init(&copy, replacement, 0, length);
    while (scan.position < length && out->status == MAL_TEXT_BUFFER_OK) {
        usize index = scan.position;
        c16 unit = mal_builtin_string_copy_cursor_read(&scan);
        if (unit != '$' || scan.position == length) continue;
        c16 next = mal_builtin_string_copy_cursor_read(&scan);
        if (next != '$' && next != '&' && next != '`' && next != '\'') continue;

        mal_builtin_string_copy_cursor_advance(&copy, index, out);
        mal_builtin_string_copy_cursor_advance(&copy, scan.position, nullptr);
        if (next == '$') {
            mal_text_buffer_push(out, '$');
        } else if (next == '&') {
            mal_text_buffer_append_string(out, matched);
        } else if (next == '`') {
            mal_text_buffer_append_range(out, string, source_start, match_start);
        } else {
            mal_text_buffer_append_range(out, string, source_start + match_end, source_length - match_end);
        }
    }
    if (out->status == MAL_TEXT_BUFFER_OK) {
        mal_builtin_string_copy_cursor_advance(&copy, length, out);
    }
    mal_string_iterator_dispose(&scan.iterator);
    mal_string_iterator_dispose(&copy.iterator);
    if (out->status == MAL_TEXT_BUFFER_OK) return true;
    if (out->status == MAL_TEXT_BUFFER_LENGTH_OVERFLOW) return mal_builtin_string_throw_length(vm);
    mal_vm_throw_allocation_error(vm);
    return false;
}

static bool mal_builtin_string_replacement_is_literal(const MalString *replacement) {
    MalStringIterator iterator;
    mal_string_iterator_init(&iterator, replacement, 0, mal_string_length(replacement));
    MalStringSegment segment;
    bool literal = true;
    while (mal_string_iterator_next(&iterator, &segment)) {
        if (mal_builtin_string_segment_find_unit(&segment, 0, '$') != segment.length) {
            literal = false;
            break;
        }
    }
    mal_string_iterator_dispose(&iterator);
    return literal;
}

// Coercions have completed; this path sizes literal replacement output before copying.
static MalValue mal_builtin_string_replace_literal(
    MalVm *vm,
    MalString *string, usize source_start, usize length,
    MalString *search,
    MalString *replacement,
    usize first_match,
    bool all
) {
    usize search_length = mal_string_length(search);
    usize replacement_length = mal_string_length(replacement);
    if (mal_string_equals(search, replacement)) {
        return mal_builtin_string_slice(vm, string, source_start, length);
    }

    usize match_count = 1;
    if (all) {
        if (search_length == 0) {
            match_count = length + 1;
        } else {
            MalBuiltinStringSearch cursor;
            mal_builtin_string_search_cursor_init(
                &cursor, string, search, source_start + first_match + search_length, false, 0, source_start + length);
            for (;;) {
                i64 match = mal_builtin_string_search_cursor_next(&cursor);
                if (match < 0) break;
                match_count++;
            }
            mal_builtin_string_search_cursor_dispose(&cursor);
        }
    }

    usize removed, added, result_length;
    if (!mal_checked_size_multiply(match_count, search_length, length, &removed) ||
        !mal_checked_size_multiply(match_count, replacement_length, MAL_STRING_MAX_CODE_UNITS, &added) ||
        !mal_checked_size_add(length - removed, added, MAL_STRING_MAX_CODE_UNITS, &result_length)) {
        mal_builtin_string_throw_length(vm);
        return mal_value_new_undefined();
    }
    if (result_length == 0) return mal_builtin_string_empty(vm);
    MalTextBuffer output = {.heap = &vm->heap};
    mal_text_buffer_hint_capacity(&output, result_length);
    usize source_position = 0;
    usize match_position = first_match;
    MalBuiltinStringCopyCursor source_cursor;
    mal_builtin_string_copy_cursor_init(&source_cursor, string, source_start, length);
    MalBuiltinStringSearch cursor;
    if (search_length != 0 && match_count > 1) {
        mal_builtin_string_search_cursor_init(
            &cursor, string, search, source_start + first_match + search_length, false, 0, source_start + length);
    }
    for (usize match_index = 0; match_index < match_count && output.status == MAL_TEXT_BUFFER_OK; match_index++) {
        mal_builtin_string_copy_cursor_advance(&source_cursor, match_position, &output);
        mal_text_buffer_append_string(&output, replacement);
        source_position = match_position + search_length;
        mal_builtin_string_copy_cursor_advance(&source_cursor, source_position, nullptr);
        if (search_length == 0 && match_position < length) {
            source_position++;
            mal_builtin_string_copy_cursor_advance(&source_cursor, source_position, &output);
        }
        if (match_index + 1 < match_count) {
            if (search_length == 0) match_position++;
            else {
                i64 next = mal_builtin_string_search_cursor_next(&cursor);
                if (next < 0) abort();
                match_position = (usize) next - source_start;
            }
        }
    }
    if (search_length != 0 && match_count > 1) {
        mal_builtin_string_search_cursor_dispose(&cursor);
    }
    if (source_position < length) {
        mal_builtin_string_copy_cursor_advance(&source_cursor, length, &output);
    }
    mal_string_iterator_dispose(&source_cursor.iterator);
    return mal_builtin_string_finish_text(vm, &output);
}

// Copies `count` units of a segment to output position `at` in either encoding; a narrowing
// copy requires the units to fit Latin-1.
static inline void mal_builtin_string_segment_copy_out(
    const MalStringSegment *source, usize offset, usize count, void *output, usize at, bool latin1
) {
    if (latin1 && source->latin1) {
        mal_text_buffer_copy_bytes((u8 *) output + at, source->latin1_units + offset, count);
    } else if (!latin1 && !source->latin1) {
        mal_text_buffer_copy_bytes((c16 *) output + at, source->utf16_units + offset, count * sizeof(c16));
    } else if (latin1) {
        for (usize i = 0; i < count; i++) ((u8 *) output)[at + i] = (u8) source->utf16_units[offset + i];
    } else {
        for (usize i = 0; i < count; i++) ((c16 *) output)[at + i] = source->latin1_units[offset + i];
    }
}

static c16 mal_builtin_string_segment_aggregate(const MalStringSegment *segment, usize offset, usize count) {
    if (segment->latin1) return 0;
    c16 aggregate = 0;
    for (usize i = 0; i < count; i++) aggregate |= segment->utf16_units[offset + i];
    return aggregate;
}

#define MAL_STRING_REPLACE_INLINE_MATCHES 64u

// A literal replacement of a search string within one leaf: a single search pass records
// the matches, then the result is allocated once at its exact length in the narrowest
// encoding, so a removed match can leave a Latin-1 result.
static MalValue mal_builtin_string_replace_flat(
    MalVm *vm, MalString *string, usize source_start, const MalStringSegment *subject,
    const MalStringSegment *search, const MalStringSegment *replacement, bool all
) {
    usize length = subject->length;
    usize search_length = search->length;
    usize replacement_length = replacement->length;
    if (search_length == replacement_length &&
        mal_builtin_string_segments_equal(search, 0, replacement, 0, search_length)) {
        return mal_builtin_string_slice(vm, string, source_start, length);
    }
    u32 inline_matches[MAL_STRING_REPLACE_INLINE_MATCHES];
    u32 *matches = inline_matches;
    usize match_count = 0;
    MalValue result;
    if (search_length == 0) {
        // Every code unit boundary matches; positions are implicit.
        match_count = all ? length + 1 : 1;
    } else {
        usize capacity = countof(inline_matches);
        for (usize from = 0;;) {
            usize match = mal_builtin_string_segment_find(subject, from, search);
            if (match == length) break;
            if (match_count == capacity) {
                capacity *= 2;
                u32 *grown = matches == inline_matches ? malloc(capacity * sizeof(u32))
                    : realloc(matches, capacity * sizeof(u32));
                if (grown == nullptr) {
                    mal_vm_throw_allocation_error(vm);
                    result = mal_value_new_undefined();
                    goto done;
                }
                if (matches == inline_matches) memcpy(grown, inline_matches, sizeof(inline_matches));
                matches = grown;
            }
            matches[match_count++] = (u32) match;
            if (!all) break;
            from = match + search_length;
        }
        if (match_count == 0) return mal_builtin_string_slice(vm, string, source_start, length);
    }
    usize added, result_length;
    if (!mal_checked_size_multiply(match_count, replacement_length, MAL_STRING_MAX_CODE_UNITS, &added) ||
        !mal_checked_size_add(length - match_count * search_length, added, MAL_STRING_MAX_CODE_UNITS, &result_length)) {
        mal_builtin_string_throw_length(vm);
        result = mal_value_new_undefined();
        goto done;
    }
    if (result_length == 0) {
        result = mal_builtin_string_empty(vm);
        goto done;
    }
    c16 aggregate = mal_builtin_string_segment_aggregate(replacement, 0, replacement_length);
    if (!subject->latin1 && aggregate <= 0xff && search_length == 0) {
        aggregate |= mal_builtin_string_segment_aggregate(subject, 0, length);
    } else if (!subject->latin1 && aggregate <= 0xff) {
        for (usize i = 0, kept = 0; i <= match_count && aggregate <= 0xff; i++) {
            usize end = i < match_count ? matches[i] : length;
            aggregate |= mal_builtin_string_segment_aggregate(subject, kept, end - kept);
            kept = end + search_length;
        }
    }
    bool latin1 = aggregate <= 0xff;
    c16 stack[MAL_STRING_CELL_CODE_UNITS];
    MalString *cell = nullptr;
    void *output;
    if (latin1 && result_length <= MAL_STRING_CELL_LATIN1_CODE_UNITS) {
        cell = mal_string_new_latin1_cell(&vm->heap, result_length);
        output = mal_string_inline_latin1(cell);
    } else if (!latin1 && result_length <= countof(stack)) {
        output = stack;
    } else {
        output = mal_heap_try_alloc_raw_profiled(&vm->heap,
            result_length * (latin1 ? sizeof(u8) : sizeof(c16)), MAL_PROFILE_ALLOCATION_FAMILY_STRING);
        if (output == nullptr) {
            result = mal_builtin_string_allocation_failure(vm);
            goto done;
        }
    }
    usize position = 0;
    if (search_length == 0 && !all) {
        mal_builtin_string_segment_copy_out(replacement, 0, replacement_length, output, 0, latin1);
        mal_builtin_string_segment_copy_out(subject, 0, length, output, replacement_length, latin1);
        position = replacement_length + length;
    } else if (search_length == 0) {
        for (usize i = 0; i < match_count; i++) {
            mal_builtin_string_segment_copy_out(replacement, 0, replacement_length, output, position, latin1);
            position += replacement_length;
            if (i < length) mal_builtin_string_segment_copy_out(subject, i, 1, output, position++, latin1);
        }
    } else {
        usize kept = 0;
        for (usize i = 0; i < match_count; i++) {
            mal_builtin_string_segment_copy_out(subject, kept, matches[i] - kept, output, position, latin1);
            position += matches[i] - kept;
            mal_builtin_string_segment_copy_out(replacement, 0, replacement_length, output, position, latin1);
            position += replacement_length;
            kept = matches[i] + search_length;
        }
        mal_builtin_string_segment_copy_out(subject, kept, length - kept, output, position, latin1);
        position += length - kept;
    }
    if (position != result_length) abort();
    if (cell != nullptr) result = mal_value_from_string(cell);
    else if (latin1) result = mal_value_from_string(mal_string_new_latin1_owned(&vm->heap, output, result_length));
    else if (output == stack) result = mal_value_from_string(mal_string_new_copy(&vm->heap, stack, result_length));
    else result = mal_value_from_string(mal_string_new_utf16_owned(&vm->heap, output, result_length));
done:
    if (matches != inline_matches) free(matches);
    return result;
}

// Takes the flat literal path when every operand lies in one leaf and the replacement
// has no `$` pattern. Allocation cannot collect, so the operands need no extra roots.
static bool mal_builtin_string_try_replace_flat(
    MalVm *vm, MalString *string, usize source_start, usize length,
    MalString *search, MalString *replacement, bool all, MalValue *out
) {
    MalStringSegment subject_units, search_units, replacement_units;
    if (!mal_string_try_get_segment(string, source_start, length, &subject_units) ||
        !mal_string_try_get_segment(search, 0, mal_string_length(search), &search_units) ||
        !mal_string_try_get_segment(replacement, 0, mal_string_length(replacement), &replacement_units) ||
        mal_builtin_string_segment_find_unit(&replacement_units, 0, '$') != replacement_units.length) {
        return false;
    }
    *out = mal_builtin_string_replace_flat(
        vm, string, source_start, &subject_units, &search_units, &replacement_units, all);
    return true;
}

static MalValue mal_builtin_string_replace_range_known(
    MalVm *vm, MalString *string, usize source_start, usize length,
    MalString *search, MalValue replace_value, bool all
) {
    MalValue roots[4] = {
        mal_value_from_string(string),
        mal_value_from_string(search),
        replace_value,
        mal_value_new_undefined(),
    };
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, 4);
    StrBuf out = {0};
    MalValue result = mal_value_new_undefined();
    MalBuiltinStringSearch match_cursor;
    bool match_cursor_active = false;
    u32 inline_matches[MAL_STRING_SPLIT_MATCH_PLAN_CAPACITY];
    u32 *matches = inline_matches;
    usize match_count = 0, match_capacity = countof(inline_matches);
    MalExactScriptCall runtime_callback;
    bool nominated = false;

    bool functional = mal_value_is_callable(roots[2]);
    // Functional replacers observe the actual source String, so only whole-source callers admit them.
    assert(!functional || (source_start == 0 && length == mal_string_length(string)));
    MalString *replacement = nullptr;
    if (!functional) {
        replacement = mal_builtin_string_coerce(vm, roots[2]);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            goto done;
        }
        roots[2] = mal_value_from_string(replacement);
    }

    string = mal_value_to_string(roots[0]);
    search = mal_value_to_string(roots[1]);
    usize search_length = mal_string_length(search);
    if (!functional && mal_builtin_string_try_replace_flat(
            vm, string, source_start, length, search, replacement, all, &result)) {
        goto done;
    }

    i64 first_match = -1;
    if (search_length != 0) {
        first_match = mal_builtin_string_find(string, search, source_start, source_start + length);
        if (first_match < 0) {
            result = mal_builtin_string_slice(vm, string, source_start, length);
            goto done;
        }
        first_match -= (i64) source_start;
    }

    if (!functional && mal_builtin_string_replacement_is_literal(replacement)) {
        result = mal_builtin_string_replace_literal(
            vm, string, source_start, length, search, replacement,
            first_match < 0 ? 0 : (usize) first_match, all);
        goto done;
    }

    if (search_length != 0 && all) {
        usize from = (usize) first_match + search_length;
        MalStringSegment subject_units, search_units;
        bool flat_matches = functional && search_length <= MAL_STRING_SEARCH_INLINE_UNITS &&
            mal_string_try_get_segment(string, source_start, length, &subject_units) &&
            mal_string_try_get_segment(search, 0, search_length, &search_units);
        if (!flat_matches) {
            mal_builtin_string_search_cursor_init(
                &match_cursor, string, search, source_start + from, false, 0, source_start + length);
            match_cursor_active = true;
        }
        if (functional) {
            // Callbacks can materialize or collect ropes. Only offsets may survive JS reentry.
            for (;;) {
                usize match;
                if (flat_matches) {
                    match = mal_builtin_string_segment_find(&subject_units, from, &search_units);
                    if (match == length) break;
                    from = match + search_length;
                } else {
                    i64 offset = mal_builtin_string_search_cursor_next(&match_cursor);
                    if (offset < 0) break;
                    match = (usize) offset - source_start;
                }
                if (match_count == match_capacity) {
                    usize capacity = match_capacity * 2;
                    u32 *grown = matches == inline_matches
                        ? malloc(capacity * sizeof(u32))
                        : realloc(matches, capacity * sizeof(u32));
                    if (grown == nullptr) {
                        mal_vm_throw_allocation_error(vm);
                        goto done;
                    }
                    if (matches == inline_matches) memcpy(grown, matches, match_count * sizeof(u32));
                    matches = grown;
                    match_capacity = capacity;
                }
                matches[match_count++] = (u32) match;
            }
            if (match_cursor_active) mal_builtin_string_search_cursor_dispose(&match_cursor);
            match_cursor_active = false;
        }
    }

    c16 scratch[MAL_STRING_CELL_CODE_UNITS];
    if (functional) {
        out = (MalTextBuffer) {
            .heap = &vm->heap, .data = scratch, .capacity = countof(scratch), .borrowed = true,
        };
    }
    nominated = functional && (vm->exact_script_call == nullptr ||
        vm->exact_script_call->callee != roots[2]) &&
        mal_vm_prepare_builtin_callback(vm, roots[2], &runtime_callback);
    if (nominated) {
        vm->exact_script_call = &runtime_callback;
    }

    usize seg_start = 0;
    usize position = 0;
    usize next_match = 0;
    bool first_match_pending = search_length != 0;
    bool replace_once_done = false;
    while (position <= length && !replace_once_done) {
        if (search_length != 0) {
            if (first_match_pending) {
                position = (usize) first_match;
                first_match_pending = false;
            } else {
                i64 match_position = functional
                    ? (next_match < match_count ? (i64) matches[next_match++] : -1)
                    : mal_builtin_string_search_cursor_next(&match_cursor);
                if (match_position < 0) {
                    break;
                }
                position = (usize) match_position - (functional ? 0 : source_start);
            }
        }

        if (position > seg_start && !strbuf_range(vm, &out, string, source_start + seg_start, position - seg_start)) {
            goto done;
        }
        if (functional) {
            MalValue call_args[3] = {
                roots[1], mal_value_from_i32((i32) position), roots[0]
            };
            MalCompletion completion = mal_vm_call_builtin_callback(
                vm, roots[2], mal_value_new_undefined(), call_args, 3);
            if (completion.kind == MAL_COMPLETION_THROW) {
                goto done;
            }
            roots[3] = completion.value;
            MalString *rep;
            if (!mal_vm_to_string(vm, roots[3], &rep)) {
                goto done;
            }
            roots[3] = mal_value_from_string(rep);
            if (!strbuf_range(vm, &out, rep, 0, mal_string_length(rep))) goto done;
            roots[3] = mal_value_new_undefined();
            string = mal_value_to_string(roots[0]);
            search = mal_value_to_string(roots[1]);
        } else {
            replacement = mal_value_to_string(roots[2]);
            search = mal_value_to_string(roots[1]);
            string = mal_value_to_string(roots[0]);
            if (!mal_builtin_string_append_substitution(
                    vm, &out, replacement, search, string, source_start, length, position, position + search_length)) {
                goto done;
            }
            string = mal_value_to_string(roots[0]);
            search = mal_value_to_string(roots[1]);
        }

        if (search_length == 0) {
            // Empty match: copy the straddled code unit and advance one, or we'd
            // loop forever.
            if (position < length) {
                if (!strbuf_range(vm, &out, string, source_start + position, 1)) {
                    goto done;
                }
            }
            position += 1;
        } else {
            position += search_length;
        }
        seg_start = position;
        if (!all) {
            replace_once_done = true;
        }
    }

    if (seg_start < length) {
        if (!strbuf_range(vm, &out, string, source_start + seg_start, length - seg_start)) {
            goto done;
        }
    }

    result = mal_builtin_string_finish_text(vm, &out);

done:
    if (nominated) vm->exact_script_call = runtime_callback.previous;
    if (match_cursor_active) mal_builtin_string_search_cursor_dispose(&match_cursor);
    if (matches != inline_matches) free(matches);
    mal_text_buffer_dispose(&out);
    mal_gc_unroot(&root_span);
    return result;
}

MalValue mal_builtin_string_replace_known(MalVm *vm, MalString *string, MalString *search, MalValue replace_value, bool all) {
    return mal_builtin_string_replace_range_known(vm, string, 0, mal_string_length(string), search, replace_value, all);
}

static MalValue mal_builtin_string_replace_impl(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, bool all) {
    MalValue flat;
    if (mal_value_is_string(this_value) && arg_count >= 2 && mal_value_is_string(args[0]) &&
        mal_value_is_string(args[1]) && mal_builtin_string_try_replace_flat(
            vm, mal_value_to_string(this_value), 0, mal_string_length(mal_value_to_string(this_value)),
            mal_value_to_string(args[0]), mal_value_to_string(args[1]), all, &flat)) {
        return flat;
    }
    MalString *string = mal_builtin_string_this_to_string(vm, this_value);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    MalValue roots[2] = {mal_value_from_string(string), arg_count > 1 ? args[1] : mal_value_new_undefined()};
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, 2);
    MalString *search = mal_builtin_string_coerce(vm, arg_count > 0 ? args[0] : mal_value_new_undefined());
    MalValue result = vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined()
        : mal_builtin_string_replace_known(vm, mal_value_to_string(roots[0]), search, roots[1], all);
    mal_gc_unroot(&root_span);
    return result;
}

static MalValue mal_builtin_string_prototype_replace(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    if (mal_value_is_nil(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "String.prototype.replace called on null or undefined");
        return mal_value_new_undefined();
    }
    // The spec accesses @@replace only "if searchValue is an Object" — never on a
    // string (or other primitive) searchValue.
    MalValue search = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    if (mal_value_is_object(search)) {
        MalValue extra[1] = {arg_count >= 2 ? args[1] : mal_value_new_undefined()};
        MalValue out;
        int dispatched = mal_builtin_string_regex_dispatch(vm, this_value, search, MAL_INTRINSIC_SYMBOL_REPLACE, extra, 1, &out);
        if (dispatched != 0) {
            return out;
        }
    }
    return mal_builtin_string_replace_impl(vm, this_value, args, arg_count, false);
}

static MalValue mal_builtin_string_prototype_replace_all(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    if (mal_value_is_nil(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "String.prototype.replaceAll called on null or undefined");
        return mal_value_new_undefined();
    }
    // The IsRegExp/global check and @@replace dispatch happen only "if searchValue
    // is an Object" — never on a string (or other primitive) searchValue.
    MalValue search = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    if (mal_value_is_object(search)) {
        // A non-global RegExp searchValue is a TypeError.
        bool is_regexp = mal_builtin_string_is_regexp(vm, search);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            return mal_value_new_undefined();
        }
        if (is_regexp) {
            MalValue flags_value;
            if (!mal_vm_get_property(vm, search, mal_intrinsic_string_key(vm, "flags"), &flags_value)) {
                return mal_value_new_undefined();
            }
            if (mal_value_is_nil(flags_value)) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "RegExp flags is null or undefined");
                return mal_value_new_undefined();
            }
            bool has_global;
            if (!mal_builtin_string_flags_have_global(
                    vm, flags_value, &has_global)) {
                return mal_value_new_undefined();
            }
            if (!has_global) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "replaceAll must be called with a global RegExp");
                return mal_value_new_undefined();
            }
        }
        MalValue extra[1] = {arg_count >= 2 ? args[1] : mal_value_new_undefined()};
        MalValue out;
        int dispatched = mal_builtin_string_regex_dispatch(vm, this_value, search, MAL_INTRINSIC_SYMBOL_REPLACE, extra, 1, &out);
        if (dispatched != 0) {
            return out;
        }
    }
    return mal_builtin_string_replace_impl(vm, this_value, args, arg_count, true);
}

bool mal_builtin_string_span_replace(
    MalVm *vm, MalValue callee, bool locked, MalValue subject, usize start, usize end,
    MalValue search, MalValue replacement, bool all, MalValue *out
) {
    if (!locked && (!mal_value_is_native_function_object(callee) ||
        mal_native_function_object_callback(mal_value_to_native_function_object(callee)) !=
            (all ? mal_builtin_string_prototype_replace_all : mal_builtin_string_prototype_replace))) return false;
#if MAL_REALMS
    if (!locked && mal_vm_callee_realm(vm, callee) != vm->current_realm) return false;
#endif
    if (!mal_value_is_string(subject) || start > end ||
        end > mal_string_length(mal_value_to_string(subject)) ||
        mal_value_is_object(search) || mal_value_is_symbol(search) ||
        mal_value_is_object(replacement) || mal_value_is_symbol(replacement)) return false;
    MalValue roots[3] = {subject, search, replacement};
    MalRootSpan span;
    bool converting = !mal_value_is_string(search);
    if (converting) mal_gc_root(&span, roots, 3);
    *out = MAL_VALUE_UNDEFINED;
    if (converting) {
        MalString *string = mal_builtin_string_coerce(vm, roots[1]);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
        roots[1] = mal_value_from_string(string);
    }
    // The canonical body roots and converts replacement before testing for any match.
    *out = mal_builtin_string_replace_range_known(vm, mal_value_to_string(roots[0]), start, end - start,
        mal_value_to_string(roots[1]), roots[2], all);
done:
    if (converting) mal_gc_unroot(&span);
    return true;
}

static MalValue mal_builtin_string_pad_impl(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, bool pad_start) {
    MalString *string = mal_builtin_string_this_to_string(vm, this_value);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    MalBuiltinRootedString root;
    mal_builtin_string_root_init(&root, string);
    f64 target = arg_count > 0 ? mal_builtin_string_arg_to_number(vm, args[0]) : 0;
    MalValue result = vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined()
        : mal_builtin_string_pad_numeric(vm, mal_builtin_string_root_get(&root), target,
            arg_count > 1 ? args[1] : mal_value_new_undefined(), pad_start);
    mal_builtin_string_root_dispose(&root);
    return result;
}

// A result that fits one string cell is written there directly. The text buffer
// would allocate raw storage, copy it into the string, and free it again, which
// costs more than the padding itself for typical short widths. Ropes and longer
// results keep the buffer path. The caller roots `string` and `pad`; segments are
// read only after the cell allocation, since it may collect.
static bool mal_builtin_string_pad_cell(
    MalVm *vm, MalString *string, usize start, usize length, MalString *pad,
    usize target, bool pad_start, MalValue *out
) {
    usize fill_length = target - length;
    usize pad_length = mal_string_length(pad);
    usize pad_used = pad_length < fill_length ? pad_length : fill_length;
    MalStringSegment text;
    MalStringSegment filler;
    if (target > MAL_STRING_CELL_LATIN1_CODE_UNITS ||
        !mal_string_try_get_segment(string, start, length, &text) ||
        !mal_string_try_get_segment(pad, 0, pad_used, &filler)) {
        return false;
    }
    // Flat strings stay compact: the result is UTF-16 only when a unit it
    // actually copies lies above Latin-1.
    bool wide = (!text.latin1 && !mal_utf16_units_fit_latin1(text.utf16_units, length)) ||
        (!filler.latin1 && !mal_utf16_units_fit_latin1(filler.utf16_units, pad_used));
    if (wide && target > MAL_STRING_CELL_CODE_UNITS) return false;
    MalString *result = wide ? mal_string_new_utf16_cell(&vm->heap, target)
        : mal_string_new_latin1_cell(&vm->heap, target);
    if (!mal_string_try_get_segment(string, start, length, &text) ||
        !mal_string_try_get_segment(pad, 0, pad_used, &filler)) {
        abort();
    }
    usize text_at = pad_start ? fill_length : 0;
    usize fill_at = pad_start ? 0 : length;
    if (wide) {
        c16 *write = mal_string_inline_utf16(result);
        for (usize i = 0; i < length; i++) {
            write[text_at + i] = mal_string_segment_code_unit_at(&text, i);
        }
        for (usize i = 0; i < fill_length; i++) {
            write[fill_at + i] = mal_string_segment_code_unit_at(&filler, i % pad_used);
        }
    } else {
        u8 *write = mal_string_inline_latin1(result);
        for (usize i = 0; i < length; i++) {
            write[text_at + i] = (u8) mal_string_segment_code_unit_at(&text, i);
        }
        for (usize i = 0; i < fill_length; i++) {
            write[fill_at + i] = (u8) mal_string_segment_code_unit_at(&filler, i % pad_used);
        }
    }
    *out = mal_value_from_string(result);
    return true;
}

MalValue mal_builtin_string_pad_range_to_length(
    MalVm *vm, MalString *string, usize start, usize length,
    f64 target_length, MalValue filler, bool pad_start
) {
    MalValue roots[2] = {mal_value_from_string(string), filler};
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, 2);
    MalValue result = mal_value_new_undefined();
    if (target_length <= (f64) length) {
        result = mal_builtin_string_slice(vm, mal_value_to_string(roots[0]), start, length);
        goto done;
    }

    MalString *pad = !mal_value_is_undefined(roots[1])
        ? mal_builtin_string_coerce(vm, roots[1])
        : mal_intrinsic_ascii(vm, " ");
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        goto done;
    }
    roots[1] = mal_value_from_string(pad);
    usize pad_length = mal_string_length(pad);
    if (pad_length == 0) {
        result = mal_builtin_string_slice(vm, mal_value_to_string(roots[0]), start, length);
        goto done;
    }

    if (target_length > (f64) MAL_STRING_MAX_CODE_UNITS) {
        mal_builtin_string_throw_length(vm);
        goto done;
    }

    usize target = (usize) target_length;
    if (length == 0 && target == pad_length) {
        result = roots[1];
        goto done;
    }
    usize fill_length = target - length;
    string = mal_value_to_string(roots[0]);
    pad = mal_value_to_string(roots[1]);
    if (mal_builtin_string_pad_cell(vm, string, start, length, pad, target, pad_start, &result)) {
        goto done;
    }
    MalTextBuffer output = {.heap = &vm->heap};
    mal_text_buffer_hint_capacity(&output, target);
    string = mal_value_to_string(roots[0]);
    pad = mal_value_to_string(roots[1]);
    if (!pad_start) mal_text_buffer_append_range(&output, string, start, length);
    usize fill_start = output.length;
    mal_text_buffer_append_range(&output, pad, 0, pad_length < fill_length ? pad_length : fill_length);
    mal_builtin_string_repeat_buffer(&output, fill_start, fill_start + fill_length);
    if (pad_start) mal_text_buffer_append_range(&output, string, start, length);
    result = mal_builtin_string_finish_text(vm, &output);

done:
    mal_gc_unroot(&root_span);
    return result;
}

static MalValue mal_builtin_string_prototype_pad_start(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    return mal_builtin_string_pad_impl(vm, this_value, args, arg_count, true);
}

static MalValue mal_builtin_string_prototype_pad_end(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    return mal_builtin_string_pad_impl(vm, this_value, args, arg_count, false);
}

bool mal_builtin_string_span_pad(
    MalVm *vm, MalValue callee, bool locked, MalValue subject, usize start, usize end,
    MalValue target_value, MalValue filler, bool pad_start, MalValue *out
) {
    MalNativeFunctionCallback expected = pad_start
        ? mal_builtin_string_prototype_pad_start : mal_builtin_string_prototype_pad_end;
    if (!locked && (!mal_value_is_native_function_object(callee) ||
        mal_native_function_object_callback(mal_value_to_native_function_object(callee)) != expected)) return false;
#if MAL_REALMS
    if (!locked && mal_vm_callee_realm(vm, callee) != vm->current_realm) return false;
#endif
    f64 target;
    if (!mal_value_is_string(subject) || start > end ||
        end > mal_string_length(mal_value_to_string(subject)) ||
        !mal_ops_try_primitive_to_number(target_value, &target)) return false;
    MalString *string = mal_value_to_string(subject);
    *out = start == 0 && end == mal_string_length(string)
        ? mal_builtin_string_pad_numeric(vm, string, target, filler, pad_start)
        : mal_builtin_string_pad_range_to_length(vm, string, start, end - start,
            mal_ops_number_to_length(target), filler, pad_start);
    return true;
}

static MalValue mal_builtin_string_prototype_iterator(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;

    if (mal_value_is_nil(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot iterate null or undefined");
        return mal_value_new_undefined();
    }

    MalString *string = mal_builtin_string_this_to_string(vm, this_value);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    MalValue string_value = mal_value_from_string(string);
    MalRootSpan root_span;
    mal_gc_root(&root_span, &string_value, 1);
    MalValue iterator = mal_vm_new_builtin_iterator(
        vm, MAL_ITERATOR_STRING_VALUES, string_value);
    mal_gc_unroot(&root_span);
    return iterator;
}

typedef struct MalBuiltinStringSplitPattern {
    usize length;
    u32 prefix[];
} MalBuiltinStringSplitPattern;

static MalBuiltinStringSplitPattern *mal_builtin_string_split_pattern_new(
    MalHeap *heap, MalString *separator
) {
    usize length = mal_string_length(separator);
    MalBuiltinStringSplitPattern *pattern = mal_heap_alloc_raw_profiled(heap,
        sizeof(*pattern) + length * (sizeof(u32) + sizeof(c16)),
        MAL_PROFILE_ALLOCATION_FAMILY_ITERATOR);
    pattern->length = length;
    c16 *needle = (c16 *) (pattern->prefix + length);
    mal_string_copy_range_to(separator, 0, length, needle);
    pattern->prefix[0] = 0;
    for (usize i = 1, matched = 0; i < length; i++) {
        while (matched != 0 && needle[i] != needle[matched]) {
            MAL_PERF_COUNT(string_search_linear_comparisons);
            matched = pattern->prefix[matched - 1];
        }
        MAL_PERF_COUNT(string_search_linear_comparisons);
        if (needle[i] == needle[matched]) matched++;
        pattern->prefix[i] = (u32) matched;
    }
    return pattern;
}

static i64 mal_builtin_string_split_cursor_find(MalStringCursor *cursor) {
    MalBuiltinStringSplitPattern *pattern = cursor->scratch;
    if (pattern == nullptr) return -1;
    c16 *needle = (c16 *) (pattern->prefix + pattern->length);
    usize matched = 0;
    MalStringSegment segment;
    while (mal_string_cursor_segment(cursor, &segment)) {
        usize local = 0;
        while (local < segment.length) {
            if (matched == 0) {
                local = mal_builtin_string_segment_find_unit(&segment, local, needle[0]);
                if (local == segment.length) break;
                local++;
                matched = 1;
            } else {
                c16 unit = mal_string_segment_code_unit_at(&segment, local++);
                while (matched != 0 && unit != needle[matched]) {
                    MAL_PERF_COUNT(string_search_linear_comparisons);
                    matched = pattern->prefix[matched - 1];
                }
                if (unit == needle[matched]) matched++;
            }
            MAL_PERF_COUNT(string_search_linear_comparisons);
            if (matched == pattern->length) {
                mal_string_cursor_consume(cursor, local);
                return (i64) (cursor->position - pattern->length);
            }
        }
        mal_string_cursor_consume(cursor, local);
    }
    return -1;
}

static bool mal_builtin_string_split_cursor_init_impl(
    MalVm *vm,
    MalValue callee,
    MalValue receiver,
    MalValue separator,
    MalValue *subject_out,
    MalValue *traversal_out,
    MalStringSplitCursor *cursor_out,
    bool identity_locked
) {
    *subject_out = MAL_VALUE_UNDEFINED;
    *traversal_out = MAL_VALUE_UNDEFINED;
    cursor_out->position = 0;
    cursor_out->done = false;
    if (!mal_value_is_string(receiver) || !mal_value_is_string(separator) ||
        (!identity_locked &&
         (!mal_value_is_native_function_object(callee) ||
          mal_native_function_object_callback(
              mal_value_to_native_function_object(callee)) !=
              mal_builtin_string_prototype_split)) ||
        mal_string_length(mal_value_to_string(separator)) == 0) {
        return false;
    }
#if MAL_REALMS
    if (!identity_locked && mal_vm_callee_realm(vm, callee) != vm->current_realm) return false;
#else
    (void) vm;
#endif
    MalString *subject = mal_value_to_string(receiver);
    *subject_out = receiver;
    // Flat/dependent input cannot acquire rope ancestry during reentry. Rebuilding
    // its pattern after a match costs at most the units that match consumed.
    if (subject->storage != MAL_STRING_STORAGE_CONS ||
        mal_string_length(mal_value_to_string(separator)) > subject->length) {
        *traversal_out = separator;
        return true;
    }
    MalStringCursor *cursor = mal_string_cursor_new(&vm->heap, subject);
    cursor->scratch = mal_builtin_string_split_pattern_new(&vm->heap, mal_value_to_string(separator));
    *traversal_out = mal_value_from_heap(&cursor->header);
    return true;
}

bool mal_builtin_string_split_cursor_init(
    MalVm *vm,
    MalValue callee,
    MalValue receiver,
    MalValue separator,
    MalValue *subject_out,
    MalValue *traversal_out,
    MalStringSplitCursor *cursor_out
) {
    return mal_builtin_string_split_cursor_init_impl(
        vm, callee, receiver, separator, subject_out, traversal_out, cursor_out, false);
}

bool mal_builtin_string_split_cursor_init_locked(
    MalVm *vm,
    MalValue receiver,
    MalValue separator,
    MalValue *subject_out,
    MalValue *traversal_out,
    MalStringSplitCursor *cursor_out
) {
    return mal_builtin_string_split_cursor_init_impl(
        vm, MAL_VALUE_UNDEFINED, receiver, separator, subject_out, traversal_out, cursor_out,
        true);
}

bool mal_builtin_string_split_cursor_next(
    MalValue subject_value,
    MalValue traversal_value,
    MalStringSplitCursor *cursor,
    usize *start_out,
    usize *end_out
) {
    if (cursor->done || !mal_value_is_string(subject_value)) return false;
    usize start = cursor->position;
    if (mal_value_is_string(traversal_value)) {
        MalString *subject = mal_value_to_string(subject_value);
        MalString *separator = mal_value_to_string(traversal_value);
        if (separator->length == 0 || start > subject->length) return false;
        i64 match = mal_builtin_string_find(subject, separator, start, mal_string_length(subject));
        *start_out = start;
        if (match < 0) {
            *end_out = subject->length;
            cursor->done = true;
        } else {
            *end_out = (usize) match;
            cursor->position = (usize) match + separator->length;
        }
        return true;
    }
    if (!mal_value_is_heap_type(traversal_value, MAL_HEAP_STRING_CURSOR)) return false;
    MalStringCursor *traversal = (MalStringCursor *) mal_value_to_heap(traversal_value);
    i64 match = mal_builtin_string_split_cursor_find(traversal);
    *start_out = start;
    if (match < 0) {
        *end_out = traversal->length;
        cursor->done = true;
        mal_string_cursor_dispose(traversal);
    } else {
        *end_out = (usize) match;
        cursor->position = traversal->position;
    }
    return true;
}

MalValue mal_builtin_string_span_materialize(
    MalVm *vm, MalValue subject_value, usize start, usize end
) {
    if (!mal_value_is_string(subject_value)) return MAL_VALUE_UNDEFINED;
    MalString *subject = mal_value_to_string(subject_value);
    usize length = mal_string_length(subject);
    if (start > end || end > length) return MAL_VALUE_UNDEFINED;
    return mal_builtin_string_slice(vm, subject, start, end - start);
}

bool mal_builtin_string_trim_identity(MalVm *vm, MalValue callee) {
    if (!mal_value_is_native_function_object(callee) ||
        mal_native_function_object_callback(
            mal_value_to_native_function_object(callee)) !=
            mal_builtin_string_prototype_trim) {
        return false;
    }
#if MAL_REALMS
    return mal_vm_callee_realm(vm, callee) == vm->current_realm;
#else
    (void) vm;
    return true;
#endif
}

static u32 mal_builtin_string_trim_span_length(MalString *subject, usize start, usize end) {
    usize length = end - start;
    if (length == 0) return 0;
    MalStringSegment segment;
    if (mal_string_try_get_segment(subject, start, length, &segment)) {
        usize first = 0;
        while (first < length && mal_ecma_is_string_whitespace(
                mal_string_segment_code_unit_at(&segment, first))) first++;
        while (length > first && mal_ecma_is_string_whitespace(
                mal_string_segment_code_unit_at(&segment, length - 1))) length--;
        return (u32) (length - first);
    }
    mal_builtin_string_trim_bounds(subject, start, end, true, true, &start, &end);
    return (u32) (end - start);
}

bool mal_builtin_string_trim_span_length_locked(
    MalValue subject_value, usize start, usize end, u32 *out
) {
    if (!mal_value_is_string(subject_value)) return false;
    MalString *subject = mal_value_to_string(subject_value);
    if (start > end || end > mal_string_length(subject)) return false;
    *out = mal_builtin_string_trim_span_length(subject, start, end);
    return true;
}

bool mal_builtin_string_trim_span_length_direct(
    MalVm *vm, MalValue callee, MalValue subject_value, usize start, usize end, u32 *out
) {
    return mal_builtin_string_trim_identity(vm, callee) &&
        mal_builtin_string_trim_span_length_locked(subject_value, start, end, out);
}

/*
 * The calls that `mal_string_leaf_*` answers have a string receiver and arguments that need no
 * conversion. They reach no safepoint, so compiled code enters them without roots or a native
 * frame. `MAL_VALUE_EMPTY` stands for any other call, which goes to the method itself.
 */

/** The index at `args[at]` within a string of `length` units, or false when it isn't an int32. */
static inline bool mal_string_leaf_index(
    const MalValue *args, i32 count, i32 at, usize missing, usize length, usize *index
) {
    if (count <= at || mal_value_is_undefined(args[at])) {
        *index = missing;
        return true;
    }
    if (!mal_value_is_int32(args[at])) return false;
    i32 given = mal_value_to_i32(args[at]);
    *index = given < 0 ? 0 : (usize) given < length ? (usize) given : length;
    return true;
}

static inline __attribute__((always_inline)) MalValue mal_string_leaf_search(
    MalValue receiver, const MalValue *args, i32 count, MalStringSearchOp operation
) {
    if (count < 1 || !mal_value_is_string(receiver) || !mal_value_is_string(args[0])) return MAL_VALUE_EMPTY;
    const MalString *string = mal_value_to_string(receiver), *search = mal_value_to_string(args[0]);
    usize length = string->length, search_length = search->length, position;
    if (!mal_string_leaf_index(args, count, 1, operation == MAL_STRING_SEARCH_ENDS_WITH ? length : 0,
            length, &position)) return MAL_VALUE_EMPTY;
    if (operation == MAL_STRING_SEARCH_STARTS_WITH)
        return mal_value_new_boolean(mal_builtin_string_matches_at(string, search, position));
    if (operation == MAL_STRING_SEARCH_ENDS_WITH)
        return mal_value_new_boolean(search_length <= position &&
            mal_builtin_string_matches_at(string, search, position - search_length));
    i64 found = mal_builtin_string_find(string, search, position, length);
    return operation == MAL_STRING_SEARCH_INCLUDES ? mal_value_new_boolean(found >= 0) : mal_value_from_i32((i32) found);
}

static inline __attribute__((always_inline)) MalValue mal_string_leaf_character(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalStringCharacterOp operation
) {
    if (count < 1 || !mal_builtin_string_is_flat_value(receiver) || !mal_value_is_int32(args[0])) return MAL_VALUE_EMPTY;
    MalString *string = mal_value_to_string(receiver);
    i64 index = mal_value_to_i32(args[0]);
    if (operation == MAL_STRING_CHARACTER_AT && index < 0) index += string->length;
    if (index < 0 || index >= string->length) {
        return operation == MAL_STRING_CHARACTER_CHAR_AT ? mal_builtin_string_empty(vm)
            : operation == MAL_STRING_CHARACTER_CHAR_CODE_AT ? mal_value_new_nan() : MAL_VALUE_UNDEFINED;
    }
    if (operation == MAL_STRING_CHARACTER_CODE_POINT_AT)
        return mal_value_from_i32((i32) mal_builtin_string_code_point_in_range(string, (usize) index, string->length));
    c16 unit = mal_string_code_unit_at(string, (usize) index);
    return operation == MAL_STRING_CHARACTER_CHAR_CODE_AT ? mal_value_from_i32(unit)
        : mal_value_from_string(mal_intrinsic_code_unit(vm, unit));
}

/** `offset` to `offset + length` of `string`, without a second look at a short flat range. */
static MalValue mal_string_leaf_slice(MalVm *vm, MalString *string, usize offset, usize length) {
    if (length > 1 && length <= MAL_STRING_INLINE_LATIN1_CODE_UNITS && length != string->length) {
        const u8 *units = mal_string_contiguous_latin1(string);
        if (units != nullptr)
            return mal_value_from_string(mal_string_new_inline_latin1(&vm->heap, units + offset, length));
    }
    return mal_builtin_string_slice(vm, string, offset, length);
}

static inline __attribute__((always_inline)) MalValue mal_string_leaf_range(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalStringRangeOp operation
) {
    if (count < 1 || !mal_value_is_string(receiver) || !mal_value_is_int32(args[0])) return MAL_VALUE_EMPTY;
    MalString *string = mal_value_to_string(receiver);
    i64 length = string->length, start = mal_value_to_i32(args[0]), end = length;
    if (count > 1 && !mal_value_is_undefined(args[1])) {
        if (!mal_value_is_int32(args[1])) return MAL_VALUE_EMPTY;
        end = mal_value_to_i32(args[1]);
    }
    if (operation == MAL_STRING_RANGE_SLICE) {
        if (start < 0) start += length;
        if (end < 0) end += length;
    }
    start = start < 0 ? 0 : start < length ? start : length;
    end = end < 0 ? 0 : end < length ? end : length;
    if (end < start) {
        if (operation == MAL_STRING_RANGE_SLICE) return mal_builtin_string_empty(vm);
        i64 swap = start;
        start = end;
        end = swap;
    }
    return mal_string_leaf_slice(vm, string, (usize) start, (usize) (end - start));
}

static inline __attribute__((always_inline)) MalValue mal_string_leaf_trim(
    MalVm *vm, MalValue receiver, bool trim_start, bool trim_end
) {
    if (!mal_value_is_string(receiver)) return MAL_VALUE_EMPTY;
    MalString *string = mal_value_to_string(receiver);
    const u8 *units = mal_string_contiguous_latin1(string);
    if (units == nullptr) return MAL_VALUE_EMPTY;
    usize start = 0, end = string->length;
    while (trim_start && start < end && mal_ecma_is_string_whitespace(units[start])) start++;
    while (trim_end && start < end && mal_ecma_is_string_whitespace(units[end - 1])) end--;
    return mal_string_leaf_slice(vm, string, start, end - start);
}

/** Repeats or pads with a single Latin-1 unit, which covers indentation and alignment. */
static inline MalValue mal_string_leaf_fill(
    MalVm *vm, MalString *text, usize target, u8 unit, bool pad_start
) {
    usize length = text == nullptr ? 0 : text->length;
    const u8 *units = length == 0 ? nullptr : mal_string_contiguous_latin1(text);
    if (target > MAL_STRING_CELL_LATIN1_CODE_UNITS || (length != 0 && units == nullptr)) return MAL_VALUE_EMPTY;
    MalString *result = mal_string_new_latin1_cell(&vm->heap, target);
    u8 *write = mal_string_inline_latin1(result);
    memset(pad_start ? write : write + length, unit, target - length);
    if (length != 0) memcpy(pad_start ? write + target - length : write, units, length);
    return mal_value_from_string(result);
}

static MalValue mal_string_leaf_repeat(MalVm *vm, MalValue receiver, const MalValue *args, i32 count) {
    if (count < 1 || !mal_value_is_string(receiver) || !mal_value_is_int32(args[0])) return MAL_VALUE_EMPTY;
    MalString *string = mal_value_to_string(receiver);
    i32 times = mal_value_to_i32(args[0]);
    const u8 *units = mal_string_contiguous_latin1(string);
    usize length = string->length;
    if (times < 0 || units == nullptr || length > MAL_STRING_INLINE_LATIN1_CODE_UNITS) return MAL_VALUE_EMPTY;
    if (times == 0) return mal_builtin_string_empty(vm);
    if (times == 1) return receiver;
    if (length == 1) return mal_string_leaf_fill(vm, nullptr, (usize) times, units[0], false);
    if (times * length > MAL_STRING_CELL_LATIN1_CODE_UNITS) return MAL_VALUE_EMPTY;
    MalString *result = mal_string_new_latin1_cell(&vm->heap, times * length);
    for (usize i = 0; i < (usize) times; i++)
        mal_string_copy_inline_latin1(mal_string_inline_latin1(result) + i * length, units, length);
    return mal_value_from_string(result);
}

static MalValue mal_string_leaf_pad(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 count, bool pad_start
) {
    if (count < 1 || !mal_value_is_string(receiver) || !mal_value_is_int32(args[0])) return MAL_VALUE_EMPTY;
    MalString *string = mal_value_to_string(receiver);
    i32 target = mal_value_to_i32(args[0]);
    if (target <= (i64) string->length) return receiver;
    c16 unit = ' ';
    if (count > 1 && !mal_value_is_undefined(args[1])) {
        if (!mal_value_is_string(args[1]) || mal_value_to_string(args[1])->length != 1) return MAL_VALUE_EMPTY;
        unit = mal_string_code_unit_at(mal_value_to_string(args[1]), 0);
    }
    return unit > UINT8_MAX ? MAL_VALUE_EMPTY
        : mal_string_leaf_fill(vm, string, (usize) target, (u8) unit, pad_start);
}

// Each method's leaf, and what a call of an unknown function enters for it.
#define MAL_STRING_LEAVES(X) \
    X(at, mal_string_leaf_character(vm, receiver, args, count, MAL_STRING_CHARACTER_AT)) \
    X(char_at, mal_string_leaf_character(vm, receiver, args, count, MAL_STRING_CHARACTER_CHAR_AT)) \
    X(char_code_at, mal_string_leaf_character(vm, receiver, args, count, MAL_STRING_CHARACTER_CHAR_CODE_AT)) \
    X(code_point_at, mal_string_leaf_character(vm, receiver, args, count, MAL_STRING_CHARACTER_CODE_POINT_AT)) \
    X(ends_with, mal_string_leaf_search(receiver, args, count, MAL_STRING_SEARCH_ENDS_WITH)) \
    X(includes, mal_string_leaf_search(receiver, args, count, MAL_STRING_SEARCH_INCLUDES)) \
    X(index_of, mal_string_leaf_search(receiver, args, count, MAL_STRING_SEARCH_INDEX_OF)) \
    X(pad_end, mal_string_leaf_pad(vm, receiver, args, count, false)) \
    X(pad_start, mal_string_leaf_pad(vm, receiver, args, count, true)) \
    X(repeat, mal_string_leaf_repeat(vm, receiver, args, count)) \
    X(slice, mal_string_leaf_range(vm, receiver, args, count, MAL_STRING_RANGE_SLICE)) \
    X(starts_with, mal_string_leaf_search(receiver, args, count, MAL_STRING_SEARCH_STARTS_WITH)) \
    X(substring, mal_string_leaf_range(vm, receiver, args, count, MAL_STRING_RANGE_SUBSTRING)) \
    X(trim, mal_string_leaf_trim(vm, receiver, true, true)) \
    X(trim_end, mal_string_leaf_trim(vm, receiver, false, true)) \
    X(trim_start, mal_string_leaf_trim(vm, receiver, true, false))
#define MAL_STRING_LEAF(name, answer) \
    static inline MalValue mal_string_answer_##name( \
        MalVm *vm, MalValue receiver, const MalValue *args, i32 count) { \
        (void) vm; \
        return answer; \
    } \
    MalValue mal_builtin_string_prototype_##name##_leaf( \
        MalVm *vm, MalNativeFunctionCallback method, MalValue receiver, const MalValue *args, i32 count) { \
        MalValue result = mal_string_answer_##name(vm, receiver, args, count); \
        if (result != MAL_VALUE_EMPTY) return result; \
        return mal_vm_call_known_native(vm, method, receiver, args, count); \
    } \
    [[maybe_unused]] static MalValue mal_string_direct_##name(MAL_NATIVE_DIRECT_PARAMETERS) { \
        if (count < 0) { \
            MalValue values[2] = {first, second}; \
            MalValue result = mal_string_answer_##name(vm, receiver, values, ~count); \
            if (result != MAL_VALUE_EMPTY) return result; \
        } \
        MAL_NATIVE_DECLINE(); \
    }
MAL_STRING_LEAVES(MAL_STRING_LEAF)
#undef MAL_STRING_LEAF
#undef MAL_STRING_LEAVES

#define MAL_STRING_MEMBERS_1(X) \
    X(string_members_1_fromCharCode, "fromCharCode", 1, mal_builtin_string_from_char_code) \
    X(string_members_1_fromCodePoint, "fromCodePoint", 1, mal_builtin_string_from_code_point) \
    X(string_members_1_raw, "raw", 1, mal_builtin_string_raw)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(string_members_1, MAL_STRING_MEMBERS_1)
#undef MAL_STRING_MEMBERS_1

#define MAL_STRING_MEMBERS_2(X) \
    X(string_members_2_charAt, "charAt", 1, mal_builtin_string_prototype_char_at, mal_string_direct_char_at) \
    X(string_members_2_charCodeAt, "charCodeAt", 1, mal_builtin_string_prototype_char_code_at, mal_string_direct_char_code_at) \
    X(string_members_2_codePointAt, "codePointAt", 1, mal_builtin_string_prototype_code_point_at, mal_string_direct_code_point_at) \
    X(string_members_2_at, "at", 1, mal_builtin_string_prototype_at, mal_string_direct_at) \
    X(string_members_2_indexOf, "indexOf", 1, mal_builtin_string_prototype_index_of, mal_string_direct_index_of) \
    X(string_members_2_lastIndexOf, "lastIndexOf", 1, mal_builtin_string_prototype_last_index_of) \
    X(string_members_2_includes, "includes", 1, mal_builtin_string_prototype_includes, mal_string_direct_includes) \
    X(string_members_2_startsWith, "startsWith", 1, mal_builtin_string_prototype_starts_with, mal_string_direct_starts_with) \
    X(string_members_2_endsWith, "endsWith", 1, mal_builtin_string_prototype_ends_with, mal_string_direct_ends_with) \
    X(string_members_2_slice, "slice", 2, mal_builtin_string_prototype_slice, mal_string_direct_slice) \
    X(string_members_2_substring, "substring", 2, mal_builtin_string_prototype_substring, mal_string_direct_substring) \
    X(string_members_2_substr, "substr", 2, mal_builtin_string_prototype_substr) \
    X(string_members_2_anchor, "anchor", 1, mal_builtin_string_prototype_anchor) \
    X(string_members_2_big, "big", 0, mal_builtin_string_prototype_big) \
    X(string_members_2_blink, "blink", 0, mal_builtin_string_prototype_blink) \
    X(string_members_2_bold, "bold", 0, mal_builtin_string_prototype_bold) \
    X(string_members_2_fixed, "fixed", 0, mal_builtin_string_prototype_fixed) \
    X(string_members_2_fontcolor, "fontcolor", 1, mal_builtin_string_prototype_fontcolor) \
    X(string_members_2_fontsize, "fontsize", 1, mal_builtin_string_prototype_fontsize) \
    X(string_members_2_italics, "italics", 0, mal_builtin_string_prototype_italics) \
    X(string_members_2_link, "link", 1, mal_builtin_string_prototype_link) \
    X(string_members_2_small, "small", 0, mal_builtin_string_prototype_small) \
    X(string_members_2_strike, "strike", 0, mal_builtin_string_prototype_strike) \
    X(string_members_2_sub, "sub", 0, mal_builtin_string_prototype_sub) \
    X(string_members_2_sup, "sup", 0, mal_builtin_string_prototype_sup) \
    X(string_members_2_concat, "concat", 1, mal_builtin_string_prototype_concat) \
    X(string_members_2_localeCompare, "localeCompare", 1, mal_builtin_string_prototype_locale_compare) \
    X(string_members_2_normalize, "normalize", 0, mal_builtin_string_prototype_normalize) \
    X(string_members_2_repeat, "repeat", 1, mal_builtin_string_prototype_repeat, mal_string_direct_repeat) \
    X(string_members_2_trim, "trim", 0, mal_builtin_string_prototype_trim, mal_string_direct_trim)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(string_members_2, MAL_STRING_MEMBERS_2)
#undef MAL_STRING_MEMBERS_2

#define MAL_STRING_MEMBERS_3(X) \
    X(string_members_3_toUpperCase, "toUpperCase", 0, mal_builtin_string_prototype_to_upper_case) \
    X(string_members_3_toLowerCase, "toLowerCase", 0, mal_builtin_string_prototype_to_lower_case)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(string_members_3, MAL_STRING_MEMBERS_3)
#undef MAL_STRING_MEMBERS_3

#define MAL_STRING_MEMBERS_4(X) \
    X(string_members_4_toLocaleUpperCase, "toLocaleUpperCase", 0, mal_builtin_string_prototype_to_locale_upper_case) \
    X(string_members_4_toLocaleLowerCase, "toLocaleLowerCase", 0, mal_builtin_string_prototype_to_locale_lower_case) \
    X(string_members_4_isWellFormed, "isWellFormed", 0, mal_builtin_string_prototype_is_well_formed) \
    X(string_members_4_toWellFormed, "toWellFormed", 0, mal_builtin_string_prototype_to_well_formed) \
    X(string_members_4_match, "match", 1, mal_builtin_string_prototype_match) \
    X(string_members_4_matchAll, "matchAll", 1, mal_builtin_string_prototype_match_all) \
    X(string_members_4_search, "search", 1, mal_builtin_string_prototype_search) \
    X(string_members_4_split, "split", 2, mal_builtin_string_prototype_split) \
    X(string_members_4_replace, "replace", 2, mal_builtin_string_prototype_replace) \
    X(string_members_4_replaceAll, "replaceAll", 2, mal_builtin_string_prototype_replace_all) \
    X(string_members_4_padStart, "padStart", 1, mal_builtin_string_prototype_pad_start, mal_string_direct_pad_start) \
    X(string_members_4_padEnd, "padEnd", 1, mal_builtin_string_prototype_pad_end, mal_string_direct_pad_end) \
    X(string_members_4_toString, "toString", 0, mal_builtin_string_prototype_to_string) \
    X(string_members_4_valueOf, "valueOf", 0, mal_builtin_string_prototype_to_string)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(string_members_4, MAL_STRING_MEMBERS_4)
#undef MAL_STRING_MEMBERS_4

void mal_builtin_string_install(MalVm *vm) {
    // %String.prototype% is itself a String object with [[StringData]] = "", so
    // String.prototype.valueOf()/toString() work on the prototype and its
    // exotic `length` own property reads as 0.
    MalObject *prototype = (MalObject *) mal_primitive_wrapper_object_new(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]),
        MAL_PRIMITIVE_WRAPPER_STRING,
        mal_value_from_string(mal_intrinsic_ascii(vm, ""))
    );
    // A primitive string's index past its length resolves through this prototype.
    prototype->fast_elements_proto = true;
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, "String"),
        1,
        mal_builtin_string_constructor
    );
    mal_native_function_object_set_handles_new_target_prototype(constructor);

    vm->intrinsics[MAL_INTRINSIC_STRING_CONSTRUCTOR] = mal_value_from_native_function_object(constructor);
    vm->intrinsics[MAL_INTRINSIC_STRING_PROTOTYPE] = mal_value_from_object(prototype);

    mal_intrinsic_define_data(vm, (MalObject *) constructor, "prototype", vm->intrinsics[MAL_INTRINSIC_STRING_PROTOTYPE], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, "constructor", vm->intrinsics[MAL_INTRINSIC_STRING_CONSTRUCTOR], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);

    mal_builtin_members_define(vm, (MalObject *) constructor, MAL_BUILTIN_MEMBER_string_members_1);

    mal_builtin_members_define(vm, prototype, MAL_BUILTIN_MEMBER_string_members_2);
    MalValue trim_start = mal_intrinsic_define_method_n(
        vm, prototype, "trimStart", 0, mal_builtin_string_prototype_trim_start);
    MalValue trim_end = mal_intrinsic_define_method_n(
        vm, prototype, "trimEnd", 0, mal_builtin_string_prototype_trim_end);
    mal_intrinsic_define_data(
        vm, prototype, "trimLeft", trim_start,
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_data(
        vm, prototype, "trimRight", trim_end,
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_builtin_members_define(vm, prototype, MAL_BUILTIN_MEMBER_string_members_3);
    // Without ICU the locale-aware case methods behave as the default-locale ones
    // (extra locale arguments are ignored); each gets its own name.
    mal_builtin_members_define(vm, prototype, MAL_BUILTIN_MEMBER_string_members_4);
    mal_intrinsic_define_symbol_method(vm, prototype, MAL_INTRINSIC_SYMBOL_ITERATOR, "[Symbol.iterator]", mal_builtin_string_prototype_iterator);
}

#include "generated/known_native_builtin_string_c.inc"
