#include "heap_string.h"

#include <stdlib.h>
#include <string.h>

#include "ascii.h"
#include "gc.h"
#include "checked_size.h"
#include "key.h"
#include "perf_stats.h"
#include "profile.h"
#include "utf16.h"
#include "number_text.h"
#include "vm.h"
#include "vm_ops.h"

static void mal_string_require_valid_length(usize length) {
    // Raw constructors have no VM/completion channel. VM-aware producers must
    // preflight and throw; reaching this guard is an internal invariant failure.
    if (length > MAL_STRING_MAX_CODE_UNITS) {
        abort();
    }
}

// The header belongs to the allocator, which already set its type and initial mark.
/* Owned code units and UTF-8 caches are released by the string's finalizer. */
static void mal_string_set_storage(MalString *string, MalStringStorage storage) {
    string->storage = storage;
    if (storage == MAL_STRING_STORAGE_OWNED || storage == MAL_STRING_STORAGE_PREPARED_UTF8 ||
        storage == MAL_STRING_STORAGE_BUILDER) {
        mal_heap_cell_needs_finalizer(&string->header);
    }
}

static void mal_string_init_flat(
    MalString *string, MalStringStorage storage, bool latin1, usize length
) {
    mal_string_set_storage(string, storage);
    string->hash_valid = false;
    string->array_index_impossible = false;
    string->property_atom = false;
    string->latin1 = latin1;
    string->length = (u32) length;
    string->hash = 0;
}

/** A fresh flat string whose units fit its own cell, or nullptr when they need a RAW buffer. */
static MalString *mal_string_new_cell(MalHeap *heap, usize length, bool latin1) {
    if (length > (latin1 ? MAL_STRING_LONG_CELL_LATIN1_CODE_UNITS : MAL_STRING_LONG_CELL_CODE_UNITS)) {
        return nullptr;
    }
    // A constant size lets the allocator fold the size class for the common short string.
    // Nothing traces the units of such a string, so what the cell held before is harmless.
    MalString *string =
        length <= (latin1 ? MAL_STRING_INLINE_LATIN1_CODE_UNITS : MAL_STRING_INLINE_CODE_UNITS)
        ? mal_heap_alloc_uninitialized(heap, sizeof(MalString), MAL_HEAP_STRING)
        : mal_heap_alloc_uninitialized(heap,
            latin1 ? mal_string_inline_latin1_bytes(length) : mal_string_inline_utf16_bytes(length),
            MAL_HEAP_STRING);
    mal_string_init_flat(string, MAL_STRING_STORAGE_INLINE, latin1, length);
    MAL_PERF_COUNT(string_inline_allocations);
    return string;
}

static inline __attribute__((always_inline)) void mal_string_fill_short_text(
    MalString *string, MalStringShortText text, usize length
) {
    u8 *units = mal_string_inline_latin1(string);
    memcpy(units, &text.low, sizeof(text.low));
    if (length > sizeof(text.low)) memcpy(units + sizeof(text.low), &text.high, sizeof(text.high));
}

/** Null when no cell is at hand, which takes no frame. */
static inline __attribute__((always_inline)) MalString *mal_string_take_short_text(
    MalHeap *heap, MalStringShortText text, usize length
) {
    MalString *string = (MalString *) (length <= sizeof(text.low)
        ? mal_heap_cell_take_storage(heap, sizeof(MalString), MAL_HEAP_STRING, false)
        : mal_heap_cell_take_storage(
            heap, mal_string_inline_latin1_bytes(sizeof(text)), MAL_HEAP_STRING, false));
    if (string == nullptr) return nullptr;
    mal_string_init_flat(string, MAL_STRING_STORAGE_INLINE, true, length);
    mal_string_fill_short_text(string, text, length);
    MAL_PERF_COUNT(string_allocations);
    MAL_PERF_COUNT(string_inline_allocations);
    return string;
}

static __attribute__((noinline)) MalString *mal_string_new_short_text_slow(
    MalHeap *heap, MalStringShortText text, usize length
) {
    MalString *string = mal_string_new_latin1_cell(heap, length);
    mal_string_fill_short_text(string, text, length);
    return string;
}

MalString *mal_string_new_short_text(MalHeap *heap, MalStringShortText text, usize length) {
    MalString *string = mal_string_take_short_text(heap, text, length);
    if (string == nullptr) MAL_TAIL_RETURN mal_string_new_short_text_slow(heap, text, length);
    return string;
}

/** Copy UTF-16 units into a fresh in-cell string, narrowing them when they fit Latin-1. */
static MalString *mal_string_new_cell_copy(
    MalHeap *heap, const c16 *code_units, usize length, bool latin1
) {
    MalString *string = mal_string_new_cell(heap, length, latin1);
    if (string == nullptr) return nullptr;
    if (latin1) {
        u8 *units = mal_string_inline_latin1(string);
        for (usize i = 0; i < length; i++) units[i] = (u8) code_units[i];
    } else {
        memcpy(mal_string_inline_utf16(string), code_units, sizeof(c16) * length);
    }
    return string;
}

static void mal_string_init_inline(
    MalString *string, const c16 *code_units, usize length, bool latin1
) {
    if (length > (latin1 ? MAL_STRING_INLINE_LATIN1_CODE_UNITS : MAL_STRING_INLINE_CODE_UNITS)) abort();
    mal_string_init_flat(string, MAL_STRING_STORAGE_INLINE, latin1, length);
    if (latin1) {
        for (usize i = 0; i < length; i++) mal_string_inline_latin1(string)[i] = (u8) code_units[i];
    } else if (length > 0) {
        memcpy(mal_string_inline_utf16(string), code_units, sizeof(c16) * length);
    }
    MAL_PERF_COUNT(string_inline_allocations);
}

/* The prime fits the cached state and permits continuation across arbitrary
 * segments. Reducing an unrolled polynomial breaks the serial multiply chain. */
static u64 mal_string_hash_reduce(unsigned __int128 value) {
    // The unrolled sum is below 2^115, so two folds leave less than twice the modulus.
    u64 folded = (u64) (value & MAL_STRING_HASH_MASK) + (u64) (value >> 57) * 13;
    u64 reduced = (folded & MAL_STRING_HASH_MASK) + (folded >> 57) * 13;
    return reduced >= MAL_STRING_HASH_LONG_PRIME ? reduced - MAL_STRING_HASH_LONG_PRIME : reduced;
}
static u64 mal_string_hash_long_latin1(u64 hash, const u8 *units, usize length) {
    usize index = 0;
    for (; index + 8 <= length; index += 8) {
        unsigned __int128 value = (unsigned __int128) hash * UINT64_C(0xd6aec795d5d91a);
        value += (unsigned __int128) (units[index + 0] + 1) * UINT64_C(0x1b16d5e073e59cd);
        value += (unsigned __int128) (units[index + 1] + 1) * UINT64_C(0x369b9b5aace703);
        value += (unsigned __int128) (units[index + 2] + 1) * UINT64_C(0xe38beb4d458fd5);
        value += (unsigned __int128) (units[index + 3] + 1) * UINT64_C(0x255ca396556721);
        value += (unsigned __int128) (units[index + 4] + 1) * UINT64_C(0xa97b212768291f);
        value += (unsigned __int128) (units[index + 5] + 1) * UINT64_C(0x366000682e329);
        value += (unsigned __int128) (units[index + 6] + 1) * MAL_STRING_HASH_LONG_BASE;
        value += (unsigned __int128) (units[index + 7] + 1);
        hash = mal_string_hash_reduce(value);
    }
    for (; index < length; index++) {
        hash = mal_string_hash_reduce((unsigned __int128) hash * MAL_STRING_HASH_LONG_BASE
            + units[index] + 1);
    }
    return hash;
}

static u64 mal_string_hash_long_utf16(u64 hash, const c16 *units, usize length) {
    usize index = 0;
    for (; index + 8 <= length; index += 8) {
        unsigned __int128 value = (unsigned __int128) hash * UINT64_C(0xd6aec795d5d91a);
        value += (unsigned __int128) (units[index + 0] + 1) * UINT64_C(0x1b16d5e073e59cd);
        value += (unsigned __int128) (units[index + 1] + 1) * UINT64_C(0x369b9b5aace703);
        value += (unsigned __int128) (units[index + 2] + 1) * UINT64_C(0xe38beb4d458fd5);
        value += (unsigned __int128) (units[index + 3] + 1) * UINT64_C(0x255ca396556721);
        value += (unsigned __int128) (units[index + 4] + 1) * UINT64_C(0xa97b212768291f);
        value += (unsigned __int128) (units[index + 5] + 1) * UINT64_C(0x366000682e329);
        value += (unsigned __int128) (units[index + 6] + 1) * MAL_STRING_HASH_LONG_BASE;
        value += (unsigned __int128) (units[index + 7] + 1);
        hash = mal_string_hash_reduce(value);
    }
    for (; index < length; index++) {
        hash = mal_string_hash_reduce((unsigned __int128) hash * MAL_STRING_HASH_LONG_BASE
            + units[index] + 1);
    }
    return hash;
}

// The cached prefix is reduced modulo 2^57. Unsigned multiplication commutes
// with that reduction, so a four-unit block and four individual units agree.
#define MAL_STRING_HASH_SHORT_SQUARE (MAL_STRING_HASH_SHORT_BASE * MAL_STRING_HASH_SHORT_BASE)

static inline __attribute__((always_inline)) u64 mal_string_hash_short(
    u64 hash, const void *units, usize length, bool latin1
) {
    const u8 *bytes = units;
    const c16 *wide = units;
    usize i = 0;
    for (; length - i >= 4; i += 4) {
        u64 a = latin1 ? bytes[i] : wide[i];
        u64 b = latin1 ? bytes[i + 1] : wide[i + 1];
        u64 c = latin1 ? bytes[i + 2] : wide[i + 2];
        u64 d = latin1 ? bytes[i + 3] : wide[i + 3];
        u64 first = a * (MAL_STRING_HASH_SHORT_SQUARE * MAL_STRING_HASH_SHORT_BASE)
            + b * MAL_STRING_HASH_SHORT_SQUARE;
        u64 last = c * MAL_STRING_HASH_SHORT_BASE + d;
        hash = hash * (MAL_STRING_HASH_SHORT_SQUARE * MAL_STRING_HASH_SHORT_SQUARE) + first + last;
    }
    for (; i < length; i++) {
        hash = hash * MAL_STRING_HASH_SHORT_BASE + (latin1 ? bytes[i] : wide[i]);
    }
    return hash;
}

u64 mal_string_hash_code_units(const c16 *code_units, usize length) {
    MAL_PERF_ADD(string_hash_code_units, length);
    if (length >= MAL_STRING_LONG_HASH_THRESHOLD) {
        return mal_string_hash_long_utf16(MAL_STRING_HASH_LONG_SEED, code_units, length);
    }
    return mal_string_hash_short(MAL_STRING_HASH_SHORT_SEED, code_units, length, false) &
        MAL_STRING_HASH_MASK;
}

static MalTinyStringCache *mal_string_tiny_cache(MalHeap *heap) {
    MalVm *vm = mal_vm_from_heap(heap);
    if (vm->tiny_string_cache == nullptr)
        vm->tiny_string_cache = calloc(1, sizeof(*vm->tiny_string_cache));
    return vm->tiny_string_cache;
}

static void mal_string_tiny_cache_store(
    MalTinyStringCache *cache, usize index, MalString *replacement
) {
    MalString *old = cache->strings[index];
    if (old == replacement) return;
    if (old != nullptr && mal_gc_marking_active) {
        mal_gc_satb_record(mal_value_from_string(old));
    }
    cache->strings[index] = replacement;
}

static bool mal_string_tiny_narrow(const c16 *units, u8 *narrow, usize length) {
    c16 combined = 0;
    for (usize i = 0; i < length; i++) {
        combined |= units[i];
        narrow[i] = (u8) units[i];
    }
    return combined <= 0xff;
}

/** Caches a new string of up to eight Latin-1 units. Null, for a fallible caller, without memory. */
static __attribute__((noinline)) MalString *mal_string_tiny_cache_add(
    MalHeap *heap, const u8 *units, usize length, bool fallible
) {
    if (length > MAL_STRING_INLINE_CODE_UNITS) abort();
    MalTinyStringCache *cache = mal_string_tiny_cache(heap);
    MalString *string = cache == nullptr ? nullptr
        : fallible ? mal_heap_try_alloc(heap, sizeof(MalString), MAL_HEAP_STRING)
        : mal_heap_alloc(heap, sizeof(MalString), MAL_HEAP_STRING);
    if (string == nullptr) {
        if (fallible) return nullptr;
        abort();
    }
    mal_string_init_flat(string, MAL_STRING_STORAGE_INLINE, true, length);
    mal_string_copy_inline_latin1(mal_string_inline_latin1(string), units, length);
    MAL_PERF_COUNT(string_inline_allocations);
    MAL_PERF_ADD(string_hash_code_units, length);
    string->hash =
        mal_string_hash_short(MAL_STRING_HASH_SHORT_SEED, units, length, true) & MAL_STRING_HASH_MASK;
    string->hash_valid = true;
    u64 packed = mal_tiny_string_pack(units, length);
    usize index = mal_tiny_string_index(packed, length);
    mal_string_tiny_cache_store(cache, index, string);
    cache->units[index] = packed;
    cache->sizes[index] = (u8) (length + 1);
    return string;
}

