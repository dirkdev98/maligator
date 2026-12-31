#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "array_object.h"
#include "builtin_string.h"
#include "builtin_number.h"
#include "function_object.h"
#include "gc.h"
#include "heap_bigint.h"
#include "heap_string.h"
#include "heap_symbol.h"
#include "perf_stats.h"
#include "vm.h"

extern const MalRuntimeImage mal_runtime_image;

#define CHECK(condition) \
    do { \
        if (!(condition)) { \
            printf("%s:%d CHECK FAIL: %s\n", __func__, __LINE__, #condition); \
            return false; \
        } \
    } while (0)

static MalString *rope_from_units(MalVm *vm, const c16 *units, usize length, bool right) {
    MalString *rope = mal_intrinsic_ascii(vm, "");
    for (usize processed = 0; processed < length;) {
        usize count = length - processed;
        if (count > 47) count = 47;
        usize offset = right ? length - processed - count : processed;
        MalString *leaf = (processed / 47) % 2 == 0
            ? mal_string_new_copy(&vm->heap, units + offset, count)
            : mal_string_new_external(&vm->heap, units + offset, count);
        if (processed == 0) rope = leaf;
        else if (!mal_string_new_cons_checked(&vm->heap,
                right ? leaf : rope, right ? rope : leaf, &rope)) abort();
        processed += count;
    }
    return rope;
}

static i32 reference_find(
    const c16 *units, usize length, const c16 *needle, usize needle_length,
    f64 position, bool reverse
) {
    if (reverse) {
        if (needle_length > length) return -1;
        usize max_start = length - needle_length;
        usize start = isnan(position) || position >= (f64) max_start ? max_start
            : position <= 0 ? 0 : (usize) position;
        for (usize i = start + 1; i > 0; i--) {
            if (memcmp(units + i - 1, needle, needle_length * sizeof(c16)) == 0) return (i32) i - 1;
        }
    } else {
        usize start = isnan(position) || position <= 0 ? 0
            : position >= (f64) length ? length : (usize) position;
        for (usize i = start; i <= length && needle_length <= length - i; i++) {
            if (memcmp(units + i, needle, needle_length * sizeof(c16)) == 0) return (i32) i;
        }
    }
    return -1;
}

static bool search_matches_reference(MalVm *vm) {
    c16 units[1024];
    for (usize i = 0; i < countof(units); i++) units[i] = i % 29 == 0 ? 0 : (c16) ('a' + i % 3);
    units[46] = 0xd800;
    units[47] = 0xdc00;
    units[93] = 0xdc00;
    units[94] = 0x100;
    units[1000] = 0xd800;
    MalString *strings[] = {
        mal_string_new_copy(&vm->heap, units, countof(units)),
        mal_string_new_external(&vm->heap, units, countof(units)),
        rope_from_units(vm, units, countof(units), false),
        rope_from_units(vm, units, countof(units), true),
    };
    const usize offsets[] = {0, 1, 7, 8, 15, 16, 30, 44, 46, 47, 92, 93, 500, 960};
    const usize sizes[] = {0, 1, 2, 3, 16, 31, 32, 33, 64};
    const f64 starts[] = {-INFINITY, -3, 0, 1, 45, 47, 500, 991, 1024, 1025, INFINITY, NAN};
    for (usize o = 0; o < countof(offsets); o++) {
        for (usize n = 0; n < countof(sizes); n++) {
            MalString *needles[2] = {
                mal_string_new_copy(&vm->heap, units + offsets[o], sizes[n]),
            };
            usize needle_count = 1;
            if (sizes[n] > MAL_STRING_INLINE_LATIN1_CODE_UNITS) {
                usize left_length = sizes[n] / 2;
                MalString *left = mal_string_new_copy(&vm->heap, units + offsets[o], left_length);
                MalString *right = mal_string_new_copy(
                    &vm->heap, units + offsets[o] + left_length, sizes[n] - left_length);
                CHECK(mal_string_new_cons_checked(&vm->heap, left, right, &needles[1]));
                CHECK(needles[1]->storage == MAL_STRING_STORAGE_CONS);
                needle_count++;
            }
            for (usize variant = 0; variant < needle_count; variant++) {
                for (usize s = 0; s < countof(strings); s++) {
                    for (usize p = 0; p < countof(starts); p++) {
                        for (usize reverse = 0; reverse < 2; reverse++) {
                            i32 expected = reference_find(units, countof(units), units + offsets[o], sizes[n], starts[p], reverse);
                            MalValue actual = mal_builtin_string_search_strings(strings[s], 0, mal_string_length(strings[s]), needles[variant], starts[p],
                                reverse ? MAL_STRING_SEARCH_LAST_INDEX_OF : MAL_STRING_SEARCH_INDEX_OF);
                            CHECK(mal_value_to_i32(actual) == expected);
                        }
                    }
                }
            }
        }
    }
    CHECK(strings[2]->storage == MAL_STRING_STORAGE_CONS);
    CHECK(strings[3]->storage == MAL_STRING_STORAGE_CONS);
    return true;
}

static bool bounded_windows_match_reference(MalVm *vm) {
    c16 units[256];
    for (usize i = 0; i < countof(units); i++) units[i] = (c16) ('a' + i % 7);
    units[46] = 0xd800;
    units[47] = 0xdc00;
    MalString *strings[] = {
        mal_string_new_copy(&vm->heap, units, countof(units)),
        mal_string_new_external(&vm->heap, units, countof(units)),
        rope_from_units(vm, units, countof(units), false),
        rope_from_units(vm, units, countof(units), true),
    };
    const usize bounds[][2] = {{0, 0}, {1, 12}, {40, 47}, {47, 48}, {43, 100}, {10, 159}, {200, 256}};
    const usize needle_lengths[] = {0, 1, 2, 7, 31, 32, 33};
    const f64 positions[] = {-INFINITY, -1, -0.0, 0.9, 1.8, 7, 100, INFINITY, NAN};
    for (usize b = 0; b < countof(bounds); b++) {
        usize start = bounds[b][0], end = bounds[b][1], length = end - start;
        for (usize n = 0; n < countof(needle_lengths); n++) {
            usize needle_length = needle_lengths[n];
            MalString *needle = mal_string_new_copy(&vm->heap, units + 43, needle_length);
            for (usize s = 0; s < countof(strings); s++) {
                for (usize p = 0; p < countof(positions); p++) {
                    i32 expected = reference_find(units + start, length, units + 43, needle_length, positions[p], false);
                    CHECK(mal_value_to_i32(mal_builtin_string_search_strings(strings[s], start, end, needle, positions[p], MAL_STRING_SEARCH_INDEX_OF)) == expected);
                    CHECK(mal_value_to_boolean(mal_builtin_string_search_strings(strings[s], start, end, needle, positions[p], MAL_STRING_SEARCH_INCLUDES)) == (expected >= 0));
                    usize at = isnan(positions[p]) || positions[p] <= 0 ? 0 : positions[p] >= (f64) length ? length : (usize) positions[p];
                    bool starts = needle_length <= length - at && memcmp(units + start + at, units + 43, needle_length * sizeof(c16)) == 0;
                    bool ends = needle_length <= at && memcmp(units + start + at - needle_length, units + 43, needle_length * sizeof(c16)) == 0;
                    CHECK(mal_value_to_boolean(mal_builtin_string_search_strings(strings[s], start, end, needle, positions[p], MAL_STRING_SEARCH_STARTS_WITH)) == starts);
                    CHECK(mal_value_to_boolean(mal_builtin_string_search_strings(strings[s], start, end, needle, positions[p], MAL_STRING_SEARCH_ENDS_WITH)) == ends);
                    i32 reverse = reference_find(units + start, length, units + 43, needle_length, positions[p], true);
                    CHECK(mal_value_to_i32(mal_builtin_string_search_strings(strings[s], start, end, needle, positions[p], MAL_STRING_SEARCH_LAST_INDEX_OF)) == reverse);
                }
            }
        }
    }
    return true;
}

static bool reverse_windows_do_not_scan_prefix(MalVm *vm) {
    c16 units[4096];
    for (usize i = 0; i < countof(units); i++) units[i] = 'a';
    const usize start = countof(units) - 96;
    units[start - 1] = 'b';
    MalString *strings[] = {
        mal_string_new_copy(&vm->heap, units, countof(units)),
        rope_from_units(vm, units, countof(units), false),
        rope_from_units(vm, units, countof(units), true),
    };
    const usize lengths[] = {1, 7, 31, 32, 33, 64};
    for (usize n = 0; n < countof(lengths); n++) {
        c16 needle_units[64];
        for (usize i = 0; i < lengths[n]; i++) needle_units[i] = 'a';
        needle_units[0] = 'z';
        MalString *absent = mal_string_new_copy(&vm->heap, needle_units, lengths[n]);
        needle_units[0] = 'b';
        MalString *needle = mal_string_new_copy(&vm->heap, needle_units, lengths[n]);
        for (usize variant = 0; variant < countof(strings); variant++) {
            mal_perf_stats_reset();
            CHECK(mal_value_to_i32(mal_builtin_string_search_strings(strings[variant], start,
                countof(units), absent, INFINITY, MAL_STRING_SEARCH_LAST_INDEX_OF)) == -1);
#if MAL_PERF_STATS
            CHECK(mal_perf_stats.string_reverse_search_first_unit_rejects <= 96);
            CHECK(mal_perf_stats.string_search_linear_comparisons <= 3 * (96 + lengths[n]));
#endif
            CHECK(mal_value_to_i32(mal_builtin_string_search_strings(strings[variant], start,
                countof(units), needle, INFINITY, MAL_STRING_SEARCH_LAST_INDEX_OF)) == -1);
            CHECK(mal_value_to_i32(mal_builtin_string_search_strings(strings[variant], start - 1,
                countof(units), needle, INFINITY, MAL_STRING_SEARCH_LAST_INDEX_OF)) == 0);
        }
    }
    return true;
}

static bool trim_windows_preserve_sources(MalVm *vm) {
    c16 units[145];
    for (usize i = 0; i < countof(units); i++) units[i] = 'A';
    units[46] = ' '; units[47] = '\t'; units[48] = 0xa0; units[49] = 0xd800; units[50] = ' ';
    MalValue roots[4];
    for (usize i = 0; i < countof(roots); i++) roots[i] = MAL_VALUE_UNDEFINED;
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    roots[0] = mal_value_from_string(mal_string_new_copy(&vm->heap, units, countof(units)));
    roots[1] = mal_value_from_string(rope_from_units(vm, units, countof(units), false));
    roots[2] = mal_value_from_string(rope_from_units(vm, units, countof(units), true));
    const MalStringRangeOp operations[] = {MAL_STRING_RANGE_TRIM, MAL_STRING_RANGE_TRIM_START, MAL_STRING_RANGE_TRIM_END};
    const usize windows[][2] = {{46, 51}, {46, 49}, {49, 50}, {48, 48}};
    const usize starts[][3] = {{49,49,46}, {49,49,46}, {49,49,49}, {48,48,48}};
    const usize ends[][3] = {{50,51,50}, {49,49,46}, {50,50,50}, {48,48,48}};
    for (usize source = 0; source < 3; source++) {
        for (usize window = 0; window < countof(windows); window++) {
            for (usize operation = 0; operation < countof(operations); operation++) {
                usize start = 999, end = 999;
                MalValue subject = MAL_VALUE_UNDEFINED;
                MalStringStorage storage = mal_value_to_string(roots[source])->storage;
                CHECK(mal_builtin_string_range_span_init(MAL_VALUE_UNDEFINED, roots[source],
                    windows[window][0], windows[window][1], MAL_VALUE_NULL, mal_value_new_boolean(true),
                    operations[operation], true, &subject, &start, &end));
                CHECK(subject == roots[source] && start == starts[window][operation] && end == ends[window][operation]);
                CHECK(mal_value_to_string(roots[source])->storage == storage);
                roots[3] = mal_builtin_string_span_materialize(vm, subject, start, end);
                CHECK(mal_string_length(mal_value_to_string(roots[3])) == end - start);
                for (usize index = start; index < end; index++) CHECK(mal_string_code_unit_at(mal_value_to_string(roots[3]), index-start) == units[index]);
            }
        }
    }
    mal_gc_unroot(&span);
    return true;
}

static bool substr_windows_keep_relative_count(MalVm *vm) {
    MalValue receiver = mal_value_from_string(mal_intrinsic_ascii(vm, "0123456789abcdefghijKLMNOP"));
    const f64 starts[] = {-INFINITY, INFINITY, NAN, -3.9, 1.9, -0.0, -100, 100};
    const f64 counts[] = {INFINITY, 2, 2, 2.9, -0.0, NAN, -2, INFINITY};
    const usize expected[][2] = {{10,20},{20,20},{10,12},{17,19},{11,11},{10,10},{10,10},{20,20}};
    for (usize i = 0; i < countof(starts); i++) {
        MalValue subject = MAL_VALUE_UNDEFINED;
        usize start = 999, end = 999;
        CHECK(mal_builtin_string_range_span_init(MAL_VALUE_UNDEFINED, receiver, 10, 20,
            mal_ops_number_value(starts[i]), mal_ops_number_value(counts[i]),
            MAL_STRING_RANGE_SUBSTR, true, &subject, &start, &end));
        CHECK(subject == receiver && start == expected[i][0] && end == expected[i][1]);
    }
    MalValue subject = MAL_VALUE_UNDEFINED;
    usize start = 999, end = 999;
    CHECK(mal_builtin_string_range_span_init(MAL_VALUE_UNDEFINED, receiver, 10, 20,
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_STRING_RANGE_SUBSTR, true, &subject, &start, &end));
    CHECK(subject == receiver && start == 10 && end == 20);
    CHECK(mal_builtin_string_range_span_init(MAL_VALUE_UNDEFINED, receiver, 10, 20,
        MAL_VALUE_NULL, MAL_VALUE_UNDEFINED, MAL_STRING_RANGE_SUBSTR, true, &subject, &start, &end));
    CHECK(subject == receiver && start == 10 && end == 20);
    CHECK(mal_builtin_string_range_span_init(MAL_VALUE_UNDEFINED, receiver, 10, 20,
        MAL_VALUE_NULL, mal_value_new_boolean(true), MAL_STRING_RANGE_SUBSTR, true, &subject, &start, &end));
    CHECK(subject == receiver && start == 10 && end == 11);
    CHECK(mal_builtin_string_range_span_init(MAL_VALUE_UNDEFINED, receiver, 10, 20,
        mal_value_from_string(mal_intrinsic_ascii(vm, " -3.9 ")),
        mal_value_from_string(mal_intrinsic_ascii(vm, "2.9")),
        MAL_STRING_RANGE_SUBSTR, true, &subject, &start, &end));
    CHECK(subject == receiver && start == 17 && end == 19);
    MalValue rejected[3] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, rejected, countof(rejected));
    rejected[0] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    rejected[1] = mal_value_from_bigint(mal_bigint_new(&vm->heap, 0));
    rejected[2] = mal_value_from_symbol(mal_symbol_new(&vm->heap, nullptr));
    for (usize i = 0; i < countof(rejected); i++) {
        CHECK(!mal_builtin_string_range_span_init(MAL_VALUE_UNDEFINED, receiver, 10, 20,
            rejected[i], MAL_VALUE_UNDEFINED, MAL_STRING_RANGE_SUBSTR, true, &subject, &start, &end));
        CHECK(!mal_builtin_string_range_span_init(MAL_VALUE_UNDEFINED, receiver, 10, 20,
            MAL_VALUE_UNDEFINED, rejected[i], MAL_STRING_RANGE_SUBSTR, true, &subject, &start, &end));
        CHECK(vm->completion.kind != MAL_COMPLETION_THROW);
    }
    mal_gc_unroot(&span);
    return true;
}

