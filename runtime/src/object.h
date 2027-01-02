#pragma once

#include <assert.h>
#include <stddef.h>
#include <string.h>

#include "./defaults.h"
#include "gc.h"
#include "heap.h"
#include "shape.h"
#include "table.h"
#include "value.h"

typedef struct MalObjectStorage {
    struct MalObject *prototype;
    void *fields;
    MalTable *overflow;
} MalObjectStorage;

/** The typed tail preserves value alignment when pointers are narrower than values. */
typedef struct MalObjectFieldStorage {
    MalObjectStorage storage;
    MalValue fields[];
} MalObjectFieldStorage;

typedef enum MalObjectStorageKind {
    MAL_OBJECT_COMPACT,
    /** Prototype word only; exotic payload follows instead of inline fields. */
    MAL_OBJECT_DEFERRED,
    // The kinds from here on have a `MalObjectStorage`, which one bit tells.
    MAL_OBJECT_EMBEDDED,
    MAL_OBJECT_EXTERNAL,
} MalObjectStorageKind;

/** Compact cells keep their prototype and fields after this prefix. Embedded
 * storage starts after the prefix, including when a compact cell's former fields
 * hold the sidecar. External storage uses that word for its sidecar pointer.
 * Deferred exotics hold only their prototype there until they get named fields.
 * Known-shape Arrays can borrow storage from their cell's tail. */
typedef struct MalObject {
    MalHeapHeader header;
    /*
     * State flags packed into bitfields that sit in the padding before the first
     * 8-aligned pointer, so they do not enlarge the object base.
     */
    /** [[Extensible]]. */
    bool extensible : 1;
    /**
     * Set on the intrinsic prototypes that Arrays and primitive Strings inherit
     * through. Lets the low-level MOP invalidate the fast-elements protector
     * (mal_array_elements_protector) when an integer-index property is defined on,
     * or the prototype changed of, one of those objects — without a vm handle.
     */
    bool fast_elements_proto : 1;
    /**
     * [[IsRawJSON]] marker for JSON.rawJSON results. An internal slot (not a
     * property), so it stays invisible to getOwnPropertyNames/Symbols.
     */
    bool is_raw_json : 1;
    /** Arguments exotic-object brand used by Object.prototype.toString. */
    bool is_arguments : 1;
    /**
     * Immutable-prototype exotic object (e.g. %Object.prototype%): [[SetPrototypeOf]]
     * rejects any change to a different prototype (SetImmutablePrototype).
     */
    bool immutable_prototype : 1;
    /** Structural mutations of this object can invalidate a dependent property
     * cache because it is a prototype or an exact dictionary receiver. */
    bool is_prototype : 1;
    /**
     * Set on built-in prototypes and watched namespace/constructor objects at
     * intrinsics init. Every define/set/delete/reparent reports to the watched
     * protectors (see mal_invalidate_watched_key), which disable the cached values
     * and fast paths that the mutation can affect.
     */
    bool watched_method_proto : 1;
    /** Fields own a separate RAW buffer rather than borrowing cell or sidecar storage. */
    bool slots_owned : 1;
    /** A private Error.captureStackTrace id must be released at finalization. */
    bool has_captured_stack : 1;
    /** ECMAScript [[ErrorData]] internal slot; never exposed as a property. */
    bool has_error_data : 1;
    /** This object belongs to the protected ECMAScript primordial graph. */
    bool primordial_locked : 1;
    /**
     * A locked object that takes no new property either, as the graph's prototypes
     * do. Every object has it while the graph walk that locks it is inside it.
     */
    bool primordial_closed : 1;
    /** A non-null overflow table contains private names only. */
    bool overflow_private_only : 1;
    /** The Node EventEmitter initializer installed its symbol fields. */
    bool node_event_fields : 1;
    u8 storage_kind : 2;
    /** Property count for packed fields; tagged entry capacity otherwise. */
    u8 slot_capacity;
    /**
     * Original cell size class capacity beyond the prototype word, in eight-byte units. An
     * compact object usually has zero here. An object teaching its allocation site has more
     * than its `slot_capacity` to leave space for the lesson.
     */
    u8 inline_payload_eights;
    /** The shape, with its layout number and the state of the object above it. See `mal_object_shape`. */
    uptr shape_word;
} MalObject;

/**
 * Set in the shape word of an object that has a `MalObjectStorage`. So without it a field of
 * the shape is in the cell, and the prototype too. No shape with a field is that of a deferred
 * object, which has no room for a new one either.
 */
#define MAL_OBJECT_RECORDED ((uptr) 1 << 63)
/**
 * Set for an object that other code depends on: a prototype, a watched or locked built-in, and
 * one whose own data a guard watches. Only the last has no flag for it, and it loses the bit at
 * its first change, which clears the guard.
 */
#define MAL_OBJECT_OBSERVED ((uptr) 1 << 62)
/**
 * Set for an object with a record that still has its fields in its cell, where code for
 * objects without one finds them as well. An object that outgrows the cell loses it.
 */
#define MAL_OBJECT_HOLDS_FIELDS ((uptr) 1 << 61)
/**
 * Set for an ordinary object, a pattern or a callable with its record in its cell, which then
 * says where the fields are, all of which compiled code can read. It keeps that for as long as
 * it lives.
 */