typedef struct MalTinyStringCacheResult {
    MalString *string;
    bool hit;
} MalTinyStringCacheResult;

static MalTinyStringCacheResult mal_string_tiny_cache_get_latin1(
    MalHeap *heap, const u8 *units, usize length, bool fallible
) {
    MalString *cached = mal_vm_cached_tiny_string(mal_vm_from_heap(heap), units, length);
    if (cached != nullptr) return (MalTinyStringCacheResult) {.string = cached, .hit = true};
    return (MalTinyStringCacheResult) {
        .string = mal_string_tiny_cache_add(heap, units, length, fallible),
    };
}

static MalTinyStringCacheResult mal_string_tiny_cache_get_or_create(
    MalHeap *heap, const c16 *code_units, usize length
) {
    if (length > MAL_STRING_INLINE_CODE_UNITS) abort();
    u8 narrow[MAL_STRING_INLINE_CODE_UNITS];
    if (mal_string_tiny_narrow(code_units, narrow, length)) {
        return mal_string_tiny_cache_get_latin1(heap, narrow, length, false);
    }
    MalTinyStringCache *cache = mal_string_tiny_cache(heap);
    if (cache == nullptr) abort();
    u64 hash = mal_string_hash_code_units(code_units, length);
    usize index = (usize) hash & (MAL_TINY_STRING_CACHE_CAPACITY - 1);
    MalString *cached = cache->strings[index];
    if (cached != nullptr && cached->length == length && !cached->latin1 &&
        cached->storage < MAL_STRING_STORAGE_DEPENDENT) {
        const c16 *units = cached->storage == MAL_STRING_STORAGE_INLINE
            ? mal_string_inline_utf16(cached) : cached->code_units;
        if (memcmp(units, code_units, length * sizeof(c16)) == 0) {
            return (MalTinyStringCacheResult) {.string = cached, .hit = true};
        }
    }
    MalString *string = mal_heap_alloc(heap, sizeof(MalString), MAL_HEAP_STRING);
    mal_string_init_flat(string, MAL_STRING_STORAGE_INLINE, false, length);
    memcpy(mal_string_inline_utf16(string), code_units, length * sizeof(c16));
    MAL_PERF_COUNT(string_inline_allocations);
    string->hash = hash;
    string->hash_valid = true;
    mal_string_tiny_cache_store(cache, index, string);
    cache->sizes[index] = 0;
    return (MalTinyStringCacheResult) {.string = string, .hit = false};
}

void mal_string_tiny_cache_promote(MalHeap *heap, const MalString *entry, MalString *atom) {
    // A cached width is part of what a lookup finds, so an atom only replaces an entry of its own.
    if (atom == nullptr || atom->latin1 != entry->latin1 || atom->length > MAL_STRING_INLINE_CODE_UNITS
        || (atom->storage != MAL_STRING_STORAGE_INLINE
            && atom->storage != MAL_STRING_STORAGE_OWNED
            && atom->storage != MAL_STRING_STORAGE_PREPARED_UTF8
            && atom->storage != MAL_STRING_STORAGE_EXTERNAL)) {
        return;
    }
    MalTinyStringCache *cache = mal_vm_from_heap(heap)->tiny_string_cache;
    if (cache == nullptr) return;
    MalStringSegment segment;
    if (!mal_string_try_get_segment(atom, 0, atom->length, &segment)) return;
    usize index = segment.latin1
        ? mal_tiny_string_index(
            mal_tiny_string_pack(segment.latin1_units, segment.length), segment.length)
        : (usize) mal_string_hash(atom) & (MAL_TINY_STRING_CACHE_CAPACITY - 1);
    if (cache->strings[index] != entry) return;
    mal_string_tiny_cache_store(cache, index, atom);
}

static void mal_string_init_copy_with_width(
    MalHeap *heap, MalString *string, const c16 *code_units, usize length, bool latin1
) {
    if (length <= (latin1 ? MAL_STRING_INLINE_LATIN1_CODE_UNITS : MAL_STRING_INLINE_CODE_UNITS)) {
        mal_string_init_inline(string, code_units, length, latin1);
        return;
    }
    mal_string_init_flat(string, MAL_STRING_STORAGE_OWNED, latin1, length);
    if (latin1) {
        u8 *owned = mal_heap_alloc_raw_profiled(heap, length, MAL_PROFILE_ALLOCATION_FAMILY_STRING);
        for (usize i = 0; i < length; i++) owned[i] = (u8) code_units[i];
        string->latin1_units = owned;
    } else {
        c16 *owned = mal_heap_alloc_raw_profiled(heap, sizeof(c16) * length, MAL_PROFILE_ALLOCATION_FAMILY_STRING);
        memcpy(owned, code_units, sizeof(c16) * length);
        string->code_units = owned;
    }
}

void mal_string_init_copy(MalHeap *heap, MalString *string, const c16 *code_units, usize length) {
    mal_string_require_valid_length(length);
    mal_string_init_copy_with_width(heap, string, code_units, length,
        mal_utf16_units_fit_latin1(code_units, length));
}

const u8 *mal_string_prepare_ascii_cstr(MalHeap *heap, MalString *string) {
    if (!string->latin1) return nullptr;
    uptr reuse = MAL_STRING_ASCII_SEEN;
    if (string->storage != MAL_STRING_STORAGE_OWNED) {
        if (string->storage != MAL_STRING_STORAGE_PREPARED_UTF8
            || string->ffi_utf8_state < MAL_STRING_ASCII_SEEN
            || (string->ffi_utf8_state & 1) == 0) return nullptr;
        reuse = string->ffi_utf8_state + 2;
    }
    usize capacity = mal_heap_raw_capacity(heap, string->latin1_units);
    if (capacity <= string->length) {
        // Delay size-class growth until repeated copies can amortize a managed allocation.
        usize terminated = (usize) string->length + 1;
        if (reuse <= MAL_STRING_ASCII_REUSED && mal_heap_allocation_charge(terminated) > capacity + 1) {
            string->ffi_utf8_state = reuse;
            mal_string_set_storage(string, MAL_STRING_STORAGE_PREPARED_UTF8);
            return nullptr;
        }
        u8 *grown = mal_heap_try_realloc_raw_profiled(
            heap, (void *) string->latin1_units, terminated, MAL_PROFILE_ALLOCATION_FAMILY_STRING);
        if (grown == nullptr) return nullptr;
        string->latin1_units = grown;
    }
    ((u8 *) string->latin1_units)[string->length] = 0;
    string->ffi_utf8_state = 0;
    mal_string_set_storage(string, MAL_STRING_STORAGE_PREPARED_UTF8);
    return string->latin1_units;
}

const MalStringUtf8 *mal_string_prepare_ffi_utf8(
    MalHeap *heap, MalString *string, const u8 *bytes, usize length, bool has_nul) {
    if (string->storage == MAL_STRING_STORAGE_OWNED) {
        string->ffi_utf8_state = MAL_STRING_UTF8_SEEN;
        mal_string_set_storage(string, MAL_STRING_STORAGE_PREPARED_UTF8);
        return nullptr;
    }
    if (string->storage != MAL_STRING_STORAGE_PREPARED_UTF8 || string->ffi_utf8_state != MAL_STRING_UTF8_SEEN)
        return nullptr;
    if (length > SIZE_MAX - offsetof(MalStringUtf8, data) - 1) return nullptr;
    MalStringUtf8 *encoded = mal_heap_try_alloc_raw_profiled(
        heap, offsetof(MalStringUtf8, data) + length + 1, MAL_PROFILE_ALLOCATION_FAMILY_STRING);
    if (encoded == nullptr) return nullptr;
    encoded->length = length;
    encoded->has_nul = has_nul;
    memcpy(encoded->data, bytes, length + 1);
    string->ffi_utf8_state = (uptr) encoded;
    mal_string_set_storage(string, MAL_STRING_STORAGE_PREPARED_UTF8);
    return encoded;
}

usize mal_string_retained_capacity(MalHeap *heap, const MalString *string) {
    usize bytes = mal_heap_raw_capacity(heap, string->code_units);
    MalStringUtf8 *encoded = mal_string_ffi_utf8_cache(string);
    if (encoded != nullptr) bytes += mal_heap_raw_capacity(heap, encoded);
    return bytes;
}

static void mal_string_init_external_units(MalString *string, const c16 *code_units, usize length) {
    mal_string_require_valid_length(length);
    mal_string_init_flat(string, MAL_STRING_STORAGE_EXTERNAL, false, length);
    string->code_units = code_units;
}

void mal_string_init_external(MalString *string, const c16 *code_units, usize length) {
    mal_heap_header_init(&string->header, MAL_HEAP_STRING, MAL_HEAP_STORAGE_DYNAMIC, 0, false);
    mal_string_init_external_units(string, code_units, length);
}

void mal_string_init_external_latin1(MalString *string, const u8 *units, usize length) {
    mal_heap_header_init(&string->header, MAL_HEAP_STRING, MAL_HEAP_STORAGE_DYNAMIC, 0, false);
    mal_string_require_valid_length(length);
    mal_string_init_flat(string, MAL_STRING_STORAGE_EXTERNAL, true, length);
    string->latin1_units = units;
}

MalString *mal_string_new_copy(MalHeap *heap, const c16 *code_units, usize length) {
    mal_string_require_valid_length(length);
    if (length <= MAL_STRING_INLINE_CODE_UNITS) {
        MalTinyStringCacheResult result =
            mal_string_tiny_cache_get_or_create(heap, code_units, length);
        if (!result.hit) {
            MAL_PERF_COUNT(string_allocations);
            MAL_PERF_COUNT(string_copy_allocations);
            MAL_PERF_ADD(string_copy_code_units, length);
        }
        return result.string;
    }
    MAL_PERF_COUNT(string_allocations);
    MAL_PERF_COUNT(string_copy_allocations);
    MAL_PERF_ADD(string_copy_code_units, length);
    bool latin1 = mal_utf16_units_fit_latin1(code_units, length);
    MalString *string = mal_string_new_cell_copy(heap, code_units, length, latin1);
    if (string != nullptr) return string;
    string = mal_heap_alloc(heap, sizeof(MalString), MAL_HEAP_STRING);
    mal_string_init_copy_with_width(heap, string, code_units, length, latin1);

    return string;
}

MalString *mal_string_new_external(MalHeap *heap, const c16 *code_units, usize length) {
    mal_string_require_valid_length(length);
    MAL_PERF_COUNT(string_allocations);
    MalString *string = mal_heap_alloc(heap, sizeof(MalString), MAL_HEAP_STRING);
    mal_string_init_external_units(string, code_units, length);

    return string;
}

#define MAL_STRING_SLICE_SMALL_PARENT_CODE_UNITS ((usize) 4096)
#define MAL_STRING_SLICE_MAX_RETAINED_RATIO ((usize) 8)
/*
 * A longer slice may keep more alive, since what it takes to copy grows with it: a parser that
 * matches a pattern against the rest of its input would copy up to an eighth of that each time.
 */
#define MAL_STRING_SLICE_LONG_CODE_UNITS ((usize) 4096)
#define MAL_STRING_SLICE_LONG_MAX_RETAINED_RATIO ((usize) 64)

static MalStringSegment mal_string_leaf_segment(
    const MalString *string, usize offset, usize length
) {
    MalStringSegment segment = {.latin1 = string->latin1, .length = length};
    if (string->latin1) {
        segment.latin1_units = (string->storage == MAL_STRING_STORAGE_INLINE
            ? mal_string_inline_latin1(string) : string->latin1_units) + offset;
    } else {
        segment.utf16_units = (string->storage == MAL_STRING_STORAGE_INLINE
            ? mal_string_inline_utf16(string) : string->code_units) + offset;
    }
    return segment;
}

bool mal_string_try_get_segment(
    const MalString *string, usize offset, usize length, MalStringSegment *segment
) {
    usize end;
    if (string == nullptr || segment == nullptr ||
        !mal_checked_size_add(offset, length, string->length, &end)) abort();
    if (length == 0) {
        *segment = (MalStringSegment) {
            .latin1 = true, .length = 0, .latin1_units = mal_string_inline_latin1(string),
        };
        return true;
    }
    for (;;) {
        if (string->storage == MAL_STRING_STORAGE_DEPENDENT) {
            offset += string->slice_offset;
            string = string->parent;
        } else if (string->storage == MAL_STRING_STORAGE_CONS) {
            usize left_length = string->left->length;
            if (offset >= left_length) {
                offset -= left_length;
                string = string->right;
            } else if (length <= left_length - offset) {
                string = string->left;
            } else {
                return false;
            }
        } else {
            *segment = mal_string_leaf_segment(string, offset, length);
            return true;
        }
    }
}

MalStringSegment mal_string_edge_segment(
    const MalString *string, usize offset, usize length, bool reverse
) {
    usize index = reverse ? offset + length - 1 : offset;
    for (;;) {
        if (string->storage == MAL_STRING_STORAGE_DEPENDENT) {
            index += string->slice_offset;
            string = string->parent;
        } else if (string->storage == MAL_STRING_STORAGE_CONS) {
            usize left_length = string->left->length;
            if (index >= left_length) {
                index -= left_length;
                if (reverse && length > index + 1) length = index + 1;
                string = string->right;
            } else {
                if (!reverse && length > left_length - index) length = left_length - index;
                string = string->left;
            }
        } else {
            return mal_string_leaf_segment(string, reverse ? index + 1 - length : index, length);
        }
    }
}