static bool compact_single_unit_search(MalVm *vm) {
    c16 units[256];
    for (usize i = 0; i < countof(units); i++) units[i] = (c16) ('a' + i % 23);
    units[23] = 0xff;
    units[53] = 0;
    units[83] = '|';
    MalString *parent = mal_string_new_copy(&vm->heap, units, countof(units));
    MalString *strings[] = {
        mal_string_new_copy(&vm->heap, units + 16, 128),
        mal_string_new_slice(&vm->heap, parent, 16, 128),
    };
    CHECK(strings[0]->latin1 && strings[1]->latin1);
    CHECK(strings[1]->storage == MAL_STRING_STORAGE_DEPENDENT);
    const c16 needles[] = {'a', 0xff, 0, '|', 0x100, 0xd800};
    const f64 starts[] = {-1, 0, 7, 24, 127, 128, 200};
    for (usize n = 0; n < countof(needles); n++) {
        MalString *needle = mal_string_new_copy(&vm->heap, needles + n, 1);
        for (usize s = 0; s < countof(strings); s++) {
            for (usize p = 0; p < countof(starts); p++) {
                i32 expected = reference_find(units + 16, 128, needles + n, 1, starts[p], false);
                MalValue actual = mal_builtin_string_search_strings(
                    strings[s], 0, mal_string_length(strings[s]), needle, starts[p], MAL_STRING_SEARCH_INDEX_OF);
                CHECK(mal_value_to_i32(actual) == expected);
            }
        }
    }
    CHECK(strings[0]->latin1 && strings[1]->latin1 && parent->latin1);
    return true;
}

