#include "map_object.h"

#include <math.h>
#include <string.h>

#include "gc.h"
#include "hash_index.h"
#include "perf_stats.h"
#include "profile.h"
#include "value_ops.h"

#define MAL_MAP_SMALL_CAPACITY 4

typedef struct MalMapPair {
    MalValue key;
    MalValue value;
} MalMapPair;

struct MalMapPins {
    u32 count;
    bool owner_released;
};

struct MalMapStorage {
    // Heap iterators can outlive the Map during sweep. Keep local_pins first so
    // the last such iterator can release a raw descriptor by its pin address.
    union {
        MalMapPins local_pins;
        MalMapPins *shared_pins;
    };
    void *payload;
    i32 *slots;
    u32 size;
    u32 count;
    u32 capacity;
    u32 slot_capacity;
    u32 deleted_slots;
    u32 reserve_size;
    u32 entry_hint;
    MalMapKeyDomain domain;
    bool in_cell;
    bool shares_pins;
    // A live entry owns this exact key; removing or renumbering it invalidates the mirror.
    MalValue hint_key;
    union {
        struct {
            MalValue small[MAL_MAP_SMALL_CAPACITY];
            MalValue small_values[MAL_MAP_SMALL_CAPACITY];
        };
        MalValue *int32_values;
    };
};

static_assert(sizeof(MalMapStorage) <= 128, "Map descriptor outgrew its small allocation");
static_assert(sizeof(MalMapObject) <= 32, "Map object outgrew its allocation class");
static_assert(sizeof(MalMapPair) == 2 * sizeof(MalValue), "Map pairs must not add payload padding");

static MalMapKeyDomain mal_map_key_domain(MalValue key) {
    if (mal_value_is_f64(key)) {
        f64 number = mal_value_to_f64(key);
        return number >= INT32_MIN && number <= INT32_MAX && (f64) (i32) number == number
            ? MAL_MAP_KEYS_INT32 : MAL_MAP_KEYS_NUMBER;
    }
    if (mal_value_is_string(key)) return MAL_MAP_KEYS_STRING;
    if (mal_value_is_object(key) || mal_value_is_symbol(key)) return MAL_MAP_KEYS_IDENTITY;
    return MAL_MAP_KEYS_GENERIC;
}

static MalMapKeyDomain mal_map_join_domain(MalMapKeyDomain left, MalMapKeyDomain right) {
    if (left == MAL_MAP_KEYS_EMPTY || left == right) return right;
    if ((left == MAL_MAP_KEYS_INT32 && right == MAL_MAP_KEYS_NUMBER) ||
        (left == MAL_MAP_KEYS_NUMBER && right == MAL_MAP_KEYS_INT32)) return MAL_MAP_KEYS_NUMBER;
    return MAL_MAP_KEYS_GENERIC;
}

static usize mal_map_row_width(MalMapKeyDomain domain) {
    return domain == MAL_MAP_KEYS_INT32 ? sizeof(i32) + sizeof(MalValue) : sizeof(MalMapPair);
}

static MalValue *mal_map_value_slot(MalMapStorage *storage, u32 index) {
    if (storage->payload == nullptr) return &storage->small_values[index];
    if (storage->domain == MAL_MAP_KEYS_INT32) return &storage->int32_values[index];
    return &((MalMapPair *) storage->payload)[index].value;
}

static MalValue mal_map_value_at(const MalMapStorage *storage, u32 index) {
    return *mal_map_value_slot((MalMapStorage *) storage, index);
}

// Spilled scans check values before reading stale or uninitialized dead keys.
static bool mal_map_is_live(const MalMapStorage *storage, u32 index) {
    return storage->payload == nullptr
        ? storage->small[index] != MAL_VALUE_EMPTY
        : mal_map_value_at(storage, index) != MAL_VALUE_EMPTY;
}

static MalValue mal_map_key_at(const MalMapStorage *storage, u32 index) {
    if (storage->payload == nullptr) return storage->small[index];
    if (storage->domain == MAL_MAP_KEYS_INT32) {
        return mal_value_from_f64((f64) ((i32 *) storage->payload)[index]);
    }
    return ((MalMapPair *) storage->payload)[index].key;
}

static void mal_map_store_key(
    void *payload, MalMapKeyDomain domain, u32 index, MalValue key
) {
    if (domain == MAL_MAP_KEYS_INT32) {
        ((i32 *) payload)[index] = (i32) mal_value_to_f64(key);
    } else {
        ((MalMapPair *) payload)[index].key = key;
    }
}

static bool mal_map_accepts_domain(const MalMapStorage *storage, MalMapKeyDomain domain) {
    return storage->domain == MAL_MAP_KEYS_GENERIC || storage->domain == domain ||
        (storage->domain == MAL_MAP_KEYS_NUMBER && domain == MAL_MAP_KEYS_INT32);
}

static bool mal_map_key_equals_slow(MalMapKeyDomain domain, MalValue candidate, MalValue key) {
    if (domain == MAL_MAP_KEYS_STRING) {
        return mal_value_is_string(key) &&
            mal_string_equals(mal_value_to_string(candidate), mal_value_to_string(key));
    }
    return domain == MAL_MAP_KEYS_GENERIC && mal_key_value_equals(candidate, key);
}

/*
 * Hashed-storage probe specialized by the constant `domain`. A hit returns the
 * index bucket holding an equal live key. A miss returns UINT32_MAX for lookups;
 * insertion instead returns the first reusable DELETED bucket, or the EMPTY bucket
 * that ended the search. Packed int32 storage compares `int_key`.
 */
static inline __attribute__((always_inline)) u32 mal_map_probe_in(
    const MalMapStorage *storage, MalMapKeyDomain domain, MalValue key, i32 int_key,
    u64 hash, bool insert
) {
    const u8 *controls = mal_hash_controls(storage->slots, storage->slot_capacity);
    MalHashProbe probe = mal_hash_probe(hash, storage->slot_capacity);
    u8 tag = mal_hash_tag(hash);
    u32 available = UINT32_MAX;
    for (;;) {
        MAL_PERF_COUNT(hash_index_groups);
        MalHashMask matches = mal_hash_group_match(controls + probe.group, tag);
        while (matches != 0) {
            u32 slot = probe.group + mal_hash_mask_first(matches);
            u32 index = (u32) storage->slots[slot];
            if (domain == MAL_MAP_KEYS_INT32) {
                if (((const i32 *) storage->payload)[index] == int_key) return slot;
            } else {
                MalValue candidate = ((const MalMapPair *) storage->payload)[index].key;
                if (candidate == key) return slot;
                if (domain == MAL_MAP_KEYS_STRING &&
                    mal_string_equals(mal_value_to_string(candidate), mal_value_to_string(key))) {
                    return slot;
                }
                if (domain == MAL_MAP_KEYS_GENERIC && mal_key_value_equals(candidate, key)) return slot;
            }
            matches &= matches - 1;
        }
        if (insert && available == UINT32_MAX) {
            MalHashMask deleted = mal_hash_group_match(controls + probe.group, MAL_HASH_DELETED);
            if (deleted != 0) available = probe.group + mal_hash_mask_first(deleted);
        }
        MalHashMask empty = mal_hash_group_match(controls + probe.group, MAL_HASH_EMPTY);
        if (empty != 0) {
            if (!insert) return UINT32_MAX;
            return available == UINT32_MAX ? probe.group + mal_hash_mask_first(empty) : available;
        }
        mal_hash_probe_next(&probe);
    }
}

static inline __attribute__((always_inline)) u32 mal_map_probe(
    const MalMapStorage *storage, MalValue key, i32 int_key, u64 hash, bool insert
) {
    switch (storage->domain) {
        case MAL_MAP_KEYS_INT32:
            return mal_map_probe_in(storage, MAL_MAP_KEYS_INT32, key, int_key, hash, insert);
        case MAL_MAP_KEYS_STRING:
            return mal_map_probe_in(storage, MAL_MAP_KEYS_STRING, key, 0, hash, insert);
        case MAL_MAP_KEYS_GENERIC:
            return mal_map_probe_in(storage, MAL_MAP_KEYS_GENERIC, key, 0, hash, insert);
        default:
            // Canonical Number bits and identities are equal exactly when their tagged words are.
            return mal_map_probe_in(storage, MAL_MAP_KEYS_IDENTITY, key, 0, hash, insert);
    }
}