static void mal_string_iterator_push(MalStringIterator *iterator, MalStringIteratorPart part) {
    if (part.length == 0) return;
    if (iterator->count == iterator->capacity) {
        usize capacity;
        if (!mal_checked_size_growth(iterator->capacity, iterator->count + 1,
                16, MAL_STRING_MAX_CODE_UNITS, &capacity)) abort();
        MalStringIteratorPart *grown;
        if (iterator->owner != nullptr) {
            bool inline_stack = iterator->stack == iterator->inline_stack;
            grown = gc_realloc_raw_profiled(mal_gc_current_heap(),
                inline_stack ? nullptr : iterator->stack, sizeof(*grown) * capacity,
                MAL_PROFILE_ALLOCATION_FAMILY_ITERATOR);
            if (inline_stack) memcpy(grown, iterator->stack, sizeof(*grown) * iterator->count);
        } else if (iterator->stack == iterator->inline_stack) {
            grown = malloc(sizeof(*grown) * capacity);
            if (grown != nullptr) memcpy(grown, iterator->stack, sizeof(*grown) * iterator->count);
        } else {
            grown = realloc(iterator->stack, sizeof(*grown) * capacity);
        }
        if (grown == nullptr) abort();
        iterator->stack = grown;
        iterator->capacity = capacity;
    }
    iterator->stack[iterator->count++] = part;
    if (iterator->owner != nullptr) {
        mal_gc_card(iterator->owner, mal_value_from_string((MalString *) part.string));
    }
}

void mal_string_iterator_init(
    MalStringIterator *iterator, const MalString *string, usize offset, usize length
) {
    usize end;
    if (string == nullptr || !mal_checked_size_add(offset, length, string->length, &end)) abort();
    iterator->stack = iterator->inline_stack;
    iterator->count = 0;
    iterator->capacity = sizeof(iterator->inline_stack) / sizeof(iterator->inline_stack[0]);
    iterator->reverse = false;
    iterator->owner = nullptr;
    iterator->current = (MalStringIteratorPart) {0};
    mal_string_iterator_push(iterator, (MalStringIteratorPart) {
        .string = string, .offset = offset, .length = length,
    });
}

void mal_string_iterator_init_reverse(
    MalStringIterator *iterator, const MalString *string, usize offset, usize length
) {
    mal_string_iterator_init(iterator, string, offset, length);
    iterator->reverse = true;
}

bool mal_string_iterator_next(MalStringIterator *iterator, MalStringSegment *segment) {
    if (iterator->count == 0) return false;
    MalStringIteratorPart part = iterator->stack[--iterator->count];
    if (iterator->owner != nullptr) {
        mal_gc_write_barrier(mal_value_from_string((MalString *) part.string));
    }
    for (;;) {
        const MalString *string = part.string;
        MAL_PERF_COUNT(string_iterator_nodes);
        if (string->storage == MAL_STRING_STORAGE_DEPENDENT) {
            part.offset += string->slice_offset;
            part.string = string->parent;
            continue;
        }
        if (string->storage == MAL_STRING_STORAGE_CONS) {
            usize left_length = string->left->length;
            if (part.offset >= left_length) {
                part.offset -= left_length;
                part.string = string->right;
                continue;
            }
            usize available = left_length - part.offset;
            if (part.length > available) {
                if (iterator->reverse) {
                    mal_string_iterator_push(iterator, (MalStringIteratorPart) {
                        .string = string->left, .offset = part.offset, .length = available,
                    });
                    part.string = string->right;
                    part.offset = 0;
                    part.length -= available;
                    continue;
                }
                mal_string_iterator_push(iterator, (MalStringIteratorPart) {
                    .string = string->right, .offset = 0, .length = part.length - available,
                });
                part.length = available;
            }
            part.string = string->left;
            continue;
        }
        *segment = mal_string_leaf_segment(string, part.offset, part.length);
        if (iterator->owner != nullptr) {
            if (iterator->current.string != nullptr) {
                mal_gc_write_barrier(mal_value_from_string((MalString *) iterator->current.string));
            }
            mal_gc_card(iterator->owner, mal_value_from_string((MalString *) part.string));
        }
        iterator->current = part;
        return true;
    }
}

void mal_string_iterator_dispose(MalStringIterator *iterator) {
    if (iterator->stack != iterator->inline_stack) free(iterator->stack);
    iterator->stack = iterator->inline_stack;
    iterator->count = 0;
    iterator->capacity = sizeof(iterator->inline_stack) / sizeof(iterator->inline_stack[0]);
}

MalStringCursor *mal_string_cursor_new(MalHeap *heap, const MalString *string) {
    MalStringCursor *cursor = mal_heap_alloc(heap, sizeof(*cursor), MAL_HEAP_STRING_CURSOR);
    cursor->iterator = mal_heap_alloc_raw_profiled(heap, sizeof(*cursor->iterator),
        MAL_PROFILE_ALLOCATION_FAMILY_ITERATOR);
    mal_string_iterator_init(cursor->iterator, string, 0, string->length);
    cursor->iterator->owner = &cursor->header;
    cursor->local = 0;
    cursor->position = 0;
    cursor->length = string->length;
    cursor->scratch = nullptr;
    mal_gc_card(&cursor->header, mal_value_from_string((MalString *) string));
    return cursor;
}

bool mal_string_cursor_segment(MalStringCursor *cursor, MalStringSegment *segment) {
    if (cursor->iterator == nullptr || cursor->position == cursor->length) return false;
    MalStringIterator *iterator = cursor->iterator;
    if (cursor->local == iterator->current.length) {
        if (!mal_string_iterator_next(iterator, segment)) abort();
        cursor->local = 0;
    }
    // Only identities survive reentry: materialization can replace a leaf's payload.
    *segment = mal_string_leaf_segment(iterator->current.string,
        iterator->current.offset + cursor->local, iterator->current.length - cursor->local);
    return true;
}

void mal_string_cursor_consume(MalStringCursor *cursor, usize count) {
    if (cursor->iterator == nullptr ||
        count > cursor->iterator->current.length - cursor->local) abort();
    cursor->local += count;
    cursor->position += count;
}

void mal_string_cursor_dispose(MalStringCursor *cursor) {
    MalHeap *heap = mal_gc_current_heap();
    if (cursor->iterator != nullptr) {
        MalStringIterator *iterator = cursor->iterator;
        if (iterator->owner != nullptr) {
            if (iterator->current.string != nullptr) {
                mal_gc_write_barrier(mal_value_from_string((MalString *) iterator->current.string));
            }
            for (usize i = 0; i < iterator->count; i++) {
                mal_gc_write_barrier(mal_value_from_string((MalString *) iterator->stack[i].string));
            }
        }
        if (iterator->stack != iterator->inline_stack) gc_free_raw(heap, iterator->stack);
        gc_free_raw(heap, iterator);
        cursor->iterator = nullptr;
    }
    gc_free_raw(heap, cursor->scratch);
    cursor->scratch = nullptr;
}

static void mal_string_copy_segment_to(const MalStringSegment *segment, c16 *destination) {
    if (segment->length == 0) return;
    if (segment->latin1) {
        for (usize i = 0; i < segment->length; i++) destination[i] = segment->latin1_units[i];
    } else {
        memcpy(destination, segment->utf16_units, segment->length * sizeof(c16));
    }
}

void mal_string_copy_range_to(MalString *string, usize offset, usize length, c16 *destination) {
    if (length != 0 && destination == nullptr) abort();
    MalStringSegment segment;
    if (mal_string_try_get_segment(string, offset, length, &segment)) {
        mal_string_copy_segment_to(&segment, destination);
        return;
    }
    MalStringIterator iterator;
    mal_string_iterator_init(&iterator, string, offset, length);
    while (mal_string_iterator_next(&iterator, &segment)) {
        mal_string_copy_segment_to(&segment, destination);
        destination += segment.length;
    }
    mal_string_iterator_dispose(&iterator);
}

static void mal_string_copy_segment_latin1_to(const MalStringSegment *segment, u8 *destination) {
    if (segment->latin1) {
        if (segment->length != 0) memcpy(destination, segment->latin1_units, segment->length);
    } else {
        for (usize i = 0; i < segment->length; i++) destination[i] = (u8) segment->utf16_units[i];
    }
}

/** Copy a Latin-1 range of any string, narrowing the units of UTF-16 leaves. */
static void mal_string_copy_narrow_range_to(
    MalString *string, usize offset, usize length, u8 *destination
) {
    MalStringSegment segment;
    MalStringIterator iterator;
    mal_string_iterator_init(&iterator, string, offset, length);
    while (mal_string_iterator_next(&iterator, &segment)) {
        mal_string_copy_segment_latin1_to(&segment, destination);
        destination += segment.length;
    }
    mal_string_iterator_dispose(&iterator);
}

static void mal_string_copy_narrow_contents(const MalString *string, u8 *destination) {
    MalStringSegment segment;
    if (mal_string_try_get_segment(string, 0, string->length, &segment)) {
        mal_string_copy_segment_latin1_to(&segment, destination);
        return;
    }
    MalStringIterator iterator;
    mal_string_iterator_init(&iterator, string, 0, string->length);
    while (mal_string_iterator_next(&iterator, &segment)) {
        mal_string_copy_segment_latin1_to(&segment, destination);
        destination += segment.length;
    }
    mal_string_iterator_dispose(&iterator);
}

void mal_string_copy_latin1_to(const MalString *string, u8 *destination) {
    if (!string->latin1) abort();
    const u8 *units = mal_string_contiguous_latin1(string);
    if (units != nullptr && string->length <= MAL_STRING_INLINE_LATIN1_CODE_UNITS) {
        mal_string_copy_inline_latin1(destination, units, string->length);
        return;
    }
    mal_string_copy_narrow_contents(string, destination);
}

static bool mal_string_range_is_latin1(MalString *string, usize offset, usize length) {
    if (string->latin1) return true;
    MalStringSegment segment;
    if (mal_string_try_get_segment(string, offset, length, &segment)) {
        return segment.latin1 || mal_utf16_units_fit_latin1(segment.utf16_units, segment.length);
    }
    MalStringIterator iterator;
    mal_string_iterator_init(&iterator, string, offset, length);
    bool latin1 = true;
    while (mal_string_iterator_next(&iterator, &segment)) {
        if (!segment.latin1 && !mal_utf16_units_fit_latin1(segment.utf16_units, segment.length)) {
            latin1 = false;
            break;
        }
    }
    mal_string_iterator_dispose(&iterator);
    return latin1;
}

static void mal_string_copy_flat_part_latin1(const MalString *string, u8 *destination) {
    if (string->length == 0) return;
    MalStringSegment segment = mal_string_leaf_segment(string, 0, string->length);
    mal_string_copy_latin1_units(destination, segment.latin1_units, segment.length);
}

#define MAL_STRING_PARTS_ROPE_MIN_LENGTH 65536

// A null string slot writes its int32 digits backwards into the fresh result.
static MalString *mal_string_copy_numbered_parts(
    MalHeap *heap, MalString *const *parts, const MalValue *values,
    usize count, usize length, bool flat_latin1
) {
    bool latin1 = true;
    for (usize i = 0; !flat_latin1 && i < count && latin1; i++)
        if (parts[i] != nullptr)
            latin1 = mal_string_range_is_latin1(parts[i], 0, parts[i]->length);
    MalString *cell = mal_string_new_cell(heap, length, latin1);
    void *units;
    if (cell == nullptr) {
        units = mal_heap_alloc_raw_profiled(heap, length * (latin1 ? 1 : sizeof(c16)),
            MAL_PROFILE_ALLOCATION_FAMILY_STRING);
    } else {
        units = latin1 ? (void *) mal_string_inline_latin1(cell) : (void *) mal_string_inline_utf16(cell);
    }
    u8 *bytes = units;
    c16 *wide = units;
    usize offset = length;
    for (usize i = count; i-- > 0;) {
        MalString *part = parts[i];
        if (part != nullptr) {
            offset -= part->length;
            if (flat_latin1) mal_string_copy_flat_part_latin1(part, bytes + offset);
            else if (latin1) mal_string_copy_narrow_contents(part, bytes + offset);
            else mal_string_copy_range_to(part, 0, part->length, wide + offset);
        } else {
            i32 number = mal_value_to_i32(values[i]);
            if (latin1) {
                offset = (usize) (mal_number_write_int32_digits(number, bytes + offset) - bytes);
            } else {
                u8 digits[11];
                const u8 *end = digits + sizeof(digits);
                const u8 *start = mal_number_write_int32_digits(number, digits + sizeof(digits));
                while (start != end) wide[--offset] = *--end;
            }
        }
    }
    if (cell != nullptr) {
        MAL_PERF_COUNT(string_allocations);
        MAL_PERF_COUNT(string_inline_concat_results);
        return cell;
    }
    return latin1 ? mal_string_new_latin1_owned(heap, bytes, length)
        : mal_string_new_utf16_owned(heap, wide, length);
}

MalString *mal_string_try_copy_int32_parts(MalHeap *heap, const MalValue *values, i32 count) {
    if (count < 2 || count > MAL_STRING_CONCAT_MAX_INPUTS) abort();
    MalString *parts[MAL_STRING_CONCAT_MAX_INPUTS];
    usize length = 0;
    bool flat_latin1 = true;
    for (i32 i = 0; i < count; i++) {
        if (mal_value_is_string(values[i])) {
            MalString *part = parts[i] = mal_value_to_string(values[i]);
            length += part->length;
            flat_latin1 = flat_latin1 && part->latin1 && part->storage < MAL_STRING_STORAGE_DEPENDENT;
        } else if (mal_value_is_int32(values[i])) {
            parts[i] = nullptr;
            length += mal_number_int32_decimal_length(mal_value_to_i32(values[i]));
        } else return nullptr;
        if (length >= MAL_STRING_PARTS_ROPE_MIN_LENGTH) return nullptr;
    }
    return mal_string_copy_numbered_parts(heap, parts, values, (usize) count, length, flat_latin1);
}

