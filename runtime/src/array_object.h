#pragma once

#include "./defaults.h"
#include "object.h"
#include "perf_stats.h"

typedef struct MalArrayObject {
    // The cell's dense tail also needs tagged-value alignment on 32-bit targets.
    alignas(MalValue) MalObject object;
    // Named properties externalize this prototype word; dense elements stay in this cell.
    // Fields can borrow a sidecar's tail until growth gives them an owned buffer.
    union {
        MalObject *prototype;
        MalObjectStorage *external;
    } object_storage;

    /**
     * Dense element fast path. In dense mode (`elements != nullptr`), integer-index
     * elements at [0, dense_count) live directly in `elements` (MAL_VALUE_ARRAY_HOLE
     * marks an absent slot) and NO integer-index keys live in the property table —
     * so reads/writes of in-range indices are O(1) instead of a hash lookup. The
     * remaining (string/symbol) keys still live in the object's shape/overflow.
     *
     * An array deoptimizes back to pure table storage (the legacy representation:
     * `elements == nullptr`, every index key in the table) the first time it needs
     * non-uniform element attributes, an accessor index, or a far-sparse write that
     * would waste memory as holes. Packed seal/freeze transitions stay dense because
     * writable/configurable are uniform across every present element. After deopt
     * the dense fields stay null/zero forever for that array.
     */
    MalValue *elements;
    u32 length;
    u32 capacity;    // slots available from `elements` to the end of the vector
    u32 dense_count; // number of leading slots that are part of the dense region

    /**
     * length is writable by default; Object.defineProperty(arr, "length",
     * { writable: false }) clears this, after which length-changing stores
     * are rejected.
     */
    u32 length_writable : 1;

    /** `length` of a locked built-in array shows as writable (MAL_PROPERTY_SHOWN_WRITABLE). */
    u32 length_shown_writable : 1;

    /**
     * Set once an array has deoptimized to table storage; it then stays table-mode
     * forever (never re-densifies). Distinguishes a deopted array (elements == null,
     * must use the table) from a fresh/lazy one (elements == null, still eligible —
     * the first contiguous index store creates the vector).
     */
    u32 dense_deopted : 1;

    /**
     * Conservative hole summary for the dense region. False proves every slot in
     * [0, dense_count) is present; true may remain set after later hole filling.
     */
    u32 dense_maybe_holey : 1;

    /** Uniform attributes synthesized for every present dense element. */
    u32 dense_elements_writable : 1;
    u32 dense_elements_configurable : 1;
    /**
     * Element slots allocated in the array's own cell after the struct. The first
     * dense reserve that fits uses them, so small arrays own no separate vector.
     */
    u32 inline_capacity : 4;
    // A shifted vector keeps its offset in elements[-1], outside the traced region.
    u32 dense_has_head : 1;
    // Earlier elements contain no young edges; unindexed cards clear this frontier.
    u32 minor_scan_start : 20;
    /**
     * No write has put a heap value in the dense vector since the array was created,
     * so the collector skips the vector. Every write that may store a heap value
     * clears it, through mal_array_object_card or mal_array_object_note_element, before
     * the next safepoint; clearing is always safe. GC helpers read it without
     * synchronization: a vector that held no heap value when marking began holds
     * nothing the marking snapshot needs.
     */
    u32 dense_pointer_free : 1;
} MalArrayObject;

#define MAL_ARRAY_MINOR_SCAN_MAX ((u32) ((1u << 20) - 1))

/* Records a value written into the dense vector without the indexed card barrier. */
static inline void mal_array_object_note_element(MalArrayObject *array, MalValue value) {
    if (mal_value_is_heap(value) && array->dense_pointer_free) array->dense_pointer_free = false;
}

/* Indexed card barrier for an element store; every element store calls it, young arrays
 * included, because it also ends the vector's pointer-free state. Primitive elements,
 * young arrays and stores at or above a remembered array's scan frontier never reach
 * the out-of-line update. */
