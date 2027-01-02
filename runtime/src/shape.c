#include "./shape.h"

#include <stdlib.h>
#include <string.h>
#include <stdatomic.h>

#include "./heap_string.h"
#include "./heap_symbol.h"
#include "./isolate.h"
#include "./layout.h"
#include "./value.h"
#include "./perf_stats.h"

static_assert(MAL_SHAPE_FIND_CALLER_COUNT == MAL_PERF_SHAPE_CALLER_COUNT, "shape caller stats mismatch");

/* A new shape reaches objects through plain stores. GC helpers tracing objects
 * concurrently read its inline count without other synchronization, so its fields
 * must be visible first. Creating a shape is rare. */
static inline void mal_shape_publish_fence(void) {
    atomic_thread_fence(memory_order_release);
}

#define MAL_SHAPE_TRANSITION_INDEX_THRESHOLD 8

/* The high hash bits reject mismatches before a property load. The low byte
 * holds its index plus one and is zero for an empty row. */
#define MAL_SHAPE_FIND_INDEX_MASK UINT32_C(0xff)
static_assert(MAL_SHAPE_MAX_INLINE_SLOTS <= MAL_SHAPE_FIND_INDEX_MASK, "shape index entry width");
struct MalShapeFindIndex {
    u32 mask;
    /** The positions from here on aren't in it yet. */
    u32 count;
    u32 entries[];
};

/** Attributes that no property has, which tell the edge of a kept name from one that adds it. */
#define MAL_SHAPE_RESERVED_ATTRS UINT8_MAX

/** The place in `props` of a slot that no property has yet. */
#define MAL_SHAPE_NO_ROW UINT32_MAX

typedef enum MalShapeTransitionKind {
    MAL_SHAPE_TRANSITION_ADD,
    MAL_SHAPE_TRANSITION_SEAL,
    MAL_SHAPE_TRANSITION_FREEZE,
    MAL_SHAPE_TRANSITION_LOCK,
    MAL_SHAPE_TRANSITION_REMOVE,
    MAL_SHAPE_TRANSITION_RESERVE,
} MalShapeTransitionKind;

typedef enum MalShapeThenStatus : u8 {
    MAL_SHAPE_THEN_UNCHECKED,
    MAL_SHAPE_THEN_ABSENT,
    MAL_SHAPE_THEN_PRESENT,
} MalShapeThenStatus;

/**
 * An interned layout edge: property append, uniform attribute transition, or a
 * remembered property removal. A removal edge points at a shape that another edge
 * of the tree owns, so walks that own or visit children skip it.
 */
struct MalShapeTransition {
    MalValue key;
    MalShape *child;
    MalShapeTransition *next;
    u8 attrs;
    u8 kind;
    /** Whether the `MalShapeProps` of `child` go when that does. */
    bool owns_props;
    /** Whether `Object.keys` made a list for `child` already, so the next one keeps it. */
    bool keys_listed : 1;
    MalShapeThenStatus then_status : 2;
};

// Owning edges keep the shape in their allocation.
typedef struct MalShapeChild {
    MalShapeTransition transition;
    MalShape shape;
} MalShapeChild;

/** How many slots the objects that get their names from `shape` on keep for some. */
static u32 mal_shape_kept_slots(const MalShape *shape) {
    return shape->tree_root == nullptr ? 0 : shape->tree_root->slot_end;
}

/** A list for shapes that go on with `shape`. */
static MalShapeProps *mal_shape_props_new(const MalShape *shape, u32 capacity) {
    const u32 kept = mal_shape_kept_slots(shape);
    const u32 slots = kept == 0 ? 0 : kept + capacity;
    MalShapeProps *list = malloc(sizeof(*list) + sizeof(*list->rows) * (capacity + slots));
    if (list == nullptr) abort();
    *list = (MalShapeProps) {.capacity = (u16) capacity};
    for (u32 slot = 0; slot < slots; slot++)
        list->rows[capacity + slot] = (MalShapeProp) {.key = MAL_VALUE_EMPTY, .slot = MAL_SHAPE_NO_ROW};
    return list;
}

/** Writes row `index` of the list that `child` begins with. */
static void mal_shape_set_row(MalShape *child, u32 index, MalShapeProp row) {
    child->props[index] = row;
    if (child->by_slot == child->props) return;
    ((MalShapeProp *) child->by_slot)[row.slot] =
        (MalShapeProp) {.key = row.key, .slot = index, .attrs = row.attrs, .typed = row.typed};
}