static bool mal_string_build_parts(
    MalHeap *heap, MalString *const *parts, usize count, bool template, MalString **out
) {
    if (count == 0 || parts == nullptr || out == nullptr) abort();
    usize length = 0, nonempty_count = 0;
    MalString *nonempty = parts[0];
    bool flat_latin1 = true;
    for (usize i = 0; i < count; i++) {
        usize part_length = mal_string_length(parts[i]);
        if (!mal_checked_size_add(length, part_length, MAL_STRING_MAX_CODE_UNITS, &length)) return false;
        flat_latin1 = flat_latin1 && parts[i]->latin1 &&
            parts[i]->storage < MAL_STRING_STORAGE_DEPENDENT;
        if (part_length != 0) {
            nonempty = parts[i];
            nonempty_count++;
        }
    }
    if (nonempty_count <= 1) {
        *out = nonempty;
        return true;
    }
    if (length >= MAL_STRING_PARTS_ROPE_MIN_LENGTH ||
            (template && length > MAL_STRING_SHORT_CONCAT_MAX)) {
        // Append buffers suit medium results, but can materialize the full
        // logical length of a large rope that a template otherwise shares.
        bool append = template && length < MAL_STRING_PARTS_ROPE_MIN_LENGTH;
        MalValue rooted = mal_value_from_string(parts[0]);
        MalRootSpan span;
        mal_gc_root(&span, &rooted, 1);
        MalString *result = nullptr;
        for (usize i = 0; i < count; i++) {
            if (parts[i]->length == 0) continue;
            if (result == nullptr) result = parts[i];
            else {
                bool joined = append ? mal_string_append_checked(heap, result, parts[i], &result)
                    : mal_string_new_cons_checked(heap, result, parts[i], &result);
                if (!joined) abort();
            }
            rooted = mal_value_from_string(result);
        }
        mal_gc_unroot(&span);
        *out = result;
        return true;
    }
    bool latin1 = true;
    for (usize i = 0; !flat_latin1 && i < count && latin1; i++)
        latin1 = mal_string_range_is_latin1(parts[i], 0, mal_string_length(parts[i]));
    MalString *string = mal_string_new_cell(heap, length, latin1);
    if (string != nullptr) {
        usize offset = 0;
        for (usize i = 0; i < count; i++) {
            if (flat_latin1)
                mal_string_copy_flat_part_latin1(parts[i], mal_string_inline_latin1(string) + offset);
            else if (latin1)
                mal_string_copy_narrow_contents(parts[i], mal_string_inline_latin1(string) + offset);
            else
                mal_string_copy_range_to(parts[i], 0, mal_string_length(parts[i]), mal_string_inline_utf16(string) + offset);
            offset += mal_string_length(parts[i]);
        }
        MAL_PERF_COUNT(string_allocations);
        MAL_PERF_COUNT(string_inline_concat_results);
        *out = string;
        return true;
    }
    if (latin1) {
        u8 *units = mal_heap_alloc_raw_profiled(heap, length, MAL_PROFILE_ALLOCATION_FAMILY_STRING);
        usize offset = 0;
        for (usize i = 0; i < count; i++) {
            if (flat_latin1)
                mal_string_copy_flat_part_latin1(parts[i], units + offset);
            else
                mal_string_copy_narrow_contents(parts[i], units + offset);
            offset += mal_string_length(parts[i]);
        }
        *out = mal_string_new_latin1_owned(heap, units, length);
    } else {
        c16 *units = mal_heap_alloc_raw_profiled(heap, sizeof(c16) * length, MAL_PROFILE_ALLOCATION_FAMILY_STRING);
        usize offset = 0;
        for (usize i = 0; i < count; i++) {
            mal_string_copy_range_to(parts[i], 0, mal_string_length(parts[i]), units + offset);
            offset += mal_string_length(parts[i]);
        }
        *out = mal_string_new_utf16_owned(heap, units, length);
    }
    return true;
}

bool mal_string_new_parts_checked(
    MalHeap *heap, MalString *const *parts, usize count, MalString **out
) {
    return mal_string_build_parts(heap, parts, count, false, out);
}

bool mal_string_new_template_parts_checked(
    MalHeap *heap, MalString *const *parts, usize count, MalString **out
) {
    return mal_string_build_parts(heap, parts, count, true, out);
}

MalString *mal_string_new_utf16_owned(MalHeap *heap, const c16 *units, usize length) {
    mal_string_require_valid_length(length);
    if (length <= MAL_STRING_INLINE_CODE_UNITS) {
        MalString *string = mal_string_new_copy(heap, units, length);
        gc_free_raw(heap, (void *) units);
        return string;
    }
    MAL_PERF_COUNT(string_allocations);
    MAL_PERF_COUNT(string_owned_allocations);
    MAL_PERF_ADD(string_owned_code_units, length);
    MalString *string = mal_heap_alloc(heap, sizeof(MalString), MAL_HEAP_STRING);
    mal_string_init_flat(string, MAL_STRING_STORAGE_OWNED, false, length);
    string->code_units = units;
    return string;
}

static MalString *mal_string_copy_range(
    MalHeap *heap, MalString *parent, usize offset, usize length
) {
    MalStringSegment segment;
    if (mal_string_try_get_segment(parent, offset, length, &segment)) {
        return segment.latin1
            ? mal_string_new_latin1_copy(heap, segment.latin1_units, length)
            : mal_string_new_copy(heap, segment.utf16_units, length);
    }
    if (length <= MAL_STRING_INLINE_LATIN1_CODE_UNITS) {
        c16 units[MAL_STRING_INLINE_LATIN1_CODE_UNITS];
        mal_string_copy_range_to(parent, offset, length, units);
        return mal_string_new_copy(heap, units, length);
    }
    bool latin1 = mal_string_range_is_latin1(parent, offset, length);
    MalString *cell = mal_string_new_cell(heap, length, latin1);
    if (cell != nullptr) {
        MAL_PERF_COUNT(string_allocations);
        MAL_PERF_COUNT(string_copy_allocations);
        MAL_PERF_ADD(string_copy_code_units, length);
        if (latin1) mal_string_copy_narrow_range_to(parent, offset, length, mal_string_inline_latin1(cell));
        else mal_string_copy_range_to(parent, offset, length, mal_string_inline_utf16(cell));
        return cell;
    }
    if (latin1) {
        u8 *units = mal_heap_alloc_raw_profiled(heap, length, MAL_PROFILE_ALLOCATION_FAMILY_STRING);
        mal_string_copy_narrow_range_to(parent, offset, length, units);
        return mal_string_new_latin1_owned(heap, units, length);
    }
    c16 *units = mal_heap_alloc_raw_profiled(heap, sizeof(c16) * length, MAL_PROFILE_ALLOCATION_FAMILY_STRING);
    mal_string_copy_range_to(parent, offset, length, units);
    return mal_string_new_utf16_owned(heap, units, length);
}

static MalString *mal_string_new_dependent_resolved(
    MalHeap *heap, MalString *parent, usize offset, usize length
) {
    if (parent->storage == MAL_STRING_STORAGE_CONS ||
        parent->storage == MAL_STRING_STORAGE_DEPENDENT) abort();
    MAL_PERF_COUNT(string_allocations);
    MalString *string = mal_heap_alloc_uninitialized(heap, sizeof(MalString), MAL_HEAP_STRING);
    mal_string_init_flat(string, MAL_STRING_STORAGE_DEPENDENT, parent->latin1, length);
    string->parent = parent;
    string->slice_offset = (u32) offset;
    mal_gc_card(&string->header, mal_value_from_string(parent));
    if (mal_gc_marking_active) mal_gc_satb_record(mal_value_from_string(parent));
    return string;
}

MalString *mal_string_new_slice(MalHeap *heap, MalString *parent, usize offset, usize length) {
    if (parent == nullptr) abort();
    MAL_PERF_COUNT(string_slice_calls);
    usize end;
    if (!mal_checked_size_add(offset, length, parent->length, &end)) abort();
    if (length == 0) {
        return mal_string_new_ascii(heap, "", 0);
    }
    if (offset == 0 && length == parent->length) {
        return parent;
    }
    if (length <= MAL_STRING_INLINE_LATIN1_CODE_UNITS) {
        return mal_string_copy_range(heap, parent, offset, length);
    }

    // Resolve offsets and contained rope branches before choosing the retained
    // flat parent. Offsets remain valid if that parent's storage is widened.
    for (;;) {
        if (parent->storage == MAL_STRING_STORAGE_DEPENDENT) {
            offset += parent->slice_offset;
            parent = parent->parent;
        } else if (parent->storage == MAL_STRING_STORAGE_CONS) {
            usize left_length = parent->left->length;
            if (offset >= left_length) {
                offset -= left_length;
                parent = parent->right;
            } else if (length <= left_length - offset) {
                parent = parent->left;
            } else {
                break;
            }
        } else {
            break;
        }
    }
    if (offset == 0 && length == parent->length && parent->storage != MAL_STRING_STORAGE_BUILDER) {
        return parent;
    }
    // A cross-leaf view could retain arbitrarily many earlier slices despite a
    // bounded logical parent length, as in repeated append-and-trim windows.
    if (parent->storage == MAL_STRING_STORAGE_CONS) {
        return mal_string_copy_range(heap, parent, offset, length);
    }
    usize retained_units = parent->length;
    if (mal_string_ffi_utf8_cache(parent) != nullptr) {
        usize unit_size = parent->latin1 ? 1 : sizeof(c16);
        retained_units = (mal_string_retained_capacity(heap, parent) + unit_size - 1) / unit_size;
    }
    usize ratio = length < MAL_STRING_SLICE_LONG_CODE_UNITS
        ? MAL_STRING_SLICE_MAX_RETAINED_RATIO : MAL_STRING_SLICE_LONG_MAX_RETAINED_RATIO;
    bool use_dependent = parent->storage == MAL_STRING_STORAGE_EXTERNAL ||
        retained_units <= MAL_STRING_SLICE_SMALL_PARENT_CODE_UNITS || length >= (retained_units + ratio - 1) / ratio;
    if (!use_dependent) {
        return mal_string_copy_range(heap, parent, offset, length);
    }
    MAL_PERF_COUNT(string_slice_dependent_results);
    return mal_string_new_dependent_resolved(heap, parent, offset, length);
}

static u64 mal_string_hash_continue(u64 hash, const MalString *string, bool long_hash);

/*
 * Gives `string`, which is `left + right`, its hash when the one of `left` is known. A key that
 * grows and is looked up after every append would otherwise be hashed from the start each time.
 */
static inline void mal_string_carry_hash(MalString *string, const MalString *left, const MalString *right) {
    if (!left->hash_valid) return;
    bool long_hash = string->length >= MAL_STRING_LONG_HASH_THRESHOLD;
    if ((left->length >= MAL_STRING_LONG_HASH_THRESHOLD) != long_hash) return;
    string->hash = mal_string_hash_continue(left->hash, right, long_hash) & MAL_STRING_HASH_MASK;
    string->hash_valid = true;
}

static MalString *mal_string_new_cons_node(MalHeap *heap, MalString *left, MalString *right) {
    usize length = left->length + right->length;
    MAL_PERF_COUNT(string_cons_allocations);
    MAL_PERF_COUNT(string_allocations);
    MalString *string = mal_heap_alloc(heap, sizeof(MalString), MAL_HEAP_STRING);
    mal_string_init_flat(string, MAL_STRING_STORAGE_CONS, left->latin1 && right->latin1, length);
    string->left = left;
    string->right = right;
    MalValue left_value = mal_value_from_string(left);
    MalValue right_value = mal_value_from_string(right);
    mal_gc_card(&string->header, left_value);
    mal_gc_card(&string->header, right_value);
    if (mal_gc_marking_active) {
        // Black allocation during an incremental mark must publish both new edges.
        mal_gc_satb_record(left_value);
        mal_gc_satb_record(right_value);
    }
    return string;
}

static MalString *mal_string_join(MalHeap *heap, MalString *left, MalString *right);

static void mal_string_split(
    MalHeap *heap, MalString *string, usize offset, MalString **left_out, MalString **right_out
) {
    if (offset == 0 || offset >= string->length) abort();
    if (string->storage != MAL_STRING_STORAGE_CONS) {
        *left_out = mal_string_new_slice(heap, string, 0, offset);
        *right_out = mal_string_new_slice(heap, string, offset, string->length - offset);
        return;
    }
    usize left_length = string->left->length;
    if (offset == left_length) {
        *left_out = string->left;
        *right_out = string->right;
    } else if (offset < left_length) {
        MalString *middle;
        mal_string_split(heap, string->left, offset, left_out, &middle);
        *right_out = mal_string_join(heap, middle, string->right);
    } else {
        MalString *middle;
        mal_string_split(heap, string->right, offset - left_length, &middle, right_out);
        *left_out = mal_string_join(heap, string->left, middle);
    }
}