static inline __attribute__((always_inline)) void mal_array_object_card(
    MalArrayObject *array, u32 index, MalValue value
) {
    MalHeapHeader *owner = &array->object.header;
    if (!mal_value_is_heap(value)) return;
    if (array->dense_pointer_free) array->dense_pointer_free = false;
    // The decision depends only on the bits read, so it needs no ordering with the
    // element store before it or the loads after it.
    if (!mal_heap_mark_is_old(mal_heap_mark_load(owner))) return;
    if (owner->dirty == MAL_REMEMBERED_FULL ||
        (owner->dirty == MAL_REMEMBERED_ARRAY_RANGE && index >= array->minor_scan_start)) {
        return;
    }
    mal_gc_array_card_slow(owner, index, value);
}
#define MAL_ARRAY_INLINE_CAPACITY_MAX 14u
#define MAL_ARRAY_FIRST_RAW_CAPACITY 16u

static_assert(sizeof(MalArrayObject) <= 48, "MalArrayObject outgrew its 48-byte header");

static inline MalValue *mal_array_object_inline_elements(const MalArrayObject *array) {
    return (MalValue *) (array + 1);
}

static inline u32 mal_array_object_dense_head(const MalArrayObject *array) {
    return array->dense_has_head ? (u32) array->elements[-1] : 0;
}

static inline MalValue *mal_array_object_elements_base(const MalArrayObject *array) {
    u32 head = mal_array_object_dense_head(array);
    return head == 0 ? array->elements : array->elements - head;
}

/** Whether the dense vector is the array cell's own inline slots, which are never freed. */
static inline bool mal_array_object_elements_inline(const MalArrayObject *array) {
    return array->inline_capacity != 0 &&
        mal_array_object_elements_base(array) == mal_array_object_inline_elements(array);
}

/** A known-shape constructor places its sidecar after the original element reserve.
 * inline_capacity remains fixed when elements grow or deoptimize, so ownership does
 * not depend on the current dense vector or named fields. */
static inline bool mal_array_object_storage_inline(const MalArrayObject *array) {
    return array->object.storage_kind == MAL_OBJECT_EXTERNAL &&
        mal_object_storage_const(&array->object) == (const MalObjectStorage *)
            (mal_array_object_inline_elements(array) + array->inline_capacity);
}

/** Whether a dead Array has finalizer work. A known-shape constructor's sidecar lives
 * in the cell, so it is not owned storage; its fields, an overflow table and an
 * element vector that outgrow the cell are. */
static inline bool mal_array_object_finalizes(const MalArrayObject *array) {
    const MalObject *object = &array->object;
    return (array->elements != nullptr && !mal_array_object_elements_inline(array)) ||
        object->has_captured_stack || object->is_prototype || object->slots_owned ||
        (object->storage_kind == MAL_OBJECT_EXTERNAL && !mal_array_object_storage_inline(array)) ||
        mal_object_overflow(object) != nullptr;
}

/** Whether the array uses the dense element fast path (vs. legacy table storage). */
static inline bool mal_array_object_is_dense(const MalArrayObject *array) {
    return array->elements != nullptr;
}

/**
 * Read a dense element. Returns true and writes *out when `index` is in the dense
 * region and not a hole; false otherwise (caller falls back to the table / proto).
 */
static inline bool mal_array_object_dense_get(
    const MalArrayObject *array, u32 index, MalValue *out
) {
    if (array->elements == nullptr || index >= array->dense_count) return false;
    MalValue value = array->elements[index];
    if (mal_value_is_array_hole(value)) return false;
    *out = value;
    return true;
}

/** An own data element wins over every inherited index. Accessors and holes
 * leave the observable Get to the caller. */
static inline bool mal_array_object_own_data_get(
    const MalArrayObject *array, u32 index, MalValue *out
) {
    if (!array->dense_deopted) return mal_array_object_dense_get(array, index, out);
    const MalTable *table = mal_object_overflow(&array->object);
    if (table == nullptr) return false;
    MalPropertyRead read = mal_property_read(table, mal_key_index(index));
    if (read.kind != MAL_PROPERTY_READ_DATA) return false;
    *out = read.value;
    return true;
}