static MalShapeTransition *mal_shape_new_child(
    MalShape *parent, u16 count, MalShapeProps *list, bool owns_props
) {
    MalShapeChild *node = malloc(sizeof(*node));
    if (node == nullptr) abort();
    node->shape = (MalShape) {
        .header = {.type = MAL_HEAP_SHAPE, .storage = MAL_HEAP_STORAGE_DYNAMIC},
        .inline_count = (u8) count,
        .slot_end = parent->slot_end,
        .tree_root = parent->tree_root,
        .props = list->rows,
        .by_slot = mal_shape_kept_slots(parent) == 0 ? list->rows : list->rows + list->capacity,
    };
    node->transition = (MalShapeTransition) {
        .child = &node->shape,
        .owns_props = owns_props,
    };
    return &node->transition;
}

static bool mal_shape_transition_is_uniform(MalShapeTransitionKind kind) {
    return kind == MAL_SHAPE_TRANSITION_SEAL || kind == MAL_SHAPE_TRANSITION_FREEZE ||
        kind == MAL_SHAPE_TRANSITION_LOCK;
}

/**
 * Adds an edge of `shape`, which other threads may be reading. The few that change every attribute
 * stay in front, so that a freeze finds its own at once however many names follow the shape.
 */
static void mal_shape_link(MalShape *shape, MalShapeTransition *transition) {
    MalShapeTransition **link = &shape->transitions;
    if (!mal_shape_transition_is_uniform(transition->kind)) {
        while (*link != nullptr && mal_shape_transition_is_uniform((*link)->kind)) link = &(*link)->next;
    }
    transition->next = *link;
    mal_shape_publish_fence();
    *link = transition;
}

typedef struct MalShapeTransitionIndexSlot {
    u64 hash;
    MalShapeTransition *transition;
} MalShapeTransitionIndexSlot;

struct MalShapeTransitionIndex {
    u32 capacity;
    u32 size;
    bool complete;
    MalShapeTransitionIndexSlot slots[];
};

static bool mal_shape_transition_hash(MalKey key, u8 attrs, u64 *out) {
    u64 hash;
    if (mal_value_is_string(key.value)) {
        MalString *string = mal_value_to_string(key.value);
        hash = mal_string_hash(string);
    } else {
        hash = key.value;
    }
    hash ^= (u64) attrs + 0x9e3779b97f4a7c15ULL + (hash << 6) + (hash >> 2);
    *out = hash;
    return true;
}

static u32 mal_shape_find_key_hash(MalValue key) {
    u64 hash = mal_value_is_string(key)
        ? mal_string_hash(mal_value_to_string(key))
        : key * 0x9E3779B97F4A7C15ull;
    return (u32) (hash ^ (hash >> 32));
}

static void mal_shape_find_record(
    const MalShape *shape, MalKey key, MalShapeFindCaller caller, i32 result) {
    if (!mal_perf_stats_enabled) return;
    MalPerfShapeStats *stats = &mal_perf_stats.shapes[caller];
    stats->calls++;
    stats->widths += shape->inline_count;
    stats->comparisons++;
    if (result >= 0) {
        stats->hits++;
        if (shape->props[result].key == key.value) stats->pointer_hits++;
        else stats->content_hits++;
    } else {
        stats->misses++;
    }
    if (shape->inline_count > stats->max_width) {
        stats->max_width = shape->inline_count;
    }
    if (stats->max_comparisons == 0) stats->max_comparisons = 1;
}

/** Puts every property of the list in its index, which may have those of a shorter shape. */
static MalShapeFindIndex *mal_shape_find_index_extend(MalShapeProps *list) {
    MalShapeFindIndex *index = list->index;
    if (index == nullptr || index->mask + 1 < (u32) list->count * 2) {
        u32 capacity = 16;
        while (capacity < (u32) list->count * 2) capacity *= 2;
        free(index);
        index = calloc(1, sizeof(MalShapeFindIndex) + sizeof(*index->entries) * capacity);
        if (index == nullptr) abort();
        index->mask = capacity - 1;
        list->index = index;
    }
    for (u32 i = index->count; i < list->count; i++) {
        u32 hash = mal_shape_find_key_hash(list->rows[i].key);
        u32 slot = hash & index->mask;
        while (index->entries[slot] != 0) slot = (slot + 1) & index->mask;
        index->entries[slot] = (hash & ~MAL_SHAPE_FIND_INDEX_MASK) | (i + 1);
    }
    index->count = list->count;
    return index;
}

