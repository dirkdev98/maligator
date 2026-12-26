#include "key.h"

// Keep content comparisons out of the register frame of a bits-only scan.
__attribute__((noinline)) u32 mal_collection_small_find_content(
    const MalValue *keys, u32 count, MalValue key
) {
    if (mal_value_is_string(key)) {
        const MalString *query = mal_value_to_string(key);
        u32 length = query->length;
        for (u32 i = 0; i < count; i++) {
            MalValue candidate = keys[i];
            if (candidate == key || (mal_value_is_string(candidate) &&
                mal_string_equals_constant_length(mal_value_to_string(candidate), query, length))) {
                return i;
            }
        }
        return count;
    }
    for (u32 i = 0; i < count; i++) {
        if (mal_key_value_equals(key, keys[i])) return i;
    }
    return count;
}
