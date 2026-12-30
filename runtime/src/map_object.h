#pragma once

#include "object.h"

typedef struct MalMapStorage MalMapStorage;
typedef struct MalMapPins MalMapPins;

typedef enum MalMapKeyDomain : u8 {
    MAL_MAP_KEYS_EMPTY,
    MAL_MAP_KEYS_INT32,
    MAL_MAP_KEYS_NUMBER,
    MAL_MAP_KEYS_STRING,
    MAL_MAP_KEYS_IDENTITY,
    MAL_MAP_KEYS_GENERIC,
} MalMapKeyDomain;

typedef struct MalMapObject {
    MalObject object;
    MalObjectDeferredStorage object_storage;
    MalMapStorage *entries;
} MalMapObject;

typedef struct MalMapIter {
    MalMapStorage *storage;
    usize index;
} MalMapIter;

void mal_map_object_init(MalHeap *heap, MalMapObject *map, MalObject *prototype);
MalMapObject *mal_map_object_new(MalHeap *heap, MalObject *prototype);
// A small initial population can keep its ordered entries in the Map cell.
MalMapObject *mal_map_object_new_with_hint(MalHeap *heap, MalObject *prototype, u32 count);
bool mal_map_object_owns_storage(const MalMapObject *map);
// All insertion/update APIs require mapped values other than the internal MAL_VALUE_EMPTY sentinel.
void mal_map_object_set(MalMapObject *map, MalValue key, MalValue value);
// Canonical inputs come from collection normalization or Map/Set iteration.
void mal_map_object_set_canonical(MalMapObject *map, MalValue key, MalValue value);
bool mal_map_object_has(const MalMapObject *map, MalValue key);
bool mal_map_object_has_canonical(const MalMapObject *map, MalValue key);
MalValue mal_map_object_get(const MalMapObject *map, MalValue key);
bool mal_map_object_delete(MalMapObject *map, MalValue key);
bool mal_map_object_delete_canonical(MalMapObject *map, MalValue key);
usize mal_map_object_size(const MalMapObject *map);
void mal_map_object_clear(MalMapObject *map);
void mal_map_object_compact(MalMapObject *map);
// Copies canonical entries while the caller proves that neither iterator nor adder runs code.
void mal_map_object_copy_entries(MalMapObject *map, const MalMapObject *source);

// One-based order handles survive growth/widening; pin across mutations that may compact. Zero is absent.
u32 mal_map_object_find_canonical(const MalMapObject *map, MalValue key);
// A newly inserted entry is live with an UNDEFINED value until updated.
u32 mal_map_object_upsert_canonical(MalMapObject *map, MalValue key, bool *inserted);
MalValue mal_map_storage_key(const MalMapStorage *storage, u32 entry);
MalValue mal_map_storage_value(const MalMapStorage *storage, u32 entry);
// A contiguous live value column is borrowed until this storage changes.
const MalValue *mal_map_storage_dense_values(const MalMapStorage *storage);
// A validated entry for an equal key may adopt a compact string representative.
void mal_map_object_update_entry(MalMapObject *map, u32 entry, MalValue key, MalValue value);
// Canonical lookups that consult and refresh the entry hint shared with get/set call sequences.
u32 mal_map_object_entry_hint(const MalMapObject *map, MalValue key);
void mal_map_object_remember_entry(MalMapObject *map, u32 entry);
// The hinted operations also take keys that are not yet canonical.
u32 mal_map_object_find_hinted(MalMapObject *map, MalValue key);
MalValue mal_map_object_get_hinted(MalMapObject *map, MalValue key);
void mal_map_object_set_hinted(MalMapObject *map, MalValue key, MalValue value);
// The borrowed index contains no pointer; every update revalidates its live canonical key.
MalValue mal_map_object_get_borrowed(MalMapObject *map, MalValue key, u32 *entry_out);
void mal_map_object_set_borrowed(MalMapObject *map, MalValue key, MalValue value, u32 entry);

// Empty/small storage realizes the hint on its first spill.
bool mal_map_object_reserve(MalMapObject *map, usize desired_size);
void mal_map_iter_init(MalMapIter *iter, MalMapStorage *storage);
bool mal_map_iter_next(MalMapIter *iter, MalValue *key, MalValue *value);
bool mal_map_iter_next_value(MalMapIter *iter, MalValue *value);
// Projects a key in its JavaScript representation rather than as a canonical lookup key.
bool mal_map_iter_next_member(MalMapIter *iter, MalValue *key, MalValue *value);
/** The next order index after a live member, or zero when the cursor is exhausted. */
u32 mal_map_object_next_pair(const MalMapObject *map, u32 index, MalValue entry[static 2]);
// A native cursor holds the Map alive for the lifetime of its storage pin.
void mal_map_storage_pin(MalMapStorage *storage);
void mal_map_storage_unpin(MalMapStorage *storage);
// A heap iterator may be finalized after its target Map.
MalMapPins *mal_map_object_pin_iterator(MalMapObject *map);
void mal_map_iterator_unpin(MalMapPins *pins);
// Finalizers may only drop ownership; they must not read or rehash dead members.
void mal_map_storage_release_owner(MalMapStorage *storage);
usize mal_map_storage_traced_slots(const MalMapStorage *storage);
MalMapKeyDomain mal_map_storage_key_domain(const MalMapStorage *storage);
usize mal_map_storage_order_length(const MalMapStorage *storage);
usize mal_map_storage_allocation_bytes(const MalMapStorage *storage);

#if MAL_PERF_STATS
u8 mal_map_object_perf_key_mask(const MalMapObject *map);
#endif