#define MAL_OBJECT_FIELDS_BESIDE ((uptr) 1 << 60)
/**
 * Compiled code compares the word with the one of a shape, or the bits above the shape with the
 * numbers of some layouts. Either proves that none of these is set, as no number comes near them.
 * For a layout of kept slots it goes by the number alone after that, since an object has those
 * whatever its state is.
 */
#define MAL_OBJECT_STATE_BITS \
    (MAL_OBJECT_RECORDED | MAL_OBJECT_OBSERVED | MAL_OBJECT_HOLDS_FIELDS | MAL_OBJECT_FIELDS_BESIDE)

static_assert(MAL_LAYOUT_LIMIT <= MAL_OBJECT_FIELDS_BESIDE >> MAL_SHAPE_WORD_BITS, "layout numbers reach the state");

static inline MalShape *mal_object_shape(const MalObject *object) {
    return mal_shape_of_word(object->shape_word);
}

/** Whether the object has the shape, its fields are in its cell and no other code depends on it. */
static inline bool mal_object_has_plain_shape(const MalObject *object, const MalShape *shape) {
    return mal_shape_word_state(object->shape_word) == (uptr) shape;
}

/** The word of a new object that nothing depends on yet. */
static inline uptr mal_object_shape_word(const MalShape *shape, MalObjectStorageKind storage_kind) {
    return mal_shape_word(shape) | (storage_kind < MAL_OBJECT_EMBEDDED ? 0 : MAL_OBJECT_RECORDED);
}

static inline void mal_object_set_shape(MalObject *object, const MalShape *shape) {
    object->shape_word = mal_shape_word(shape) | (object->shape_word & MAL_OBJECT_STATE_BITS);
}

/** Whether a change of the object has more to do than the change. */
static inline bool mal_object_is_observed(const MalObject *object) {
    return (object->shape_word & MAL_OBJECT_OBSERVED) != 0;
}

/** Gives an object a `MalObjectStorage`, which it never loses again. */
static inline void mal_object_set_storage_kind(MalObject *object, MalObjectStorageKind storage_kind) {
    assert(storage_kind >= MAL_OBJECT_EMBEDDED);
    object->storage_kind = storage_kind;
    object->shape_word |= MAL_OBJECT_RECORDED;
}

/** Makes every change of the object report to the protectors of the built-in objects. */
static inline void mal_object_watch(MalObject *object) {
    assert(mal_object_shape(object)->tree_root == nullptr || mal_object_shape(object)->tree_root->slot_end == 0);
    object->watched_method_proto = true;
    object->shape_word |= MAL_OBJECT_OBSERVED;
}

typedef struct MalEmbeddedObject {
    MalObject object;
    MalObjectStorage storage;
} MalEmbeddedObject;

/** The word after a deferred exotic cell's prefix. Exotic objects rarely carry named
 * properties, so they keep only their prototype here and leave the sidecar out of
 * the cell until the first named property externalizes it. */
typedef union MalObjectDeferredStorage {
    MalObject *prototype;
    MalObjectStorage *external;
} MalObjectDeferredStorage;

static inline const MalObjectStorage *mal_object_storage_const(const MalObject *object) {
    if (object->storage_kind == MAL_OBJECT_EMBEDDED) {
        return (const MalObjectStorage *) (object + 1);
    }
    // Exotic and grown objects reach this behind compact-first branches that LLVM treats
    // as cold call sites, where only very cheap bodies inline. An assert's call priced it
    // out and made every non-compact field read a call; a trap keeps the check that cheap.
    if (__builtin_expect(object->storage_kind != MAL_OBJECT_EXTERNAL, 0)) __builtin_trap();
    MalObjectStorage *storage;
    memcpy(&storage, object + 1, sizeof(storage));
    return storage;
}

/**
 * Whether `object` can take another shaped property. Past the ordinary bound only
 * capacity reserved for a constructor's declared fields keeps it shaped, so map-like
 * growth still reaches dictionary mode.
 */
static inline bool mal_object_can_add_shaped_property(const MalObject *object) {
    const MalShape *shape = mal_object_shape(object);
    return shape->inline_count < MAL_SHAPE_ORDINARY_SLOTS || shape->slot_end < object->slot_capacity;
}

static inline MalObjectStorage *mal_object_storage(MalObject *object) {
    return (MalObjectStorage *) mal_object_storage_const(object);
}

static inline MalObject *mal_object_prototype(const MalObject *object) {
    if (object->storage_kind != MAL_OBJECT_EXTERNAL) {
        MalObject *prototype;
        memcpy(&prototype, object + 1, sizeof(prototype));
        return prototype;
    }
    return mal_object_storage_const(object)->prototype;
}

static inline void *mal_object_fields(const MalObject *object) {
    if (object->storage_kind == MAL_OBJECT_COMPACT) {
        return object->slot_capacity == 0 ? nullptr
            : (void *) ((u8 *) (object + 1) + sizeof(void *));
    }
    if (object->storage_kind == MAL_OBJECT_DEFERRED) return nullptr;
    return mal_object_storage_const(object)->fields;
}