static usize mal_string_balanced_cut(
    const MalString *string, usize minimum, usize maximum, usize midpoint
) {
    usize base = 0;
    // Reuse an existing boundary anywhere in the middle half. Always cutting
    // at the exact midpoint would repeatedly split leaves and rebuild prefixes.
    while (string->storage == MAL_STRING_STORAGE_CONS) {
        usize boundary = base + string->left->length;
        if (boundary >= minimum && boundary <= maximum) return boundary;
        if (boundary < minimum) {
            base = boundary;
            string = string->right;
        } else {
            string = string->left;
        }
    }
    return midpoint;
}

static bool mal_string_is_balance_terminal(const MalString *string) {
    return string->storage != MAL_STRING_STORAGE_CONS ||
        string->length <= 2 * MAL_STRING_INLINE_LATIN1_CODE_UNITS;
}

static MalString *mal_string_join(MalHeap *heap, MalString *left, MalString *right) {
    usize length = left->length + right->length;
    usize maximum_child = length - (length + 3) / 4;
    // A <=32-unit subtree adds at most 31 edges; larger cons edges still shrink by 1/4.
    if (left->length > maximum_child && !mal_string_is_balance_terminal(left)) {
        if (left->left->storage != MAL_STRING_STORAGE_CONS &&
            left->left->length > maximum_child) {
            return mal_string_new_cons_node(heap, left->left,
                mal_string_join(heap, left->right, right));
        }
        MalString *prefix;
        MalString *middle;
        usize cut = mal_string_balanced_cut(
            left, length - maximum_child, maximum_child, length / 2);
        mal_string_split(heap, left, cut, &prefix, &middle);
        return mal_string_new_cons_node(heap, prefix, mal_string_join(heap, middle, right));
    }
    if (right->length > maximum_child && !mal_string_is_balance_terminal(right)) {
        if (right->right->storage != MAL_STRING_STORAGE_CONS &&
            right->right->length > maximum_child) {
            return mal_string_new_cons_node(heap,
                mal_string_join(heap, left, right->left), right->right);
        }
        MalString *middle;
        MalString *suffix;
        usize cut = mal_string_balanced_cut(right, length - maximum_child - left->length,
            maximum_child - left->length, length / 2 - left->length);
        mal_string_split(heap, right, cut, &middle, &suffix);
        return mal_string_new_cons_node(heap, mal_string_join(heap, left, middle), suffix);
    }
    return mal_string_new_cons_node(heap, left, right);
}

/* Repeated `s += piece` would otherwise rebalance the rope's spine on every append.
 * The longest prefix of an append buffer extends it in place and each result is
 * another dependent prefix; a branch from an older prefix stays a rope. */
#define MAL_STRING_APPEND_PIECE_MAX ((usize) 256)
#define MAL_STRING_APPEND_MIN_CAPACITY ((usize) 128)

static MalString *mal_string_new_append_buffer(MalHeap *heap, bool latin1, usize capacity) {
    void *units = mal_heap_alloc_raw_profiled(
        heap, capacity * (latin1 ? sizeof(u8) : sizeof(c16)), MAL_PROFILE_ALLOCATION_FAMILY_STRING);
    MAL_PERF_COUNT(string_owned_allocations);
    MAL_PERF_ADD(string_owned_code_units, capacity);
    MalString *buffer = mal_heap_alloc(heap, sizeof(MalString), MAL_HEAP_STRING);
    mal_string_init_flat(buffer, MAL_STRING_STORAGE_BUILDER, latin1, 0);
    buffer->code_units = units;
    buffer->hash = capacity;
    return buffer;
}

/*
 * The cases of mal_string_new_cons_checked and the append path. Each is out of line and
 * reached through a tail call: the short cases' unit buffers would otherwise put a stack
 * guard and every case's registers on the shared entry. They always succeed, and clang
 * would return that known result after an ordinary call, keeping a frame on the entry,
 * so the tail calls are forced and the cases share the entry's signature.
 */

// Whether `left + right` extends an append buffer: `left` is its longest prefix, or a
// rope with a second rope link, which distinguishes a growing chain from a short
// concatenation before paying for a backing buffer and dependent prefix.
static inline bool mal_string_appends(const MalString *left, const MalString *right) {
    if (left->storage == MAL_STRING_STORAGE_DEPENDENT) {
        return left->slice_offset == 0 && left->parent->storage == MAL_STRING_STORAGE_BUILDER &&
            left->parent->length == left->length && (!left->parent->latin1 || right->latin1);
    }
    return left->storage == MAL_STRING_STORAGE_CONS && right->length <= MAL_STRING_APPEND_PIECE_MAX &&
        (left->left->storage == MAL_STRING_STORAGE_CONS ||
         left->right->storage == MAL_STRING_STORAGE_CONS);
}

static inline MalString *mal_string_extend_buffer(
    MalHeap *heap, MalString *left, MalString *right, MalString *buffer
) {
    usize length = (usize) left->length + right->length;
    bool latin1 = buffer != nullptr ? buffer->latin1 : left->latin1 && right->latin1;
    usize unit = latin1 ? sizeof(u8) : sizeof(c16);
    if (buffer == nullptr || length > buffer->hash) {
        usize capacity = length * 2 < MAL_STRING_APPEND_MIN_CAPACITY
            ? MAL_STRING_APPEND_MIN_CAPACITY : length * 2;
        if (capacity > MAL_STRING_MAX_CODE_UNITS) capacity = MAL_STRING_MAX_CODE_UNITS;
        MalString *grown = mal_string_new_append_buffer(heap, latin1, capacity);
        u8 *units = (u8 *) grown->latin1_units;
        if (buffer != nullptr) memcpy(units, buffer->latin1_units, left->length * unit);
        else if (latin1) mal_string_copy_latin1_to(left, units);
        else mal_string_copy_range_to(left, 0, left->length, (c16 *) units);
        grown->length = left->length;
        buffer = grown;
    }
    u8 *tail = (u8 *) buffer->latin1_units + (usize) buffer->length * unit;
    if (latin1) mal_string_copy_latin1_to(right, tail);
    else mal_string_copy_range_to(right, 0, right->length, (c16 *) tail);
    buffer->length = (u32) length;
    return buffer;
}

static __attribute__((noinline)) bool mal_string_append(
    MalHeap *heap, MalString *left, MalString *right, MalString **out
) {
    MalString *buffer = left->storage == MAL_STRING_STORAGE_DEPENDENT ? left->parent : nullptr;
    buffer = mal_string_extend_buffer(heap, left, right, buffer);
    *out = mal_string_new_dependent_resolved(heap, buffer, 0, buffer->length);
    mal_string_carry_hash(*out, left, right);
    return true;
}

// The eager cutoff stays below inline capacity to avoid hashing short-lived intermediates.
static __attribute__((noinline)) bool mal_string_new_short_concat(
    MalHeap *heap, MalString *left, MalString *right, MalString **out
) {
    usize length = (usize) left->length + right->length;
    if (left->latin1 && right->latin1 &&
        left->storage < MAL_STRING_STORAGE_DEPENDENT &&
        right->storage < MAL_STRING_STORAGE_DEPENDENT) {
        MalStringSegment left_segment = mal_string_leaf_segment(left, 0, left->length);
        MalStringSegment right_segment = mal_string_leaf_segment(right, 0, right->length);
        u8 units[MAL_STRING_INLINE_CODE_UNITS];
        mal_string_copy_inline_latin1(units, left_segment.latin1_units, left->length);
        mal_string_copy_inline_latin1(
            units + left->length, right_segment.latin1_units, right->length);
        MAL_PERF_COUNT(string_inline_concat_results);
        *out = mal_string_new_latin1_copy(heap, units, length);
        return true;
    }
    c16 units[MAL_STRING_INLINE_CODE_UNITS];
    mal_string_copy_range_to(left, 0, left->length, units);
    mal_string_copy_range_to(right, 0, right->length, units + left->length);
    MAL_PERF_COUNT(string_inline_concat_results);
    *out = mal_string_new_copy(heap, units, length);
    return true;
}

// Two flat Latin-1 operands can share a single result cell. Limiting the copy to the
// next size class keeps growing strings on the rope and append-buffer paths.
static __attribute__((noinline)) bool mal_string_new_inline_latin1_concat(
    MalHeap *heap, MalString *left, MalString *right, MalString **out
) {
    usize length = (usize) left->length + right->length;
    MalString *string = mal_string_new_latin1_cell(heap, length);
    u8 *units = mal_string_inline_latin1(string);
    mal_string_copy_flat_part_latin1(left, units);
    mal_string_copy_flat_part_latin1(right, units + left->length);
    MAL_PERF_COUNT(string_inline_concat_results);
    *out = string;
    return true;
}

static __attribute__((noinline)) bool mal_string_new_inline_concat(
    MalHeap *heap, MalString *left, MalString *right, MalString **out
) {
    usize length = (usize) left->length + right->length;
    c16 units[MAL_STRING_INLINE_CODE_UNITS];
    MalStringSegment left_segment = mal_string_leaf_segment(left, 0, left->length);
    MalStringSegment right_segment = mal_string_leaf_segment(right, 0, right->length);
    mal_string_copy_segment_to(&left_segment, units);
    mal_string_copy_segment_to(&right_segment, units + left->length);
    MalString *string = mal_heap_alloc(heap, sizeof(MalString), MAL_HEAP_STRING);
    mal_string_init_inline(string, units, length, mal_utf16_units_fit_latin1(units, length));
    MAL_PERF_COUNT(string_allocations);
    MAL_PERF_COUNT(string_inline_concat_results);
    MAL_PERF_COUNT(string_inline_allocations);
    *out = string;
    return true;
}

static __attribute__((noinline)) bool mal_string_new_rope_concat(
    MalHeap *heap, MalString *left, MalString *right, MalString **out
) {
    MalString *string = mal_string_join(heap, left, right);
    // Repeated prepends must not rehash a growing suffix; append-biased joins can carry the prefix.
    if (left->length > MAL_STRING_INLINE_CODE_UNITS && right->length <= left->length)
        mal_string_carry_hash(string, left, right);
    *out = string;
    return true;
}

bool mal_string_new_cons_checked(MalHeap *heap, MalString *left, MalString *right, MalString **out) {
    if (left == nullptr || right == nullptr || out == nullptr) {
        abort();
    }
    if (left->length == 0 || right->length == 0) {
        abort();
    }

    usize length;
    if (!mal_checked_size_add(left->length, right->length, MAL_STRING_MAX_CODE_UNITS, &length)) {
        return false;
    }
    if (length <= 4) {
        MAL_TAIL_RETURN mal_string_new_short_concat(heap, left, right, out);
    }
    bool flat = left->storage < MAL_STRING_STORAGE_DEPENDENT &&
        right->storage < MAL_STRING_STORAGE_DEPENDENT;
    if (length <= MAL_STRING_INLINE_LATIN1_CODE_UNITS && left->latin1 && right->latin1 && flat) {
        MAL_TAIL_RETURN mal_string_new_inline_latin1_concat(heap, left, right, out);
    }
    if (length <= MAL_STRING_INLINE_CODE_UNITS && flat) {
        MAL_TAIL_RETURN mal_string_new_inline_concat(heap, left, right, out);
    }
    MAL_TAIL_RETURN mal_string_new_rope_concat(heap, left, right, out);
}

static __attribute__((noinline)) MalString *mal_string_view_hashed_prefix(
    MalHeap *heap, MalString *buffer, MalString *left, MalString *right, usize length
) {
    MalString *result = mal_string_new_dependent_resolved(heap, buffer, 0, length);
    mal_string_carry_hash(result, left, right);
    return result;
}

static inline __attribute__((always_inline)) MalString *mal_string_try_extend_prefix(
    MalHeap *heap, MalString *left, MalString *right, usize length
) {
    if (left->storage != MAL_STRING_STORAGE_DEPENDENT ||
        left->slice_offset != 0 || right->length > MAL_STRING_INLINE_LATIN1_CODE_UNITS) {
        return nullptr;
    }
    MalString *buffer = left->parent;
    if (buffer->storage != MAL_STRING_STORAGE_BUILDER || !buffer->latin1 ||
        buffer->length != left->length || length > buffer->hash) {
        return nullptr;
    }
    const u8 *units = mal_string_contiguous_latin1(right);
    if (units == nullptr) return nullptr;

    // Existing views keep their old lengths. Publish the new bytes before extending
    // the buffer and exposing a view that can read them.
    mal_string_copy_inline_latin1((u8 *) buffer->latin1_units + left->length, units, right->length);
    buffer->length = (u32) length;
    if (left->hash_valid) return mal_string_view_hashed_prefix(heap, buffer, left, right, length);
    return mal_string_new_dependent_resolved(heap, buffer, 0, length);
}

static __attribute__((noinline)) bool mal_string_append_other_checked(
    MalHeap *heap, MalString *left, MalString *right, MalString **out
) {
    const usize length = (usize) left->length + right->length;
    if (length > MAL_STRING_MAX_CODE_UNITS) return false;
    if (length > 4 && length <= MAL_STRING_SHORT_CONCAT_MAX &&
        left->latin1 && right->latin1 &&
        left->storage < MAL_STRING_STORAGE_DEPENDENT && right->storage < MAL_STRING_STORAGE_DEPENDENT) {
        MAL_TAIL_RETURN mal_string_new_inline_latin1_concat(heap, left, right, out);
    }
    if (length > MAL_STRING_INLINE_LATIN1_CODE_UNITS && mal_string_appends(left, right)) {
        MAL_TAIL_RETURN mal_string_append(heap, left, right, out);
    }
    MAL_TAIL_RETURN mal_string_new_cons_checked(heap, left, right, out);
}