static bool long_prefix_work_is_bounded(MalVm *vm) {
    for (usize length = 4096; length <= 65536; length *= 4) {
        usize needle_length = length / 4;
        c16 *units = malloc(length * sizeof(c16));
        c16 *needle_units = malloc(needle_length * sizeof(c16));
        if (units == nullptr || needle_units == nullptr) abort();
        for (usize i = 0; i < length; i++) units[i] = 'a';
        for (usize i = 0; i < needle_length; i++) needle_units[i] = 'a';
        // Both ends match, defeating first/last-unit filtering in either direction.
        needle_units[needle_length / 2] = 'b';
        MalString *haystack = rope_from_units(vm, units, length, false);
        MalString *needle = rope_from_units(vm, needle_units, needle_length, true);
        for (usize reverse = 0; reverse < 2; reverse++) {
            mal_perf_stats_reset();
            MalValue result = mal_builtin_string_search_strings(haystack, 0, mal_string_length(haystack), needle,
                reverse ? INFINITY : 0,
                reverse ? MAL_STRING_SEARCH_LAST_INDEX_OF : MAL_STRING_SEARCH_INDEX_OF);
            CHECK(mal_value_to_i32(result) == -1);
#if MAL_PERF_STATS
            CHECK(mal_perf_stats.string_search_linear_comparisons != 0);
            CHECK(mal_perf_stats.string_iterator_nodes != 0);
            CHECK(mal_perf_stats.string_search_linear_comparisons <= 3 * (length + needle_length));
            CHECK(mal_perf_stats.string_iterator_nodes <= 4 * (length + needle_length) / 47 + 128);
            printf("prefix length=%zu needle=%zu reverse=%zu comparisons=%llu nodes=%llu\n",
                length, needle_length, reverse,
                (unsigned long long) mal_perf_stats.string_search_linear_comparisons,
                (unsigned long long) mal_perf_stats.string_iterator_nodes);
#endif
        }
        // A suffix hit should stop after the needle, without scanning the prefix.
        mal_perf_stats_reset();
        MalString *suffix = mal_string_new_ascii(&vm->heap, "aaaa", 4);
        CHECK(mal_value_to_i32(mal_builtin_string_search_strings(
            haystack, 0, mal_string_length(haystack), suffix, INFINITY, MAL_STRING_SEARCH_LAST_INDEX_OF)) == (i32) length - 4);
#if MAL_PERF_STATS
        CHECK(mal_perf_stats.string_iterator_nodes < 128);
#endif
        CHECK(haystack->storage == MAL_STRING_STORAGE_CONS && needle->storage == MAL_STRING_STORAGE_CONS);
        free(needle_units);
        free(units);
    }
    return true;
}