// The key must already be accepted by the storage domain.
static u32 mal_map_find_slot(const MalMapStorage *storage, MalValue key, u64 hash) {
    i32 int_key = storage->domain == MAL_MAP_KEYS_INT32 ? (i32) mal_value_to_f64(key) : 0;
    return mal_map_probe(storage, key, int_key, hash, true);
}

// A query outside the stored domain cannot equal a stored key, so it needs no hash or probe.
static inline bool mal_map_query_in_domain(
    const MalMapStorage *storage, MalValue key, i32 *int_key
) {
    switch (storage->domain) {
        case MAL_MAP_KEYS_INT32: {
            if (!mal_value_is_f64(key)) return false;
            f64 number = mal_value_to_f64(key);
            if (!(number >= INT32_MIN && number <= INT32_MAX)) return false;
            *int_key = (i32) number;
            return (f64) *int_key == number;
        }
        case MAL_MAP_KEYS_NUMBER:
            return mal_value_is_f64(key);
        case MAL_MAP_KEYS_STRING:
            return mal_value_is_string(key);
        case MAL_MAP_KEYS_IDENTITY:
            return mal_value_is_object(key) || mal_value_is_symbol(key);
        case MAL_MAP_KEYS_GENERIC:
            return true;
        case MAL_MAP_KEYS_EMPTY:
            return false;
    }
    abort();
}

// Returns the index bucket of an equal live key in hashed storage, or UINT32_MAX.
static inline __attribute__((always_inline)) u32 mal_map_lookup_slot(
    const MalMapStorage *storage, MalValue key
) {
    i32 int_key = 0;
    if (!mal_map_query_in_domain(storage, key, &int_key)) return UINT32_MAX;
    return mal_map_probe(storage, key, int_key, mal_key_hash_value(key), false);
}

static void mal_map_fill_slots(MalMapStorage *storage, i32 *slots, u32 capacity) {
    MAL_PERF_COUNT(hash_index_rebuilds);
    mal_hash_index_reset(slots, capacity);
    storage->deleted_slots = 0;
    if (storage->domain == MAL_MAP_KEYS_INT32 && storage->payload != nullptr) {
        const i32 *keys = storage->payload;
        const MalValue *values = storage->int32_values;
        for (u32 index = 0; index < storage->count; index++) {
            if (values[index] == MAL_VALUE_EMPTY) continue;
            u64 hash = mal_key_hash_mix(mal_value_from_f64((f64) keys[index]));
            u32 slot = mal_hash_index_empty_slot(slots, capacity, hash);
            mal_hash_index_insert(slots, capacity, slot, index, hash);
        }
        return;
    }

    for (u32 i = 0; i < storage->count; i++) {
        if (!mal_map_is_live(storage, i)) continue;
        u64 hash = mal_key_hash_value(mal_map_key_at(storage, i));
        u32 slot = mal_hash_index_empty_slot(slots, capacity, hash);
        mal_hash_index_insert(slots, capacity, slot, i, hash);
    }
}

static bool mal_map_capacity(usize required, u32 minimum, u32 *out) {
    if (required > INT32_MAX - 1) return false;
    u32 capacity = minimum;
    while (capacity < required) {
        if (capacity > (u32) INT32_MAX / 2) return false;
        capacity *= 2;
    }
    *out = capacity;
    return true;
}

static bool mal_map_slot_capacity(usize members, u32 *out) {
    u32 capacity = MAL_HASH_GROUP_WIDTH;
    while (!mal_hash_index_fits(members, capacity)) {
        if (capacity > (u32) INT32_MAX / 2) return false;
        capacity *= 2;
    }
    if ((usize) capacity > SIZE_MAX / (sizeof(i32) + sizeof(u8))) return false;
    *out = capacity;
    return true;
}

// Conversion keeps tombstone positions so every pinned cursor retains its continuation.
static void mal_map_replace_payload(
    MalMapStorage *storage, MalMapKeyDomain domain, u32 capacity
) {
    usize width = mal_map_row_width(domain);
    if (capacity > SIZE_MAX / width) abort();
    MAL_PERF_ADD(map_storage_payload_bytes, capacity * width);
    void *payload = mal_heap_alloc_raw_profiled(
        mal_gc_current_heap(), capacity * width,
        MAL_PROFILE_ALLOCATION_FAMILY_COLLECTION);
    MalValue *int32_values = domain == MAL_MAP_KEYS_INT32
        ? (MalValue *) ((u8 *) payload + capacity * sizeof(i32)) : nullptr;
    if (storage->payload != nullptr && width == mal_map_row_width(storage->domain)) {
        if (domain == MAL_MAP_KEYS_INT32) {
            memcpy(payload, storage->payload, storage->count * sizeof(i32));
            memcpy(int32_values, storage->int32_values, storage->count * sizeof(MalValue));
        } else {
            memcpy(payload, storage->payload, storage->count * sizeof(MalMapPair));
        }
    } else {
        for (u32 i = 0; i < storage->count; i++) {
            MalValue value = mal_map_value_at(storage, i);
            if (domain == MAL_MAP_KEYS_INT32) int32_values[i] = value;
            else ((MalMapPair *) payload)[i].value = value;
            if (value != MAL_VALUE_EMPTY) {
                MalValue key = mal_map_key_at(storage, i);
                mal_map_store_key(payload, domain, i, key);
            }
        }
    }
    void *old_payload = storage->payload;
    storage->payload = payload;
    storage->int32_values = int32_values;
    storage->capacity = capacity;
    storage->domain = domain;
    gc_free_raw(mal_gc_current_heap(), old_payload);
}

static void mal_map_rehash(MalMapStorage *storage, u32 capacity) {
    MAL_PERF_ADD(map_storage_index_bytes, mal_hash_index_bytes(capacity));
    i32 *slots = mal_heap_alloc_raw_profiled(
        mal_gc_current_heap(), mal_hash_index_bytes(capacity),
        MAL_PROFILE_ALLOCATION_FAMILY_COLLECTION);
    mal_map_fill_slots(storage, slots, capacity);
    i32 *old_slots = storage->slots;
    storage->slots = slots;
    storage->slot_capacity = capacity;
    gc_free_raw(mal_gc_current_heap(), old_slots);
}

static MalMapPins *mal_map_pins(MalMapStorage *storage) {
    return storage->shares_pins ? storage->shared_pins : &storage->local_pins;
}

static void mal_map_free(MalMapStorage *storage) {
    gc_free_raw(mal_gc_current_heap(), storage->payload);
    gc_free_raw(mal_gc_current_heap(), storage->slots);
    if (!storage->in_cell) gc_free_raw(mal_gc_current_heap(), storage);
}

static void mal_map_compact(MalMapStorage *storage) {
    if (mal_map_pins(storage)->count != 0) return;
    storage->entry_hint = 0;
    storage->hint_key = MAL_VALUE_EMPTY;
    MAL_PERF_COUNT(map_storage_compactions);
    u32 count = 0;
    if (storage->size != 0) {
        for (u32 i = 0; i < storage->count; i++) {
            MalValue value = mal_map_value_at(storage, i);
            if (value == MAL_VALUE_EMPTY) continue;
            if (storage->payload == nullptr) {
                storage->small[count] = storage->small[i];
            } else {
                MalValue key = mal_map_key_at(storage, i);
                mal_map_store_key(storage->payload, storage->domain, count, key);
            }
            *mal_map_value_slot(storage, count) = value;
            count++;
        }
    }
    storage->count = count;
    if (count <= MAL_MAP_SMALL_CAPACITY) {
        MalValue keys[MAL_MAP_SMALL_CAPACITY];
        MalValue values[MAL_MAP_SMALL_CAPACITY];
        for (u32 i = 0; i < count; i++) {
            keys[i] = mal_map_key_at(storage, i);
            values[i] = mal_map_value_at(storage, i);
        }
        gc_free_raw(mal_gc_current_heap(), storage->payload);
        gc_free_raw(mal_gc_current_heap(), storage->slots);
        storage->payload = nullptr;
        storage->slots = nullptr;
        memcpy(storage->small, keys, count * sizeof(MalValue));
        memcpy(storage->small_values, values, count * sizeof(MalValue));
        storage->capacity = MAL_MAP_SMALL_CAPACITY;
        storage->slot_capacity = 0;
        storage->deleted_slots = 0;
        storage->reserve_size = 0;
        if (count == 0) storage->domain = MAL_MAP_KEYS_EMPTY;
        return;
    }
    u32 capacity;
    if (!mal_map_capacity(count, 4, &capacity)) abort();
    if (capacity < storage->capacity) mal_map_replace_payload(storage, storage->domain, capacity);
    u32 slots;
    if (!mal_map_slot_capacity(count, &slots)) abort();
    if (slots != storage->slot_capacity) {
        mal_map_rehash(storage, slots);
    } else {
        mal_map_fill_slots(storage, storage->slots, slots);
    }
}