bool mal_shape_find_is_ready(const MalShape *shape) {
    if (shape->inline_count < MAL_SHAPE_FIND_INDEX_THRESHOLD) return true;
    const MalShapeFindIndex *index = mal_shape_props(shape)->index;
    return index != nullptr && index->count >= shape->inline_count;
}

static MalShapeTransitionIndex *mal_shape_transition_index_new(u32 capacity) {
    MalShapeTransitionIndex *index = calloc(
        1, sizeof(MalShapeTransitionIndex) + sizeof(MalShapeTransitionIndexSlot) * capacity);
    index->capacity = capacity;
    index->complete = true;
    return index;
}

static void mal_shape_transition_index_insert(
    MalShapeTransitionIndex *index, u64 hash, MalShapeTransition *transition
) {
    usize mask = index->capacity - 1;
    usize slot = hash & mask;
    while (index->slots[slot].transition != nullptr) {
        slot = (slot + 1) & mask;
    }
    index->slots[slot] = (MalShapeTransitionIndexSlot) {
        .hash = hash,
        .transition = transition,
    };
    index->size++;
}

static MalShapeTransitionIndex *mal_shape_transition_index_grow(
    MalShapeTransitionIndex *old
) {
    MalShapeTransitionIndex *index = mal_shape_transition_index_new(old->capacity * 2);
    index->complete = old->complete;
    for (u32 i = 0; i < old->capacity; i++) {
        MalShapeTransitionIndexSlot slot = old->slots[i];
        if (slot.transition != nullptr) {
            mal_shape_transition_index_insert(index, slot.hash, slot.transition);
        }
    }
    free(old);
    return index;
}

static MalShapeTransitionIndex *mal_shape_transition_index_add(
    MalShapeTransitionIndex *index, MalShapeTransition *transition
) {
    MalKey key = mal_key_from_value(transition->key);
    u64 hash;
    if (!mal_shape_transition_hash(key, transition->attrs, &hash)) {
        index->complete = false;
        return index;
    }
    if ((index->size + 1) * 2 > index->capacity) {
        index = mal_shape_transition_index_grow(index);
    }
    mal_shape_transition_index_insert(index, hash, transition);
    return index;
}

static MalShapeTransitionIndex *mal_shape_transition_index_build(
    MalShapeTransition *transitions
) {
    MalShapeTransitionIndex *index =
        mal_shape_transition_index_new(MAL_SHAPE_TRANSITION_INDEX_THRESHOLD * 2);
    for (MalShapeTransition *transition = transitions;
         transition != nullptr; transition = transition->next) {
        if (transition->kind != MAL_SHAPE_TRANSITION_ADD &&
            transition->kind != MAL_SHAPE_TRANSITION_RESERVE) continue;
        index = mal_shape_transition_index_add(index, transition);
    }
    MAL_PERF_COUNT(shape_transition_index_builds);
    return index;
}

static MalShapeTransition *mal_shape_transition_index_find(
    MalShapeTransitionIndex *index, MalKey key, u8 attrs, u64 hash
) {
    usize mask = index->capacity - 1;
    usize slot = hash & mask;
    while (index->slots[slot].transition != nullptr) {
        MAL_PERF_COUNT(shape_transition_index_probes);
        MalShapeTransitionIndexSlot candidate = index->slots[slot];
        if (candidate.hash == hash && candidate.transition->attrs == attrs &&
            mal_key_value_equals(candidate.transition->key, key.value)) {
            return candidate.transition;
        }
        slot = (slot + 1) & mask;
    }
    return nullptr;
}

/** Transitionless sentinel for objects that have moved to dictionary storage. */
static MalShape g_dictionary_empty_shape = {
    .header = MAL_HEAP_HEADER_IMMORTAL(MAL_HEAP_SHAPE),
    .inline_count = 0,
    .props = nullptr,
    .transition_index = nullptr,
    .transitions = nullptr,
};

static void mal_shape_init_empty(MalShape *shape) {
    *shape = (MalShape) {
        .header = {.type = MAL_HEAP_SHAPE, .storage = MAL_HEAP_STORAGE_DYNAMIC},
        .inline_count = 0,
        .props = nullptr,
        .transition_index = nullptr,
        .transitions = nullptr,
    };
}