static bool short_rope_search_work_is_bounded(MalVm *vm) {
    const usize needle_lengths[] = {3, 7, 16, 31};
    for (usize length = 4096; length <= 65536; length *= 4) {
        c16 *units = malloc(length * sizeof(c16));
        if (units == nullptr) abort();
        for (usize i = 0; i < length; i++) units[i] = 'a';
        MalString *haystack = rope_from_units(vm, units, length, false);
        for (usize n = 0; n < countof(needle_lengths); n++) {
            usize needle_length = needle_lengths[n];
            c16 needle_units[31];
            for (usize i = 0; i < needle_length; i++) needle_units[i] = 'a';
            needle_units[needle_length / 2] = 'b';
            MalString *needle = mal_string_new_copy(&vm->heap, needle_units, needle_length);
            for (usize reverse = 0; reverse < 2; reverse++) {
                mal_perf_stats_reset();
                MalValue result = mal_builtin_string_search_strings(haystack, 0, mal_string_length(haystack), needle,
                    reverse ? INFINITY : 0,
                    reverse ? MAL_STRING_SEARCH_LAST_INDEX_OF : MAL_STRING_SEARCH_INDEX_OF);
                CHECK(mal_value_to_i32(result) == -1);
#if MAL_PERF_STATS
                CHECK(mal_perf_stats.string_search_linear_comparisons +
                    mal_perf_stats.string_search_memcmp_code_units <= 3 * (length + needle_length));
                CHECK(mal_perf_stats.string_iterator_nodes <= 4 * length / 47 + 128);
#endif
            }
            MalString *hit;
            CHECK(mal_string_new_cons_checked(&vm->heap, haystack, needle, &hit));
            CHECK(mal_value_to_i32(mal_builtin_string_search_strings(
                hit, 0, mal_string_length(hit), needle, 0, MAL_STRING_SEARCH_INDEX_OF)) == (i32) length);
            mal_perf_stats_reset();
            CHECK(mal_value_to_i32(mal_builtin_string_search_strings(
                hit, 0, mal_string_length(hit), needle, INFINITY, MAL_STRING_SEARCH_LAST_INDEX_OF)) == (i32) length);
#if MAL_PERF_STATS
            CHECK(mal_perf_stats.string_iterator_nodes < 128);
#endif
        }
        CHECK(haystack->storage == MAL_STRING_STORAGE_CONS);
        free(units);
    }
    return true;
}