static bool mal_map_should_compact(MalMapStorage *storage) {
    u32 dead = storage->count - storage->size;
    return dead != 0 && mal_map_pins(storage)->count == 0 &&
        (storage->size == 0 || storage->payload == nullptr ||
         (dead >= 16 && (dead >= storage->size ||
                        (storage->count == storage->capacity && dead >= storage->size / 4))));
}

/*
 * Maps without inline entries allocate their descriptor on first insertion. A young
 * Map releases it when emptied so it can skip finalization. An old Map keeps the
 * descriptor to amortize allocation when it cycles through empty.
 */
static MalMapStorage *mal_map_object_storage(MalMapObject *map) {
    if (map->entries == nullptr) {
        MAL_PERF_COUNT(map_storage_descriptors);
        MalMapStorage *storage = mal_heap_alloc_raw_profiled(
            mal_gc_current_heap(), sizeof(MalMapStorage), MAL_PROFILE_ALLOCATION_FAMILY_COLLECTION);
        *storage = (MalMapStorage) {.capacity = MAL_MAP_SMALL_CAPACITY};
        map->entries = storage;
        mal_heap_cell_needs_finalizer(&map->object.header);
    }
    return map->entries;
}

// Pinned storage stays, since a cursor's position indexes it.
static bool mal_map_object_release_empty(MalMapObject *map) {
    MalMapStorage *storage = map->entries;
    if (storage == nullptr || storage->in_cell || storage->size != 0 || mal_map_pins(storage)->count != 0 ||
        mal_heap_mark_is_old(mal_heap_mark_load(&map->object.header))) {
        return false;
    }
    mal_map_free(storage);
    map->entries = nullptr;
    if (!mal_heap_type_finalizes_at_birth(MAL_HEAP_MAP_OBJECT) && !mal_object_finalizes(&map->object)) {
        mal_heap_cell_owns_nothing(&map->object.header);
    }
    return true;
}

void mal_map_object_init(MalHeap *heap, MalMapObject *map, MalObject *prototype) {
    mal_object_init_deferred(heap, &map->object, prototype);
    map->entries = nullptr;
    mal_perf_collection_new(map, MAL_PERF_COLLECTION_MAP);
}

MalMapObject *mal_map_object_new(MalHeap *heap, MalObject *prototype) {
    MalMapObject *map = mal_heap_alloc(heap, sizeof(MalMapObject), MAL_HEAP_MAP_OBJECT);
    mal_map_object_init(heap, map, prototype);
    return map;
}

MalMapObject *mal_map_object_new_with_hint(MalHeap *heap, MalObject *prototype, u32 count) {
    if (count == 0 || count > MAL_MAP_SMALL_CAPACITY) return mal_map_object_new(heap, prototype);
    typedef struct {
        MalMapObject map;
        MalMapStorage entries;
    } MalSmallMap;
    MalSmallMap *cell = mal_heap_alloc(heap, sizeof(MalSmallMap), MAL_HEAP_MAP_OBJECT);
    mal_map_object_init(heap, &cell->map, prototype);
    cell->entries.capacity = MAL_MAP_SMALL_CAPACITY;
    cell->entries.in_cell = true;
    cell->map.entries = &cell->entries;
    return &cell->map;
}

bool mal_map_object_owns_storage(const MalMapObject *map) {
    const MalMapStorage *storage = map->entries;
    return storage != nullptr && (!storage->in_cell || storage->payload != nullptr || storage->shares_pins);
}

static u32 mal_map_small_find(const MalMapStorage *storage, MalValue key) {
    u32 index = mal_collection_small_find(storage->small, storage->count, key);
    return index == storage->count ? 0 : index + 1;
}

static inline __attribute__((always_inline)) u32 mal_map_storage_find(
    const MalMapStorage *storage, MalValue key
) {
    if (storage == nullptr || storage->size == 0) return 0;
    if (storage->payload == nullptr) return mal_map_small_find(storage, key);
    u32 slot = mal_map_lookup_slot(storage, key);
    return slot == UINT32_MAX ? 0 : (u32) storage->slots[slot] + 1;
}

u32 mal_map_object_find_canonical(const MalMapObject *map, MalValue key) {
    return mal_map_storage_find(map->entries, key);
}

bool mal_map_object_has_canonical(const MalMapObject *map, MalValue key) {
    return mal_map_object_find_canonical(map, key) != 0;
}

bool mal_map_object_has(const MalMapObject *map, MalValue value) {
    return mal_map_object_has_canonical(map, mal_collection_canonical_value(value));
}

MalValue mal_map_object_get(const MalMapObject *map, MalValue key) {
    u32 entry = mal_map_object_find_canonical(map, mal_collection_canonical_value(key));
    return entry == 0 ? MAL_VALUE_UNDEFINED : mal_map_storage_value(map->entries, entry);
}

MalValue mal_map_storage_key(const MalMapStorage *storage, u32 entry) {
    return mal_map_key_at(storage, entry - 1);
}

MalValue mal_map_storage_value(const MalMapStorage *storage, u32 entry) {
    return mal_map_value_at(storage, entry - 1);
}

const MalValue *mal_map_storage_dense_values(const MalMapStorage *storage) {
    if (storage == nullptr || storage->count != storage->size) return nullptr;
    if (storage->payload == nullptr) return storage->small_values;
    return storage->domain == MAL_MAP_KEYS_INT32 ? storage->int32_values : nullptr;
}

static inline __attribute__((always_inline)) u32 mal_map_storage_entry_hint(
    const MalMapStorage *storage, MalValue key
) {
    if (storage == nullptr || storage->entry_hint == 0) return 0;
    if (storage->hint_key == key) return storage->entry_hint;
    if (!mal_value_is_string(key) && !mal_value_is_bigint(key)) return 0;
    return mal_key_value_equals(storage->hint_key, key) ? storage->entry_hint : 0;
}

static inline __attribute__((always_inline)) u32 mal_map_storage_counted_hint(
    const MalMapStorage *storage, MalValue key
) {
    MAL_PERF_COUNT(map_get_set_cache_checks);
    u32 entry = mal_map_storage_entry_hint(storage, key);
    if (entry != 0) MAL_PERF_COUNT(map_get_set_cache_hits);
    else MAL_PERF_COUNT(map_get_set_cache_misses);
    return entry;
}

u32 mal_map_object_entry_hint(const MalMapObject *map, MalValue key) {
    return mal_map_storage_counted_hint(map->entries, key);
}

// The hint keeps the Map's own key: the Map, not the caller, keeps that value alive.
static inline void mal_map_storage_remember_entry(MalMapStorage *storage, u32 entry) {
    if (storage == nullptr || storage->entry_hint == entry) return;
    storage->hint_key = entry == 0 ? MAL_VALUE_EMPTY : mal_map_key_at(storage, entry - 1);
    storage->entry_hint = entry;
}

void mal_map_object_remember_entry(MalMapObject *map, u32 entry) {
    mal_map_storage_remember_entry(map->entries, entry);
}

// Get, has and set run this for every call; keep the hint, probe and refresh in one frame.
static inline __attribute__((always_inline)) u32 mal_map_storage_find_hinted(
    MalMapStorage *storage, MalValue key
) {
    u32 entry = mal_map_storage_counted_hint(storage, key);
    if (entry != 0) return entry;
    entry = mal_map_storage_find(storage, key);
    if (entry != 0) mal_map_storage_remember_entry(storage, entry);
    return entry;
}

// Hashed int32 and identity keys compare by their bits, so their lookup calls nothing. The
// entry points tail-call a general variant for small storage and other domains, which keeps
// the common lookup a leaf without a frame or callee-saved spills.
static inline bool mal_map_storage_finds_bits(const MalMapStorage *storage) {
    return storage != nullptr && storage->payload != nullptr &&
        (storage->domain == MAL_MAP_KEYS_INT32 || storage->domain == MAL_MAP_KEYS_IDENTITY);
}