// Very large generated functions otherwise call these instead of inlining them.
static inline __attribute__((always_inline)) void *mal_object_fields_nonempty(
    const MalObject *object
) {
    if (__builtin_expect(object->storage_kind == MAL_OBJECT_COMPACT, 1)) {
        return (u8 *) (object + 1) + sizeof(void *);
    }
    if (object->storage_kind == MAL_OBJECT_DEFERRED) return nullptr;
    return mal_object_storage_const(object)->fields;
}

// Every cache hit inlines this guard; a trap keeps it one instruction past the compare.
static inline __attribute__((always_inline)) void mal_object_field_check(
    const MalObject *object, u32 ordinal
) {
    if (__builtin_expect(ordinal >= mal_object_shape(object)->slot_end, 0)) __builtin_trap();
}

MalValue mal_object_materialize_empty_array(MalObject *object, u32 ordinal);

// Deferred object data occupies an accessor-shaped slot so direct loads and clones
// cannot observe the placeholder. Its descriptor exposes ordinary data attributes.
#define MAL_SHAPE_DEFERRED_DATA (1u << 7)
typedef MalValue (*MalDeferredDataInitializer)(MalVm *vm, MalObject *object, MalValue placeholder, bool *replace);

/** Register a reader that may allocate without running JavaScript or polling. */
void mal_object_register_deferred_data_initializer(MalHeapType type, MalDeferredDataInitializer initialize);
MalValue mal_object_materialize_deferred_data(MalObject *object, u32 slot);

/** A direct field whose slot the caller's layout proof already places in range. */
static inline __attribute__((always_inline)) MalValue mal_object_field_load_shaped(
    const MalObject *object, u32 ordinal
) {
    return ((const MalValue *) mal_object_fields_nonempty(object))[ordinal];
}

/** Read a shape slot of a receiver that can also have deferred own data. */
static inline __attribute__((always_inline)) MalValue mal_object_field_read(
    const MalObject *object, u32 ordinal
) {
    MalValue value = mal_object_field_load_shaped(object, ordinal);
#if !MAL_REALMS
    if (__builtin_expect(value == MAL_VALUE_LAZY_ARRAY, 0)) {
        return mal_object_materialize_empty_array((MalObject *) object, ordinal);
    }
#endif
    return value;
}

static inline __attribute__((always_inline)) MalValue mal_object_field_load(
    const MalObject *object, u32 ordinal
) {
    mal_object_field_check(object, ordinal);
    return mal_object_field_load_shaped(object, ordinal);
}

typedef enum MalAccessorKind : u8 {
    MAL_ACCESSOR_ORDINARY,
    MAL_ACCESSOR_VALUE,
    MAL_ACCESSOR_SLOT,
} MalAccessorKind;

typedef struct MalShapedAccessors {
    MalHeapHeader header;
    MalAccessorKind kind;
    u8 slot;
    // A verified getter has no setter and keeps its result or the source in that word.
    MalPropertyAccessors accessors;
} MalShapedAccessors;

typedef struct MalForwardingAccessor {
    MalShapedAccessors pair;
    // The heap's transition tree owns shapes until isolate teardown.
    uptr shape_word;
} MalForwardingAccessor;

MalValue mal_object_new_accessor_pair(MalHeap *heap, MalValue getter, MalValue setter);
MalValue mal_object_new_certified_accessor(MalHeap *heap, MalValue getter, MalValue value);
MalValue mal_object_new_forwarding_accessor(MalHeap *heap,
    MalValue getter, MalValue source, uptr shape_word, u8 slot);

static inline bool mal_object_accessor_value(MalValue field, MalValue *value) {
    if (!mal_value_is_heap_type(field, MAL_HEAP_PROPERTY_ACCESSORS)) return false;
    const MalShapedAccessors *pair = (const MalShapedAccessors *) mal_value_to_heap(field);
    if (pair->kind == MAL_ACCESSOR_VALUE) {
        *value = pair->accessors.setter;
        return true;
    }
    if (pair->kind != MAL_ACCESSOR_SLOT) return false;
    const MalObject *source = mal_value_to_object(pair->accessors.setter);
    if ((source->shape_word & ~MAL_OBJECT_OBSERVED) !=
        ((const MalForwardingAccessor *) pair)->shape_word) return false;
    *value = mal_object_field_load_shaped(source, pair->slot);
    return *value != MAL_VALUE_LAZY_ARRAY;
}

