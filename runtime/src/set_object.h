#pragma once

#include "object.h"

typedef struct MalSetStorage MalSetStorage;
typedef struct MalSetPins MalSetPins;

typedef enum MalSetKeyDomain : u8 {
    MAL_SET_KEYS_EMPTY,
    MAL_SET_KEYS_INT32,
    MAL_SET_KEYS_NUMBER,
    MAL_SET_KEYS_STRING,
    MAL_SET_KEYS_IDENTITY,
    MAL_SET_KEYS_GENERIC,
} MalSetKeyDomain;

/** Its `MalSetStorage` follows in the same cell. */
typedef struct MalSetObject {
    MalObject object;
    MalObjectDeferredStorage object_storage;
} MalSetObject;

typedef struct MalSetIter {
    MalSetStorage *storage;
    usize index;
} MalSetIter;

static inline MalSetStorage *mal_set_storage(const MalSetObject *set) {
    return (MalSetStorage *) (set + 1);
}

MalSetObject *mal_set_object_new(MalHeap *heap, MalObject *prototype);
// Insertion requires a JavaScript member, never the internal MAL_VALUE_EMPTY sentinel.
void mal_set_object_add(MalSetObject *set, MalValue value);
// Canonical inputs must come from collection normalization or Set iteration.
void mal_set_object_add_canonical(MalSetObject *set, MalValue key);
bool mal_set_object_has(const MalSetObject *set, MalValue value);
bool mal_set_object_has_canonical(const MalSetObject *set, MalValue key);
bool mal_set_object_delete(MalSetObject *set, MalValue value);
bool mal_set_object_delete_canonical(MalSetObject *set, MalValue key);
usize mal_set_object_size(const MalSetObject *set);
void mal_set_object_clear(MalSetObject *set);
void mal_set_object_compact(MalSetObject *set);

// Empty/small storage realizes this capacity hint when it first needs a hash index.
bool mal_set_object_reserve(MalSetObject *set, usize desired_size);

// An ordered, live column that needs no JavaScript value projection, borrowed until mutation.
const MalValue *mal_set_storage_dense_members(const MalSetStorage *storage);
void mal_set_iter_init(MalSetIter *iter, MalSetStorage *storage);
bool mal_set_iter_next(MalSetIter *iter, MalValue *key);
bool mal_set_iter_next_member(MalSetIter *iter, MalValue *key);
void mal_set_storage_pin(MalSetStorage *storage);
// Finalizers may only drop ownership; they must not read or rehash dead members.
void mal_set_storage_unpin(MalSetStorage *storage);
void mal_set_storage_release_owner(MalSetStorage *storage);
/** Pins for a heap iterator, which a collection may finalize after the Set it iterates. */
MalSetPins *mal_set_object_pin_iterator(MalSetObject *set);
void mal_set_iterator_unpin(MalSetPins *pins);
/** Whether the Set owns memory outside its cell. */
bool mal_set_object_owns_storage(const MalSetObject *set);
usize mal_set_storage_traced_slots(const MalSetStorage *storage);
MalSetKeyDomain mal_set_storage_key_domain(const MalSetStorage *storage);
usize mal_set_storage_order_length(const MalSetStorage *storage);
usize mal_set_storage_allocation_bytes(const MalSetStorage *storage);

#if MAL_PERF_STATS
u8 mal_set_object_perf_key_mask(const MalSetObject *set);
#endif