static inline __attribute__((always_inline)) u32 mal_map_storage_find_bits(
    MalMapStorage *storage, MalValue key
) {
    MAL_PERF_COUNT(map_get_set_cache_checks);
    if (storage->entry_hint != 0 && storage->hint_key == key) {
        MAL_PERF_COUNT(map_get_set_cache_hits);
        return storage->entry_hint;
    }
    MAL_PERF_COUNT(map_get_set_cache_misses);
    i32 int_key = 0;
    if (!mal_map_query_in_domain(storage, key, &int_key)) return 0;
    u32 slot = storage->domain == MAL_MAP_KEYS_INT32
        ? mal_map_probe_in(storage, MAL_MAP_KEYS_INT32, key, int_key, mal_key_hash_mix(key), false)
        : mal_map_probe_in(storage, MAL_MAP_KEYS_IDENTITY, key, 0, mal_key_hash_mix(key), false);
    if (slot == UINT32_MAX) return 0;
    u32 entry = (u32) storage->slots[slot] + 1;
    mal_map_storage_remember_entry(storage, entry);
    return entry;
}

/*
 * Hashed string keys: the hint matches by identity only, since comparing the contents
 * of a different string on every miss costs more than the probe, which still finds
 * an equal string held as another object.
 */
static inline bool mal_map_storage_finds_string(const MalMapStorage *storage, MalValue key) {
    return storage != nullptr && storage->payload != nullptr &&
        storage->domain == MAL_MAP_KEYS_STRING && mal_value_is_string(key);
}

// A first-group identity hit needs no content comparison. An empty control
// proves absence only if there are no keys with the same fingerprint in the group.
static inline __attribute__((always_inline)) u32 mal_map_probe_cached_string(
    MalMapStorage *storage, MalValue key
) {
    const MalString *string = mal_value_to_string(key);
    if (!string->hash_valid) return UINT32_MAX;
    u64 hash = mal_key_hash_mix(string->hash);
    u32 capacity = storage->slot_capacity;
    const i32 *slots = storage->slots;
    u32 group = mal_hash_probe(hash, capacity).group;
    const u8 *controls = mal_hash_controls(slots, capacity) + group;
    MAL_PERF_COUNT(hash_index_groups);
    MalHashMask matches = mal_hash_group_match(controls, mal_hash_tag(hash));
    if (matches == 0) {
        return mal_hash_group_match(controls, MAL_HASH_EMPTY) != 0 ? 0 : UINT32_MAX;
    }
    u32 index = (u32) slots[group + mal_hash_mask_first(matches)];
    if (((const MalMapPair *) storage->payload)[index].key != key) return UINT32_MAX;
    storage->hint_key = key;
    storage->entry_hint = index + 1;
    return index + 1;
}

// Keep the content probe shared across get and has. Both callers have checked the hint.
static __attribute__((noinline)) u32 mal_map_probe_string(
    MalMapStorage *storage, MalValue key
) {
    u32 slot = mal_map_probe_in(
        storage, MAL_MAP_KEYS_STRING, key, 0,
        mal_key_hash_mix(mal_string_hash(mal_value_to_string(key))), false);
    if (slot == UINT32_MAX) return 0;
    u32 entry = (u32) storage->slots[slot] + 1;
    if (storage->entry_hint != entry) {
        // Only the stored representative is kept alive by the Map.
        storage->hint_key = ((const MalMapPair *) storage->payload)[entry - 1].key;
        storage->entry_hint = entry;
    }
    return entry;
}

/*
 * An int32 key needs neither the canonical Number's domain test nor its conversion back to
 * an int32: on int32 storage an equal key holds the same canonical bits, so the small table
 * compares those and the packed column compares the int32, and the hash is the canonical
 * Number's, as at insertion. The entry hint is checked, counted and refreshed as for any key.
 */
static inline bool mal_map_storage_finds_int32(const MalMapStorage *storage, MalValue key) {
    return mal_value_is_int32(key) && storage != nullptr && storage->domain == MAL_MAP_KEYS_INT32;
}

// The probe after a missed hint, which it refreshes on a hit.
static inline __attribute__((always_inline)) u32 mal_map_storage_probe_int32(
    MalMapStorage *storage, i32 key, MalValue canonical
) {
    u32 entry = 0;
    if (storage->payload == nullptr) {
        u32 index = mal_collection_small_find_bits(storage->small, storage->count, canonical);
        if (index != storage->count) entry = index + 1;
    } else {
        u32 slot = mal_map_probe_in(
            storage, MAL_MAP_KEYS_INT32, canonical, key, mal_key_hash_mix(canonical), false);
        if (slot != UINT32_MAX) entry = (u32) storage->slots[slot] + 1;
    }
    // The entry's stored key is `canonical`, the mirror remember_entry would read back.
    if (entry != 0 && storage->entry_hint != entry) {
        storage->hint_key = canonical;
        storage->entry_hint = entry;
    }
    return entry;
}

static inline __attribute__((always_inline)) u32 mal_map_storage_find_int32(
    MalMapStorage *storage, i32 key
) {
    MalValue canonical = mal_value_from_f64((f64) key);
    MAL_PERF_COUNT(map_storage_int32_lookups);
    MAL_PERF_COUNT(map_get_set_cache_checks);
    if (storage->entry_hint != 0 && storage->hint_key == canonical) {
        MAL_PERF_COUNT(map_get_set_cache_hits);
        return storage->entry_hint;
    }
    MAL_PERF_COUNT(map_get_set_cache_misses);
    return mal_map_storage_probe_int32(storage, key, canonical);
}

static __attribute__((noinline)) u32 mal_map_object_find_hinted_general(
    MalMapObject *map, MalValue key
) {
    return mal_map_storage_find_hinted(map->entries, key);
}

// Keep the integer and identity probes in a leaf. String equality and the generic
// lookup carry their own frames, so a call site need only pass the Map and key.
__attribute__((noinline)) u32 mal_map_object_find_hinted(MalMapObject *map, MalValue key) {
    MalMapStorage *storage = map->entries;
    if (mal_value_is_int32(key)) {
        if (!mal_map_storage_finds_int32(storage, key)) {
            return mal_map_object_find_hinted_general(map, mal_collection_canonical_value(key));
        }
        return mal_map_storage_find_int32(storage, mal_value_to_i32(key));
    }
    if (mal_map_storage_finds_string(storage, key)) {
        MAL_PERF_COUNT(map_get_set_cache_checks);
        if (storage->entry_hint != 0 && storage->hint_key == key) {
            MAL_PERF_COUNT(map_get_set_cache_hits);
            return storage->entry_hint;
        }
        MAL_PERF_COUNT(map_get_set_cache_misses);
        u32 entry = mal_map_probe_cached_string(storage, key);
        return entry == UINT32_MAX ? mal_map_probe_string(storage, key) : entry;
    }
    if (key == MAL_VALUE_NEGATIVE_ZERO) key = mal_value_from_f64(0.0);
    if (!mal_map_storage_finds_bits(storage)) return mal_map_object_find_hinted_general(map, key);
    return mal_map_storage_find_bits(storage, key);
}

static __attribute__((noinline)) MalValue mal_map_object_get_hinted_general(
    MalMapObject *map, MalValue key
) {
    MalMapStorage *storage = map->entries;
    u32 entry = mal_map_storage_find_hinted(storage, key);
    return entry == 0 ? MAL_VALUE_UNDEFINED : mal_map_value_at(storage, entry - 1);
}

static __attribute__((noinline)) MalValue mal_map_read_string(
    MalMapStorage *storage, MalValue key
) {
    u32 entry = mal_map_probe_string(storage, key);
    return entry == 0 ? MAL_VALUE_UNDEFINED : ((const MalMapPair *) storage->payload)[entry - 1].value;
}

// Carry the canonical key through the fallback after the entry hint misses.
static __attribute__((noinline)) MalValue mal_map_object_get_probed(MalMapObject *map, MalValue key) {
    MalMapStorage *storage = map->entries;
    if (!mal_map_storage_finds_bits(storage)) return mal_map_object_get_hinted_general(map, key);
    u32 entry = mal_map_storage_find_bits(storage, key);
    return entry == 0 ? MAL_VALUE_UNDEFINED : mal_map_value_at(storage, entry - 1);
}