/** Exact numeric [[Get]] for a compiler-proven private dense Array. Its complete
 * lifetime permits only dense push/pop, length, and numeric reads, while locked
 * primordials prove an invalid or out-of-bounds Number key resolves to undefined. */
static inline MalValue mal_array_object_contained_dense_get(
    const MalArrayObject *array, f64 index
) {
    if (index >= 0 && index < (f64) array->length) {
        u32 integer = (u32) index;
        if ((f64) integer == index) {
            return array->elements[integer];
        }
    }
    return MAL_VALUE_UNDEFINED;
}

/** Read the two own data elements of a dense entry pair atomically. */
bool mal_array_object_dense_pair(
    const MalArrayObject *array, MalValue *first_out, MalValue *second_out);

/** Whether `index` is a present (non-hole) own element in the dense region. */
static inline bool mal_array_object_dense_has(const MalArrayObject *array, u32 index) {
    MalValue ignored;
    return mal_array_object_dense_get(array, index, &ignored);
}

/** Descriptor flags shared by every present dense element. */
static inline MalPropertyFlags mal_array_object_dense_element_flags(
    const MalArrayObject *array
) {
    MalPropertyFlags flags = MAL_PROPERTY_ENUMERABLE;
    if (array->dense_elements_writable) flags |= MAL_PROPERTY_WRITABLE;
    if (array->dense_elements_configurable) flags |= MAL_PROPERTY_CONFIGURABLE;
    return flags;
}

/**
 * Reserve dense element capacity without creating properties or changing length.
 * Intended for audited native builders that know how many indices they will fill.
 */
bool mal_array_object_dense_reserve(MalArrayObject *array, u32 needed);

/**
 * Reserve exactly the requested dense capacity instead of growing geometrically.
 * Intended for fresh arrays whose final dense length is known in advance.
 */
bool mal_array_object_dense_reserve_exact(MalArrayObject *array, u32 needed);

/**
 * Reserve exactly `needed` slots on a pristine private Array without publishing
 * any elements or changing length. Returns false if the array is no longer fresh.
 */
bool mal_array_object_fresh_dense_reserve_exact(MalArrayObject *array, u32 needed);

/**
 * Fallible exact reserve for a pristine private Array. Unlike the ordinary
 * reserve helper, allocation failure returns false without aborting or changing
 * the Array, so it is suitable for semantically invisible speculative state.
 */
bool mal_array_object_try_fresh_dense_reserve_exact(
    MalArrayObject *array, u32 needed);

/**
 * Append a default-data element to an intrinsic ordinary Array that has remained
 * private to its native builder since creation. This is CreateDataProperty-style:
 * it does not resolve inherited indexed properties. Capacity grows geometrically.
 * Returns false without changing the array if the fresh/contiguous contract no
 * longer holds or the dense vector cannot grow.
 */
bool mal_array_object_fresh_dense_append(MalArrayObject *array, MalValue value);


/**
 * Atomically append `count` values to a contiguous ordinary dense Array. This
 * reserves all storage before publishing any element, then applies the required
 * GC barriers. The caller is responsible for proving that inherited indexed
 * properties cannot intercept the writes. Returns false without changing the
 * array when its dense/extensible/length state is ineligible or storage cannot grow.
 */
bool mal_array_object_dense_append_many(
    MalArrayObject *array, const MalValue *values, u32 count
);
/** The same for one value, in an Array of `heap`. */
bool mal_array_object_dense_push(MalHeap *heap, MalArrayObject *array, MalValue value);

/**
 * Dense operations for an Array whose whole lifetime is compiler-contained.
 * The compiler proves the ordinary, extensible, writable, contiguous invariants;
 * these helpers assert that contract and omit the corresponding dynamic guards.
 * Push returns false only at the uint32 Array-length boundary. Pop reports
 * whether an element was present and applies the SATB deletion barrier.
 */
