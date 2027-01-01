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
typedef struct MalLayoutSearch MalLayoutSearch;
typedef struct MalShapeTransition MalShapeTransition;
typedef struct MalShapeTransitionIndex MalShapeTransitionIndex;
typedef struct MalShapeFindIndex MalShapeFindIndex;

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
    /** Whether `mal_layout_types_slot` says so. Compiled code reads it with the attributes. */
    bool typed;
} MalShapeProp;

static_assert(sizeof(MalShapeProp) <= 16, "MalShapeProp outgrew 16 bytes (one per shaped property)");

/**
 * The properties of a shape and of those that each added one to the shape before, which all
 * see as many of them as they have. So an object that gets its names one by one doesn't leave
 * a list and an index behind for each. Where slots are kept for names, the same properties
 * follow behind `capacity` rows in the order of their slots; see `MalShape.by_slot`.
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

/**
 * The number of the first layout whose slots its objects keep for its names. So one bit of a
 * shape word tells those from all others.
 */
#define MAL_LAYOUT_FIRST_KEPT 2048

/** The first character of the key that `mal_shape_reserve` gets after the names. */
#define MAL_LAYOUT_CLOSED 2

/** The first character of the name of a private field in a layout; see `mal_symbol_private_text`. */
#define MAL_LAYOUT_PRIVATE 5

struct MalShape {
    MalHeapHeader header;
    u8 inline_count;
    /** One past the last slot that a property has or that is kept for one; see `mal_shape_reserve`. */
    u8 slot_end;
    /** The longest of the program's layouts that its properties start with. See `layout.h`. */
    u16 layout;
    /**
     * The rows of a `MalShapeProps`, in the order in which the object got the names. An empty
     * shape has those that it keeps slots for here, or null.
     */
    MalShapeProp *props;
    MalShapeTransitionIndex *transition_index;
    MalShapeTransition *transitions;
    /** The enumerable names in order. JavaScript never gets this array itself, so nothing changes it. */
    struct MalArrayObject *for_in_keys;
    /**
     * The empty shape that adding the names of this one started from, which knows the slots that
     * are kept for names; null for the dictionary sentinel.
     */
    MalShape *tree_root;
    /** The exact prefix before an add transition, for removing its last property. */
    MalShape *append_parent;
    /**
     * The rows by the slot of their property, where `slot` is the place in `props` instead. A
     * place past `inline_count` is of a shape that goes on with this one, or of no property yet.
     * No such shape fills a slot below `inline_count`, so a row there is one of this shape or has
     * the key `MAL_VALUE_EMPTY`, which no site looks for. These are the rows of `props`
     * themselves when every property has the slot of its place. Read it by `mal_shape_prop_in`.
     */
    const MalShapeProp *by_slot;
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
 * The empty shape that keeps one more slot than `shape`, which is empty too, for a property
 * named `key`, whenever an object gets that. So a compiler can choose where the objects that
 * start with this shape have a name, while the shape goes on listing the names in the order in
 * which they came. Interned, like the shapes that add a property. Whoever adds slots one after
 * another hands each call the same `search`.
 */
MalShape *mal_shape_reserve(MalShape *shape, MalKey key, MalLayoutSearch *search);

/** The same shape without a slot more, after which its layout goes on with the types in `key`. */
MalShape *mal_shape_close(MalShape *shape, MalKey key, MalLayoutSearch *search);

/** Whether the names of `shape` have the slots of their order, one after another. */
static inline bool mal_shape_is_in_order(const MalShape *shape) {
    return shape->tree_root == nullptr || shape->tree_root->slot_end == 0;
}

/** The key and attributes of the property in `slot`, or null when there is none. */
static inline __attribute__((always_inline)) const MalShapeProp *mal_shape_prop_in(
    const MalShape *shape, u32 slot
) {
    if (slot >= shape->slot_end) return nullptr;
    const MalShapeProp *row = &shape->by_slot[slot];
    return row->slot < shape->inline_count ? row : nullptr;
}

/** The slot of the property that a shape got last. */
static inline u32 mal_shape_last_slot(const MalShape *shape) {
    return shape->props[shape->inline_count - 1].slot;
}

/**
 * The child shape reached by adding a property `key` with `attrs`,
 * interned: repeated additions of the same (key, attrs) from the same parent
 * return the same child. The new property gets the slot that is kept for its name, or the one
 * at `shape->slot_end`.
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
static inline bool mal_shape_attrs_are_default(u8 attrs) {
    return attrs
        == (u8) (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
}

/**
 * Whether a field is data that code may read and write right where it is. A private one always is:
 * no attribute says anything of it.
 */
static inline bool mal_shape_row_is_plain(const MalShapeProp *row) {
    return mal_shape_attrs_are_default(row->attrs) ||
        (mal_value_is_symbol(row->key) && row->attrs == MAL_PROPERTY_WRITABLE);
}

/**
 * Build (interning) the shape of an object whose `count` string keys are added,
 * in order, as default data properties. Materializes a static object literal's
 * final shape in one step so the literal need not transition property-by-property.
 */
MalShape *mal_shape_from_string_keys(MalHeap *heap, struct MalString **keys, u32 count);

/**
 * Notes that `Object.keys` lists the names of `shape`, which has some, and tells whether it did
 * before: most shapes are asked once, for which a list to copy from is a waste.
 */
bool mal_shape_lists_keys_again(MalShape *shape);

/** Whether `shape`, which has names, lacks `then`, the key of that name. Remembers the answer. */
bool mal_shape_lacks_then(MalShape *shape, MalKey then);

/** Cache a shape's for-in keys, which the transition tree then retains. */
void mal_shape_retain_for_in_keys(MalShape *shape, struct MalArrayObject *keys);

/** Visit every cell one heap's transition tree retains during GC root scanning. */
void mal_shape_visit_retained(MalHeap *heap, void (*visit)(MalValue));

/** Visit the retained cells the tree gained since the last call, then forget which ones
 * those were. The collection that asks must promote them, so the next one may skip them. */
void mal_shape_visit_recent(MalHeap *heap, void (*visit)(MalValue));