static bool flat_near_matches_bound_search_split_and_replace(MalVm *vm) {
    c16 units[4096];
    c16 pattern[33];
    MalValue roots[4] = {0};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[2] = mal_value_from_string(mal_intrinsic_ascii(vm, "+"));
    for (usize wide = 0; wide < 2; wide++) {
        c16 repeat = wide ? 0x1234 : 'a';
        for (usize length = 31; length <= countof(pattern); length++) {
            for (usize i = 0; i < countof(units); i++) units[i] = repeat;
            for (usize i = 0; i < length; i++) pattern[i] = repeat;
            pattern[length / 3] = repeat + 1;
            usize first = countof(units) - 2 * length;
            memcpy(units + first, pattern, length * sizeof(c16));
            memcpy(units + first + length, pattern, length * sizeof(c16));
            roots[0] = mal_value_from_string(mal_string_new_copy(&vm->heap, units, countof(units)));
            roots[1] = mal_value_from_string(mal_string_new_copy(&vm->heap, pattern, length));

            mal_perf_stats_reset();
            MalValue found = mal_builtin_string_search_strings(
                mal_value_to_string(roots[0]), 0, countof(units), mal_value_to_string(roots[1]),
                0, MAL_STRING_SEARCH_INDEX_OF);
            CHECK(mal_value_to_i32(found) == (i32) first);
#if MAL_PERF_STATS
            if (length >= 32) CHECK(mal_perf_stats.string_search_linear_comparisons +
                mal_perf_stats.string_search_memcmp_code_units <= 4 * (countof(units) + length));
#endif

            MalValue args[] = {roots[1], mal_value_from_i32(2)};
            mal_perf_stats_reset();
            roots[3] = mal_builtin_string_split_direct(vm, roots[0], args, countof(args));
            CHECK(vm->completion.kind != MAL_COMPLETION_THROW);
            MalArrayObject *pieces = mal_value_to_array_object(roots[3]);
            MalValue piece;
            CHECK(mal_array_object_length(pieces) == 2);
            CHECK(mal_array_object_dense_get(pieces, 0, &piece));
            CHECK(mal_string_length(mal_value_to_string(piece)) == first);
            CHECK(mal_array_object_dense_get(pieces, 1, &piece));
            CHECK(mal_string_length(mal_value_to_string(piece)) == 0);
#if MAL_PERF_STATS
            if (length >= 32) CHECK(mal_perf_stats.string_search_linear_comparisons +
                mal_perf_stats.string_search_memcmp_code_units <= 4 * (countof(units) + length));
#endif

            mal_perf_stats_reset();
            roots[3] = mal_builtin_string_replace_known(vm, mal_value_to_string(roots[0]),
                mal_value_to_string(roots[1]), roots[2], true);
            CHECK(vm->completion.kind != MAL_COMPLETION_THROW);
            MalString *replaced = mal_value_to_string(roots[3]);
            CHECK(mal_string_length(replaced) == first + 2);
            CHECK(mal_string_code_unit_at(replaced, first) == '+');
            CHECK(mal_string_code_unit_at(replaced, first + 1) == '+');
#if MAL_PERF_STATS
            if (length >= 32) CHECK(mal_perf_stats.string_search_linear_comparisons +
                mal_perf_stats.string_search_memcmp_code_units <= 4 * (countof(units) + length));
#endif
        }
    }
    mal_gc_unroot(&root);
    return true;
}

static usize replacement_calls;
static usize replacement_throw_at;

static MalValue materializing_replacer(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 count,
    MalValue new_target, MalValue callee
) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    if (count != 3 || mal_ops_number_as_f64(args[1]) != (f64) (replacement_calls * 2 + 1)) abort();
    replacement_calls++;
    if (replacement_calls == replacement_throw_at) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "replacement stopped");
        return mal_value_new_undefined();
    }
    MalString *source = mal_value_to_string(args[2]);
    (void) mal_string_code_units(source);
    if (replacement_calls % 32 == 0) mal_gc_collect(vm);
    return mal_value_from_string(mal_intrinsic_ascii(vm, "+"));
}

static bool split_and_replace_keep_sequential_state(MalVm *vm) {
    c16 units[4096];
    for (usize i = 0; i < countof(units); i++) units[i] = i % 2 == 0 ? 'a' : ',';
    MalValue roots[5] = {0};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    roots[0] = mal_value_from_string(rope_from_units(vm, units, countof(units), false));
    roots[1] = mal_value_from_string(mal_intrinsic_ascii(vm, ","));
    roots[2] = mal_value_from_string(mal_intrinsic_ascii(vm, "+"));
    MalString *source = mal_value_to_string(roots[0]);
    mal_perf_stats_reset();
    roots[3] = mal_builtin_string_split_direct(vm, roots[0], roots + 1, 1);
    CHECK(vm->completion.kind != MAL_COMPLETION_THROW);
    MalArrayObject *split = mal_value_to_array_object(roots[3]);
    CHECK(mal_array_object_length(split) == 2049);
    for (u32 i = 0; i < 2049; i++) {
        MalValue part;
        CHECK(mal_array_object_dense_get(split, i, &part));
        CHECK(mal_string_length(mal_value_to_string(part)) == (i == 2048 ? 0 : 1));
    }
#if MAL_PERF_STATS
    CHECK(mal_perf_stats.string_iterator_nodes < 800);
#endif
    mal_perf_stats_reset();
    roots[3] = mal_builtin_string_replace_known(vm, source, mal_value_to_string(roots[1]), roots[2], true);
    CHECK(vm->completion.kind != MAL_COMPLETION_THROW);
    MalString *replaced = mal_value_to_string(roots[3]);
    CHECK(replaced->length == countof(units) && replaced->latin1);
    for (usize i = 0; i < replaced->length; i++) CHECK(mal_string_code_unit_at(replaced, i) == (i % 2 == 0 ? 'a' : '+'));
#if MAL_PERF_STATS
    CHECK(mal_perf_stats.string_iterator_nodes < 800);
#endif
    CHECK(source->storage == MAL_STRING_STORAGE_CONS);

    MalValue empty = mal_value_from_string(mal_intrinsic_ascii(vm, ""));
    mal_perf_stats_reset();
    roots[3] = mal_builtin_string_split_direct(vm, roots[0], &empty, 1);
    CHECK(mal_array_object_length(mal_value_to_array_object(roots[3])) == countof(units));
#if MAL_PERF_STATS
    CHECK(mal_perf_stats.string_iterator_nodes < 400);
#endif
    roots[4] = mal_value_from_native_function_object(mal_native_function_object_new(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, "replacer"), materializing_replacer));
    replacement_calls = 0;
    replacement_throw_at = 0;
    roots[3] = mal_builtin_string_replace_known(vm, source, mal_value_to_string(roots[1]), roots[4], true);
    CHECK(vm->completion.kind != MAL_COMPLETION_THROW && replacement_calls == 2048);
    replaced = mal_value_to_string(roots[3]);
    CHECK(replaced->length == countof(units));
    for (usize i = 0; i < replaced->length; i++) CHECK(mal_string_code_unit_at(replaced, i) == (i % 2 == 0 ? 'a' : '+'));
    CHECK(source->storage != MAL_STRING_STORAGE_CONS);
    replacement_calls = 0;
    replacement_throw_at = 17;
    roots[3] = mal_builtin_string_replace_known(vm, source, mal_value_to_string(roots[1]), roots[4], true);
    CHECK(vm->completion.kind == MAL_COMPLETION_THROW && replacement_calls == replacement_throw_at);
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    replacement_throw_at = 0;
    mal_gc_unroot(&span);
    return true;
}