bool mal_array_object_contained_dense_push(
    MalArrayObject *array, const MalValue *values, u32 count
);
bool mal_array_object_contained_dense_pop(MalArrayObject *array, MalValue *value_out);

/* The last slot is own, configurable data. A concurrent tracer can still
 * see it as the mutator shortens the traced range. */
static inline void mal_array_object_remove_dense_tail(MalArrayObject *array, u32 index, MalValue value) {
    if (mal_value_is_heap(value)) mal_gc_write_barrier(value);
    array->elements[index] = MAL_VALUE_ARRAY_HOLE;
    array->dense_count = index;
    array->length = index;
    mal_perf_collection_mutation(array);
}

/**
 * Append values into the unpublished tail of a native-built dense Array. Unlike
 * dense_append_many, the Array may already have its final length (the usual
 * ArraySpeciesCreate/copy-by-change shape); `start` must equal dense_count. The
 * helper reserves before publishing, applies card barriers, and grows length
 * only when the builder started from length zero.
 */
bool mal_array_object_dense_build_values(
    MalArrayObject *array, u32 start, const MalValue *values, u32 count
);

/** Append `count` copies of one value into an unpublished dense tail. */
bool mal_array_object_dense_build_fill(
    MalArrayObject *array, u32 start, u32 count, MalValue value
);

/**
 * Append a source Array range into the unpublished tail of a native-built dense
 * result. Source holes are either preserved or materialized as undefined, and
 * the range can be read in reverse order. The source and destination must be
 * distinct and no observable operation may run while the raw range is copied.
 */
bool mal_array_object_dense_build_range(
    MalArrayObject *array, u32 start,
    const MalArrayObject *source, u32 source_start, u32 count,
    bool reverse, bool holes_as_undefined
);

/**
 * Leaf bulk kernels over a fully materialized dense region. Callers must prove
 * that ordinary indexed property operations cannot invoke user code and that
 * any required extensibility checks have already passed. These helpers apply
 * the SATB/card barriers required by raw vector movement.
 */
void mal_array_object_dense_shift(MalArrayObject *array);
bool mal_array_object_dense_unshift_many(
    MalArrayObject *array, const MalValue *values, u32 count
);
void mal_array_object_dense_reverse(MalArrayObject *array);
/** The range may start at the end of the dense elements and cover the holes after them, which
 * takes room for it: without that it does nothing and returns false. */
bool mal_array_object_dense_fill(
    MalArrayObject *array, u32 start, u32 end, MalValue value
);
void mal_array_object_dense_copy_within(
    MalArrayObject *array, u32 target, u32 start, u32 count
);
bool mal_array_object_dense_splice(
    MalArrayObject *array, u32 start, u32 delete_count,
    const MalValue *values, u32 insert_count
);

/** Result of attempting a dense default-data store. */
typedef enum MalArrayDenseStore {
    MAL_ARRAY_DENSE_APPLIED,     // stored in the vector (length already updated)
    MAL_ARRAY_DENSE_NEEDS_TABLE, // too sparse for the vector; caller deopts + tables
} MalArrayDenseStore;

/**
 * Try to store a default-data `value` at integer `index` in the dense vector of an
 * already-dense array, growing it (filling any gap with holes) and bumping length as
 * needed. Returns MAL_ARRAY_DENSE_APPLIED on success. Returns
 * MAL_ARRAY_DENSE_NEEDS_TABLE (leaving the array unchanged, still dense) when `index`
 * is too far past the dense region to store without wasting memory — the caller then
 * deoptimizes the array and stores via the table. Caller must have checked dense mode
 * and that the descriptor is default-data.
 */
MalArrayDenseStore mal_array_object_dense_store_general(MalArrayObject *array, u32 index, MalValue value);

#define MAL_ARRAY_DENSE_MAX_GAP 1024u