/* A heap's transition tree. It never drops a cell it retains, so a minor collection only
 * has to visit the cells the tree gained since the previous one. */
typedef struct MalShapeTree {
    MalShape root;
    MalValue *recent;
    u32 recent_count;
    u32 recent_capacity;
} MalShapeTree;

static void mal_shape_note_retained(const MalShape *shape, MalValue value) {
    const MalShape *root = shape->tree_root;
    if (root == nullptr) return;
    while (root->append_parent != nullptr) root = root->append_parent;
    MalShapeTree *tree = (MalShapeTree *) root;
    if (tree->recent_count == tree->recent_capacity) {
        u32 capacity = tree->recent_capacity == 0 ? 256 : tree->recent_capacity * 2;
        MalValue *recent = realloc(tree->recent, capacity * sizeof(MalValue));
        if (recent == nullptr) abort();
        tree->recent = recent;
        tree->recent_capacity = capacity;
    }
    tree->recent[tree->recent_count++] = value;
}

void mal_shape_retain_for_in_keys(MalShape *shape, struct MalArrayObject *keys) {
    shape->for_in_keys = keys;
    mal_shape_note_retained(shape, mal_value_from_heap((MalHeapHeader *) keys));
}

void mal_shape_heap_init(MalHeap *heap) {
    MalShapeTree *tree = malloc(sizeof(MalShapeTree));
    *tree = (MalShapeTree) {0};
    heap->shape_root = &tree->root;
    mal_shape_init_empty(heap->shape_root);
    heap->shape_root->tree_root = heap->shape_root;
    heap->shape_replay_budget = MAL_SHAPE_REPLAY_BUDGET;
    heap->shape_symbol_budget = MAL_SHAPE_SYMBOL_BUDGET;
}

bool mal_shape_admit_symbol(MalHeap *heap, MalSymbol *symbol) {
    if (symbol->shape_resident) return true;
    // The intrinsics keep well-known symbols alive regardless, so they spend no budget.
    if (!symbol->well_known) {
        if (heap->shape_symbol_budget == 0) return false;
        heap->shape_symbol_budget--;
    }
    symbol->shape_resident = true;
    return true;
}

static void mal_shape_free_children(MalShape *shape) {
    MalShapeTransition *transition = shape->transitions;
    while (transition != nullptr) {
        MalShapeTransition *next = transition->next;
        if (transition->kind != MAL_SHAPE_TRANSITION_REMOVE) {
            MalShape *child = transition->child;
            mal_shape_free_children(child);
            free(child->transition_index);
            if (transition->owns_props) {
                free(mal_shape_props(child)->index);
                free(mal_shape_props(child));
            }
        }
        free(transition);
        transition = next;
    }
}

void mal_shape_heap_free(MalHeap *heap) {
    if (heap->shape_root == nullptr) return;
    // A later heap can reuse the addresses in this thread's set sites.
    mal_isolate.object_set_sites = nullptr;
    mal_shape_free_children(heap->shape_root);
    free(heap->shape_root->transition_index);
    free(((MalShapeTree *) heap->shape_root)->recent);
    free(heap->shape_root);
    heap->shape_root = nullptr;
}

MalShape *mal_shape_dictionary_empty(void) {
    return &g_dictionary_empty_shape;
}