static bool compact_builtin_outputs_preserve_sources(MalVm *vm) {
    c16 units[2048];
    for (usize i = 0; i < countof(units); i++) units[i] = (c16) ('a' + i % 26);
    MalValue roots[8] = {0};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    roots[0] = mal_value_from_string(rope_from_units(vm, units, countof(units), false));
    MalString *source = mal_value_to_string(roots[0]);
    CHECK(mal_builtin_string_trim_known(vm, source, true, true) == roots[0]);
    CHECK(mal_builtin_string_case_known(vm, source, false, MAL_UNICODE_LOCALE_ROOT) == roots[0]);
    CHECK(mal_value_to_boolean(mal_builtin_string_is_well_formed_known(source)));
    CHECK(mal_builtin_string_to_well_formed_known(vm, source) == roots[0]);
    roots[1] = mal_builtin_string_case_known(vm, source, true, MAL_UNICODE_LOCALE_ROOT);
    CHECK(mal_value_to_string(roots[1])->latin1);
    for (usize i = 0; i < countof(units); i++) {
        CHECK(mal_string_code_unit_at(mal_value_to_string(roots[1]), i) == 'A' + i % 26);
    }
    roots[2] = mal_builtin_string_repeat_numeric(vm, source, 3);
    CHECK(mal_value_to_string(roots[2])->length == countof(units) * 3);
    CHECK(mal_value_to_string(roots[2])->latin1);
    for (usize i = 0; i < countof(units) * 3; i++) {
        CHECK(mal_string_code_unit_at(mal_value_to_string(roots[2]), i) == units[i % countof(units)]);
    }
    roots[3] = mal_value_from_string(mal_intrinsic_ascii(vm, "xy"));
    for (usize start = 0; start < 2; start++) {
        roots[4] = mal_builtin_string_pad_numeric(vm, source, countof(units) + 7, roots[3], start);
        MalString *padded = mal_value_to_string(roots[4]);
        CHECK(padded->latin1 && padded->length == countof(units) + 7);
        for (usize i = 0; i < padded->length; i++) {
            c16 expected = start ? (i < 7 ? (i % 2 ? 'y' : 'x') : units[i - 7])
                : (i < countof(units) ? units[i] : ((i - countof(units)) % 2 ? 'y' : 'x'));
            CHECK(mal_string_code_unit_at(padded, i) == expected);
        }
    }
    MalValue concat_args[] = {roots[0], mal_value_from_string(mal_intrinsic_ascii(vm, ""))};
    CHECK(mal_builtin_string_concat_direct(vm, roots[0], concat_args, countof(concat_args), &roots[5]));
    CHECK(mal_value_to_string(roots[5])->latin1 && mal_value_to_string(roots[5])->length == countof(units) * 2);
    CHECK(mal_builtin_string_concat_direct(vm, concat_args[1], &roots[0], 1, &roots[5]));
    CHECK(roots[5] == roots[0]);
    CHECK(source->storage == MAL_STRING_STORAGE_CONS);

    const c16 surrogate_filler[] = {0xd800, 0xdc00};
    roots[3] = mal_value_from_string(mal_string_new_copy(&vm->heap, surrogate_filler, 2));
    roots[4] = mal_builtin_string_pad_numeric(vm, source, countof(units) + 3, roots[3], true);
    MalString *padded = mal_value_to_string(roots[4]);
    CHECK(!padded->latin1 && padded->length == countof(units) + 3);
    CHECK(mal_string_code_unit_at(padded, 0) == 0xd800);
    CHECK(mal_string_code_unit_at(padded, 1) == 0xdc00);
    CHECK(mal_string_code_unit_at(padded, 2) == 0xd800);
    CHECK(mal_string_code_unit_at(padded, 3) == 'a');

    c16 wide[200];
    for (usize i = 0; i < countof(wide); i++) wide[i] = 'q';
    wide[46] = 0xd800;
    wide[47] = 0xdc00;
    wide[94] = 0xdc00;
    wide[140] = 0xd800;
    wide[141] = 0xd800;
    wide[142] = 0xdc00;
    wide[199] = 0xd800;
    roots[6] = mal_value_from_string(rope_from_units(vm, wide, countof(wide), false));
    CHECK(!mal_value_to_boolean(mal_builtin_string_is_well_formed_known(mal_value_to_string(roots[6]))));
    roots[7] = mal_builtin_string_to_well_formed_known(vm, mal_value_to_string(roots[6]));
    CHECK(mal_value_to_boolean(mal_builtin_string_is_well_formed_known(mal_value_to_string(roots[7]))));
    for (usize i = 0; i < countof(wide); i++) {
        CHECK(mal_string_code_unit_at(mal_value_to_string(roots[7]), i) ==
            (i == 94 || i == 140 || i == 199 ? 0xfffd : wide[i]));
    }
    CHECK(mal_value_to_string(roots[6])->storage == MAL_STRING_STORAGE_CONS);
    mal_gc_collect(vm);
    CHECK(mal_string_code_unit_at(source, 2047) == units[2047]);
    mal_gc_unroot(&span);
    return true;
}