/**
 * The most elements a vector holds. Compiled code compares an int32 index with their count
 * as unsigned words, where a negative one has to be past them.
 */
#define MAL_ARRAY_DENSE_MAX ((u32) INT32_MAX)

/** Publish one default-data element in a reserved tail. The preceding gap has
 * never been traced, so its hole sentinels need no deletion barrier. */
static inline __attribute__((always_inline)) void mal_array_object_define_reserved_tail(
    MalArrayObject *array, u32 index, MalValue value
) {
    u32 start = array->dense_count;
    assert(start <= index && index < array->capacity);
    if (start < index) {
        for (u32 i = start; i < index; i++) array->elements[i] = MAL_VALUE_ARRAY_HOLE;
        array->dense_maybe_holey = true;
    }
    array->elements[index] = value;
    array->dense_count = index + 1;
    mal_array_object_card(array, index, value);
}

/* Default-data writes into reserved capacity need neither allocation nor a descriptor lookup.
 * Compiled code stores through this at every proven Array index, where -O2 otherwise
 * keeps it out of line and pays a call per element write. */
static inline __attribute__((always_inline)) MalArrayDenseStore mal_array_object_dense_store(
    MalArrayObject *array, u32 index, MalValue value
) {
#if !MAL_PERF_STATS
    if (array->elements != nullptr && index < array->dense_count) {
        MalValue old = array->elements[index];
        if (mal_value_is_heap(old)) mal_gc_write_barrier(old);
        array->elements[index] = value;
        mal_array_object_card(array, index, value);
        return MAL_ARRAY_DENSE_APPLIED;
    }
    if (index < array->capacity && index - array->dense_count < MAL_ARRAY_DENSE_MAX_GAP) {
        mal_array_object_define_reserved_tail(array, index, value);
        return MAL_ARRAY_DENSE_APPLIED;
    }
#endif
    return mal_array_object_dense_store_general(array, index, value);
}

/** Append after an exact reserve proved the fresh dense capacity. Inline because
 * compiled Array literals append each element through it. */
static inline __attribute__((always_inline)) void mal_array_object_fresh_dense_append_reserved(
    MalArrayObject *array, MalValue value
) {
    u32 index = array->dense_count;
    assert(!array->dense_deopted);
    assert(array->object.extensible);
    assert(array->length_writable);
    assert(array->length == index);
    assert(index < array->capacity);
    assert(array->elements != nullptr);

    array->elements[index] = value;
#if MAL_PERF_STATS
    if (!mal_value_is_array_hole(value)) mal_perf_array_element_write(array, value);
#endif
    array->dense_count = index + 1;
    array->length = index + 1;
    mal_array_object_card(array, index, value);
    mal_perf_collection_mutation(array);
}

/** Delete a dense element (mark it a hole). No-op if `index` is out of the region. */
void mal_array_object_dense_delete(MalArrayObject *array, u32 index);

/**
 * Initialize array object state in caller-provided storage.
 */
void mal_array_object_init(MalHeap *heap, MalArrayObject *array, MalObject *prototype);

/**
 * Allocate and initialize a new array object.
 */
MalArrayObject *mal_array_object_new(MalHeap *heap, MalObject *prototype);

MalArrayObject *mal_array_object_new_compact_empty(MalHeap *heap, MalObject *prototype);

MalArrayObject *mal_array_object_new_from_values_slow(
    MalHeap *heap, MalObject *prototype, const MalValue *values, u32 count
);

/* Small arrays reserve their dense vector in the cell. Keeping the common four-slot
 * capacity constant also fixes the allocator size class for a dynamic small length. */