i32 mal_shape_find_wide(const MalShape *shape, MalKey key, MalShapeFindCaller caller) {
    // Empty and single-property shapes are handled by the header fast path.
    if (shape->inline_count <= 1) abort();
    if (shape->inline_count >= MAL_SHAPE_FIND_INDEX_THRESHOLD) {
        const MalShapeFindIndex *index = mal_shape_find_is_ready(shape)
            ? mal_shape_props(shape)->index
            : mal_shape_find_index_extend(mal_shape_props(shape));
        u32 hash = mal_shape_find_key_hash(key.value);
        u32 slot = hash & index->mask;
        u32 fingerprint = hash & ~MAL_SHAPE_FIND_INDEX_MASK;
        i32 result = -1;
        for (u32 entry = index->entries[slot]; entry != 0;
                slot = (slot + 1) & index->mask, entry = index->entries[slot]) {
            if ((entry & ~MAL_SHAPE_FIND_INDEX_MASK) != fingerprint) continue;
            i32 candidate = (i32) (entry & MAL_SHAPE_FIND_INDEX_MASK) - 1;
            if (mal_key_value_equals(shape->props[candidate].key, key.value)) {
                // A shape further along the list may have added it.
                if (candidate < shape->inline_count) result = candidate;
                break;
            }
        }
        mal_shape_find_record(shape, key, caller, result);
        return result;
    }
    for (u32 i = 0; i < shape->inline_count; ++i) {
        if (mal_key_value_equals(shape->props[i].key, key.value)) {
            if (mal_perf_stats_enabled) {
                MalPerfShapeStats *stats = &mal_perf_stats.shapes[caller];
                u64 comparisons = (u64) i + 1;
                stats->calls++;
                stats->hits++;
                stats->widths += shape->inline_count;
                stats->comparisons += comparisons;
                if (shape->inline_count > stats->max_width) stats->max_width = shape->inline_count;
                if (comparisons > stats->max_comparisons) stats->max_comparisons = comparisons;
                if (shape->props[i].key == key.value) stats->pointer_hits++;
                else stats->content_hits++;
            }
            return (i32) i;
        }
    }
    if (mal_perf_stats_enabled) {
        MalPerfShapeStats *stats = &mal_perf_stats.shapes[caller];
        stats->calls++;
        stats->misses++;
        stats->widths += shape->inline_count;
        stats->comparisons += shape->inline_count;
        if (shape->inline_count > stats->max_width) stats->max_width = shape->inline_count;
        if (shape->inline_count > stats->max_comparisons) stats->max_comparisons = shape->inline_count;
    }
    return -1;
}

MalShape *mal_shape_from_string_keys(MalHeap *heap, struct MalString **keys, u32 count) {
    MalShape *shape = mal_shape_root(heap);
    for (u32 i = 0; i < count; ++i) {
        MalKey key = {.kind = MAL_KEY_STRING, .value = mal_value_from_string(keys[i])};
        shape = mal_shape_add_property(
            shape, key,
            (u8) (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE));
    }
    return shape;
}

MalShape *mal_shape_find_add_transition(MalShape *shape, MalKey key, u8 attrs) {
    if (shape->transition_index != nullptr) {
        u64 hash;
        if (mal_shape_transition_hash(key, attrs, &hash)) {
            MalShapeTransition *match =
                mal_shape_transition_index_find(shape->transition_index, key, attrs, hash);
            if (match != nullptr) return match->child;
            if (shape->transition_index->complete) return nullptr;
        }
    }
    for (MalShapeTransition *transition = shape->transitions;
         transition != nullptr; transition = transition->next) {
        if (transition->kind == MAL_SHAPE_TRANSITION_ADD && transition->attrs == attrs &&
            mal_key_value_equals(transition->key, key.value)) {
            return transition->child;
        }
    }
    return nullptr;
}

MalShape *mal_shape_replay_property(MalHeap *heap, MalShape *shape, MalKey key, u8 attrs) {
    MalShape *child = mal_shape_find_add_transition(shape, key, attrs);
    if (child != nullptr) return child;
    if (heap->shape_replay_budget == 0) return nullptr;
    heap->shape_replay_budget--;
    return mal_shape_add_property(shape, key, attrs);
}

// A tail removal can reuse its prefix. Other removals cache the result of
// replaying the surviving properties from the tree root.
MalShape *mal_shape_remove_property(MalHeap *heap, MalShape *shape, u32 index) {
    if (shape->tree_root == nullptr || shape->inline_count > MAL_SHAPE_ORDINARY_SLOTS) {
        return nullptr;
    }
    if (index + 1 == shape->inline_count && shape->append_parent != nullptr) {
        return shape->append_parent;
    }
    MalValue removed = shape->props[index].key;
    for (MalShapeTransition *transition = shape->transitions;
         transition != nullptr; transition = transition->next) {
        if (transition->kind == MAL_SHAPE_TRANSITION_REMOVE && transition->key == removed) {
            return transition->child;
        }
    }
    MalShape *next = shape->tree_root;
    for (u32 i = 0; i < shape->inline_count; i++) {
        if (i == index) continue;
        const MalShapeProp *prop = &shape->props[i];
        next = mal_shape_replay_property(heap, next, mal_key_from_value(prop->key), prop->attrs);
        if (next == nullptr) return nullptr;
    }
    MalShapeTransition *transition = malloc(sizeof(MalShapeTransition));
    *transition = (MalShapeTransition) {
        .key = removed,
        .child = next,
        .kind = MAL_SHAPE_TRANSITION_REMOVE,
    };
    mal_shape_link(shape, transition);
    return next;
}