// The hint names a live entry across growth and widening. Read its current value on every hit.
MalValue mal_map_object_get_hinted(MalMapObject *map, MalValue key) {
    MalMapStorage *storage = map->entries;
    MalValue canonical = mal_collection_canonical_value(key);
    if (storage != nullptr && storage->entry_hint != 0 && storage->hint_key == canonical) {
        MAL_PERF_COUNT(map_get_set_cache_checks);
        MAL_PERF_COUNT(map_get_set_cache_hits);
        if (mal_map_storage_finds_int32(storage, key)) MAL_PERF_COUNT(map_storage_int32_lookups);
        return mal_map_value_at(storage, storage->entry_hint - 1);
    }
    // The hint has just missed, so an int32 key on int32 storage goes straight to the
    // probe, which calls nothing; the general entry would dispatch on the key again.
    if (mal_map_storage_finds_int32(storage, key)) {
        MAL_PERF_COUNT(map_storage_int32_lookups);
        MAL_PERF_COUNT(map_get_set_cache_checks);
        MAL_PERF_COUNT(map_get_set_cache_misses);
        u32 entry = mal_map_storage_probe_int32(storage, mal_value_to_i32(key), canonical);
        return entry == 0 ? MAL_VALUE_UNDEFINED : mal_map_value_at(storage, entry - 1);
    }
    if (mal_map_storage_finds_string(storage, key)) {
        MAL_PERF_COUNT(map_get_set_cache_checks);
        MAL_PERF_COUNT(map_get_set_cache_misses);
        u32 entry = mal_map_probe_cached_string(storage, key);
        if (entry == UINT32_MAX) return mal_map_read_string(storage, key);
        return entry == 0 ? MAL_VALUE_UNDEFINED : ((const MalMapPair *) storage->payload)[entry - 1].value;
    }
    return mal_map_object_get_probed(map, canonical);
}

MalValue mal_map_object_get_borrowed(MalMapObject *map, MalValue key, u32 *entry_out) {
    MalMapStorage *storage = map->entries;
    u32 entry = mal_map_storage_finds_bits(storage)
        ? mal_map_storage_find_bits(storage, key) : mal_map_storage_find_hinted(storage, key);
    MalValue value = entry == 0 ? MAL_VALUE_UNDEFINED : mal_map_value_at(storage, entry - 1);
    *entry_out = entry;
    return value;
}

void mal_map_object_set_borrowed(MalMapObject *map, MalValue key, MalValue value, u32 entry) {
    MalMapStorage *storage = map->entries;
    bool matches = entry != 0 && storage != nullptr && entry <= storage->count &&
        mal_map_is_live(storage, entry - 1);
    if (matches) {
        MalValue candidate = mal_map_key_at(storage, entry - 1);
        matches = candidate == key || mal_map_key_equals_slow(storage->domain, candidate, key);
    }
    if (matches) {
        mal_map_object_update_entry(map, entry, key, value);
        mal_map_storage_remember_entry(storage, entry);
    } else {
        mal_map_object_set_hinted(map, key, value);
    }
}

/*
 * Append `key`, absent from the storage, with an undefined value. A known slot is
 * where the absent key's probe ended, with its hash; growth that rehashes drops it.
 */
static u32 mal_map_insert_canonical(
    MalMapObject *map, MalMapStorage *storage, MalValue key, MalMapKeyDomain key_domain,
    bool known_slot, u32 missing_slot, u64 hash
) {
    MalMapKeyDomain domain = mal_map_join_domain(storage->domain, key_domain);
#if MAL_PERF_STATS
    mal_perf_collection_key_value(map, mal_map_key_domain(key) == MAL_MAP_KEYS_INT32
        ? mal_value_from_i32((i32) mal_value_to_f64(key)) : key);
#endif
    u32 index = storage->count;
    if (storage->payload == nullptr && storage->count < MAL_MAP_SMALL_CAPACITY) {
        MAL_PERF_COUNT(map_storage_small_inserts);
        storage->small[index] = key;
        storage->small_values[index] = MAL_VALUE_UNDEFINED;
        storage->domain = domain;
        storage->count++;
    } else {
        MAL_PERF_COUNT(map_storage_hashed_inserts);
        if (storage->payload == nullptr) {
            MAL_PERF_COUNT(map_storage_promotions);
            if (storage->in_cell) mal_heap_cell_needs_finalizer(&map->object.header);
        }
        usize desired = storage->count + 1;
        if (storage->reserve_size > storage->size) desired += storage->reserve_size - storage->size - 1;
        u32 capacity;
        if (!mal_map_capacity(desired, storage->payload == nullptr ? 4 : storage->capacity, &capacity)) abort();
        if (storage->payload == nullptr || capacity != storage->capacity ||
            mal_map_row_width(domain) != mal_map_row_width(storage->domain)) {
            mal_map_replace_payload(storage, domain, capacity);
        } else storage->domain = domain;
        usize members = storage->reserve_size > storage->size + 1 ? storage->reserve_size : storage->size + 1;
        bool reuses_deleted = known_slot &&
            mal_hash_controls(storage->slots, storage->slot_capacity)[missing_slot] == MAL_HASH_DELETED;
        if (storage->slot_capacity == 0 ||
            !mal_hash_index_fits(members + storage->deleted_slots - reuses_deleted, storage->slot_capacity)) {
            u32 slots;
            if (!mal_map_slot_capacity(members, &slots)) abort();
            mal_map_rehash(storage, slots);
            known_slot = false;
        }
        if (!known_slot) hash = mal_key_hash_value(key);
        u32 slot = known_slot ? missing_slot : mal_map_find_slot(storage, key, hash);
        mal_map_store_key(storage->payload, storage->domain, index, key);
        *mal_map_value_slot(storage, index) = MAL_VALUE_UNDEFINED;
        storage->count++;
        if (mal_hash_controls(storage->slots, storage->slot_capacity)[slot] == MAL_HASH_DELETED) storage->deleted_slots--;
        mal_hash_index_insert(storage->slots, storage->slot_capacity, slot, index, hash);
        storage->reserve_size = 0;
    }
    storage->size++;
    mal_gc_card(&map->object.header, key);
    return index + 1;
}

u32 mal_map_object_upsert_canonical(MalMapObject *map, MalValue key, bool *inserted) {
    MalMapStorage *storage = mal_map_object_storage(map);
    if (mal_map_should_compact(storage)) mal_map_compact(storage);
    MalMapKeyDomain key_domain = storage->domain == MAL_MAP_KEYS_GENERIC
        ? MAL_MAP_KEYS_GENERIC : mal_map_key_domain(key);
    bool accepts = mal_map_accepts_domain(storage, key_domain);
    u64 hash = 0;
    u32 missing_slot = 0;
    bool known_slot = storage->payload != nullptr && accepts;
    u32 existing = 0;
    if (known_slot) {
        hash = mal_key_hash_value(key);
        missing_slot = mal_map_find_slot(storage, key, hash);
        if (mal_hash_slot_live(storage->slots, storage->slot_capacity, missing_slot)) {
            existing = (u32) storage->slots[missing_slot] + 1;
        }
    } else if (accepts) {
        existing = mal_map_small_find(storage, key);
    }
    if (existing != 0) {
        if (inserted != nullptr) *inserted = false;
        return existing;
    }
    if (inserted != nullptr) *inserted = true;
    return mal_map_insert_canonical(
        map, storage, key, key_domain, known_slot, missing_slot, hash);
}

void mal_map_object_update_entry(MalMapObject *map, u32 entry, MalValue key, MalValue value) {
    MalMapStorage *storage = map->entries;
    u32 index = entry - 1;
    MalValue *value_slot = mal_map_value_slot(storage, index);
    mal_gc_write_barrier(*value_slot);
    *value_slot = value;
    if (mal_value_is_string(key)) {
        MalValue old_key = mal_map_key_at(storage, index);
        if (old_key != key) {
            const MalString *string = mal_value_to_string(key);
            bool compact = string->storage == MAL_STRING_STORAGE_INLINE;
            if (string->storage == MAL_STRING_STORAGE_OWNED || string->storage == MAL_STRING_STORAGE_PREPARED_UTF8) {
                const MalString *old_string = mal_value_to_string(old_key);
                usize unit_size = string->latin1 || old_string->latin1 ? 1 : sizeof(c16);
                usize limit = mal_heap_allocation_charge((usize) string->length * unit_size);
                compact = mal_string_retained_capacity(mal_gc_current_heap(), string) <= limit;
            }
            if (compact) {
                // Equal primitive strings share the hash and order position; keep only compact backing.
                mal_gc_write_barrier(old_key);
                if (storage->payload == nullptr) storage->small[index] = key;
                else mal_map_store_key(storage->payload, storage->domain, index, key);
                if (storage->entry_hint == entry) storage->hint_key = key;
                mal_gc_card(&map->object.header, key);
            }
        }
    }
    mal_gc_card(&map->object.header, value);
    mal_perf_collection_mutation(map);
}

