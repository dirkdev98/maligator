#pragma once

#include <stdlib.h>
#include <string.h>

#include "./defaults.h"
#include "heap.h"
#include "property_store.h"
#include "table.h"
#include "value_ops.h"

/**
 * Beyond this many properties an object drops to dictionary mode, which bounds
 * shape-tree growth under churn. Framework records such as Express requests and
 * responses carry 40 to 50 properties.
 */
#define MAL_SHAPE_ORDINARY_SLOTS 64
/** Constructor reservations may keep a wider class layout shaped, up to the u8 slot index. */
#define MAL_SHAPE_MAX_INLINE_SLOTS 255
/**
 * Shapes per heap that adding the names of an object again may create, after a deletion or
 * for one that had them in a table; churn beyond it stays in dictionary mode.
 */
#define MAL_SHAPE_REPLAY_BUDGET 16384
/**
 * Public symbols per heap that may key shape properties. The transition tree keeps
 * its keys alive, so a program minting a fresh symbol per object keeps the rest in
 * overflow tables, where they stay collectable.
 */
#define MAL_SHAPE_SYMBOL_BUDGET 1024

typedef struct MalShape MalShape;
typedef struct MalShapeTransition MalShapeTransition;
typedef struct MalShapeTransitionIndex MalShapeTransitionIndex;
typedef struct MalShapeFindIndex MalShapeFindIndex;

typedef enum MalShapeThenStatus : u8 {
    MAL_SHAPE_THEN_UNCHECKED,
    MAL_SHAPE_THEN_ABSENT,
    MAL_SHAPE_THEN_PRESENT,
} MalShapeThenStatus;

/**
 * Immutable proof that one shaped-object layout is the exact default-data
 * extension of another. Plans are built once and then reused by guarded bulk
 * initialization; shapes and their property arrays never mutate or move.
 */
typedef struct MalShapeAppendPlan {
    MalShape *source;
    MalShape *final;
} MalShapeAppendPlan;

static_assert(sizeof(MalShapeAppendPlan) <= 16,
              "MalShapeAppendPlan outgrew two pointers");

typedef enum MalShapeFindCaller {
    MAL_SHAPE_FIND_GET_OWN,
    MAL_SHAPE_FIND_DEFINE_OWN,
    MAL_SHAPE_FIND_DELETE_OWN,
    MAL_SHAPE_FIND_SET_OWN,
    MAL_SHAPE_FIND_LOAD_IC,
    MAL_SHAPE_FIND_STORE_IC,
    MAL_SHAPE_FIND_CALLER_COUNT,
} MalShapeFindCaller;

/** A shaped property's value lives in tagged field `slot` of its object's payload. */
typedef struct MalShapeProp {
    MalValue key;
    u32 slot;
    u8 attrs;
} MalShapeProp;

static_assert(sizeof(MalShapeProp) <= 16, "MalShapeProp outgrew 16 bytes (one per shaped property)");

/**
 * The properties of a shape and of those that each added one to the shape before, which all
 * see as many of them as they have. So an object that gets its names one by one doesn't leave
 * a list and an index behind for each.
 */
typedef struct MalShapeProps {
    /** Hashed positions of the keys, built by the first lookup in a wide shape. */
    MalShapeFindIndex *index;
    u16 count;
    u16 capacity;
    MalShapeProp rows[];
} MalShapeProps;

/** How many layouts of a program can have a number, which starts at one. */
#define MAL_LAYOUT_LIMIT 4096

struct MalShape {
    MalHeapHeader header;
    u8 inline_count;
    /** Whether `Object.keys` made a list for this shape already, so the next one keeps it. */
    bool keys_listed : 1;
    /** Whether the `MalShapeProps` of `props` go when this shape does. */
    bool owns_props : 1;
    /** A layout-stable answer about its inline properties only. */
    MalShapeThenStatus then_status : 2;
    /** The longest of the program's layouts that its properties start with. See `layout.h`. */
    u16 layout;
    /** The rows of a `MalShapeProps`; null for an empty shape. */
    MalShapeProp *props;
    MalShapeTransitionIndex *transition_index;
    MalShapeTransition *transitions;
    /** The enumerable names in order. JavaScript never gets this array itself, so nothing changes it. */
    struct MalArrayObject *for_in_keys;
    /** The empty shape this one's transition tree grows from; null for the dictionary sentinel. */
    MalShape *tree_root;
    /** The exact prefix before an add transition, for removing its last property. */
    MalShape *append_parent;
};

static_assert(sizeof(MalShape) <= 64, "MalShape outgrew its 64-byte layout budget");

/** The bits of an address in a shape word, which has the number of the shape's layout above them. */
#define MAL_SHAPE_WORD_BITS 48

static inline uptr mal_shape_word(const MalShape *shape) {
    return (uptr) shape | (uptr) shape->layout << MAL_SHAPE_WORD_BITS;
}

/** A word without the number of the layout, for a comparison with a shape that may be null. */
static inline uptr mal_shape_word_state(uptr word) {
    return word & ~((uptr) (MAL_LAYOUT_LIMIT - 1) << MAL_SHAPE_WORD_BITS);
}

/** The shape of a word, whatever else that says of an object. */
static inline MalShape *mal_shape_of_word(uptr word) {
    return (MalShape *) (word & (((uptr) 1 << MAL_SHAPE_WORD_BITS) - 1));
}

