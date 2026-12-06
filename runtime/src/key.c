#include "key.h"

// Keep content comparisons out of the register frame of a bits-only scan.
__attribute__((noinline)) u32 mal_collection_small_find_content(
    const MalValue *keys, u32 count, MalValue key
) {
    for (u32 i = 0; i < count; i++) {
        if (mal_key_value_equals(key, keys[i])) return i;
    }
    return count;
}
