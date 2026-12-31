#pragma once

#include "./defaults.h"
#include "object.h"
#include "property_store.h"

/**
 * JS-object flavored result of attempting to define or update an own property.
 */
typedef enum MalDefineOwnStatus {
    MAL_DEFINE_OWN_APPLIED,
    MAL_DEFINE_OWN_REJECTED,
} MalDefineOwnStatus;

/**
 * Result of a JS-object flavored property lookup.
 */
typedef struct MalPropertyResolution {
    bool found;
    bool own;
    MalObject *holder;
    MalPropertyDesc desc;
} MalPropertyResolution;

/**
 * Return the backing table for an object's own properties.
 */
MalTable *mal_object_properties(MalObject *object);

/**
 * Tells an object that has only its table that a site looks up a name in it. Once enough of
 * them did, its names move to a shape, where a site finds them without the table. An object
 * gets to a table for how it was made: with more names than most, one with other attributes
 * than usual or a name that was in the way. How it is read says whether it is a record.
 */
void mal_object_note_named_read(MalObject *object);

/**
 * Return whether the object currently accepts creation of new own properties.
 */
bool mal_object_is_extensible(const MalObject *object);

/**
 * Set the object's extensibility state.
 */
void mal_object_set_extensible(MalObject *object, bool extensible);

/** Apply sealed/frozen descriptor flags directly to an exact ordinary object or array. */
void mal_object_set_integrity_level(MalObject *object, bool clear_writable);

/**
 * Make every own property of `object`, all of which live in its shape and overflow
 * table, an original of the primordial lock.
 */
void mal_object_lock_originals(MalObject *object);

/**
 * Give the original `key` of a locked built-in, or of the global object, fewer shown
 * attributes: `flags` holds the remaining ones. Its value and enumerability, which
 * locked code relies on, stay.
 */
void mal_object_restrict_original(MalObject *object, MalKey key, MalPropertyFlags flags);

/**
 * Return the object's current prototype.
 */
MalObject *mal_object_get_prototype(const MalObject *object);

/**
 * Set the object's prototype.
 */
bool mal_object_set_prototype(MalObject *object, MalObject *prototype);

/**
 * Look up an own property descriptor without walking the prototype chain.
 */
MalPropertyLookup mal_object_get_own(const MalObject *object, MalKey key);

/** Resolve a property by walking the ordinary prototype chain. */
MalPropertyResolution mal_object_resolve_property(const MalObject *object, MalKey key);
/** Also return the holder's table entry when the descriptor came from overflow storage. */
MalPropertyResolution mal_object_resolve_property_with_entry(
    const MalObject *object, MalKey key, void **entry_out
);

/**
 * Apply ordinary-object flavored define-own-property semantics.
 */
MalDefineOwnStatus mal_object_define_own(MalObject *object, MalKey key, const MalPropertyDesc *desc);

/** Define a descriptor from JavaScript without changing host table layout contracts. */
MalDefineOwnStatus mal_object_define_own_script(
    MalObject *object, MalKey key, const MalPropertyDesc *desc);

/** Insert a fresh private data element without replacing an existing brand entry. */
bool mal_object_add_private(MalObject *object, MalKey key, MalValue value);

/** The value cell of an installed private element, refreshing its name's hint; null when absent. */
MalValue *mal_object_private_value_slot(MalObject *object, MalSymbol *symbol);

bool mal_object_get_private(MalObject *object, MalSymbol *symbol, MalValue *value);

/**
 * Prove once that `final` is exactly `source` plus `count` unique default data
 * properties. Failure leaves `plan` invalid.
 */
bool mal_object_append_plan_init(
    MalShapeAppendPlan *plan, MalShape *source, MalShape *final, u32 count
);

/**
 * Apply a validated default-data append plan to an ordinary shaped object in one
 * slot growth. Per-object mismatches return false without changing the object.
 */
bool mal_object_try_append_shaped_values(
    MalObject *object, const MalShapeAppendPlan *plan, const MalValue *values,
    u32 count
);

/**
 * Perform an ordinary own-property deletion.
 */