MalShape *mal_shape_redefine_property(MalHeap *heap, MalShape *shape, u32 index, u8 attrs) {
    if (shape->tree_root == nullptr || shape->inline_count > MAL_SHAPE_ORDINARY_SLOTS) return nullptr;

    typedef struct {
        const MalShape *source;
        MalShape *result;
        u64 heap_identity;
        u32 index;
        u8 attrs;
    } MalShapeRedefinition;
    static MAL_ISOLATE_LOCAL MalShapeRedefinition rows[16];
    const usize hash = ((uptr) shape >> 4) ^ index ^ attrs;
    MalShapeRedefinition *row = &rows[hash % countof(rows)];
    if (row->heap_identity == heap->identity && row->source == shape &&
        row->index == index && row->attrs == attrs) return row->result;

    MalShape *next = shape->tree_root;
    for (u32 i = 0; i < shape->inline_count; i++) {
        const MalShapeProp *prop = &shape->props[i];
        next = mal_shape_replay_property(heap, next, mal_key_from_value(prop->key),
            i == index ? attrs : prop->attrs);
        if (next == nullptr) return nullptr;
    }
    *row = (MalShapeRedefinition) {
        .source = shape, .result = next, .heap_identity = heap->identity, .index = index, .attrs = attrs,
    };
    return next;
}

/** The slot that a property of this name gets in the objects that have `shape` before that. */
static u32 mal_shape_slot_for(const MalShape *shape, MalKey key) {
    if (!mal_shape_is_in_order(shape)) {
        const MalShape *root = shape->tree_root;
        for (u32 slot = 0; slot < root->slot_end; slot++)
            if (mal_key_value_equals(root->props[slot].key, key.value)) return slot;
    }
    return shape->slot_end;
}

static MAL_RARELY_RUN MalShape *mal_shape_reserve_slots(
    MalShape *shape, MalKey key, u32 added, MalLayoutSearch *search
) {
    const u32 slot = shape->slot_end;
    if (shape->inline_count != 0 || slot + added > MAL_SHAPE_ORDINARY_SLOTS) abort();
    u32 comparisons = 0;
    u64 hash;
    if (shape->transition_index != nullptr &&
        mal_shape_transition_hash(key, MAL_SHAPE_RESERVED_ATTRS, &hash)) {
        const MalShapeTransition *known = mal_shape_transition_index_find(
            shape->transition_index, key, MAL_SHAPE_RESERVED_ATTRS, hash);
        if (known != nullptr) return known->child;
    } else {
        for (const MalShapeTransition *transition = shape->transitions;
             transition != nullptr; transition = transition->next) {
            if (transition->kind != MAL_SHAPE_TRANSITION_RESERVE) continue;
            if (mal_key_value_equals(transition->key, key.value)) return transition->child;
            comparisons++;
        }
    }
    // The names of an empty shape are in the order of their slots already.
    MalShapeProps *list = mal_shape_props_new(mal_shape_dictionary_empty(), slot + added);
    if (slot > 0) memcpy(list->rows, shape->props, sizeof(MalShapeProp) * slot);
    if (added > 0) list->rows[slot] = (MalShapeProp) {.key = key.value, .slot = slot};
    list->count = (u16) (slot + added);
    MalShapeTransition *transition = mal_shape_new_child(shape, 0, list, true);
    MalShape *child = transition->child;
    child->slot_end = (u8) (slot + added);
    child->tree_root = child;
    child->by_slot = child->props;
    child->append_parent = shape;
    child->layout = mal_layout_keeping(search, shape, key.value, child);
    transition->key = key.value;
    transition->attrs = MAL_SHAPE_RESERVED_ATTRS;
    transition->kind = MAL_SHAPE_TRANSITION_RESERVE;
    mal_shape_link(shape, transition);
    mal_shape_note_retained(shape, key.value);
    if (shape->transition_index != nullptr) {
        shape->transition_index =
            mal_shape_transition_index_add(shape->transition_index, transition);
    } else if (comparisons + 1 >= MAL_SHAPE_TRANSITION_INDEX_THRESHOLD) {
        shape->transition_index = mal_shape_transition_index_build(shape->transitions);
    }
    return child;
}

MalShape *mal_shape_reserve(MalShape *shape, MalKey key, MalLayoutSearch *search) {
    return mal_shape_reserve_slots(shape, key, 1, search);
}