static inline MalPropertyAccessors mal_object_shaped_accessors(const MalObject *object, u32 slot) {
    MalValue field = mal_object_field_load_shaped(object, slot);
    if (mal_value_is_heap_type(field, MAL_HEAP_PROPERTY_ACCESSORS)) {
        const MalShapedAccessors *pair = (const MalShapedAccessors *) mal_value_to_heap(field);
        return (MalPropertyAccessors) {
            .getter = pair->accessors.getter,
            .setter = pair->kind == MAL_ACCESSOR_ORDINARY ? pair->accessors.setter : MAL_VALUE_UNDEFINED,
        };
    }
    // EMPTY is the native constructor placeholder, whose descriptor tells
    // function reflection to materialize it.
    return (MalPropertyAccessors) {
        .getter = field, .setter = mal_value_is_empty(field) ? field : MAL_VALUE_UNDEFINED,
    };
}
static inline MalPropertyDesc mal_object_shaped_descriptor(const MalObject *object, const MalShapeProp *prop) {
    u8 attrs = prop->attrs;
    if (__builtin_expect((attrs & MAL_PROPERTY_ACCESSOR) == 0, 1)) {
        return (MalPropertyDesc) {
            .flags = attrs, .value = mal_object_field_read(object, prop->slot),
            .getter = MAL_VALUE_UNDEFINED, .setter = MAL_VALUE_UNDEFINED,
        };
    }
    if (attrs & MAL_SHAPE_DEFERRED_DATA) {
        return (MalPropertyDesc) {
            .flags = attrs & ~(MAL_PROPERTY_ACCESSOR | MAL_SHAPE_DEFERRED_DATA),
            .value = mal_object_materialize_deferred_data((MalObject *) object, prop->slot),
            .getter = MAL_VALUE_UNDEFINED, .setter = MAL_VALUE_UNDEFINED,
        };
    }
    MalPropertyAccessors accessors = mal_object_shaped_accessors(object, prop->slot);
    return (MalPropertyDesc) {
        .flags = attrs, .value = MAL_VALUE_UNDEFINED,
        .getter = accessors.getter, .setter = accessors.setter,
    };
}

// Cache-row guards test these on every hit. In large translation units clang
// otherwise outlines them, and the call costs more than the storage-kind test.
static inline __attribute__((always_inline)) MalTable *mal_object_overflow(
    const MalObject *object
) {
    return object->storage_kind == MAL_OBJECT_COMPACT || object->storage_kind == MAL_OBJECT_DEFERRED
        ? nullptr : mal_object_storage_const(object)->overflow;
}

static inline __attribute__((always_inline)) bool mal_object_has_public_overflow(
    const MalObject *object
) {
    return mal_object_overflow(object) != nullptr && !object->overflow_private_only;
}

/**
 * Whether no string-keyed own property lives in the overflow table. Numeric keys and
 * symbols that cannot join the shape, such as accessors and well-known symbols, go to
 * the table, but they must not push the string properties added after them out of the
 * shape: own-keys order lists all numeric keys before any string and all strings before
 * any symbol, so the shape can keep growing beside such a table.
 */
static inline bool mal_object_strings_shaped(const MalObject *object) {
    const MalTable *overflow = mal_object_overflow(object);
    return overflow == nullptr || !overflow->string_keys;
}

bool mal_object_public_overflow_may_hold(const MalObject *object, MalValue key);

/**
 * Whether the overflow table may hold a public own property named `key`, which a
 * cache row proven against the shape alone cannot see. A table without names never
 * holds one, so a numeric or symbol key on a receiver keeps its string rows.
 * Site-cache hits inline this, so the key is only examined out of line.
 */
static inline bool mal_object_overflow_may_hold(const MalObject *object, MalValue key) {
    return __builtin_expect(mal_object_has_public_overflow(object), 0) &&
        mal_object_public_overflow_may_hold(object, key);
}

/**
 * Builtins with internal state that answer for no name of their own outside their MalObject
 * storage. The state of a Node stream isn't one: its fields can hold placeholders, which only
 * the general lookup resolves.
 */
#define MAL_OBJECT_BUILTIN_STORAGE_TYPES \
    (UINT64_C(1) << MAL_HEAP_MAP_OBJECT | UINT64_C(1) << MAL_HEAP_SET_OBJECT | \
     UINT64_C(1) << MAL_HEAP_WEAK_MAP_OBJECT | UINT64_C(1) << MAL_HEAP_WEAK_SET_OBJECT | \
     UINT64_C(1) << MAL_HEAP_WEAK_REF_OBJECT | UINT64_C(1) << MAL_HEAP_FINALIZATION_REGISTRY_OBJECT | \
     UINT64_C(1) << MAL_HEAP_DATE_OBJECT | UINT64_C(1) << MAL_HEAP_REGEXP_OBJECT | \
     UINT64_C(1) << MAL_HEAP_REGEXP_STRING_ITERATOR_OBJECT | UINT64_C(1) << MAL_HEAP_PROMISE_OBJECT | \
     UINT64_C(1) << MAL_HEAP_ARRAY_BUFFER_OBJECT | UINT64_C(1) << MAL_HEAP_DATA_VIEW_OBJECT | \
     UINT64_C(1) << MAL_HEAP_ITERATOR_OBJECT | UINT64_C(1) << MAL_HEAP_ITERATOR_HELPER_OBJECT | \
     UINT64_C(1) << MAL_HEAP_DISPOSABLE_STACK_OBJECT | UINT64_C(1) << MAL_HEAP_TEMPORAL_OBJECT | \
     UINT64_C(1) << MAL_HEAP_INTL_OBJECT | UINT64_C(1) << MAL_HEAP_RESPONSE_OBJECT | \
     UINT64_C(1) << MAL_HEAP_REQUEST_OBJECT | UINT64_C(1) << MAL_HEAP_HEADERS_OBJECT | \
     UINT64_C(1) << MAL_HEAP_HEADERS_ITERATOR_OBJECT | UINT64_C(1) << MAL_HEAP_BLOB_OBJECT | \
     UINT64_C(1) << MAL_HEAP_FORM_DATA_OBJECT | UINT64_C(1) << MAL_HEAP_FORM_DATA_ITERATOR_OBJECT | \
     UINT64_C(1) << MAL_HEAP_URL_PATTERN_OBJECT | UINT64_C(1) << MAL_HEAP_URL_OBJECT | \
     UINT64_C(1) << MAL_HEAP_URL_SEARCH_PARAMS_OBJECT | UINT64_C(1) << MAL_HEAP_URL_SEARCH_PARAMS_ITERATOR_OBJECT | \
     UINT64_C(1) << MAL_HEAP_EVENT_TARGET_OBJECT | UINT64_C(1) << MAL_HEAP_READABLE_STREAM_OBJECT | \
     UINT64_C(1) << MAL_HEAP_NODE_ZLIB_OBJECT | \
     UINT64_C(1) << MAL_HEAP_NODE_SQLITE_DATABASE_OBJECT | UINT64_C(1) << MAL_HEAP_NODE_SQLITE_STATEMENT_OBJECT | \
     UINT64_C(1) << MAL_HEAP_NODE_SQLITE_ITERATOR_OBJECT | UINT64_C(1) << MAL_HEAP_NODE_SQLITE_SESSION_OBJECT | \
     UINT64_C(1) << MAL_HEAP_NODE_SQLITE_TAG_STORE_OBJECT | UINT64_C(1) << MAL_HEAP_NODE_FS_FILE_HANDLE_OBJECT)

