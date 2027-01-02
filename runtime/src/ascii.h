#pragma once

#include <string.h>

#include "heap_string.h"

static inline bool mal_ascii_is_alpha(c16 unit) {
    return (unit >= 'A' && unit <= 'Z') || (unit >= 'a' && unit <= 'z');
}

static inline bool mal_ascii_is_digit(c16 unit) {
    return unit >= '0' && unit <= '9';
}

static inline bool mal_ascii_is_alphanumeric(c16 unit) {
    return mal_ascii_is_alpha(unit) || mal_ascii_is_digit(unit);
}

static inline c16 mal_ascii_to_lower(c16 unit) {
    return unit >= 'A' && unit <= 'Z' ? (c16) (unit + ('a' - 'A')) : unit;
}

static inline bool mal_ascii_units_equal(
    const c16 *units, usize length, const char *ascii
) {
    if (length != strlen(ascii)) return false;
    for (usize i = 0; i < length; i++) {
        if (units[i] != (c16) (u8) ascii[i]) return false;
    }
    return true;
}

static inline bool mal_ascii_units_equal_ci(
    const c16 *units, usize length, const char *ascii
) {
    if (length != strlen(ascii)) return false;
    for (usize i = 0; i < length; i++) {
        if (mal_ascii_to_lower(units[i]) !=
            mal_ascii_to_lower((c16) (u8) ascii[i])) return false;
    }
    return true;
}

/** Whether `string` has exactly the units of `ascii`, which is as long. */
bool mal_string_has_ascii_units(const MalString *string, const char *ascii);

/** Inlined, so that the length of a literal is a constant that most strings already differ from. */
static inline __attribute__((always_inline)) bool mal_string_equals_ascii(const MalString *string, const char *ascii) {
    return mal_string_length(string) == strlen(ascii) && mal_string_has_ascii_units(string, ascii);
}

static inline bool mal_string_equals_ascii_ci(const MalString *string, const char *ascii) {
    usize length = mal_string_length(string);
    if (length != strlen(ascii)) return false;
    if (string->storage < MAL_STRING_STORAGE_DEPENDENT) {
        for (usize i = 0; i < length; i++) {
            if (mal_ascii_to_lower(mal_string_flat_code_unit_at(string, i)) !=
                mal_ascii_to_lower((c16) (u8) ascii[i])) return false;
        }
        return true;
    }
    MalStringIterator iterator;
    MalStringSegment segment;
    mal_string_iterator_init(&iterator, string, 0, length);
    usize offset = 0;
    bool equal = true;
    while (mal_string_iterator_next(&iterator, &segment)) {
        for (usize i = 0; i < segment.length; i++) {
            if (mal_ascii_to_lower(mal_string_segment_code_unit_at(&segment, i)) !=
                mal_ascii_to_lower((c16) (u8) ascii[offset + i])) {
                equal = false;
                break;
            }
        }
        if (!equal) break;
        offset += segment.length;
    }
    mal_string_iterator_dispose(&iterator);
    return equal;
}