MalShape *mal_shape_close(MalShape *shape, MalKey key, MalLayoutSearch *search) {
    return mal_shape_reserve_slots(shape, key, 0, search);
}

/**
 * The layout of `child`, which is `shape` with the property `added`. Objects with kept slots have
 * their number from birth, except where one holds an accessor or such. Nothing gives one to an
 * object that was made without it.
 */
static inline u16 mal_shape_layout_with(const MalShape *child, const MalShape *shape, const MalShapeProp *added) {
    const u32 kept = mal_shape_kept_slots(shape);
    if (kept == 0) return mal_layout_after(child, shape->layout);
    return added->slot >= kept || mal_shape_row_is_plain(added) ? shape->layout : 0;
}

MalShape *mal_shape_add_property(MalShape *shape, MalKey key, u8 attrs) {
    u64 comparisons = 0;
    MalShapeTransition *match = nullptr;
    bool search_list = true;
    if (shape->transition_index != nullptr) {
        u64 hash;
        if (mal_shape_transition_hash(key, attrs, &hash)) {
            MAL_PERF_COUNT(shape_transition_index_lookups);
            match = mal_shape_transition_index_find(shape->transition_index, key, attrs, hash);
            if (match != nullptr) {
                MAL_PERF_COUNT(shape_transition_index_hits);
                search_list = false;
            } else if (shape->transition_index->complete) {
                search_list = false;
            }
        }
    }
    if (search_list) {
        for (MalShapeTransition *transition = shape->transitions;
             transition != nullptr; transition = transition->next) {
            if (transition->kind != MAL_SHAPE_TRANSITION_ADD) continue;
            comparisons++;
            if (transition->attrs == attrs &&
                mal_key_value_equals(transition->key, key.value)) {
                match = transition;
                break;
            }
        }
    }
    if (match != nullptr) {
        if (mal_perf_stats_enabled) {
            mal_perf_stats.shape_transition_calls++;
            mal_perf_stats.shape_transition_hits++;
        }
        return match->child;
    }
    if (mal_perf_stats_enabled) {
        mal_perf_stats.shape_transition_calls++;
        mal_perf_stats.shape_transition_creates++;
    }

    const u32 count = shape->inline_count;
    const u32 slot = mal_shape_slot_for(shape, key);
    if (slot >= MAL_SHAPE_MAX_INLINE_SLOTS) abort();
    MalShapeProps *list = count == 0 ? nullptr : mal_shape_props(shape);
    // Only the first child of the shape that ends the list goes on with it, and not when it fills
    // a slot that readers of that shape take for one of its own, see `MalShape.by_slot`.
    const bool shares = list != nullptr && list->count == count && count < list->capacity && slot >= count;
    if (!shares) {
        const u32 capacity = count + 1 + (count + 1) / 2;
        list = mal_shape_props_new(shape,
            capacity < MAL_SHAPE_MAX_INLINE_SLOTS ? capacity : MAL_SHAPE_MAX_INLINE_SLOTS);
    }
    MalShapeTransition *transition = mal_shape_new_child(shape, (u16) (count + 1), list, !shares);
    MalShape *child = transition->child;
    if (!shares)
        for (u32 index = 0; index < count; index++) mal_shape_set_row(child, index, shape->props[index]);
    mal_shape_set_row(child, count, (MalShapeProp) {
        .key = key.value, .attrs = attrs, .slot = slot, .typed = mal_layout_types_slot(shape, slot)});
    list->count = (u16) (count + 1);

    if (slot >= child->slot_end) child->slot_end = (u8) (slot + 1);
    child->append_parent = shape;
    child->layout = mal_shape_layout_with(child, shape, &child->props[count]);
    transition->key = key.value;
    transition->attrs = attrs;
    transition->kind = MAL_SHAPE_TRANSITION_ADD;
    mal_shape_link(shape, transition);
    mal_shape_note_retained(shape, key.value);
    if (shape->transition_index != nullptr) {
        shape->transition_index =
            mal_shape_transition_index_add(shape->transition_index, transition);
    } else if (comparisons + 1 >= MAL_SHAPE_TRANSITION_INDEX_THRESHOLD) {
        shape->transition_index = mal_shape_transition_index_build(shape->transitions);
    }

    return child;
}

static bool mal_shape_key_is_private(MalValue key) {
    return mal_value_is_symbol(key) && mal_value_to_symbol(key)->is_private;
}