static inline __attribute__((always_inline)) MalArrayObject *mal_array_object_new_inline_values(
    MalHeap *heap, MalObject *prototype, u32 length, u32 inline_capacity, const MalValue *values
) {
    MalArrayObject *array = mal_heap_alloc_uninitialized(
        heap, sizeof(MalArrayObject) + sizeof(MalValue) * inline_capacity, MAL_HEAP_ARRAY_OBJECT);
    MalValue *elements = mal_array_object_inline_elements(array);
    u32 count = values == nullptr ? 0 : length;
    mal_heap_copy_payload(array, &(MalArrayObject) {
        .object = {
            .extensible = true,
            .storage_kind = MAL_OBJECT_DEFERRED,
            .shape_word = mal_object_shape_word(mal_shape_root(heap), MAL_OBJECT_DEFERRED),
        },
        .object_storage = {.prototype = prototype},
        .elements = length == 0 ? nullptr : elements,
        .length = length,
        .capacity = length == 0 ? 0 : inline_capacity,
        .dense_count = count,
        .length_writable = true,
        .dense_elements_writable = true,
        .dense_elements_configurable = true,
        .inline_capacity = inline_capacity,
        .dense_pointer_free = true,
    }, sizeof(MalArrayObject));
    mal_object_mark_as_prototype(prototype);
    bool pointer_free = true;
    for (u32 index = 0; index < count; index++) {
        elements[index] = values[index];
        pointer_free = pointer_free && !mal_value_is_heap(values[index]);
    }
    array->dense_pointer_free = pointer_free;
    // Concurrent readers may see spare slots across a later layout change.
    if (count < inline_capacity && heap->concurrent_objects) {
        memset(elements + count, 0, sizeof(MalValue) * (inline_capacity - count));
    }
    if (!pointer_free && mal_heap_mark_is_old(mal_heap_mark_load(&array->object.header))) {
        for (u32 index = 0; index < count; index++) mal_gc_card(&array->object.header, values[index]);
    }
    return array;
}

/** Inputs must remain rooted across allocation. No safepoint separates the
 * initialization of the cell and its dense elements. */
static inline __attribute__((always_inline)) MalArrayObject *mal_array_object_new_from_values(
    MalHeap *heap, MalObject *prototype, const MalValue *values, u32 count
) {
#if !MAL_PERF_STATS
    if (count <= 4) return mal_array_object_new_inline_values(heap, prototype, count, 4, values);
    if (count <= MAL_ARRAY_INLINE_CAPACITY_MAX) {
        return mal_array_object_new_inline_values(heap, prototype, count, (count + 1) & ~1u, values);
    }
#endif
    return mal_array_object_new_from_values_slow(heap, prototype, values, count);
}

/** Make a fresh Array from a range of a rooted, non-deoptimized Array. The caller
 * resolves whether inherited indices can supply missing elements before copying. */
MalArrayObject *mal_array_object_new_from_range(
    MalHeap *heap, MalObject *prototype, const MalArrayObject *source,
    u32 start, u32 count, bool holes_as_undefined
);

/** An Array of `first` and then the `second_count` packed elements of `source`, with room for `room` more.
 * The inputs must remain rooted across the allocation. */
MalArrayObject *mal_array_object_new_joined(
    MalHeap *heap, MalObject *prototype, const MalValue *first, u32 first_count,
    const MalArrayObject *source, u32 second_count, u32 room
);

MalArrayObject *mal_array_object_new_reserved(
    MalHeap *heap, MalObject *prototype, u32 capacity
);

/** Allocate an unpublished Array whose dense and named storage both fit in its cell.
 * Fill the named fields and any concurrently visible spare slots before allocating
 * again. The caller publishes dense_count and cards the initialized references. */