static inline bool mal_object_is_builtin_storage(MalHeapType type) {
    return type < 64 && (MAL_OBJECT_BUILTIN_STORAGE_TYPES >> type & 1);
}

static inline bool mal_object_is_process_environment(const MalObject *object) {
    const MalTable *properties = mal_object_overflow(object);
    return properties != nullptr && properties->process_environment;
}

enum { MAL_OBJECT_BORROWED_FUNCTION_STORAGE = UINT8_MAX };

/** The definition owns the original property slots until this function needs a writable copy. */
static inline bool mal_object_storage_is_borrowed(const MalObject *object) {
    return object->header.type == MAL_HEAP_FUNCTION_OBJECT &&
        object->inline_payload_eights == MAL_OBJECT_BORROWED_FUNCTION_STORAGE;
}

/** Whether a dead object has finalizer work: outside storage to free or caches to invalidate. */
static inline bool mal_object_finalizes(const MalObject *object) {
    return object->has_captured_stack || mal_object_is_observed(object) || object->slots_owned ||
        (object->storage_kind == MAL_OBJECT_EXTERNAL && !mal_object_storage_is_borrowed(object)) ||
#if MAL_REALMS
        // A definition compiled at run time dies with its last closure, and a sweep may
        // free it first. Storage a closure still borrows never has an overflow table.
        (!mal_object_storage_is_borrowed(object) && mal_object_overflow(object) != nullptr);
#else
        mal_object_overflow(object) != nullptr;
#endif
}

static_assert(sizeof(MalObject) == 8 + sizeof(void *),
              "ordinary object identity prefix grew");
static_assert(sizeof(MalObjectStorage) == 3 * sizeof(void *),
              "object sidecar grew");
static_assert(sizeof(MalEmbeddedObject) == sizeof(MalObject) + sizeof(MalObjectStorage),
              "exotic object base grew");
static_assert(offsetof(MalEmbeddedObject, storage) == sizeof(MalObject),
              "embedded storage must follow the object prefix");
static_assert(sizeof(MalObjectDeferredStorage) == sizeof(void *),
              "deferred exotic storage must stay one word");
static_assert((sizeof(MalObject) + sizeof(void *)) % alignof(MalValue) == 0,
              "compact payload must be aligned for tagged fields");

/**
 * Initialize an exotic cell whose payload follows its single prototype/storage word.
 * Compiled code takes it to have no named properties beside its shape's, but for the
 * `length` of an Array or a String, unless it has no prototype.
 */
void mal_object_init_deferred(MalHeap *heap, MalObject *object, MalObject *prototype);

void mal_object_materialize_borrowed_storage(MalObject *object);

void mal_object_set_prototype_pointer(MalObject *object, MalObject *prototype);
void mal_object_set_fields_pointer(MalObject *object, void *fields);
void mal_object_set_overflow_pointer(MalObject *object, MalTable *overflow);
/**
 * Has an object leave its kept slots when the one at hand got a value that the type of its field
 * leaves out. Compiled code uses what it finds there without a look. So this follows whatever
 * writes a field of an object, unless `mal_layout_types_slot` tells that it has no type.
 */
void mal_object_check_type_slow(MalObject *object, u32 slot, MalValue value);

static inline bool mal_object_has_kept_layout(const MalObject *object) {
    return (object->shape_word >> MAL_SHAPE_WORD_BITS & MAL_LAYOUT_FIRST_KEPT) != 0;
}

static inline __attribute__((always_inline)) void mal_object_check_type(
    MalObject *object, u32 slot, MalValue value
) {
    if (__builtin_expect(mal_object_has_kept_layout(object), 0))
        mal_object_check_type_slow(object, slot, value);
}