bool mal_object_delete_own(MalObject *object, MalKey key);

/* Delete a known configurable data field without repeating the own-key lookup. */
bool mal_object_try_delete_shaped_field(MalObject *object, MalKey key, u32 field);

/* Publish the ordinary data descriptor of a native function's reserved prototype. */
void mal_object_materialize_native_prototype(MalObject *object, MalKey key, MalValue prototype);

/**
 * Perform a pragmatic ordinary set operation.
 */
bool mal_object_set(MalObject *object, MalKey key, MalValue value);

/**
 * One run of plain data additions mal_object_set_fields made: the shape it started
 * from, the receiver prototype and chain epoch under which no key reached a setter or
 * read-only property, and the shape it ended at. Zero-initialize; the owner keeps it
 * per isolate, since shapes belong to one heap.
 */
typedef struct MalObjectFieldsCache {
    u64 heap_identity;
    u64 epoch;
    const MalShape *start;
    const MalObject *prototype;
    MalShape *final;
} MalObjectFieldsCache;

/**
 * mal_object_set for each key in order. When a previous run from the same shape and
 * prototype, under the same prototype chain epoch, only added plain data properties,
 * the receiver takes that run's final shape and values in one step.
 */
void mal_object_set_fields(
    MalHeap *heap, MalObject *object, MalObjectFieldsCache *cache,
    const MalKey *keys, const MalValue *values, u32 count);

/**
 * Repeat an addition of `key` that mal_object_set or a JavaScript store already made
 * on this shape, proven while the prototype chain epoch holds. The caller rules out
 * locked primordials and the global object.
 */
bool mal_object_add_cached(MalObject *object, MalKey key, MalValue value);

/** Remember that adding `key` to objects of `shape` produced `object`'s current shape. */
void mal_object_note_added_property(const MalObject *object, const MalShape *shape, MalKey key);

/**
 * Repeat a definition of an own data property with `flags` that `object` hasn't, which
 * mal_object_note_defined_property has seen on its shape. Asks nothing of the prototypes.
 */
bool mal_object_define_cached(MalObject *object, MalKey key, MalValue value, MalPropertyFlags flags);

/** Remember that defining `key` with `flags` on an object of `shape` gave `object` its current one. */
void mal_object_note_defined_property(
    const MalObject *object, const MalShape *shape, MalKey key, MalPropertyFlags flags);

/**
 * Deoptimize a dense array to legacy table storage (no-op if already table-mode or
 * not dense). Used by operations that need per-element attributes the dense vector
 * cannot represent (e.g. Object.freeze/seal demoting elements to real table entries).
 */
void mal_object_array_deoptimize(struct MalArrayObject *array);

/**
 * Permanently clear the array-elements protector and advance the current VM's
 * matching semantic-family epoch. A cold mutation-path call; generated proof
 * regions snapshot the epoch, while runtime fast paths read the isolate boolean.
 */
void mal_invalidate_array_elements_protector(void);

/*
 * Report a mutation of a watched built-in object (`watched_method_proto`) before it
 * takes effect, advancing the current VM's protector epochs that it can affect.
 * Cold mutation-path calls.
 */

/** A define, store, or delete of `key`: breaks the protectors whose lookups reach it. */
void mal_invalidate_watched_key(const MalObject *object, MalKey key);
/**
 * Whether `object` is a locked built-in that may not gain `key`, which it doesn't
 * have yet: a prototype, or a name that changes what an existing lookup finds.
 * Locked code reads those without a guard.
 */
bool mal_object_refuses_addition(const MalObject *object, MalKey key);
/** Integrity changes keep every [[Get]] result, so only the watched-objects protector breaks. */
void mal_invalidate_watched_attributes(void);
/** Reparenting, or any change no key classifies, breaks every watched protector. */
void mal_invalidate_watched_protectors(void);
/**
 * A global primordial binding (an entry carrying MAL_PROPERTY_PRIMORDIAL in a
 * mutable build) is about to change value or kind, be deleted, or be shadowed by a
 * global lexical declaration. Cold mutation-path call.
 */
void mal_invalidate_primordial_binding(void);