bool mal_string_append_checked(MalHeap *heap, MalString *left, MalString *right, MalString **out) {
    if (left->length == 0 || right->length == 0) abort();
    const usize length = (usize) left->length + right->length;
    MalString *result = mal_string_try_extend_prefix(heap, left, right, length);
    if (result != nullptr) {
        *out = result;
        return true;
    }
    MAL_TAIL_RETURN mal_string_append_other_checked(heap, left, right, out);
}

static __attribute__((noinline)) MalValue mal_vm_concat_nonempty_other(
    MalVm *vm, MalString *left, MalString *right
) {
    MalString *result;
    if (!mal_string_append_other_checked(&vm->heap, left, right, &result)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
        return MAL_VALUE_UNDEFINED;
    }
    return mal_value_from_string(result);
}

/** Two nonempty short cells. No frame, as a cell that isn't at hand is left to the general path. */
static __attribute__((noinline)) MalValue mal_vm_concat_short_cells(MalVm *vm, MalString *left, MalString *right) {
    const usize length = (usize) left->length + right->length;
    const MalStringShortText text = mal_string_short_text_append(
        (MalStringShortText) {.low = mal_string_short_units(left)}, mal_string_short_units(right), left->length);
    MalString *string;
    if (length <= 4) {
        u8 units[sizeof(text.low)];
        memcpy(units, &text.low, sizeof(units));
        string = mal_vm_cached_tiny_string(vm, units, length);
    } else {
        string = mal_string_take_short_text(&vm->heap, text, length);
    }
    if (string == nullptr) MAL_TAIL_RETURN mal_vm_concat_nonempty_other(vm, left, right);
    MAL_PERF_COUNT(string_inline_concat_results);
    return mal_value_from_string(string);
}

MalValue mal_vm_concat_short_int32(MalVm *vm, MalString *string, i32 integer, bool number_first) {
    usize digit_count;
    const MalStringShortUnits digits = mal_string_short_int32_units(integer, &digit_count);
    const MalStringShortUnits units = mal_string_short_units(string);
    const usize length = string->length + digit_count;
    const MalStringShortText text = number_first
        ? mal_string_short_text_append((MalStringShortText) {.low = digits}, units, digit_count)
        : mal_string_short_text_append((MalStringShortText) {.low = units}, digits, string->length);
    MalString *result = mal_string_take_short_text(&vm->heap, text, length);
    if (result == nullptr) result = mal_string_new_short_text_slow(&vm->heap, text, length);
    return mal_value_from_string(result);
}

MalValue mal_vm_concat_strings_known(MalVm *vm, MalString *left, MalString *right) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    if (left->length == 0) return mal_value_from_string(right);
    if (right->length == 0) return mal_value_from_string(left);
    if (left->storage == MAL_STRING_STORAGE_INLINE) {
        if (mal_string_is_short_cell(left) && mal_string_is_short_cell(right))
            MAL_TAIL_RETURN mal_vm_concat_short_cells(vm, left, right);
        MAL_TAIL_RETURN mal_vm_concat_nonempty_other(vm, left, right);
    }
    // A view whose reserved buffer can hold the pair also proves the String length limit.
    const usize length = (usize) left->length + right->length;
    MalString *result = mal_string_try_extend_prefix(&vm->heap, left, right, length);
    if (result != nullptr) return mal_value_from_string(result);
    MAL_TAIL_RETURN mal_vm_concat_nonempty_other(vm, left, right);
}

MalValue mal_vm_seal_owned_text(MalValue value) {
    if (mal_value_is_string(value)) {
        MalString *string = mal_value_to_string(value);
        if (string->storage == MAL_STRING_STORAGE_BUILDER) {
            // A published string keeps its extent even if the binding appends again.
            string->hash = 0;
            mal_string_set_storage(string, MAL_STRING_STORAGE_OWNED);
        }
    }
    return value;
}

MalValue mal_vm_append_owned_text(MalVm *vm, MalValue left, MalValue right) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    if (!mal_value_is_string(left) || !mal_value_is_string(right)) {
        // Conversion can reenter a closure that writes the same binding.
        return mal_vm_binary_op(vm, MAL_BIN_ADD, mal_vm_seal_owned_text(left), right);
    }

    MalString *prefix = mal_value_to_string(left);
    MalString *piece = mal_value_to_string(right);
    if (piece->length == 0) return left;
    if (prefix->storage == MAL_STRING_STORAGE_BUILDER) {
        const usize length = (usize) prefix->length + piece->length;
        if (length > MAL_STRING_MAX_CODE_UNITS) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
            return MAL_VALUE_UNDEFINED;
        }
        if (prefix->latin1 && piece->length <= MAL_STRING_INLINE_LATIN1_CODE_UNITS &&
            length <= prefix->hash) {
            const u8 *units = mal_string_contiguous_latin1(piece);
            if (units != nullptr) {
                mal_string_copy_inline_latin1(
                    (u8 *) prefix->latin1_units + prefix->length, units, piece->length);
                prefix->length = (u32) length;
                return left;
            }
        }
        MalString *buffer = !prefix->latin1 || piece->latin1 ? prefix : nullptr;
        return mal_value_from_string(mal_string_extend_buffer(&vm->heap, prefix, piece, buffer));
    }

    MalValue result = mal_vm_concat_strings_known(vm, prefix, piece);
    if (prefix->length != 0 && mal_value_is_string(result)) {
        MalString *view = mal_value_to_string(result);
        // Only a new longest view can own the buffer. Every published prefix
        // ends before the nonempty suffix that just extended it.
        if (view->storage == MAL_STRING_STORAGE_DEPENDENT && view->slice_offset == 0 &&
            !view->hash_valid && view->parent->storage == MAL_STRING_STORAGE_BUILDER &&
            view->length == view->parent->length) {
            return mal_value_from_string(view->parent);
        }
    }
    return result;
}

static inline __attribute__((always_inline)) MalString *mal_string_new_latin1(
    MalHeap *heap, const u8 *units, usize length, bool owned, bool ascii
) {
    mal_string_require_valid_length(length);
    MalString *string;
    if (length <= MAL_STRING_INLINE_CODE_UNITS) {
        MalTinyStringCacheResult result = mal_string_tiny_cache_get_latin1(heap, units, length, false);
        if (owned) gc_free_raw(heap, (void *) units);
        if (result.hit) return result.string;
        string = result.string;
    } else if (length <= (owned ? MAL_STRING_INLINE_LATIN1_CODE_UNITS : MAL_STRING_LONG_CELL_LATIN1_CODE_UNITS)) {
        // An adopted buffer past the struct payload is cheaper to keep than to copy.
        string = mal_string_new_cell(heap, length, true);
        mal_string_copy_latin1_units(mal_string_inline_latin1(string), units, length);
        if (owned) gc_free_raw(heap, (void *) units);
    } else {
        string = mal_heap_alloc(heap, sizeof(MalString), MAL_HEAP_STRING);
        mal_string_init_flat(string, MAL_STRING_STORAGE_OWNED, true, length);
        if (owned) {
            string->latin1_units = units;
        } else {
            u8 *copy = mal_heap_alloc_raw_profiled(heap, length, MAL_PROFILE_ALLOCATION_FAMILY_STRING);
            memcpy(copy, units, length);
            string->latin1_units = copy;
        }
    }
    MAL_PERF_COUNT(string_allocations);
    if (ascii) {
        MAL_PERF_COUNT(string_ascii_allocations);
    } else if (owned) {
        MAL_PERF_COUNT(string_owned_allocations);
        MAL_PERF_ADD(string_owned_code_units, length);
    } else {
        MAL_PERF_COUNT(string_copy_allocations);
        MAL_PERF_ADD(string_copy_code_units, length);
    }
    return string;
}

// Never inlined, so a caller that mostly returns a cached string takes no stack frame.
__attribute__((noinline)) MalString *mal_string_new_inline_latin1(MalHeap *heap, const u8 *units, usize length) {
    if (length > MAL_STRING_INLINE_LATIN1_CODE_UNITS) abort();
    MalString *string = mal_heap_alloc_uninitialized(heap, sizeof(MalString), MAL_HEAP_STRING);
    mal_string_init_flat(string, MAL_STRING_STORAGE_INLINE, true, length);
    mal_string_copy_inline_latin1(mal_string_inline_latin1(string), units, length);
    MAL_PERF_COUNT(string_allocations);
    MAL_PERF_COUNT(string_inline_allocations);
    return string;
}

MalString *mal_string_new_latin1_cell(MalHeap *heap, usize length) {
    MalString *string = mal_string_new_cell(heap, length, true);
    if (string == nullptr) abort();
    MAL_PERF_COUNT(string_allocations);
    return string;
}

MalString *mal_string_new_utf16_cell(MalHeap *heap, usize length) {
    MalString *string = mal_string_new_cell(heap, length, false);
    if (string == nullptr) abort();
    MAL_PERF_COUNT(string_allocations);
    return string;
}

static __attribute__((noinline)) MalString *mal_string_new_uncached_latin1(
    MalHeap *heap, const u8 *units, usize length, bool ascii
) {
    return mal_string_new_latin1(heap, units, length, false, ascii);
}

static inline __attribute__((always_inline)) MalString *mal_string_find_or_new_latin1(
    MalHeap *heap, const u8 *units, usize length, bool ascii
) {
    if (length <= MAL_STRING_INLINE_CODE_UNITS) {
        MalString *cached = mal_vm_cached_tiny_string(mal_vm_from_heap(heap), units, length);
        if (cached != nullptr) return cached;
    } else if (length <= MAL_STRING_INLINE_LATIN1_CODE_UNITS) {
        return mal_string_new_inline_latin1(heap, units, length);
    }
    return mal_string_new_uncached_latin1(heap, units, length, ascii);
}

MalString *mal_string_new_latin1_copy(MalHeap *heap, const u8 *units, usize length) {
    return mal_string_find_or_new_latin1(heap, units, length, false);
}

MalString *mal_string_new_latin1_owned(MalHeap *heap, const u8 *units, usize length) {
    return mal_string_new_latin1(heap, units, length, true, false);
}

MalString *mal_string_new_owned(MalHeap *heap, const c16 *code_units, usize length) {
    mal_string_require_valid_length(length);
    // RAW buffers survive collection until explicitly adopted or freed.
    if (length <= MAL_STRING_INLINE_CODE_UNITS) {
        MalTinyStringCacheResult result = mal_string_tiny_cache_get_or_create(heap, code_units, length);
        gc_free_raw(heap, (void *) code_units);
        if (!result.hit) {
            MAL_PERF_COUNT(string_allocations);
            MAL_PERF_COUNT(string_owned_allocations);
            MAL_PERF_ADD(string_owned_code_units, length);
        }
        return result.string;
    }
    if (mal_utf16_units_fit_latin1(code_units, length)) {
        MalString *string = mal_string_new_cell_copy(heap, code_units, length, true);
        if (string != nullptr) {
            gc_free_raw(heap, (void *) code_units);
            MAL_PERF_COUNT(string_allocations);
            MAL_PERF_COUNT(string_owned_allocations);
            MAL_PERF_ADD(string_owned_code_units, length);
            return string;
        }
        u8 *compact = mal_heap_alloc_raw_profiled(heap, length, MAL_PROFILE_ALLOCATION_FAMILY_STRING);
        for (usize i = 0; i < length; i++) compact[i] = (u8) code_units[i];
        gc_free_raw(heap, (void *) code_units);
        return mal_string_new_latin1_owned(heap, compact, length);
    }
    return mal_string_new_utf16_owned(heap, code_units, length);
}

MalString *mal_string_try_new_ascii(MalHeap *heap, const byte *bytes, usize length) {
    if (length > MAL_STRING_MAX_CODE_UNITS) return nullptr;
    MalString *string;
    if (length <= MAL_STRING_INLINE_CODE_UNITS) {
        MalTinyStringCacheResult cached = mal_string_tiny_cache_get_latin1(
            heap, (const u8 *) bytes, length, true);
        if (cached.hit || cached.string == nullptr) return cached.string;
        string = cached.string;
    } else {
        u8 *copy = nullptr;
        if (length > MAL_STRING_INLINE_LATIN1_CODE_UNITS) {
            copy = mal_heap_try_alloc_raw_profiled(heap, length, MAL_PROFILE_ALLOCATION_FAMILY_STRING);
            if (copy == nullptr) return nullptr;
            memcpy(copy, bytes, length);
        }
        string = mal_heap_try_alloc(heap, sizeof(MalString), MAL_HEAP_STRING);
        if (string == nullptr) {
            gc_free_raw(heap, copy);
            return nullptr;
        }
        if (copy != nullptr) {
            mal_string_init_flat(string, MAL_STRING_STORAGE_OWNED, true, length);
            string->latin1_units = copy;
        } else {
            mal_string_init_flat(string, MAL_STRING_STORAGE_INLINE, true, length);
            mal_string_copy_inline_latin1(mal_string_inline_latin1(string), (const u8 *) bytes, length);
            MAL_PERF_COUNT(string_inline_allocations);
        }
    }
    MAL_PERF_COUNT(string_allocations);
    MAL_PERF_COUNT(string_ascii_allocations);
    return string;
}

MalString *mal_string_new_ascii(MalHeap *heap, const byte *bytes, usize length) {
    return mal_string_find_or_new_latin1(heap, (const u8 *) bytes, length, true);
}