static inline __attribute__((always_inline)) MalArrayObject *mal_array_object_new_shaped_cell(
    MalHeap *heap, MalObject *prototype, MalShape *shape, u32 named_count, u32 count
) {
    assert(count <= MAL_ARRAY_INLINE_CAPACITY_MAX);
    assert(shape->inline_count == named_count && named_count <= MAL_SHAPE_MAX_INLINE_SLOTS);
    MalArrayObject *array = mal_heap_alloc_uninitialized(
        heap, sizeof(*array) + sizeof(MalValue) * count +
            sizeof(MalObjectFieldStorage) + sizeof(MalValue) * named_count,
        MAL_HEAP_ARRAY_OBJECT);
    MalValue *dense = mal_array_object_inline_elements(array);
    MalObjectFieldStorage *storage = (MalObjectFieldStorage *) (dense + count);
    mal_heap_copy_payload(array, &(MalArrayObject) {
        .object = {
            .extensible = true,
            .storage_kind = MAL_OBJECT_EXTERNAL,
            .slot_capacity = (u8) named_count,
            .shape_word = mal_object_shape_word(shape, MAL_OBJECT_EXTERNAL),
        },
        .object_storage = {.external = &storage->storage},
        .elements = count == 0 ? nullptr : dense,
        .capacity = count,
        .length_writable = true,
        .dense_elements_writable = true,
        .dense_elements_configurable = true,
        .inline_capacity = count,
    }, sizeof(MalArrayObject));
    storage->storage = (MalObjectStorage) {.prototype = prototype, .fields = storage->fields};
    mal_object_mark_as_prototype(prototype);
    return array;
}

/** Create a private Array with its final named shape and reserved dense capacity.
 * Named values must remain rooted across allocation. Elements are unpublished until
 * the caller appends them; named fields never borrow the dense element storage. */
MalArrayObject *mal_array_object_new_shaped_reserved(
    MalHeap *heap, MalObject *prototype, u32 capacity,
    MalShape *shape, const MalValue *values, u32 count
);
/** Create a private Array with its final named shape and `count` dense elements, all
 * known up front, in one cell when the elements fit it. Named and element values must
 * remain rooted across the allocation. */
MalArrayObject *mal_array_object_new_shaped_from_values(
    MalHeap *heap, MalObject *prototype, MalShape *shape, const MalValue *named,
    u32 named_count, const MalValue *elements, u32 count
);
MalArrayObject *mal_array_object_try_new(MalHeap *heap, MalObject *prototype);
MalArrayObject *mal_array_object_new_with_length_slow(
    MalHeap *heap, MalObject *prototype, u32 length
);

/**
 * ArrayCreate(length) before any element exists. A bounded length is nearly always
 * filled next, so its elements are reserved at birth; a length that fits the cell
 * takes them there without a call, as an array literal does.
 */
static inline __attribute__((always_inline)) MalArrayObject *mal_array_object_new_with_length(
    MalHeap *heap, MalObject *prototype, u32 length
) {
#if !MAL_PERF_STATS
    if (length <= 4) return mal_array_object_new_inline_values(heap, prototype, length, 4, nullptr);
    if (length <= MAL_ARRAY_INLINE_CAPACITY_MAX) {
        return mal_array_object_new_inline_values(heap, prototype, length, (length + 1) & ~1u, nullptr);
    }
#endif
    return mal_array_object_new_with_length_slow(heap, prototype, length);
}

static inline u32 mal_array_object_length(const MalArrayObject *array) {
    return array->length;
}

/**
 * Update the raw array length field.
 */
void mal_array_object_set_length(MalArrayObject *array, u32 length);

/** The same for an Array that has all of its elements in dense storage and can lose each of them. */
void mal_array_object_set_dense_length(const MalHeap *heap, MalArrayObject *array, u32 length);

/**
 * Check if the key is the "length" string key.
 */
bool mal_array_key_is_length(MalKey key);

/**
 * CreateDataProperty populator with JS array semantics: an index defines an own
 * element (ignoring the prototype chain) and grows the length field; a "length"
 * key updates the length field. Use for internal result arrays (CreateArrayFromList,
 * Object.keys, spread, ...), where a poisoned inherited index must not intercept.
 */
bool mal_array_object_store(MalArrayObject *array, MalKey key, MalValue value);

/**
 * [[Set]] variant of mal_array_object_store: an index write is an OrdinarySet
 * that honors the prototype chain (an inherited non-writable/accessor index
 * rejects it) and grows the length field. Use for spec Set on a user array.
 */
bool mal_array_object_set(MalArrayObject *array, MalKey key, MalValue value);