static bool compact_result_boundaries_and_concat_growth(MalVm *vm) {
    const usize lengths[] = {8, 9, 16, 17};
    u8 units[17];
    memset(units, 'a', sizeof(units));
    MalValue roots[4] = {0};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    roots[0] = mal_value_from_string(mal_intrinsic_ascii(vm, "a"));
    for (usize i = 0; i < countof(lengths); i++) {
        usize length = lengths[i];
        roots[1] = mal_value_from_string(mal_string_new_latin1_copy(&vm->heap, units, length));
        roots[2] = mal_builtin_string_case_known(vm, mal_value_to_string(roots[1]), true, MAL_UNICODE_LOCALE_ROOT);
        roots[3] = mal_builtin_string_repeat_numeric(vm, mal_value_to_string(roots[0]), length);
        MalString *upper = mal_value_to_string(roots[2]);
        MalString *repeated = mal_value_to_string(roots[3]);
        CHECK(upper->latin1 && repeated->latin1);
        CHECK(upper->length == length && repeated->length == length);
        // Narrowed case results within the cell limit keep their units in their cell.
        CHECK(upper->storage == MAL_STRING_STORAGE_INLINE);
        CHECK((repeated->storage == MAL_STRING_STORAGE_INLINE) == (length <= 16));
        roots[3] = mal_builtin_string_pad_numeric(vm, mal_value_to_string(roots[0]), length, roots[0], false);
        CHECK(mal_value_to_string(roots[3])->latin1 && mal_string_equals(mal_value_to_string(roots[3]), mal_value_to_string(roots[1])));
    }
    const c16 sharp_s[] = {0xdf};
    roots[1] = mal_value_from_string(mal_string_new_copy(&vm->heap, sharp_s, 1));
    roots[2] = mal_builtin_string_case_known(vm, mal_value_to_string(roots[1]), true, MAL_UNICODE_LOCALE_ROOT);
    CHECK(mal_string_length(mal_value_to_string(roots[2])) == 2);
    CHECK(mal_string_code_unit_at(mal_value_to_string(roots[2]), 0) == 'S');
    CHECK(mal_string_code_unit_at(mal_value_to_string(roots[2]), 1) == 'S');

    roots[1] = roots[0];
    mal_perf_stats_reset();
    for (usize length = 2; length <= 8192; length++) {
        CHECK(mal_builtin_string_concat_direct(vm, roots[1], roots, 1, &roots[1]));
    }
    MalString *concatenated = mal_value_to_string(roots[1]);
    CHECK(concatenated->length == 8192 && concatenated->latin1);
    // Appends grow a shared buffer; either way the copied units below stay linear.
    CHECK(concatenated->storage == MAL_STRING_STORAGE_CONS ||
        concatenated->storage == MAL_STRING_STORAGE_DEPENDENT);
    for (usize i = 0; i < concatenated->length; i++) CHECK(mal_string_code_unit_at(concatenated, i) == 'a');
#if MAL_PERF_STATS
    u64 copied = mal_perf_stats.string_copy_code_units + mal_perf_stats.string_owned_code_units;
    CHECK(copied < 8192 * 64);
    printf("concat length=8192 copied_units=%llu\n", (unsigned long long) copied);
#endif
    mal_gc_unroot(&span);
    return true;
}

static bool replacement_templates_stream_across_leaves(MalVm *vm) {
    static const char tokens[] = "$$|$&|$`|$'|$1|$0|$x|$";
    static const char substituted[] = "$|#|L|R|$1|$0|$x|$";
    c16 template_units[46 + sizeof(tokens) - 1];
    for (usize i = 0; i < 46; i++) template_units[i] = 'q';
    template_units[0] = 0x100;
    template_units[1] = 0;
    template_units[2] = 0xd800;
    for (usize i = 0; i < sizeof(tokens) - 1; i++) template_units[46 + i] = (u8) tokens[i];
    MalValue roots[4] = {0};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    roots[0] = mal_value_from_string(mal_intrinsic_ascii(vm, "L#R"));
    roots[1] = mal_value_from_string(mal_intrinsic_ascii(vm, "#"));
    roots[2] = mal_value_from_string(rope_from_units(vm, template_units, countof(template_units), false));
    roots[3] = mal_builtin_string_replace_known(vm, mal_value_to_string(roots[0]),
        mal_value_to_string(roots[1]), roots[2], true);
    CHECK(vm->completion.kind != MAL_COMPLETION_THROW);
    MalString *output = mal_value_to_string(roots[3]);
    CHECK(output->length == 1 + 46 + sizeof(substituted));
    CHECK(mal_string_code_unit_at(output, 0) == 'L');
    for (usize i = 0; i < 46; i++) CHECK(mal_string_code_unit_at(output, 1 + i) == template_units[i]);
    for (usize i = 0; i < sizeof(substituted) - 1; i++) {
        CHECK(mal_string_code_unit_at(output, 47 + i) == (u8) substituted[i]);
    }
    CHECK(mal_string_code_unit_at(output, output->length - 1) == 'R');
    CHECK(mal_value_to_string(roots[2])->storage == MAL_STRING_STORAGE_CONS);

    c16 repeated_tokens[8192];
    for (usize i = 0; i < countof(repeated_tokens); i++) repeated_tokens[i] = i % 2 ? '&' : '$';
    roots[2] = mal_value_from_string(rope_from_units(vm, repeated_tokens, countof(repeated_tokens), false));
    mal_perf_stats_reset();
    roots[3] = mal_builtin_string_replace_known(vm, mal_value_to_string(roots[0]),
        mal_value_to_string(roots[1]), roots[2], false);
    CHECK(vm->completion.kind != MAL_COMPLETION_THROW);
    output = mal_value_to_string(roots[3]);
    CHECK(output->length == 4098 && output->latin1);
    CHECK(mal_string_code_unit_at(output, 0) == 'L');
    for (usize i = 1; i <= 4096; i++) CHECK(mal_string_code_unit_at(output, i) == '#');
    CHECK(mal_string_code_unit_at(output, 4097) == 'R');
#if MAL_PERF_STATS
    CHECK(mal_perf_stats.string_iterator_nodes != 0);
    CHECK(mal_perf_stats.string_iterator_nodes < 2000);
    printf("template length=8192 nodes=%llu\n", (unsigned long long) mal_perf_stats.string_iterator_nodes);
#endif
    CHECK(mal_value_to_string(roots[2])->storage == MAL_STRING_STORAGE_CONS);
    mal_gc_unroot(&span);
    return true;
}