typedef struct MalStringFlattenTask {
    MalString *string;
    usize source_offset;
} MalStringFlattenTask;

static void mal_string_flatten_cons_into(MalString *mutable, void *destination, bool latin1);

const c16 *mal_string_flatten(MalString *mutable) {
    if (mutable->storage == MAL_STRING_STORAGE_DEPENDENT) {
        return mal_string_code_units(mutable->parent) + mutable->slice_offset;
    }
    if (mutable->storage != MAL_STRING_STORAGE_CONS) {
        if (!mutable->latin1) return mal_string_code_units(mutable);
        if (mutable->storage == MAL_STRING_STORAGE_INLINE && mutable->length <= MAL_STRING_INLINE_CODE_UNITS) {
            c16 units[MAL_STRING_INLINE_CODE_UNITS];
            for (usize i = 0; i < mutable->length; i++) units[i] = mal_string_inline_latin1(mutable)[i];
            memcpy(mal_string_inline_utf16(mutable), units, mutable->length * sizeof(c16));
            mutable->latin1 = false;
            return mal_string_inline_utf16(mutable);
        }
        MalHeap *heap = mal_gc_current_heap();
        c16 *units = mal_heap_alloc_raw_profiled(heap, sizeof(c16) * mutable->length,
            MAL_PROFILE_ALLOCATION_FAMILY_STRING);
        const u8 *source = mutable->storage == MAL_STRING_STORAGE_INLINE
            ? mal_string_inline_latin1(mutable) : mutable->latin1_units;
        for (usize i = 0; i < mutable->length; i++) units[i] = source[i];
        if (mutable->storage == MAL_STRING_STORAGE_OWNED ||
                mutable->storage == MAL_STRING_STORAGE_PREPARED_UTF8 ||
                mutable->storage == MAL_STRING_STORAGE_BUILDER) {
            gc_free_raw(heap, (void *) source);
        }
        if (mutable->storage == MAL_STRING_STORAGE_PREPARED_UTF8) {
            gc_free_raw(heap, mal_string_ffi_utf8_cache(mutable));
            mutable->ffi_utf8_state = 0;
        }
        // A widened buffer keeps its prefixes but no spare capacity.
        if (mutable->storage == MAL_STRING_STORAGE_BUILDER) mutable->hash = 0;
        mal_string_set_storage(mutable, MAL_STRING_STORAGE_OWNED);
        mutable->latin1 = false;
        mutable->code_units = units;
        return units;
    }

    c16 *code_units = mal_heap_alloc_raw_profiled(
        mal_gc_current_heap(), sizeof(c16) * mutable->length,
        MAL_PROFILE_ALLOCATION_FAMILY_STRING);
    mal_string_flatten_cons_into(mutable, code_units, false);
    return code_units;
}

/** Replace a rope's children with one owned leaf in the requested encoding.
 * Latin-1 output requires the rope's conservative Latin-1 bit. */
static void mal_string_flatten_cons_into(MalString *mutable, void *destination, bool latin1) {
    if (mutable->storage != MAL_STRING_STORAGE_CONS || (latin1 && !mutable->latin1)) abort();
    MAL_PERF_COUNT(string_flatten_calls);
    MAL_PERF_ADD(string_flatten_code_units, mutable->length);
    usize unit_size = latin1 ? sizeof(u8) : sizeof(c16);
    u8 *bytes = destination;
    MalStringFlattenTask inline_stack[64];
    usize capacity = sizeof(inline_stack) / sizeof(inline_stack[0]);
    MalStringFlattenTask *stack = inline_stack;
    usize count = 0;
    usize offset = 0;
    stack[count++] = (MalStringFlattenTask) {.string = mutable};

    while (count > 0) {
        MalStringFlattenTask task = stack[--count];
        if (task.string == nullptr) {
            // The shared child has just filled [source_offset, offset); duplicate
            // that completed range instead of traversing the same DAG again.
            if (task.source_offset > offset) abort();
            usize copy_length = offset - task.source_offset;
            usize next_offset;
            if (!mal_checked_size_add(offset, copy_length, mutable->length, &next_offset)) {
                abort();
            }
            memcpy(bytes + offset * unit_size, bytes + task.source_offset * unit_size,
                unit_size * copy_length);
            offset = next_offset;
            continue;
        }

        MalString *part = task.string;
        if (part->storage != MAL_STRING_STORAGE_CONS) {
            usize next_offset;
            if (!mal_checked_size_add(offset, part->length, mutable->length, &next_offset)) {
                abort();
            }
            if (part->length > 0) {
                if (latin1) {
                    // A leaf widened in place after an ancestor recorded its
                    // Latin-1 bit still contains only Latin-1 units.
                    MalStringSegment segment;
                    if (!mal_string_try_get_segment(part, 0, part->length, &segment)) abort();
                    mal_string_copy_segment_latin1_to(&segment, bytes + offset);
                } else {
                    mal_string_copy_range_to(part, 0, part->length, (c16 *) destination + offset);
                }
            }
            offset = next_offset;
            continue;
        }
        MAL_PERF_COUNT(string_flatten_cons_nodes);

        usize required;
        if (!mal_checked_size_add(count, 2, MAL_STRING_MAX_CODE_UNITS, &required)) {
            abort();
        }
        if (required > capacity) {
            usize grown_capacity;
            if (!mal_checked_size_growth(capacity, required, 64, MAL_STRING_MAX_CODE_UNITS, &grown_capacity)) {
                abort();
            }
            MalStringFlattenTask *grown;
            if (stack == inline_stack) {
                grown = malloc(sizeof(MalStringFlattenTask) * grown_capacity);
                if (grown != nullptr) {
                    memcpy(grown, stack, sizeof(MalStringFlattenTask) * count);
                }
            } else {
                grown = realloc(
                    stack, sizeof(MalStringFlattenTask) * grown_capacity);
            }
            if (grown == nullptr) {
                abort();
            }
            stack = grown;
            capacity = grown_capacity;
        }

        if (part->left == part->right) {
            stack[count++] = (MalStringFlattenTask) {
                .string = nullptr,
                .source_offset = offset,
            };
            stack[count++] = (MalStringFlattenTask) {.string = part->left};
        } else {
            stack[count++] = (MalStringFlattenTask) {.string = part->right};
            stack[count++] = (MalStringFlattenTask) {.string = part->left};
        }
    }

    if (stack != inline_stack) free(stack);
    if (offset != mutable->length) {
        abort();
    }

    if (mal_gc_marking_active) {
        mal_gc_satb_record(mal_value_from_string(mutable->left));
        mal_gc_satb_record(mal_value_from_string(mutable->right));
    }
    mal_string_set_storage(mutable, MAL_STRING_STORAGE_OWNED);
    mutable->latin1 = latin1;
    if (latin1) {
        mutable->latin1_units = destination;
    } else {
        mutable->code_units = destination;
    }
}

MalStringSegment mal_string_flat_segment_resolved(MalString *string) {
    MalStringSegment segment;
    if (mal_string_try_get_segment(string, 0, string->length, &segment)) return segment;
    if (string->latin1) {
        u8 *units = mal_heap_alloc_raw_profiled(
            mal_gc_current_heap(), string->length, MAL_PROFILE_ALLOCATION_FAMILY_STRING);
        mal_string_flatten_cons_into(string, units, true);
    } else {
        c16 *units = mal_heap_alloc_raw_profiled(
            mal_gc_current_heap(), sizeof(c16) * string->length,
            MAL_PROFILE_ALLOCATION_FAMILY_STRING);
        mal_string_flatten_cons_into(string, units, false);
    }
    if (!mal_string_try_get_segment(string, 0, string->length, &segment)) abort();
    return segment;
}

// Units copied in the time of one walk through a rope, on the low side.
#define MAL_STRING_UNITS_PER_ROPE_READ 64
#define MAL_STRING_ROPE_READS_MIN 8

/** How often the ropes that were read last were. A rope is only compared, so it may be gone. */
static _Thread_local struct {
    const MalString *rope;
    usize reads;
} g_rope_reads[8];

void mal_string_note_rope_read(MalString *rope) {
    typeof(g_rope_reads[0]) *row = &g_rope_reads[(uptr) rope / sizeof(MalString) % countof(g_rope_reads)];
    if (row->rope != rope) {
        row->rope = rope;
        row->reads = 0;
    }
    // Copying waits until the reads of this rope together cost as much. A text that grows between
    // a few reads is another rope every time, and would otherwise be copied for every append.
    if (++row->reads < MAL_STRING_ROPE_READS_MIN + rope->length / MAL_STRING_UNITS_PER_ROPE_READ) return;
    row->rope = nullptr;
    (void) mal_string_flat_segment_resolved(rope);
}

static u64 mal_string_hash_segment(u64 hash, const MalStringSegment *segment, bool long_hash) {
    MAL_PERF_ADD(string_hash_code_units, segment->length);
    if (long_hash) {
        return segment->latin1
            ? mal_string_hash_long_latin1(hash, segment->latin1_units, segment->length)
            : mal_string_hash_long_utf16(hash, segment->utf16_units, segment->length);
    }
    return segment->latin1
        ? mal_string_hash_short(hash, segment->latin1_units, segment->length, true)
        : mal_string_hash_short(hash, segment->utf16_units, segment->length, false);
}

static u64 mal_string_hash_continue(u64 hash, const MalString *string, bool long_hash) {
    // Hashing cannot reenter or collect. Rope balance bounds the left recursion;
    // keeping the right walk iterative avoids GC-owned cursor bookkeeping.
    while (string->storage == MAL_STRING_STORAGE_CONS) {
        hash = mal_string_hash_continue(hash, string->left, long_hash);
        string = string->right;
    }
    usize length = string->length;
    if (length == 0) return hash;
    usize offset = 0;
    if (string->storage == MAL_STRING_STORAGE_DEPENDENT) {
        offset = string->slice_offset;
        string = string->parent;
    }
    MalStringSegment segment = mal_string_leaf_segment(string, offset, length);
    return mal_string_hash_segment(hash, &segment, long_hash);
}

u64 mal_string_hash_slow(const MalString *string) {
    if (string->hash_valid) {
        return string->hash;
    }
    bool long_hash = string->length >= MAL_STRING_LONG_HASH_THRESHOLD;
    u64 hash = long_hash ? MAL_STRING_HASH_LONG_SEED : MAL_STRING_HASH_SHORT_SEED;
    const MalString *suffix = string;
    if (string->storage == MAL_STRING_STORAGE_CONS && string->left->hash_valid &&
        (!long_hash || string->left->length >= MAL_STRING_LONG_HASH_THRESHOLD)) {
        // Continue the cached state with suffix units only when both use the same hash.
        hash = string->left->hash;
        suffix = string->right;
    }
    hash = mal_string_hash_continue(hash, suffix, long_hash);
    MalString *mutable = (MalString *) string;
    mutable->hash = hash & MAL_STRING_HASH_MASK;
    mutable->hash_valid = true;
    return mutable->hash;
}

#define MAL_STRING_STRUCTURAL_COMPARE_CAPACITY ((usize) 64)

typedef struct MalStringComparePair {
    const MalString *left;
    const MalString *right;
} MalStringComparePair;

static inline __attribute__((always_inline)) i32 mal_string_compare_wide_units(
    const void *left, bool latin1_left, const c16 *right, usize length
) {
    const u8 *bytes = left;
    const c16 *wide = left;
    usize index = 0;
#if (defined(__ARM_NEON) || defined(__SSE2__)) && __BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__
    typedef u8 ByteBlock __attribute__((vector_size(8)));
    typedef c16 WideBlock __attribute__((vector_size(16)));
    for (; length - index >= 8; index += 8) {
        WideBlock a, b;
        if (latin1_left) {
            ByteBlock narrow;
            memcpy(&narrow, bytes + index, sizeof(narrow));
            a = __builtin_convertvector(narrow, WideBlock);
        } else {
            memcpy(&a, wide + index, sizeof(a));
        }
        memcpy(&b, right + index, sizeof(b));
        WideBlock different = a ^ b;
        u64 halves[2];
        memcpy(halves, &different, sizeof(halves));
        if ((halves[0] | halves[1]) != 0) {
            // The first nonzero 16-bit lane decides the UTF-16 ordering.
            usize lane = halves[0] != 0 ? (usize) __builtin_ctzll(halves[0]) / 16
                : 4 + (usize) __builtin_ctzll(halves[1]) / 16;
            return a[lane] < b[lane] ? -1 : 1;
        }
    }
#endif
    for (; index < length; index++) {
        c16 a = latin1_left ? bytes[index] : wide[index];
        c16 b = right[index];
        if (a != b) return a < b ? -1 : 1;
    }
    return 0;
}

static i32 mal_string_compare_segments(
    const MalStringSegment *left, usize left_offset,
    const MalStringSegment *right, usize right_offset, usize length, bool equality_only
) {
    if (left->latin1 && right->latin1) {
        int result = memcmp(left->latin1_units + left_offset, right->latin1_units + right_offset, length);
        return result < 0 ? -1 : result > 0 ? 1 : 0;
    }
    if (!left->latin1 && !right->latin1) {
        if (equality_only) {
            return memcmp(left->utf16_units + left_offset, right->utf16_units + right_offset,
                length * sizeof(c16)) != 0;
        }
        return mal_string_compare_wide_units(left->utf16_units + left_offset, false,
            right->utf16_units + right_offset, length);
    }
    return left->latin1
        ? mal_string_compare_wide_units(left->latin1_units + left_offset, true,
            right->utf16_units + right_offset, length)
        : -mal_string_compare_wide_units(right->latin1_units + right_offset, true,
            left->utf16_units + left_offset, length);
}