/*
 * Insert a key absent from hashed storage of its own domain at `slot`, where its probe
 * ended. Most inserts need no payload growth or index rebuild, so the entry appends
 * without insert_canonical's domain and capacity planning, which would reach the same
 * layout. The entry stores exactly `key`, so the hint mirrors it without reading it back.
 */
static __attribute__((noinline)) void mal_map_object_insert_probed(
    MalMapObject *map, MalMapStorage *storage, MalValue key, MalMapKeyDomain domain, u32 slot,
    u64 hash, MalValue value
) {
    bool reuses_deleted =
        mal_hash_controls(storage->slots, storage->slot_capacity)[slot] == MAL_HASH_DELETED;
    u32 entry;
    if (storage->reserve_size > storage->size + 1 || storage->count == storage->capacity ||
        !mal_hash_index_fits(
            storage->size + 1 + storage->deleted_slots - reuses_deleted, storage->slot_capacity)) {
        entry = mal_map_insert_canonical(map, storage, key, domain, true, slot, hash);
        storage = map->entries;
        *mal_map_value_slot(storage, entry - 1) = value;
    } else {
        MAL_PERF_COUNT(map_storage_hashed_inserts);
#if MAL_PERF_STATS
        mal_perf_collection_key_value(map, domain == MAL_MAP_KEYS_INT32
            ? mal_value_from_i32((i32) mal_value_to_f64(key)) : key);
#endif
        u32 index = storage->count;
        mal_map_store_key(storage->payload, domain, index, key);
        *mal_map_value_slot(storage, index) = value;
        storage->count = index + 1;
        storage->deleted_slots -= reuses_deleted;
        mal_hash_index_insert(storage->slots, storage->slot_capacity, slot, index, hash);
        storage->reserve_size = 0;
        storage->size++;
        mal_gc_card(&map->object.header, key);
        entry = index + 1;
    }
    storage->hint_key = key;
    storage->entry_hint = entry;
    mal_gc_card(&map->object.header, value);
    mal_perf_collection_mutation(map);
}

/*
 * set for hashed int32, identity and string keys that the storage accepts: one probe
 * either finds the entry or ends where the key is inserted. Only an equal string held as
 * a different object needs update_entry's key compaction.
 */
static inline __attribute__((always_inline)) void mal_map_object_set_probed_in(
    MalMapObject *map, MalMapStorage *storage, MalMapKeyDomain domain, MalValue key, i32 int_key,
    MalValue value
) {
    MAL_PERF_COUNT(map_get_set_cache_checks);
    MAL_PERF_COUNT(map_get_set_cache_misses);
    u64 hash = domain == MAL_MAP_KEYS_STRING
        ? mal_key_hash_mix(mal_string_hash(mal_value_to_string(key))) : mal_key_hash_mix(key);
    u32 slot = mal_map_probe_in(storage, domain, key, int_key, hash, true);
    if (!mal_hash_slot_live(storage->slots, storage->slot_capacity, slot)) {
        mal_map_object_insert_probed(map, storage, key, domain, slot, hash, value);
        return;
    }
    u32 entry = (u32) storage->slots[slot] + 1;
    if (domain == MAL_MAP_KEYS_STRING && mal_map_key_at(storage, entry - 1) != key) {
        mal_map_object_update_entry(map, entry, key, value);
        mal_map_storage_remember_entry(storage, entry);
        return;
    }
    MalValue *value_slot = mal_map_value_slot(storage, entry - 1);
    mal_gc_write_barrier(*value_slot);
    *value_slot = value;
    // The entry stores exactly `key`, so the hint mirrors it without reading the key back.
    // The card barrier goes last, where nothing stays live across its call.
    if (storage->entry_hint != entry) {
        storage->hint_key = key;
        storage->entry_hint = entry;
    }
    mal_perf_collection_mutation(map);
    mal_gc_card(&map->object.header, value);
}

static __attribute__((noinline)) void mal_map_object_set_hinted_general(
    MalMapObject *map, MalValue key, MalValue value
) {
    u32 entry = mal_map_storage_counted_hint(map->entries, key);
    bool inserted = false;
    if (entry == 0) entry = mal_map_object_upsert_canonical(map, key, &inserted);
    MalMapStorage *storage = map->entries;
    if (inserted) {
        // The new entry holds this exact key and an undefined value, so nothing
        // needs a barrier or compaction.
        *mal_map_value_slot(storage, entry - 1) = value;
        mal_gc_card(&map->object.header, value);
        mal_perf_collection_mutation(map);
    } else {
        mal_map_object_update_entry(map, entry, key, value);
    }
    mal_map_storage_remember_entry(storage, entry);
}

/*
 * set on small storage without dead entries, which would need compaction first. One scan
 * either finds the key's entry or proves it absent, without the general upsert's hint,
 * compaction and domain planning. Insertion still joins the domain on the way in.
 */
static inline __attribute__((always_inline)) bool mal_map_object_set_small(
    MalMapObject *map, MalValue key, MalValue value
) {
    MalMapStorage *storage = map->entries;
    if (storage != nullptr && (storage->payload != nullptr || storage->count != storage->size)) {
        return false;
    }
    // Comparing a string costs more than looking at the hint.
    u32 hint = mal_value_is_string(key) ? mal_map_storage_counted_hint(storage, key) : 0;
    u32 index = hint != 0 ? hint - 1 : storage == nullptr ? 0
        : mal_collection_small_find(storage->small, storage->count, key);
    if (storage == nullptr || index == storage->count) {
        storage = mal_map_object_storage(map);
        index = mal_map_insert_canonical(map, storage, key, mal_map_key_domain(key), false, 0, 0) - 1;
        *mal_map_value_slot(storage, index) = value;
    } else if (storage->small[index] == key) {
        mal_gc_write_barrier(storage->small_values[index]);
        storage->small_values[index] = value;
    } else {
        // An equal string can be the more compact one to keep.
        mal_map_object_update_entry(map, index + 1, key, value);
        mal_map_storage_remember_entry(storage, index + 1);
        return true;
    }
    storage->hint_key = key;
    storage->entry_hint = index + 1;
    mal_perf_collection_mutation(map);
    mal_gc_card(&map->object.header, value);
    return true;
}

// The exact-key hint has missed; content-equal keys still go through their storage probe.
static __attribute__((noinline)) void mal_map_object_set_by_domain(
    MalMapObject *map, MalValue key, MalValue canonical, MalValue value
) {
    MalMapStorage *storage = map->entries;
    if (storage != nullptr && storage->payload != nullptr && !mal_map_should_compact(storage)) {
        switch (storage->domain) {
            case MAL_MAP_KEYS_INT32: {
                i32 int_key;
                if (mal_value_is_int32(key)) {
                    MAL_PERF_COUNT(map_storage_int32_lookups);
                    int_key = mal_value_to_i32(key);
                } else if (!mal_map_query_in_domain(storage, canonical, &int_key)) break;
                mal_map_object_set_probed_in(map, storage, MAL_MAP_KEYS_INT32, canonical, int_key, value);
                return;
            }
            case MAL_MAP_KEYS_STRING:
                if (!mal_value_is_string(canonical)) break;
                mal_map_object_set_probed_in(map, storage, MAL_MAP_KEYS_STRING, canonical, 0, value);
                return;
            case MAL_MAP_KEYS_IDENTITY: {
                i32 unused;
                if (!mal_map_query_in_domain(storage, canonical, &unused)) break;
                mal_map_object_set_probed_in(map, storage, MAL_MAP_KEYS_IDENTITY, canonical, 0, value);
                return;
            }
            default:
                break;
        }
    }
    if (!mal_map_object_set_small(map, canonical, value)) mal_map_object_set_hinted_general(map, canonical, value);
}

/*
 * The hinted entry stores exactly `hint_key`, so a set that hits the hint replaces only the
 * value, without a probe or key compaction. Small storage keeps its scan, which counts no
 * hint check, and a miss takes the dispatch, which checks and counts the hint itself.
 */
