#include "./iterator_object.h"

#include "./map_object.h"
#include "./perf_stats.h"

static bool mal_iterator_kind_uses_collection(MalIteratorKind kind) {
    return kind == MAL_ITERATOR_MAP_KEYS
        || kind == MAL_ITERATOR_MAP_VALUES
        || kind == MAL_ITERATOR_MAP_ENTRIES
        || kind == MAL_ITERATOR_SET_VALUES
        || kind == MAL_ITERATOR_SET_ENTRIES;
}

static bool mal_iterator_collection_has_storage(const MalIteratorObject *iterator) {
    return iterator->kind == MAL_ITERATOR_SET_VALUES || iterator->kind == MAL_ITERATOR_SET_ENTRIES
        ? mal_value_to_set_object(iterator->target)->entries != nullptr
        : mal_value_to_map_object(iterator->target)->entries != nullptr;
}

void mal_iterator_object_init(
    MalHeap *heap,
    MalIteratorObject *iterator,
    MalObject *prototype,
    MalIteratorKind kind,
    MalValue target
) {
    mal_object_init_deferred(heap, &iterator->object, prototype);
    iterator->kind = kind;
    iterator->target = target;
    iterator->index = 0;
    iterator->done = false;
    iterator->collection_pinned = false;
    iterator->pinned_map = nullptr;
    if (mal_iterator_kind_uses_collection(kind) && mal_iterator_collection_has_storage(iterator)) {
        mal_iterator_object_pin_collection_slow(iterator);
    }
}

void mal_iterator_object_pin_collection_slow(MalIteratorObject *iterator) {
    if (iterator->kind == MAL_ITERATOR_SET_VALUES || iterator->kind == MAL_ITERATOR_SET_ENTRIES) {
        iterator->pinned_set = mal_value_to_set_object(iterator->target)->entries;
        mal_set_storage_pin(iterator->pinned_set);
    } else {
        iterator->pinned_map = mal_value_to_map_object(iterator->target)->entries;
        mal_map_storage_pin(iterator->pinned_map);
    }
    iterator->collection_pinned = true;
    mal_heap_cell_needs_finalizer(&iterator->object.header);
}

MalIteratorObject *mal_iterator_object_new(
    MalHeap *heap,
    MalObject *prototype,
    MalIteratorKind kind,
    MalValue target
) {
    MalIteratorObject *iterator = mal_heap_alloc(heap, sizeof(MalIteratorObject), MAL_HEAP_ITERATOR_OBJECT);
    mal_iterator_object_init(heap, iterator, prototype, kind, target);
    MAL_PERF_COUNT(iterator_objects);

    return iterator;
}

void mal_iterator_object_finalize_collection_pin(MalIteratorObject *iterator) {
    if (iterator == nullptr || !iterator->collection_pinned) return;
    if (iterator->kind == MAL_ITERATOR_SET_VALUES || iterator->kind == MAL_ITERATOR_SET_ENTRIES) {
        mal_set_storage_unpin(iterator->pinned_set);
    } else {
        mal_map_storage_unpin(iterator->pinned_map);
    }
    iterator->pinned_map = nullptr;
    iterator->collection_pinned = false;
}

void mal_iterator_object_release_collection_pin(MalIteratorObject *iterator) {
    if (iterator == nullptr || !mal_iterator_kind_uses_collection(iterator->kind) ||
        mal_value_is_undefined(iterator->target)) {
        return;
    }
    bool set_cursor = iterator->kind == MAL_ITERATOR_SET_VALUES || iterator->kind == MAL_ITERATOR_SET_ENTRIES;
    MalSetObject *set = set_cursor ? mal_value_to_set_object(iterator->target) : nullptr;
    MalMapObject *map = set_cursor ? nullptr : mal_value_to_map_object(iterator->target);
    mal_iterator_object_finalize_collection_pin(iterator);
    if (set != nullptr) mal_set_object_compact(set);
    else mal_map_object_compact(map);
    if (mal_gc_marking_active) mal_gc_satb_record(iterator->target);
    iterator->target = MAL_VALUE_UNDEFINED;
    if (!mal_object_finalizes(&iterator->object)) mal_heap_cell_owns_nothing(&iterator->object.header);
}