static i32 mal_string_compare_prefix(
    const MalString *left, const MalString *right, usize length, bool equality_only
) {
    if (length == 0) return 0;
    MalStringSegment a, b;
    if (mal_string_try_get_segment(left, 0, length, &a) &&
        mal_string_try_get_segment(right, 0, length, &b)) {
        return mal_string_compare_segments(&a, 0, &b, 0, length, equality_only);
    }
    MalStringIterator left_iterator;
    MalStringIterator right_iterator;
    mal_string_iterator_init(&left_iterator, left, 0, length);
    mal_string_iterator_init(&right_iterator, right, 0, length);
    if (!mal_string_iterator_next(&left_iterator, &a) || !mal_string_iterator_next(&right_iterator, &b)) abort();
    usize left_offset = 0, right_offset = 0;
    i32 result = 0;
    while (length > 0) {
        usize take = a.length - left_offset;
        if (take > b.length - right_offset) take = b.length - right_offset;
        result = mal_string_compare_segments(&a, left_offset, &b, right_offset, take, equality_only);
        if (result != 0) break;
        length -= take;
        left_offset += take;
        right_offset += take;
        if (length == 0) break;
        if (left_offset == a.length) {
            if (!mal_string_iterator_next(&left_iterator, &a)) abort();
            left_offset = 0;
        }
        if (right_offset == b.length) {
            if (!mal_string_iterator_next(&right_iterator, &b)) abort();
            right_offset = 0;
        }
    }
    mal_string_iterator_dispose(&left_iterator);
    mal_string_iterator_dispose(&right_iterator);
    return result;
}

/**
 * Compare equally sized, identically partitioned ropes without flattening them.
 * Repeat builds shared DAGs, so matching duplicated children only need one visit.
 * Return false when the partitions or depth do not fit this bounded fast path.
 */
static bool mal_string_compare_structural(
    const MalString *left, const MalString *right, i32 *result_out, bool equality_only
) {
    if (left->length != right->length ||
        left->storage != MAL_STRING_STORAGE_CONS ||
        right->storage != MAL_STRING_STORAGE_CONS) {
        return false;
    }
    MalStringComparePair stack[MAL_STRING_STRUCTURAL_COMPARE_CAPACITY];
    usize count = 1;
    stack[0] = (MalStringComparePair) {.left = left, .right = right};

    while (count > 0) {
        MalStringComparePair pair = stack[--count];
        if (pair.left == pair.right) continue;
        if (pair.left->length != pair.right->length) return false;

        bool left_cons = pair.left->storage == MAL_STRING_STORAGE_CONS;
        bool right_cons = pair.right->storage == MAL_STRING_STORAGE_CONS;
        if (left_cons || right_cons) {
            if (!left_cons || !right_cons ||
                pair.left->left->length != pair.right->left->length) {
                return false;
            }
            if (pair.left->left == pair.left->right &&
                pair.right->left == pair.right->right) {
                if (count == MAL_STRING_STRUCTURAL_COMPARE_CAPACITY) return false;
                stack[count++] = (MalStringComparePair) {
                    .left = pair.left->left,
                    .right = pair.right->left,
                };
                continue;
            }
            if (count > MAL_STRING_STRUCTURAL_COMPARE_CAPACITY - 2) return false;
            stack[count++] = (MalStringComparePair) {
                .left = pair.left->right,
                .right = pair.right->right,
            };
            stack[count++] = (MalStringComparePair) {
                .left = pair.left->left,
                .right = pair.right->left,
            };
            continue;
        }

        i32 result = mal_string_compare_prefix(pair.left, pair.right, pair.left->length, equality_only);
        if (result != 0) {
            *result_out = result;
            return true;
        }
    }

    *result_out = 0;
    return true;
}

static bool mal_string_segments_equal(
    const MalStringSegment *left, const MalStringSegment *right, usize right_offset, usize length
) {
    if (left->latin1 == right->latin1) {
        return left->latin1
            ? memcmp(left->latin1_units, right->latin1_units + right_offset, length) == 0
            : memcmp(left->utf16_units, right->utf16_units + right_offset,
                length * sizeof(c16)) == 0;
    }
    return left->latin1
        ? mal_string_compare_wide_units(left->latin1_units, true,
            right->utf16_units + right_offset, length) == 0
        : mal_string_compare_wide_units(right->latin1_units + right_offset, true,
            left->utf16_units, length) == 0;
}

typedef enum MalStringRopeEquality {
    MAL_STRING_ROPE_DIFFERENT,
    MAL_STRING_ROPE_EQUAL,
    MAL_STRING_ROPE_TOO_DEEP,
} MalStringRopeEquality;

/** Compare a rope or slice of `flat`'s length against its contiguous payload by
 * walking leaves directly, without iterator state, allocation, or flattening. */
static MalStringRopeEquality mal_string_rope_equals_segment(
    const MalString *rope, const MalStringSegment *flat
) {
    const MalString *pending[MAL_STRING_STRUCTURAL_COMPARE_CAPACITY];
    usize count = 0;
    usize offset = 0;
    const MalString *node = rope;
    for (;;) {
        while (node->storage == MAL_STRING_STORAGE_CONS) {
            if (count == countof(pending)) return MAL_STRING_ROPE_TOO_DEEP;
            pending[count++] = node->right;
            node = node->left;
        }
        MalStringSegment leaf = node->storage == MAL_STRING_STORAGE_DEPENDENT
            ? mal_string_leaf_segment(node->parent, node->slice_offset, node->length)
            : mal_string_leaf_segment(node, 0, node->length);
        if (!mal_string_segments_equal(&leaf, flat, offset, node->length)) {
            return MAL_STRING_ROPE_DIFFERENT;
        }
        offset += node->length;
        if (count == 0) return MAL_STRING_ROPE_EQUAL;
        node = pending[--count];
    }
}

bool mal_string_has_ascii_units(const MalString *string, const char *ascii) {
    usize length = mal_string_length(string);
    if (length == 0) return true;
    if (string->storage < MAL_STRING_STORAGE_DEPENDENT) {
        if (string->latin1) {
            return memcmp(string->storage == MAL_STRING_STORAGE_INLINE
                ? mal_string_inline_latin1(string) : string->latin1_units, ascii, length) == 0;
        }
        for (usize i = 0; i < length; i++) {
            if (mal_string_flat_code_unit_at(string, i) != (c16) (u8) ascii[i]) return false;
        }
        return true;
    }
    MalStringIterator iterator;
    MalStringSegment segment;
    mal_string_iterator_init(&iterator, string, 0, length);
    usize offset = 0;
    bool equal = true;
    while (mal_string_iterator_next(&iterator, &segment)) {
        if (segment.latin1) {
            equal = memcmp(segment.latin1_units, ascii + offset, segment.length) == 0;
        } else {
            for (usize i = 0; i < segment.length; i++) {
                if (segment.utf16_units[i] != (c16) (u8) ascii[offset + i]) {
                    equal = false;
                    break;
                }
            }
        }
        if (!equal) break;
        offset += segment.length;
    }
    mal_string_iterator_dispose(&iterator);
    return equal;
}

static __attribute__((noinline)) bool mal_string_flat_equal(const MalString *left, const MalString *right) {
    MalStringSegment a = mal_string_leaf_segment(left, 0, left->length);
    MalStringSegment b = mal_string_leaf_segment(right, 0, right->length);
    return mal_string_segments_equal(&a, &b, 0, left->length);
}

/** When at least one of them isn't flat. Apart for its frame, which has room for a walk. */
static __attribute__((noinline)) bool mal_string_ropes_equal(const MalString *left, const MalString *right) {
    // Keys built by concatenation are compared against flat queries and atoms.
    if (left->storage < MAL_STRING_STORAGE_DEPENDENT ||
        right->storage < MAL_STRING_STORAGE_DEPENDENT) {
        bool left_flat = left->storage < MAL_STRING_STORAGE_DEPENDENT;
        MalStringSegment flat = mal_string_leaf_segment(left_flat ? left : right, 0, left->length);
        MalStringRopeEquality equality =
            mal_string_rope_equals_segment(left_flat ? right : left, &flat);
        if (equality != MAL_STRING_ROPE_TOO_DEEP) return equality == MAL_STRING_ROPE_EQUAL;
    }
    i32 structural_result;
    if (mal_string_compare_structural(left, right, &structural_result, true)) {
        return structural_result == 0;
    }

    MAL_PERF_COUNT(string_memcmp_calls);
    MAL_PERF_ADD(string_memcmp_code_units, left->length);
    return mal_string_compare_prefix(left, right, left->length, true) == 0;
}

bool mal_string_equals_same_length(const MalString *left, const MalString *right) {
    // Computing a missing hash adds an unnecessary full pass before comparison.
    if (left->hash_valid && right->hash_valid && left->hash != right->hash) {
        return false;
    }
    // Empty external strings can have a null payload pointer; memcmp requires valid pointers.
    if (left->length == 0) return true;
    if (left->storage >= MAL_STRING_STORAGE_DEPENDENT || right->storage >= MAL_STRING_STORAGE_DEPENDENT)
        return mal_string_ropes_equal(left, right);
    MAL_PERF_COUNT(string_memcmp_calls);
    MAL_PERF_ADD(string_memcmp_code_units, left->length);
    // Identifiers and keys are short; a library memcmp call costs more than the compare.
    if (left->latin1 && right->latin1 && left->length <= 16) {
        return mal_string_short_latin1_equal(
            mal_string_flat_latin1_units(left), mal_string_flat_latin1_units(right), left->length);
    }
    return mal_string_flat_equal(left, right);
}

i32 mal_string_compare(const MalString *left, const MalString *right) {
    if (left == right) return 0;
    usize min_length = left->length < right->length ? left->length : right->length;
    const u8 *left_units = mal_string_contiguous_latin1(left);
    const u8 *right_units = left_units == nullptr ? nullptr : mal_string_contiguous_latin1(right);
    if (right_units != nullptr) {
        // Words mostly differ in their first units, before a libc call pays for itself.
        usize inline_end = min_length < 8 ? min_length : 8;
        for (usize i = 0; i < inline_end; i++) {
            if (left_units[i] != right_units[i]) return left_units[i] < right_units[i] ? -1 : 1;
        }
        i32 order = min_length == inline_end ? 0
            : memcmp(left_units + inline_end, right_units + inline_end, min_length - inline_end);
        if (order != 0) return order < 0 ? -1 : 1;
        return left->length < right->length ? -1 : left->length > right->length;
    }
    if (min_length == 0) return left->length < right->length ? -1 : left->length > right->length;
    i32 result;
    if (left->storage < MAL_STRING_STORAGE_DEPENDENT &&
        right->storage < MAL_STRING_STORAGE_DEPENDENT) {
        MalStringSegment a = mal_string_leaf_segment(left, 0, min_length);
        MalStringSegment b = mal_string_leaf_segment(right, 0, min_length);
        result = mal_string_compare_segments(&a, 0, &b, 0, min_length, false);
    } else {
        if (mal_string_compare_structural(left, right, &result, false)) return result;
        result = mal_string_compare_prefix(left, right, min_length, false);
    }
    if (result != 0) return result;

    if (left->length < right->length) {
        return -1;
    }

    if (left->length > right->length) {
        return 1;
    }

    return 0;
}

const c16 *mal_string_segment_utf16(
    const MalStringSegment *segment, c16 stack[MAL_STRING_UTF16_SCRATCH_UNITS], c16 **scratch
) {
    *scratch = nullptr;
    if (!segment->latin1) return segment->utf16_units;
    c16 *units = stack;
    if (segment->length > MAL_STRING_UTF16_SCRATCH_UNITS) {
        units = malloc(sizeof(c16) * segment->length);
        if (units == nullptr) abort();
        *scratch = units;
    }
    for (usize i = 0; i < segment->length; i++) units[i] = segment->latin1_units[i];
    return units;
}

MalStringSegment mal_string_range_segment(
    MalString *string, usize start, usize length,
    c16 stack[MAL_STRING_UTF16_SCRATCH_UNITS], c16 **scratch
) {
    *scratch = nullptr;
    // Preserve cached flattening for canonical whole-string callers.
    if (start == 0 && length == mal_string_length(string)) return mal_string_flat_segment(string);
    MalStringSegment segment;
    if (mal_string_try_get_segment(string, start, length, &segment)) return segment;
    c16 *units = stack;
    if (length > MAL_STRING_UTF16_SCRATCH_UNITS) {
        units = malloc(length * sizeof(c16));
        if (units == nullptr) abort();
        *scratch = units;
    }
    // Unicode context and composition cannot consume code units outside this range.
    mal_string_copy_range_to(string, start, length, units);
    return (MalStringSegment) {.latin1 = false, .utf16_units = units, .length = length};
}


const c16 *mal_string_range_utf16(MalString *string, usize start, usize length, c16 stack[MAL_STRING_UTF16_SCRATCH_UNITS], c16 **scratch) {
    *scratch = nullptr;
    if (start == 0 && length == mal_string_length(string)) return mal_string_code_units(string);
    MalStringSegment segment = mal_string_range_segment(string, start, length, stack, scratch);
    if (!segment.latin1) return segment.utf16_units;
    return mal_string_segment_utf16(&segment, stack, scratch);
}