/** Initialize/free the transition tree owned by `heap`. */
void mal_shape_heap_init(MalHeap *heap);
void mal_shape_heap_free(MalHeap *heap);

/** The heap-owned empty shape: root of one isolate's transition tree. */
static inline MalShape *mal_shape_root(MalHeap *heap) {
    return heap->shape_root;
}

/**
 * Process-lifetime transitionless empty sentinel used after an object becomes a
 * dictionary. New shaped objects start at mal_shape_root(heap), never here.
 */
MalShape *mal_shape_dictionary_empty(void);

#define MAL_SHAPE_FIND_INDEX_THRESHOLD 4

static inline MalShapeProps *mal_shape_props(const MalShape *shape) {
    return (MalShapeProps *) ((u8 *) shape->props - offsetof(MalShapeProps, rows));
}

/** Whether a lookup in `shape` finds an index that has all its keys, or needs none. */
bool mal_shape_find_is_ready(const MalShape *shape);

/** Multi-property shape lookup through the shape's own hashed key index. */
i32 mal_shape_find_wide(
    const MalShape *shape, MalKey key, MalShapeFindCaller caller);

/**
 * Index of `key` in the shape's props, or -1 if absent. Empty and single-property
 * shapes dominate short-lived host/framework objects, so resolve them at the call
 * site without paying an out-of-line lookup/cache setup. Wider shapes retain the
 * shared hashed implementation.
 */
static inline i32 mal_shape_find(
    const MalShape *shape, MalKey key, MalShapeFindCaller caller
) {
    if (shape->inline_count > 1) {
        return mal_shape_find_wide(shape, key, caller);
    }

    MalPerfShapeStats *stats =
        mal_perf_stats_enabled ? &mal_perf_stats.shapes[caller] : nullptr;
    if (stats != nullptr) {
        stats->calls++;
        stats->widths += shape->inline_count;
        if (shape->inline_count > stats->max_width) {
            stats->max_width = shape->inline_count;
        }
    }
    if (shape->inline_count == 0) {
        if (stats != nullptr) stats->misses++;
        return -1;
    }

    bool found = mal_key_value_equals(shape->props[0].key, key.value);
    if (stats != nullptr) {
        stats->comparisons++;
        if (stats->max_comparisons == 0) stats->max_comparisons = 1;
        if (found) {
            stats->hits++;
            if (shape->props[0].key == key.value) stats->pointer_hits++;
            else stats->content_hits++;
        } else {
            stats->misses++;
        }
    }
    return found ? 0 : -1;
}

/**
 * The child shape reached by adding a property `key` with `attrs`,
 * interned: repeated additions of the same (key, attrs) from the same parent
 * return the same child. The new property occupies slot `shape->inline_count`.
 */
MalShape *mal_shape_add_property(MalShape *shape, MalKey key, u8 attrs);

/**
 * The interned shape holding `shape`'s properties except `index`, in order, as
 * a fresh object adding them would reach. Null for wide or treeless shapes and
 * once deletions have created the heap's budget of shapes.
 */
MalShape *mal_shape_remove_property(MalHeap *heap, MalShape *shape, u32 index);

/** Replay the same keys with different attributes at one position, within the churn budget. */
MalShape *mal_shape_redefine_property(MalHeap *heap, MalShape *shape, u32 index, u8 attrs);

/**
 * The child for adding a property that an object has already, or null once this
 * has created the heap's budget of shapes.
 */
MalShape *mal_shape_replay_property(MalHeap *heap, MalShape *shape, MalKey key, u8 attrs);

/**
 * Whether the public symbol `symbol` may key a shape property: it already does, it is
 * well-known, or the heap's symbol budget admits it now. Admission is permanent.
 */
bool mal_shape_admit_symbol(MalHeap *heap, MalSymbol *symbol);

/** The interned child for adding `key` with `attrs`, or null before its first addition. */
MalShape *mal_shape_find_add_transition(MalShape *shape, MalKey key, u8 attrs);

/**
 * Return the interned sealed/frozen variant of `shape`. Property order, keys,
 * and slots are unchanged; configurable is cleared on every property and
 * writable is additionally cleared when `clear_writable` is true, also where a
 * locked original only shows them.
 */
MalShape *mal_shape_set_integrity(MalShape *shape, bool clear_writable);

/** Return the interned variant of `shape` whose properties are locked originals. */
MalShape *mal_shape_lock(MalShape *shape);

/** True for a default data-property attribute set (writable+enumerable+configurable). */
bool mal_shape_attrs_are_default(u8 attrs);

/**
 * Build (interning) the shape of an object whose `count` string keys are added,
 * in order, as default data properties. Materializes a static object literal's
 * final shape in one step so the literal need not transition property-by-property.
 */
MalShape *mal_shape_from_string_keys(MalHeap *heap, struct MalString **keys, u32 count);

/** Cache a shape's for-in keys, which the transition tree then retains. */
void mal_shape_retain_for_in_keys(MalShape *shape, struct MalArrayObject *keys);

/** Visit every cell one heap's transition tree retains during GC root scanning. */
void mal_shape_visit_retained(MalHeap *heap, void (*visit)(MalValue));

/** Visit the retained cells the tree gained since the last call, then forget which ones
 * those were. The collection that asks must promote them, so the next one may skip them. */
void mal_shape_visit_recent(MalHeap *heap, void (*visit)(MalValue));