__attribute__((noinline)) void mal_map_object_set_hinted(
    MalMapObject *map, MalValue key, MalValue value
) {
    MalMapStorage *storage = map->entries;
    MalValue canonical = mal_collection_canonical_value(key);
    if (storage != nullptr && storage->payload != nullptr && storage->entry_hint != 0 &&
        storage->hint_key == canonical) {
        MAL_PERF_COUNT(map_get_set_cache_checks);
        MAL_PERF_COUNT(map_get_set_cache_hits);
        if (mal_map_storage_finds_int32(storage, key) && !mal_map_should_compact(storage)) {
            MAL_PERF_COUNT(map_storage_int32_lookups);
        }
        MalValue *value_slot = mal_map_value_slot(storage, storage->entry_hint - 1);
        mal_gc_write_barrier(*value_slot);
        *value_slot = value;
        mal_perf_collection_mutation(map);
        mal_gc_card(&map->object.header, value);
        return;
    }
    mal_map_object_set_by_domain(map, key, canonical, value);
}

void mal_map_object_set_canonical(MalMapObject *map, MalValue key, MalValue value) {
    u32 entry = mal_map_object_upsert_canonical(map, key, nullptr);
    mal_map_object_update_entry(map, entry, key, value);
}

void mal_map_object_set(MalMapObject *map, MalValue key, MalValue value) {
    mal_map_object_set_canonical(map, mal_collection_canonical_value(key), value);
}

static inline __attribute__((always_inline)) void mal_map_delete_entry(
    MalMapObject *map, MalMapStorage *storage, u32 index
) {
    if (storage->entry_hint == index + 1) {
        storage->entry_hint = 0;
        storage->hint_key = MAL_VALUE_EMPTY;
    }
    MalValue *value_slot = mal_map_value_slot(storage, index);
    if (mal_gc_marking_active) {
        // Packed keys and canonical Number keys have no edge to retain.
        if (storage->domain != MAL_MAP_KEYS_INT32 && storage->domain != MAL_MAP_KEYS_NUMBER) {
            mal_gc_satb_record(mal_map_key_at(storage, index));
        }
        mal_gc_satb_record(*value_slot);
    }
    // Inline keys mirror tombstones so linear misses need no value-lane load.
    if (storage->payload == nullptr) storage->small[index] = MAL_VALUE_EMPTY;
    *value_slot = MAL_VALUE_EMPTY;
    storage->size--;
    mal_perf_collection_mutation(map);
    if (!mal_map_object_release_empty(map) && mal_map_should_compact(storage)) mal_map_compact(storage);
}

static inline __attribute__((always_inline)) u32 mal_map_erase_bucket(MalMapStorage *storage, u32 slot) {
    u32 index = (u32) storage->slots[slot];
    storage->deleted_slots += mal_hash_index_erase(storage->slots, storage->slot_capacity, slot);
    return index;
}

bool mal_map_object_delete_canonical(MalMapObject *map, MalValue key) {
    MalMapStorage *storage = map->entries;
    if (storage == nullptr || storage->size == 0) return false;
    u32 index;
    if (storage->payload == nullptr) {
        u32 entry = mal_map_small_find(storage, key);
        if (entry == 0) return false;
        index = entry - 1;
    } else {
        u32 slot = mal_map_lookup_slot(storage, key);
        if (slot == UINT32_MAX) return false;
        index = mal_map_erase_bucket(storage, slot);
    }
    mal_map_delete_entry(map, storage, index);
    return true;
}

bool mal_map_object_delete(MalMapObject *map, MalValue value) {
    MalMapStorage *storage = map->entries;
    if (storage == nullptr || storage->size == 0) return false;
    if (!mal_map_storage_finds_int32(storage, value)) {
        return mal_map_object_delete_canonical(map, mal_collection_canonical_value(value));
    }
    i32 key = mal_value_to_i32(value);
    MalValue canonical = mal_value_from_f64((f64) key);
    u32 index;
    if (storage->payload == nullptr) {
        index = mal_collection_small_find_bits(storage->small, storage->count, canonical);
        if (index == storage->count) return false;
    } else {
        u32 slot = mal_map_probe_in(storage, MAL_MAP_KEYS_INT32, canonical, key, mal_key_hash_mix(canonical), false);
        if (slot == UINT32_MAX) return false;
        index = mal_map_erase_bucket(storage, slot);
    }
    mal_map_delete_entry(map, storage, index);
    return true;
}

usize mal_map_object_size(const MalMapObject *map) {
    return map->entries == nullptr ? 0 : map->entries->size;
}

void mal_map_object_clear(MalMapObject *map) {
    MalMapStorage *storage = map->entries;
    if (storage == nullptr) return;
    storage->entry_hint = 0;
    storage->hint_key = MAL_VALUE_EMPTY;
    bool mutated = storage->size != 0;
    if (mal_gc_marking_active) {
        for (u32 i = 0; i < storage->count; i++) {
            MalValue value = mal_map_value_at(storage, i);
            if (value == MAL_VALUE_EMPTY) continue;
            mal_gc_write_barrier(mal_map_key_at(storage, i));
            mal_gc_write_barrier(value);
        }
    }
    storage->size = 0;
    if (mal_map_pins(storage)->count == 0) {
        // Unpinned clear discards every row, so no cursor needs tombstone writes or index reset.
        if (!mal_map_object_release_empty(map) && storage->count != 0) mal_map_compact(storage);
    } else {
        if (storage->payload == nullptr) {
            for (u32 i = 0; i < storage->count; i++) {
                storage->small[i] = MAL_VALUE_EMPTY;
                storage->small_values[i] = MAL_VALUE_EMPTY;
            }
        } else if (storage->domain == MAL_MAP_KEYS_INT32) {
            for (u32 i = 0; i < storage->count; i++) storage->int32_values[i] = MAL_VALUE_EMPTY;
        } else {
            MalMapPair *pairs = storage->payload;
            for (u32 i = 0; i < storage->count; i++) pairs[i].value = MAL_VALUE_EMPTY;
        }
        if (storage->slot_capacity != 0) mal_hash_index_reset(storage->slots, storage->slot_capacity);
        storage->deleted_slots = 0;
    }
    if (mutated) mal_perf_collection_mutation(map);
}

bool mal_map_object_reserve(MalMapObject *map, usize desired_size) {
    MalMapStorage *storage = map->entries;
    if (storage != nullptr && storage->payload == nullptr &&
        desired_size <= MAL_MAP_SMALL_CAPACITY - (storage->count - storage->size)) return true;
    u32 capacity;
    u32 slots;
    if (!mal_map_capacity(desired_size, 4, &capacity) || !mal_map_slot_capacity(desired_size, &slots)) return false;
    if (desired_size <= mal_map_object_size(map)) return true;
    storage = mal_map_object_storage(map);
    if ((usize) capacity > SIZE_MAX / mal_map_row_width(storage->domain)) return false;
    if (storage->payload == nullptr) {
        if (desired_size > storage->reserve_size) storage->reserve_size = (u32) desired_size;
        return true;
    }
    usize required = storage->count + desired_size - storage->size;
    if (!mal_map_capacity(required, storage->capacity, &capacity)) return false;
    if ((usize) capacity > SIZE_MAX / mal_map_row_width(storage->domain)) return false;
    if (capacity > storage->capacity) mal_map_replace_payload(storage, storage->domain, capacity);
    if (slots > storage->slot_capacity) mal_map_rehash(storage, slots);
    return true;
}

/*
 * A compact source's buckets already refer to the correct insertion-order rows.
 * Carry over the index without looking at any key. The new descriptor owns its
 * buffers and starts without a pin or an entry hint.
 */