/** The same for all fields at once, when the object has them all and its shape. */
void mal_object_check_types_slow(MalObject *object);

static inline __attribute__((always_inline)) void mal_object_check_types(MalObject *object) {
    if (__builtin_expect(mal_object_has_kept_layout(object), 0))
        mal_object_check_types_slow(object);
}

/** Store to a field whose slot the caller's shape match already proves in range. */
static inline void mal_object_field_store_shaped(
    MalObject *object, u32 ordinal, MalValue value
) {
    // Before the fields are looked up, since it can move them.
    mal_object_check_type(object, ordinal, value);
    MalValue *field = (MalValue *) mal_object_fields_nonempty(object) + ordinal;
    if (!mal_gc_marking_active && !mal_value_is_heap(value)) {
        *field = value;
        return;
    }
    if (mal_gc_marking_active) mal_gc_satb_record(*field);
    *field = value;
    mal_gc_card(&object->header, value);
}

static inline void mal_object_field_store(MalObject *object, u32 ordinal, MalValue value) {
    mal_object_field_check(object, ordinal);
    mal_object_field_store_shaped(object, ordinal, value);
}

typedef struct MalObjectSetSite {
    const MalShape *shape;
    MalValue key;
    const MalObject *prototype;
    u64 epoch;
    /** The word of the shape after an addition; zero for an own-slot write. */
    uptr child_word;
    /** Of the property that was written or added. */
    u32 slot;
} MalObjectSetSite;

#define MAL_OBJECT_SET_SITES 512
#define MAL_OBJECT_SET_KEY_SPREAD 0x9e3779b1u

/**
 * Compiled code computes the same. The prototype counts too: instances of each subclass add the same names to the same
 * empty shape in a base constructor, and must not evict each other's row.
 */
static inline u32 mal_object_set_entry(const MalShape *shape, const MalObject *prototype, MalValue key) {
    uptr hash = ((uptr) shape >> 4) ^ ((uptr) prototype >> 3) ^ ((uptr) key >> 3) * MAL_OBJECT_SET_KEY_SPREAD;
    return (u32) ((hash ^ hash >> 9) % MAL_OBJECT_SET_SITES);
}

/** The row for `key` on objects with `shape`, or one for something else when there is none. */
static inline const MalObjectSetSite *mal_object_find_set_site(
    const MalObjectSetSite *sites, const MalShape *shape, const MalObject *prototype, MalValue key
) {
    const u32 home = mal_object_set_entry(shape, prototype, key);
    const MalObjectSetSite *site = &sites[home];
    return site->shape == shape && site->key == key ? site : &sites[home ^ 1];
}

/** Find a proven ordinary string-key addition without allocating or running user code. */
static inline MalShape *mal_object_cached_string_add_shape(
    const MalIsolateLocals *isolate, const MalObject *object, MalValue key
) {
    if (mal_object_is_observed(object) || !object->extensible ||
        mal_object_has_public_overflow(object) || mal_object_is_process_environment(object)) return nullptr;
    MalObjectSetSite *sites = isolate->object_set_sites;
    if (sites == nullptr) return nullptr;
    const MalObject *prototype = mal_object_prototype(object);
    const MalObjectSetSite *site = mal_object_find_set_site(sites, mal_object_shape(object), prototype, key);
    if (site->shape != mal_object_shape(object) || site->key != key || site->child_word == 0 ||
        site->epoch == 0 || site->epoch != isolate->prototype_chain_epoch ||
        site->prototype != prototype) return nullptr;
    return mal_shape_of_word(site->child_word);
}

/** Store the last property of a proven shape transition, before publishing the shape that has it. */
void mal_object_append_shaped_field(MalObject *object, MalShape *child, MalValue value);

void mal_object_field_initialize(
    MalObject *object, const MalShape *shape, u32 ordinal, MalValue value);

/**
 * Initialize object state in caller-provided storage.
 */
void mal_object_init(MalHeap *heap, MalObject *object, MalHeapType type, MalObject *prototype);

/**
 * Box an object allocated as `MAL_HEAP_OBJECT` without reading its header. Right after
 * allocation that read follows the header's release store, which the C compiler does
 * not forward, so the general box would dispatch on the type it just wrote.
 */
static inline MalValue mal_value_from_ordinary_object(MalObject *object) {
    return MAL_VALUE_OBJECT | ((uptr) object & MAKS_PTR);
}

/**
 * How many slots at the start of its cell the object keeps for names. For as long as it lives,
 * whatever anything does to it, each of them has the value of its name, or `MAL_VALUE_VACANT`
 * when that is no plain data property, or one whose change somebody has to hear of. So compiled
 * code that once saw the number of such a layout goes on reading and writing them there, and
 * only asks for the property itself where it finds one vacant.
 */
static inline u32 mal_object_kept_slots(const MalObject *object) {
    const MalShape *shape = mal_object_shape(object);
    const MalShape *root = shape == nullptr ? nullptr : shape->tree_root;
    return root == nullptr ? 0 : root->slot_end;
}