static u8 mal_shape_transition_attrs(MalShapeTransitionKind kind, const MalShapeProp *prop) {
    // Private elements are not properties; integrity levels and the lock never reach them.
    if (mal_shape_key_is_private(prop->key)) return prop->attrs;
    if (kind == MAL_SHAPE_TRANSITION_LOCK) {
        return (u8) mal_property_flags_lock((MalPropertyFlags) prop->attrs);
    }
    return (u8) mal_property_flags_restrict(
        (MalPropertyFlags) prop->attrs, kind == MAL_SHAPE_TRANSITION_FREEZE);
}

/** The interned variant of `shape` that gives every property the attributes of `kind`. */
static MalShape *mal_shape_transition_all(MalShape *shape, MalShapeTransitionKind kind) {
    for (const MalShapeTransition *transition = shape->transitions;
         transition != nullptr && mal_shape_transition_is_uniform(transition->kind); transition = transition->next) {
        if (transition->kind == kind) return transition->child;
    }

    bool changed = false;
    for (u32 i = 0; i < shape->inline_count && !changed; i++) {
        changed = mal_shape_transition_attrs(kind, &shape->props[i]) != shape->props[i].attrs;
    }
    if (!changed) return shape;

    MalShapeProps *list = mal_shape_props_new(shape, shape->inline_count);
    list->count = shape->inline_count;
    MalShapeTransition *transition = mal_shape_new_child(shape, shape->inline_count, list, true);
    MalShape *child = transition->child;
    for (u32 i = 0; i < child->inline_count; i++) {
        MalShapeProp row = shape->props[i];
        row.attrs = mal_shape_transition_attrs(kind, &row);
        mal_shape_set_row(child, i, row);
    }

    transition->kind = kind;
    mal_shape_link(shape, transition);
    return child;
}

MalShape *mal_shape_set_integrity(MalShape *shape, bool clear_writable) {
    return mal_shape_transition_all(
        shape, clear_writable ? MAL_SHAPE_TRANSITION_FREEZE : MAL_SHAPE_TRANSITION_SEAL);
}

MalShape *mal_shape_lock(MalShape *shape) {
    return mal_shape_transition_all(shape, MAL_SHAPE_TRANSITION_LOCK);
}

static void mal_shape_visit_child_keys(MalShape *shape, void (*visit)(MalValue)) {
    if (shape->for_in_keys != nullptr) {
        visit(mal_value_from_heap((MalHeapHeader *) shape->for_in_keys));
    }
    for (MalShapeTransition *transition = shape->transitions;
         transition != nullptr; transition = transition->next) {
        if (transition->kind == MAL_SHAPE_TRANSITION_REMOVE) continue;
        if (transition->kind == MAL_SHAPE_TRANSITION_ADD || transition->kind == MAL_SHAPE_TRANSITION_RESERVE) {
            visit(transition->key);
        }
        mal_shape_visit_child_keys(transition->child, visit);
    }
}

/** The edge that made a shape with names, whose own 64 bytes are full. */
static MalShapeTransition *mal_shape_edge(MalShape *shape) {
    return &((MalShapeChild *) ((u8 *) shape - offsetof(MalShapeChild, shape)))->transition;
}

bool mal_shape_lists_keys_again(MalShape *shape) {
    MalShapeTransition *edge = mal_shape_edge(shape);
    const bool again = edge->keys_listed;
    edge->keys_listed = true;
    return again;
}

bool mal_shape_lacks_then(MalShape *shape, MalKey then) {
    MalShapeTransition *edge = mal_shape_edge(shape);
    if (edge->then_status == MAL_SHAPE_THEN_UNCHECKED) {
        const i32 index = mal_shape_find(shape, then, MAL_SHAPE_FIND_GET_OWN);
        edge->then_status = index < 0 ? MAL_SHAPE_THEN_ABSENT : MAL_SHAPE_THEN_PRESENT;
    }
    return edge->then_status == MAL_SHAPE_THEN_ABSENT;
}

void mal_shape_visit_retained(MalHeap *heap, void (*visit)(MalValue)) {
    mal_shape_visit_child_keys(mal_shape_root(heap), visit);
}

void mal_shape_visit_recent(MalHeap *heap, void (*visit)(MalValue)) {
    MalShapeTree *tree = (MalShapeTree *) heap->shape_root;
    for (u32 i = 0; i < tree->recent_count; ++i) visit(tree->recent[i]);
    tree->recent_count = 0;
}