static void mal_map_copy_dense_storage(MalMapObject *map, const MalMapStorage *source) {
    MalMapStorage *storage = mal_map_object_storage(map);
    u32 count = source->count;
    if (source->payload == nullptr) {
        memcpy(storage->small, source->small, count * sizeof(MalValue));
        memcpy(storage->small_values, source->small_values, count * sizeof(MalValue));
    } else {
        u32 capacity;
        if (!mal_map_capacity(count, MAL_MAP_SMALL_CAPACITY, &capacity)) abort();
        usize bytes = capacity * mal_map_row_width(source->domain);
        MAL_PERF_ADD(map_storage_payload_bytes, bytes);
        storage->payload = mal_heap_alloc_raw_profiled(
            mal_gc_current_heap(), bytes, MAL_PROFILE_ALLOCATION_FAMILY_COLLECTION);
        if (source->domain == MAL_MAP_KEYS_INT32) {
            storage->int32_values = (MalValue *) ((u8 *) storage->payload + capacity * sizeof(i32));
            memcpy(storage->payload, source->payload, count * sizeof(i32));
            memcpy(storage->int32_values, source->int32_values, count * sizeof(MalValue));
        } else {
            memcpy(storage->payload, source->payload, count * sizeof(MalMapPair));
        }
        bytes = mal_hash_index_bytes(source->slot_capacity);
        MAL_PERF_ADD(map_storage_index_bytes, bytes);
        storage->slots = mal_heap_alloc_raw_profiled(
            mal_gc_current_heap(), bytes, MAL_PROFILE_ALLOCATION_FAMILY_COLLECTION);
        memcpy(storage->slots, source->slots, bytes);
        storage->capacity = capacity;
        storage->slot_capacity = source->slot_capacity;
    }
    storage->domain = source->domain;
    storage->count = storage->size = count;
    // The adder lookup could have promoted the destination before these edges existed.
    mal_gc_remember_if_old(&map->object.header);
    mal_perf_collection_mutation(map);
}

void mal_map_object_copy_entries(MalMapObject *map, const MalMapObject *source) {
    const MalMapStorage *entries = source->entries;
    if (entries == nullptr || entries->size == 0) return;
    u32 slots;
    if (map->entries == nullptr && entries->count == entries->size &&
        mal_map_slot_capacity(entries->size, &slots) && entries->slot_capacity <= slots) {
        mal_map_copy_dense_storage(map, entries);
        return;
    }

    (void) mal_map_object_reserve(map, entries->size);
    MalMapIter iter;
    mal_map_iter_init(&iter, source->entries);
    MalValue key;
    MalValue value;
    while (mal_map_iter_next(&iter, &key, &value)) {
        mal_perf_collection_iteration_step(source);
        mal_map_object_set_canonical(map, key, value);
    }
}

void mal_map_iter_init(MalMapIter *iter, MalMapStorage *storage) {
    *iter = (MalMapIter) {.storage = storage};
}

static inline __attribute__((always_inline)) bool mal_map_iter_next_projected(
    MalMapIter *iter, MalValue *key, MalValue *value, bool project_key, bool member
) {
    const MalMapStorage *storage = iter->storage;
    if (storage == nullptr) return false;
    usize index = iter->index;
    usize count = storage->count;
    if (storage->payload == nullptr) {
        for (; index < count; index++) {
            MalValue mapped = storage->small_values[index];
            if (mapped == MAL_VALUE_EMPTY) continue;
            if (project_key) *key = member
                ? mal_collection_member_value(storage->small[index]) : storage->small[index];
            *value = mapped;
            iter->index = index + 1;
            return true;
        }
    } else if (storage->domain == MAL_MAP_KEYS_INT32) {
        const i32 *keys = storage->payload;
        for (; index < count; index++) {
            MalValue mapped = storage->int32_values[index];
            if (mapped == MAL_VALUE_EMPTY) continue;
            if (project_key) *key = member
                ? mal_value_from_i32(keys[index]) : mal_value_from_f64((f64) keys[index]);
            *value = mapped;
            iter->index = index + 1;
            return true;
        }
    } else {
        const MalMapPair *pairs = storage->payload;
        for (; index < count; index++) {
            MalValue mapped = pairs[index].value;
            if (mapped == MAL_VALUE_EMPTY) continue;
            if (project_key) *key = member
                ? mal_collection_member_value(pairs[index].key) : pairs[index].key;
            *value = mapped;
            iter->index = index + 1;
            return true;
        }
    }
    iter->index = index;
    return false;
}

bool mal_map_iter_next(MalMapIter *iter, MalValue *key, MalValue *value) {
    return mal_map_iter_next_projected(iter, key, value, true, false);
}

bool mal_map_iter_next_value(MalMapIter *iter, MalValue *value) {
    return mal_map_iter_next_projected(iter, nullptr, value, false, false);
}

bool mal_map_iter_next_member(MalMapIter *iter, MalValue *key, MalValue *value) {
    return mal_map_iter_next_projected(iter, key, value, true, true);
}

u32 mal_map_object_next_pair(const MalMapObject *map, u32 index, MalValue entry[static 2]) {
    MalMapIter iter = {.storage = map->entries, .index = index};
    return mal_map_iter_next_projected(&iter, &entry[0], &entry[1], true, true) ? (u32) iter.index : 0;
}

void mal_map_storage_pin(MalMapStorage *storage) {
    if (storage == nullptr) return;
    MalMapPins *pins = mal_map_pins(storage);
    if (pins->count == UINT32_MAX) abort();
    pins->count++;
}

MalMapPins *mal_map_object_pin_iterator(MalMapObject *map) {
    MalMapStorage *storage = map->entries;
    if (storage == nullptr) return nullptr;
    if (storage->in_cell && !storage->shares_pins) {
        MalMapPins *pins = mal_heap_alloc_raw_profiled(
            mal_gc_current_heap(), sizeof(MalMapPins), MAL_PROFILE_ALLOCATION_FAMILY_COLLECTION);
        *pins = storage->local_pins;
        storage->shared_pins = pins;
        storage->shares_pins = true;
        mal_heap_cell_needs_finalizer(&map->object.header);
    }
    MalMapPins *pins = mal_map_pins(storage);
    if (pins->count == UINT32_MAX) abort();
    pins->count++;
    return pins;
}

void mal_map_iterator_unpin(MalMapPins *pins) {
    if (pins == nullptr || pins->count == 0) return;
    if (--pins->count == 0 && pins->owner_released) {
        gc_free_raw(mal_gc_current_heap(), pins);
    }
}

void mal_map_storage_unpin(MalMapStorage *storage) {
    if (storage != nullptr) mal_map_iterator_unpin(mal_map_pins(storage));
}

void mal_map_object_compact(MalMapObject *map) {
    if (mal_map_object_release_empty(map)) return;
    if (map->entries != nullptr && mal_map_should_compact(map->entries)) mal_map_compact(map->entries);
}

void mal_map_storage_release_owner(MalMapStorage *storage) {
    if (storage == nullptr) return;
    MalHeap *heap = mal_gc_current_heap();
    // A small Map that an iterator has pinned only has the pins.
    if (storage->payload != nullptr) gc_free_raw(heap, storage->payload);
    if (storage->slots != nullptr) gc_free_raw(heap, storage->slots);
    if (!storage->in_cell || storage->shares_pins) {
        MalMapPins *pins = mal_map_pins(storage);
        if (pins->count == 0) gc_free_raw(heap, pins);
        else pins->owner_released = true;
    }
}

usize mal_map_storage_traced_slots(const MalMapStorage *storage) {
    if (storage == nullptr) return 0;
    return (usize) storage->size * (storage->domain == MAL_MAP_KEYS_INT32 ||
        storage->domain == MAL_MAP_KEYS_NUMBER ? 1 : 2);
}

MalMapKeyDomain mal_map_storage_key_domain(const MalMapStorage *storage) {
    return storage == nullptr ? MAL_MAP_KEYS_EMPTY : storage->domain;
}

usize mal_map_storage_order_length(const MalMapStorage *storage) {
    return storage == nullptr ? 0 : storage->count;
}

usize mal_map_storage_allocation_bytes(const MalMapStorage *storage) {
    if (storage == nullptr) return 0;
    return (storage->in_cell ? 0 : mal_heap_allocation_charge(sizeof(MalMapStorage))) +
        (storage->shares_pins ? mal_heap_allocation_charge(sizeof(MalMapPins)) : 0) +
        (storage->payload == nullptr ? 0 : mal_heap_raw_capacity(mal_gc_current_heap(), storage->payload)) +
        (storage->slots == nullptr ? 0 : mal_heap_raw_capacity(mal_gc_current_heap(), storage->slots));
}

#if MAL_PERF_STATS
// Sweep may already have reclaimed members; classify tags without dereferencing them.
u8 mal_map_object_perf_key_mask(const MalMapObject *map) {
    u8 mask = 0;
    MalMapIter iter;
    mal_map_iter_init(&iter, map->entries);
    MalValue key, mapped;
    while (mal_map_iter_next(&iter, &key, &mapped)) {
        MalValue value = mal_map_key_domain(key) == MAL_MAP_KEYS_INT32
            ? mal_value_from_i32((i32) mal_value_to_f64(key)) : key;
        mask |= mal_perf_collection_key_bit(value);
    }
    return mask;
}
#endif