/** Moves the fields of an object with kept slots out of its cell, for good. */
void mal_object_vacate_slots(MalObject *object);

/** Does so for a change of the object that makes one of its own names special. */
static inline void mal_object_leave_slots(MalObject *object) {
    if (__builtin_expect(mal_object_kept_slots(object) != 0, 0)) mal_object_vacate_slots(object);
}

/** Does so where `next`, the shape that the object is about to get, differs from its own in that. */
static inline void mal_object_leave_slots_for(MalObject *object, const MalShape *next) {
    if (next != mal_object_shape(object)) mal_object_leave_slots(object);
}

/** Mark an object as participating in another object's prototype chain. */
static inline void mal_object_mark_as_prototype(MalObject *object) {
    if (object != nullptr && !object->is_prototype) {
        mal_object_leave_slots(object);
        object->is_prototype = true;
        object->shape_word |= MAL_OBJECT_OBSERVED;
        mal_heap_cell_needs_finalizer(&object->header);
    }
}

// Records have a few fields; a libc memcpy call per construction costs more than the copy.
static inline __attribute__((always_inline)) void mal_object_copy_initial_fields(
    MalValue *fields, const MalValue *values, u32 count
) {
    switch (count) {
        case 8: fields[7] = values[7]; [[fallthrough]];
        case 7: fields[6] = values[6]; [[fallthrough]];
        case 6: fields[5] = values[5]; [[fallthrough]];
        case 5: fields[4] = values[4]; [[fallthrough]];
        case 4: fields[3] = values[3]; [[fallthrough]];
        case 3: fields[2] = values[2]; [[fallthrough]];
        case 2: fields[1] = values[1]; [[fallthrough]];
        case 1: fields[0] = values[0]; return;
        default: memcpy(fields, values, sizeof(MalValue) * count); return;
    }
}

/**
 * Initialize a fresh compact cell directly in its final shape, whose `count` slots get `values`
 * one after another.
 */
static inline __attribute__((always_inline)) void mal_object_init_shaped_cell(
    MalObject *object, MalObject *prototype, MalShape *shape, const MalValue *values, u32 count
) {
    assert(count >= 1 && count <= MAL_SHAPE_MAX_INLINE_SLOTS);
    assert(shape->slot_end == count);
    mal_heap_copy_payload(object, &(MalObject) {
        .extensible = true,
        .storage_kind = MAL_OBJECT_COMPACT,
        .slot_capacity = (u8) count,
        .shape_word = mal_object_shape_word(shape, MAL_OBJECT_COMPACT),
    }, sizeof(MalObject));
    memcpy(object + 1, &prototype, sizeof(prototype));
    mal_object_mark_as_prototype(prototype);
    mal_object_copy_initial_fields(
        (MalValue *) ((u8 *) (object + 1) + sizeof(void *)), values, count);
}

static inline bool mal_object_is_locked_primordial(const MalObject *object) {
    return object != nullptr && object->primordial_locked;
}


/** Register/remove VM-owned cache rows from chain-local mutation dependencies. */
bool mal_object_register_prototype_cache(
	MalObject *receiver, MalObject *holder, void *cache,
	bool include_receiver);

/** Add a further receiver's chain through `holder` to a registered row's dependencies.
 * On failure every dependency of the row is gone, so the caller must clear it. */
bool mal_object_extend_prototype_cache(
    MalObject *receiver, MalObject *holder, void *cache, bool include_receiver);

/** Clears a VM-owned value when a watched ordinary object changes. */
void mal_object_watch_own_data(MalObject *object, MalValue *guard);
/** The same for a prototype and all of its own prototypes. */
void mal_object_watch_prototypes(MalObject *object, MalValue *guard);
void mal_object_unwatch_own_data(MalValue *guard);

void mal_object_unregister_prototype_cache(void *cache);
/** A registered cache can speak for another name from now on. */
void mal_object_note_prototype_cache_renamed(void);
/** Tells everything that depends on an observed object that it changes, or is gone. */
void mal_object_note_observed_mutation(MalObject *object);
/**
 * As `mal_object_note_observed_mutation`, for a data property `key` that gets another value and keeps
 * all else. The rows of other names stay, so that code which swaps a method of a prototype for the
 * time of a call, or counts on one, doesn't empty every site that reads through that prototype.
 */
void mal_object_note_observed_overwrite(MalObject *object, MalValue key);
/** Release pooled dependency storage when the current thread has no live rows. */
void mal_object_release_idle_prototype_dependencies(void);

/**
 * Invalidate inherited/negative cache guards when a structurally-relevant
 * mutation occurs on an object that other code observes. The overwhelmingly
 * common instance-object case folds to one flag test and no call.
 */
static inline bool mal_object_note_prototype_mutation(MalObject *object) {
    if (object == nullptr || !mal_object_is_observed(object)) {
        return false;
    }
    mal_object_note_observed_mutation(object);
    return true;
}

static inline void mal_object_note_prototype_overwrite(MalObject *object, MalValue key) {
    if (mal_object_is_observed(object)) mal_object_note_observed_overwrite(object, key);
}

/**
 * Allocate and initialize a new ordinary object.
 */
MalObject *mal_object_new(MalHeap *heap, MalObject *prototype);

