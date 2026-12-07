#pragma once

#include "./defaults.h"
#include "object.h"
#include "heap_string.h"
#include "set_object.h"
#include "map_object.h"

/**
 * Iteration source + result shape for a built-in iterator instance.
 */
typedef enum MalIteratorKind : u8 {
    MAL_ITERATOR_MAP_KEYS,
    MAL_ITERATOR_MAP_VALUES,
    MAL_ITERATOR_MAP_ENTRIES,
    MAL_ITERATOR_SET_VALUES,
    MAL_ITERATOR_SET_ENTRIES,
    MAL_ITERATOR_ARRAY_KEYS,
    MAL_ITERATOR_ARRAY_VALUES,
    MAL_ITERATOR_ARRAY_ENTRIES,
    MAL_ITERATOR_STRING_VALUES,
} MalIteratorKind;

/**
 * Built-in iterator instance produced by the Map/Set/Array/String iteration
 * methods. Map/Set iterators pin their collection storage,
 * so compaction is deferred while entries inserted during iteration must
 * remain visible and deleted entries must be skipped.
 */
typedef struct MalIteratorObject {
    MalObject object;
    MalObjectDeferredStorage object_storage;
    MalValue target;

    /**
     * Storage-order index for map/set sources, element index for arrays,
     * code-unit index for strings.
     */
    u64 index;

    union {
        /** The pin survives either finalization order when the iterator and target die together. */
        MalMapPins *pinned_map;
        MalSetStorage *pinned_set;
        /** Traced frontier allocated lazily for rope traversal. */
        MalStringCursor *string_cursor;
    };
    MalIteratorKind kind;

    /**
     * Set once iteration reports done; stays done even if the source grows
     * afterwards.
     */
    bool done;
    /**
     * Holds a pin on the Map/Set storage, which cannot be renumbered meanwhile. A cursor
     * created over a collection without storage pins at its first yield: compaction keeps
     * live entries in order, so it cannot move one past a cursor still at the start.
     */
    bool collection_pinned;
} MalIteratorObject;

static_assert(sizeof(MalIteratorObject) <= 64,
              "built-in iterator outgrew its frontier-pointer layout");

/**
 * Initialize iterator object state in caller-provided storage.
 */
void mal_iterator_object_init(
    MalHeap *heap,
    MalIteratorObject *iterator,
    MalObject *prototype,
    MalIteratorKind kind,
    MalValue target
);

/**
 * Allocate and initialize a new built-in iterator instance.
 */
MalIteratorObject *mal_iterator_object_new(
    MalHeap *heap,
    MalObject *prototype,
    MalIteratorKind kind,
    MalValue target
);

// Normal exhaustion may compact the live owner; finalization may only drop its pin.
void mal_iterator_object_release_collection_pin(MalIteratorObject *iterator);
void mal_iterator_object_finalize_collection_pin(MalIteratorObject *iterator);
void mal_iterator_object_pin_collection_slow(MalIteratorObject *iterator);

// Every Map/Set cursor step that yields calls this before the next step can run user code.
static inline void mal_iterator_object_pin_collection(MalIteratorObject *iterator) {
    if (!iterator->collection_pinned) mal_iterator_object_pin_collection_slow(iterator);
}