static bool numeric_parsers_respect_rope_windows(MalVm *vm) {
    c16 units[1024];
    for (usize i = 0; i < countof(units); i++) units[i] = '9';
    static const c16 token[] = {0xfeff, 0x2003, '-', '1', '.', '2', '5', 'e', '+', '2', 'x'};
    usize start = 44;
    memcpy(units + start, token, sizeof(token));
    for (usize direction = 0; direction < 2; direction++) {
        MalString *rope = rope_from_units(vm, units, countof(units), direction != 0);
        MalValue source = mal_value_from_string(rope);
        MalRootSpan root;
        mal_gc_root(&root, &source, 1);
        CHECK(mal_string_storage(rope) == MAL_STRING_STORAGE_CONS);
        CHECK(mal_builtin_parse_float_range(source, start, countof(token)) == -125);
        CHECK(mal_builtin_parse_float_range(source, start, 8) == -1.25);
        CHECK(mal_builtin_parse_int_range(source, start, countof(token), 10) == -1);
        CHECK(mal_builtin_parse_int_range(source, start, 4, 4294967306.0) == -1);
        CHECK(mal_string_storage(mal_value_to_string(source)) == MAL_STRING_STORAGE_CONS);
        MalValue flat = mal_value_from_string(mal_string_new_copy(&vm->heap, token, countof(token)));
        CHECK(mal_builtin_parse_int_string(flat, 10) == -1);
        CHECK(mal_builtin_parse_float_string(flat) == -125);
        mal_gc_unroot(&root);
    }
    static const c16 infinity[] = {'-', 'I', 'n', 'f', 'i', 'n', 'i', 't', 'y', 'x'};
    memcpy(units + start, infinity, sizeof(infinity));
    MalString *lookahead = rope_from_units(vm, units, countof(units), false);
    CHECK(mal_builtin_parse_float_range(mal_value_from_string(lookahead), start, countof(infinity)) == -INFINITY);
    CHECK(isnan(mal_builtin_parse_float_range(mal_value_from_string(lookahead), start, countof(infinity) - 2)));
    CHECK(mal_string_storage(lookahead) == MAL_STRING_STORAGE_CONS);
    static const char *const tokens[] = {"-0", "-Infinitytail", "1e+", "+0x10tail", "0.5"};
    for (usize i = 0; i < countof(tokens); i++) {
        MalValue source = mal_value_from_string(mal_intrinsic_ascii(vm, tokens[i]));
        f64 parsed = mal_builtin_parse_float_range(source, 0, strlen(tokens[i]));
        if (i == 0) CHECK(parsed == 0 && signbit(parsed));
        if (i == 1) CHECK(parsed == -INFINITY);
        if (i == 2) CHECK(parsed == 1);
        if (i == 3) CHECK(mal_builtin_parse_int_range(source, 0, strlen(tokens[i]), 0) == 16);
        if (i == 4) CHECK(parsed == 0.5);
    }
    return true;
}

int main(void) {
    // Every value here is rooted explicitly; stale C locals must not retain cells.
    mal_gc_test_precise_stack_roots = true;
    mal_perf_stats_init();
#if MAL_PERF_STATS
    if (!mal_perf_stats_enabled) {
        fputs("string-search-followups requires MAL_PERF_STATS=1\n", stderr);
        return 1;
    }
#endif
    MalVm *vm = mal_vm_allocate(&mal_runtime_image, sizeof *vm);
    mal_vm_init(vm, &mal_runtime_image);
    bool passed = numeric_parsers_respect_rope_windows(vm) && search_matches_reference(vm) && bounded_windows_match_reference(vm) && reverse_windows_do_not_scan_prefix(vm) && trim_windows_preserve_sources(vm) && substr_windows_keep_relative_count(vm) && compact_single_unit_search(vm)
        && long_prefix_work_is_bounded(vm)
        && short_rope_search_work_is_bounded(vm)
        && flat_near_matches_bound_search_split_and_replace(vm)
        && split_and_replace_keep_sequential_state(vm)
        && compact_builtin_outputs_preserve_sources(vm)
        && compact_result_boundaries_and_concat_growth(vm)
        && replacement_templates_stream_across_leaves(vm);
    mal_vm_free(vm);
    mal_vm_release(vm, &mal_runtime_image);
    if (!passed) return 1;
    puts("string-search-followups PASS");
    return 0;
}