/** Fallible ordinary-object constructor used by VM operations with completion checks. */
MalObject *mal_object_try_new(MalHeap *heap, MalObject *prototype);

/** The field capacity an object's first growth past its cell allocates. */
#define MAL_OBJECT_FIRST_GROWTH_SLOTS 4

/** Allocate an ordinary dictionary object and take ownership of its copied data table on success. */
MalObject *mal_object_try_new_dictionary(MalHeap *heap, MalObject *prototype, MalTable *table);

/** Copy the owned storage of a wide, ordinary enumerable data dictionary. */
MalTable *mal_object_try_copy_dictionary(const MalObject *source);

/** Install an independent dictionary in an empty ordinary object. */
bool mal_object_try_copy_dictionary_into(MalObject *target, const MalObject *source);

/**
 * Lets an object without properties get its names in the slots that the empty `shape` keeps for
 * them, which have no value until then. One that has no room for them in its cell, or that other
 * code depends on, stays as it is.
 */
void mal_object_keep_slots(MalObject *object, const MalShape *before, MalShape *shape);

/** Allocate an empty object with hidden capacity for later shape transitions. */
MalObject *mal_object_new_reserved(MalHeap *heap, MalObject *prototype, u8 capacity);
MalObject *mal_object_try_new_reserved(MalHeap *heap, MalObject *prototype, u8 capacity);

/** Allocate an ordinary object and its known inline slots in one managed cell. */
static inline MalObject *mal_object_new_shaped(MalHeap *heap, MalObject *prototype, MalShape *shape,
                                 const MalValue *values, u32 count) {
    assert(count >= 1 && count <= MAL_SHAPE_MAX_INLINE_SLOTS);
    assert(shape->slot_end == count);
    MalObject *object = mal_heap_alloc_uninitialized(
        heap, sizeof(MalObject) + sizeof(void *) + sizeof(MalValue) * count,
        MAL_HEAP_OBJECT);
    mal_object_init_shaped_cell(object, prototype, shape, values, count);
    mal_object_slot_coallocations++;
    return object;
}
MalObject *mal_object_try_new_shaped(MalHeap *heap, MalObject *prototype, MalShape *shape,
                                     const MalValue *values, u32 count);

/** Allocate a shaped copy with hidden capacity for subsequent literal fields. */
MalObject *mal_object_try_new_shaped_reserved(
    MalHeap *heap, MalObject *prototype, MalShape *shape,
    const MalValue *values, u32 count, u8 capacity);

/** Install a known final shape and copy the values of its slots into one exact buffer. */
void mal_object_set_shaped_values(
    MalObject *object, MalShape *shape, const MalValue *values, u32 count
);

__attribute__((noinline)) void mal_object_grow_slots_slow(
    MalObject *object, u32 old_count, u32 new_count
);

#define MAL_LITERAL_FIRST_OBJECTS 6

/**
 * The room that the first objects of a site need. Those objects start with spare slots so
 * even an object made once and read throughout the program can stay in its cell.
 */
typedef struct MalLiteralRoom {
    /** How many of the first objects were made. */
    alignas(u64) u8 made;
    /** As many slots as most first objects needed, or zero until they ask for more. */
    u8 slots;
    /** The slots that each of them needed, or zero while those of the literal do. */
    u8 needed[MAL_LITERAL_FIRST_OBJECTS];
} MalLiteralRoom;

#define MAL_CONSTRUCT_ROOMS 64
#define MAL_CONSTRUCT_ROOM_CLOSURES 32

/**
 * The same for the first instances of a constructor. Each function has its place in a small
 * table of the VM, for the closure of it that last made an instance. Of a function that a
 * program makes a constructor of over and over only so many closures get one, since the room
 * that nothing uses would add up.
 */
typedef struct MalConstructRoom {
    MalLiteralRoom room;
    /** Only to compare with, as they may be gone. */
    const struct MalFunctionObject *closure;
    const MalObject *prototype;
    i32 function_index;
    i32 closures;
} MalConstructRoom;

/**
 * An object that can teach its allocation site. Its cell has `capacity` slots, of
 * which it shows `slots` for a start, and it tells `room` when it needs more. `room` has to
 * live as long as the isolate.
 */
MalObject *mal_object_try_new_first(
    MalHeap *heap, MalObject *prototype, MalShape *shape, const MalValue *values, u32 count,
    u8 slots, u8 capacity, MalLiteralRoom *room);

/** Grow shaped slot storage without reallocating coallocated managed cells. The
 * capacity check stays inline, since most calls already have room. */
static inline void mal_object_grow_slots(MalObject *object, u32 old_count, u32 new_count) {
    if (__builtin_expect(new_count > object->slot_capacity, 0)) {
        mal_object_grow_slots_slow(object, old_count, new_count);
    }
}

/** Release separately-owned slots and clear the object's slot state. */
void mal_object_release_slots(MalObject *object);

/** Record a coallocated slot buffer being abandoned during dictionarization. */
void mal_object_record_slot_dictionary_migration(MalObject *object);

u64 mal_object_slot_coallocation_count(void);
u64 mal_object_slot_grow_migration_count(void);
u64 mal_object_slot_dictionary_migration_count(void);
