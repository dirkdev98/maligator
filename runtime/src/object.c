#include "object.h"

#include <assert.h>
#include <stdlib.h>
#include <string.h>

#include "array_object.h"
#include "gc.h"
#include "heap.h"
#include "intrinsics.h"
#include "layout.h"
#include "perf_stats.h"
#include "profile.h"
#include "vm.h"

// Diagnostic counters describe the isolate on the current mutator thread.

typedef struct MalPrototypeCacheDependency {
    MalObject *object;
    void *cache;
    struct MalPrototypeCacheDependency *object_prev;
    struct MalPrototypeCacheDependency *object_next;
    struct MalPrototypeCacheDependency *cache_prev;
    struct MalPrototypeCacheDependency *cache_next;
    struct MalPrototypeCacheDependency *free_next;
} MalPrototypeCacheDependency;

#define MAL_PROTOTYPE_DEPENDENCY_BUCKET_BITS 12
#define MAL_PROTOTYPE_DEPENDENCY_BUCKET_COUNT \
    ((usize) 1 << MAL_PROTOTYPE_DEPENDENCY_BUCKET_BITS)
#define MAL_PROTOTYPE_DEPENDENCY_BLOCK_NODES 256

typedef struct MalPrototypeCacheDependencyBlock {
    struct MalPrototypeCacheDependencyBlock *next;
    MalPrototypeCacheDependency nodes[MAL_PROTOTYPE_DEPENDENCY_BLOCK_NODES];
} MalPrototypeCacheDependencyBlock;

static _Thread_local MalPrototypeCacheDependency **g_prototype_object_dependencies = nullptr;
static _Thread_local MalPrototypeCacheDependency **g_prototype_cache_dependencies = nullptr;
static _Thread_local MalPrototypeCacheDependency *g_prototype_dependency_free = nullptr;
static _Thread_local MalPrototypeCacheDependencyBlock *g_prototype_dependency_blocks = nullptr;
static _Thread_local usize g_prototype_dependency_active = 0;
/** Counts what can give an object a dependent for a name that it had none for. */
static _Thread_local u64 g_prototype_dependency_names = 0;

void mal_vm_property_cache_invalidate(void *cache);
bool mal_vm_property_cache_names_other(const void *cache, MalValue key);
bool mal_vm_property_cache_keeps_name(MalValue key);

static usize mal_prototype_dependency_hash(const void *pointer) {
    // A guard is in the bucket of the row that begins with it.
    u64 hash = (u64) (uptr) pointer >> 3;
    hash ^= hash >> 30;
    hash *= UINT64_C(0xbf58476d1ce4e5b9);
    hash ^= hash >> 27;
    hash *= UINT64_C(0x94d049bb133111eb);
    hash ^= hash >> 31;
    return (usize) hash & (MAL_PROTOTYPE_DEPENDENCY_BUCKET_COUNT - 1);
}

static MalPrototypeCacheDependency *mal_prototype_dependency_alloc(void) {
    if (g_prototype_object_dependencies == nullptr) {
        g_prototype_object_dependencies =
            calloc(MAL_PROTOTYPE_DEPENDENCY_BUCKET_COUNT,
                   sizeof(*g_prototype_object_dependencies));
        g_prototype_cache_dependencies =
            calloc(MAL_PROTOTYPE_DEPENDENCY_BUCKET_COUNT,
                   sizeof(*g_prototype_cache_dependencies));
        if (g_prototype_object_dependencies == nullptr ||
            g_prototype_cache_dependencies == nullptr) {
            abort();
        }
    }
    if (g_prototype_dependency_free == nullptr) {
        MalPrototypeCacheDependencyBlock *block = malloc(sizeof(*block));
        if (block == nullptr) abort();
        block->next = g_prototype_dependency_blocks;
        g_prototype_dependency_blocks = block;
        for (usize i = 0; i < MAL_PROTOTYPE_DEPENDENCY_BLOCK_NODES; i++) {
            block->nodes[i].free_next = g_prototype_dependency_free;
            g_prototype_dependency_free = &block->nodes[i];
        }
    }
    MalPrototypeCacheDependency *dependency = g_prototype_dependency_free;
    g_prototype_dependency_free = dependency->free_next;
    *dependency = (MalPrototypeCacheDependency){0};
    g_prototype_dependency_active++;
    return dependency;
}

static void mal_prototype_dependency_unlink(MalPrototypeCacheDependency *dependency) {
    usize object_bucket = mal_prototype_dependency_hash(dependency->object);
    if (dependency->object_prev == nullptr) {
        g_prototype_object_dependencies[object_bucket] = dependency->object_next;
    } else {
        dependency->object_prev->object_next = dependency->object_next;
    }
    if (dependency->object_next != nullptr) {
        dependency->object_next->object_prev = dependency->object_prev;
    }

    usize cache_bucket = mal_prototype_dependency_hash(dependency->cache);
    if (dependency->cache_prev == nullptr) {
        g_prototype_cache_dependencies[cache_bucket] = dependency->cache_next;
    } else {
        dependency->cache_prev->cache_next = dependency->cache_next;
    }
    if (dependency->cache_next != nullptr) {
        dependency->cache_next->cache_prev = dependency->cache_prev;
    }

    *dependency = (MalPrototypeCacheDependency) {
        .free_next = g_prototype_dependency_free,
    };
    g_prototype_dependency_free = dependency;
    g_prototype_dependency_active--;
}

static void mal_prototype_dependency_link(
    MalPrototypeCacheDependency *dependency, MalObject *object, void *cache
) {
    usize object_bucket = mal_prototype_dependency_hash(object);
    usize cache_bucket = mal_prototype_dependency_hash(cache);
    g_prototype_dependency_names++;
    dependency->object = object;
    dependency->cache = cache;
    dependency->object_next = g_prototype_object_dependencies[object_bucket];
    if (dependency->object_next != nullptr) {
        dependency->object_next->object_prev = dependency;
    }
    g_prototype_object_dependencies[object_bucket] = dependency;
    dependency->cache_next = g_prototype_cache_dependencies[cache_bucket];
    if (dependency->cache_next != nullptr) {
        dependency->cache_next->cache_prev = dependency;
    }
    g_prototype_cache_dependencies[cache_bucket] = dependency;
}

static void mal_object_bump_prototype_chain_epoch(void) {
    // Zero is the fail-closed exhausted state: exact-chain fills and hits reject
    // it permanently, so no dormant cache row can become valid after wraparound.
    if (mal_prototype_chain_epoch != 0) {
        if (mal_prototype_chain_epoch == UINT64_MAX) {
            mal_prototype_chain_epoch = 0;
        } else {
            mal_prototype_chain_epoch++;
        }
    }
    MAL_PERF_COUNT(prototype_epoch_invalidations);
}

/* A row leaves along with the guard that is its first word, if there is one. */
void mal_object_unregister_prototype_cache(void *cache) {
    MAL_PERF_COUNT(prototype_dependency_unregister_calls);
    if (g_prototype_cache_dependencies == nullptr) {
        return;
    }
    usize bucket = mal_prototype_dependency_hash(cache);
    MalPrototypeCacheDependency *dependency = g_prototype_cache_dependencies[bucket];
    while (dependency != nullptr) {
        MAL_PERF_COUNT(prototype_dependency_unregister_scan_steps);
        MalPrototypeCacheDependency *next = dependency->cache_next;
        if (dependency->cache == cache || (uptr) dependency->cache == ((uptr) cache | 1)) {
            mal_prototype_dependency_unlink(dependency);
        }
        dependency = next;
    }
}

/* Cache rows and separately rooted binding words share the same invalidation
 * table. The word is aligned and belongs to a VM that unregisters it at teardown. */
static void *mal_own_data_guard(MalValue *guard) {
    return (void *) ((uptr) guard | 1);
}

MAL_RARELY_RUN void mal_object_watch_own_data(MalObject *object, MalValue *guard) {
    mal_object_leave_slots(object);
    object->shape_word |= MAL_OBJECT_OBSERVED;
    mal_heap_cell_needs_finalizer(&object->header);
    mal_prototype_dependency_link(mal_prototype_dependency_alloc(), object, mal_own_data_guard(guard));
}

void mal_object_unwatch_own_data(MalValue *guard) {
    mal_object_unregister_prototype_cache(mal_own_data_guard(guard));
}

MAL_RARELY_RUN void mal_object_watch_prototypes(MalObject *object, MalValue *guard) {
    for (MalObject *link = object; link != nullptr; link = mal_object_prototype(link)) {
        mal_object_mark_as_prototype(link);
        mal_prototype_dependency_link(mal_prototype_dependency_alloc(), link, mal_own_data_guard(guard));
    }
}

/**
 * Clears what depends on the object. With `overwritten`, the name of a data property that only gets
 * another value, the rows of other names stay.
 */
static void mal_object_invalidate_dependents(MalObject *object, MalValue overwritten) {
    if (g_prototype_object_dependencies == nullptr) {
        return;
    }
    MalPrototypeCacheDependency *next = g_prototype_object_dependencies[mal_prototype_dependency_hash(object)];
    while (next != nullptr) {
        MalPrototypeCacheDependency *dependency = next;
        void *cache = dependency->cache;
        next = dependency->object_next;
        if (dependency->object != object) continue;
        const bool guards = (uptr) cache & 1;
        if (!guards && overwritten != 0 && mal_vm_property_cache_names_other(cache, overwritten)) continue;
        // All nodes of this registration go below. That of a row takes the guard at its address along,
        // but that of a guard leaves the row.
        while (next != nullptr && (next->cache == cache || (!guards && (uptr) next->cache == ((uptr) cache | 1))))
            next = next->object_next;
        if (guards) {
            MalValue *guard = (MalValue *) ((uptr) cache & ~(uptr) 1);
            mal_gc_write_barrier(*guard);
            *guard = MAL_VALUE_ARRAY_HOLE;
        } else mal_vm_property_cache_invalidate(cache);
        // Remove the complete registration, not only the node for `object`.
        // Otherwise sibling prototype nodes could later invalidate a reused row.
        mal_object_unregister_prototype_cache(cache);
    }
}

void mal_object_note_observed_mutation(MalObject *object) {
    mal_object_invalidate_dependents(object, 0);
    if (object->is_prototype) mal_object_bump_prototype_chain_epoch();
    else if (!object->watched_method_proto && !object->primordial_locked) object->shape_word &= ~MAL_OBJECT_OBSERVED;
}

void mal_object_note_observed_overwrite(MalObject *object, MalValue key) {
    if (!object->is_prototype) {
        mal_object_note_observed_mutation(object);
        return;
    }
    // A counter on a prototype changes over and over while hundreds of sites can depend on that
    // object, none of them for this name. An address proves a name only if nothing else can get it.
    static _Thread_local struct {
        const MalObject *object;
        MalValue key;
        u64 names;
    } settled[8];
    const usize row = (((uptr) object ^ (uptr) key) >> 4) % countof(settled);
    if (settled[row].object != object || settled[row].key != key ||
        settled[row].names != g_prototype_dependency_names) {
        mal_object_invalidate_dependents(object, key);
        settled[row].object = mal_vm_property_cache_keeps_name(key) ? object : nullptr;
        settled[row].key = key;
        settled[row].names = g_prototype_dependency_names;
    }
    mal_object_bump_prototype_chain_epoch();
}

void mal_object_note_prototype_cache_renamed(void) {
    g_prototype_dependency_names++;
}

// Links every object from `first` through `holder`, or the whole chain without a holder.
static bool mal_prototype_dependency_link_chain(MalObject *first, MalObject *holder, void *cache) {
    for (MalObject *cursor = first; cursor != nullptr; cursor = mal_object_prototype(cursor)) {
        MalPrototypeCacheDependency *dependency = mal_prototype_dependency_alloc();
        MAL_PERF_COUNT(prototype_dependency_register_nodes);
        mal_prototype_dependency_link(dependency, cursor, cache);
        if (cursor == holder) {
            return true;
        }
    }
    return holder == nullptr;
}

bool mal_object_register_prototype_cache(
    MalObject *receiver, MalObject *holder, void *cache,
    bool include_receiver
) {
    MAL_PERF_COUNT(prototype_dependency_register_calls);
    mal_object_unregister_prototype_cache(cache);
    if (include_receiver) mal_object_mark_as_prototype(receiver);
    if (mal_prototype_dependency_link_chain(
            include_receiver ? receiver : mal_object_prototype(receiver), holder, cache)) {
        return true;
    }
    mal_object_unregister_prototype_cache(cache);
    return false;
}

bool mal_object_extend_prototype_cache(
    MalObject *receiver, MalObject *holder, void *cache, bool include_receiver
) {
    MAL_PERF_COUNT(prototype_dependency_register_calls);
    if (include_receiver) mal_object_mark_as_prototype(receiver);
    if (mal_prototype_dependency_link_chain(
            include_receiver ? receiver : mal_object_prototype(receiver), holder, cache)) {
        return true;
    }
    mal_object_unregister_prototype_cache(cache);
    return false;
}

void mal_object_release_idle_prototype_dependencies(void) {
    if (g_prototype_dependency_active != 0) {
        return;
    }
    MalPrototypeCacheDependencyBlock *block = g_prototype_dependency_blocks;
    while (block != nullptr) {
        MalPrototypeCacheDependencyBlock *next = block->next;
        free(block);
        block = next;
    }
    g_prototype_dependency_blocks = nullptr;
    g_prototype_dependency_free = nullptr;
    free(g_prototype_object_dependencies);
    free(g_prototype_cache_dependencies);
    g_prototype_object_dependencies = nullptr;
    g_prototype_cache_dependencies = nullptr;
}

u64 mal_object_slot_coallocation_count(void) {
    return mal_object_slot_coallocations;
}

u64 mal_object_slot_grow_migration_count(void) {
    return mal_object_slot_grow_migrations;
}

u64 mal_object_slot_dictionary_migration_count(void) {
    return mal_object_slot_dictionary_migrations;
}

static void mal_object_reserve_field_storage(MalObject *object, u32 capacity);

static bool mal_object_layout_begin(MalObject *object) {
    return mal_heap_concurrent_objects_possible() &&
        mal_heap_layout_begin(mal_gc_current_heap(), &object->header);
}

/* Helpers that trace objects concurrently may read a spare slot before the mutator
 * publishes the value it stores there; it must not hold stale heap bytes. */
static void mal_object_clear_spare_slots(MalValue *slots, u32 from, u32 to) {
    if (!mal_heap_concurrent_objects_possible() || !mal_gc_current_heap()->concurrent_objects) return;
    for (u32 i = from; i < to; i++) slots[i] = MAL_VALUE_UNDEFINED;
}

static MalValue *mal_object_cell_slots(MalObject *object) {
    return (MalValue *) ((u8 *) (object + 1) + sizeof(void *));
}

/** Points the record of the object at its fields, and has its word say whether they are in the cell. */
static void mal_object_record_fields(MalObject *object, void *fields) {
    mal_object_storage(object)->fields = fields;
    if (fields == mal_object_cell_slots(object) && object->storage_kind == MAL_OBJECT_EXTERNAL)
        object->shape_word |= MAL_OBJECT_HOLDS_FIELDS;
    else object->shape_word &= ~MAL_OBJECT_HOLDS_FIELDS;
}

static MalObjectStorage *mal_object_externalize(MalObject *object) {
    if (object->storage_kind == MAL_OBJECT_EMBEDDED ||
        object->storage_kind == MAL_OBJECT_EXTERNAL) {
        if (mal_object_storage_is_borrowed(object)) {
            mal_object_reserve_field_storage(object, object->slot_capacity);
        }
        return mal_object_storage(object);
    }
    MalObjectStorage *storage = mal_heap_alloc_raw_profiled(
        mal_gc_current_heap(), sizeof(*storage), MAL_PROFILE_ALLOCATION_FAMILY_OBJECT);
    void *fields = mal_object_fields(object);
    *storage = (MalObjectStorage) {.prototype = mal_object_prototype(object)};
    // The prototype word becomes the sidecar pointer.
    bool layout = mal_object_layout_begin(object);
    memcpy(object + 1, &storage, sizeof(storage));
    mal_object_set_storage_kind(object, MAL_OBJECT_EXTERNAL);
    mal_object_record_fields(object, fields);
    mal_heap_layout_end(&object->header, layout);
    mal_heap_cell_needs_finalizer(&object->header);
    return storage;
}

static void mal_object_reserve_field_storage(MalObject *object, u32 capacity) {
    assert(object->storage_kind == MAL_OBJECT_COMPACT ||
        object->storage_kind == MAL_OBJECT_DEFERRED || mal_object_storage_is_borrowed(object));
    u32 count = mal_object_shape(object)->slot_end;
    assert(count <= capacity && count <= object->slot_capacity);
    MalObjectFieldStorage *storage = mal_heap_alloc_raw_profiled(
        mal_gc_current_heap(), sizeof(*storage) + sizeof(MalValue) * capacity,
        MAL_PROFILE_ALLOCATION_FAMILY_OBJECT);
    storage->storage = (MalObjectStorage) {
        .prototype = mal_object_prototype(object),
        .fields = storage->fields,
    };
    if (count != 0) {
        memcpy(storage->fields, mal_object_fields(object), sizeof(MalValue) * count);
    }
    mal_object_clear_spare_slots(storage->fields, count, capacity);
    MalObjectStorage *base = &storage->storage;
    bool layout = mal_object_layout_begin(object);
    memcpy(object + 1, &base, sizeof(base));
    mal_object_set_storage_kind(object, MAL_OBJECT_EXTERNAL);
    object->inline_payload_eights = 0;
    object->slot_capacity = (u8) capacity;
    // The sidecar owns its tail; growth can replace fields with an owned RAW buffer.
    object->slots_owned = false;
    mal_heap_layout_end(&object->header, layout);
    mal_heap_cell_needs_finalizer(&object->header);
}

/** Empties the kept slots of an object whose fields are elsewhere by now. */
static void mal_object_clear_kept_slots(MalObject *object, u32 kept) {
    // A helper thread may read them.
    _Atomic(MalValue) *slots = (_Atomic(MalValue) *) mal_object_cell_slots(object);
    for (u32 slot = 0; slot < kept; slot++)
        atomic_store_explicit(&slots[slot], MAL_VALUE_VACANT, memory_order_relaxed);
}

static MalValue *mal_object_slots_alloc(u32 capacity);

MAL_RARELY_RUN void mal_object_vacate_slots(MalObject *object) {
    const u32 kept = mal_object_kept_slots(object);
    if (kept == 0 || mal_object_fields(object) != mal_object_cell_slots(object)) return;
    const u32 count = mal_object_shape(object)->slot_end;
    const u32 capacity = object->slot_capacity;
    bool layout = mal_object_layout_begin(object);
    if (object->storage_kind == MAL_OBJECT_COMPACT) {
        mal_object_reserve_field_storage(object, capacity);
    } else {
        MalValue *slots = mal_object_slots_alloc(capacity);
        memcpy(slots, mal_object_fields(object), sizeof(MalValue) * count);
        mal_object_clear_spare_slots(slots, count, capacity);
        mal_object_set_fields_pointer(object, slots);
        object->slots_owned = true;
    }
    mal_object_clear_kept_slots(object, kept);
    mal_heap_layout_end(&object->header, layout);
}

void mal_object_check_type_slow(MalObject *object, u32 slot, MalValue value) {
    if (mal_object_fields(object) != mal_object_cell_slots(object)) return;
    const MalLayoutType *type = mal_layout_type_of(mal_object_shape(object), slot);
    if (type != nullptr && !mal_layout_admits(type, value)) mal_object_vacate_slots(object);
}

void mal_object_check_types_slow(MalObject *object) {
    const MalLayoutType *type = mal_layout_types(mal_object_shape(object)->tree_root->layout);
    if (type == nullptr || mal_object_fields(object) != mal_object_cell_slots(object)) return;
    for (const MalValue *slots = mal_object_cell_slots(object); type->slot != MAL_LAYOUT_NO_SLOT; type++) {
        if (mal_layout_admits(type, slots[type->slot])) continue;
        mal_object_vacate_slots(object);
        return;
    }
}

void mal_object_materialize_borrowed_storage(MalObject *object) {
    assert(mal_object_storage_is_borrowed(object));
    mal_object_reserve_field_storage(object, object->slot_capacity);
}

void mal_object_set_prototype_pointer(MalObject *object, MalObject *prototype) {
    mal_object_note_prototype_mutation(object);
    if (object->storage_kind != MAL_OBJECT_EMBEDDED &&
        object->storage_kind != MAL_OBJECT_EXTERNAL) {
        memcpy(object + 1, &prototype, sizeof(prototype));
    } else {
        mal_object_externalize(object)->prototype = prototype;
    }
}

void mal_object_set_fields_pointer(MalObject *object, void *fields) {
    if (object->storage_kind == MAL_OBJECT_COMPACT &&
        fields == (u8 *) (object + 1) + sizeof(void *)) {
        return;
    }
    bool layout = mal_object_layout_begin(object);
    (void) mal_object_externalize(object);
    mal_object_record_fields(object, fields);
    mal_heap_layout_end(&object->header, layout);
}

void mal_object_set_overflow_pointer(MalObject *object, MalTable *overflow) {
    if (overflow == nullptr && (object->storage_kind == MAL_OBJECT_COMPACT ||
                                object->storage_kind == MAL_OBJECT_DEFERRED ||
                                mal_object_storage_is_borrowed(object))) return;
    bool layout = mal_object_layout_begin(object);
    mal_object_externalize(object)->overflow = overflow;
    mal_heap_layout_end(&object->header, layout);
    if (overflow != nullptr) mal_heap_cell_needs_finalizer(&object->header);
}

static u8 mal_object_inline_payload_eights(usize allocation_size) {
    usize base = sizeof(MalObject) + sizeof(void *);
    usize capacity = mal_heap_allocation_charge(allocation_size) - base;
    assert(capacity % sizeof(MalValue) == 0 && capacity / sizeof(MalValue) <= UINT8_MAX);
    return (u8) (capacity / sizeof(MalValue));
}

static u32 mal_object_inline_slot_capacity(MalObject *object) {
    if (object->slots_owned || object->storage_kind == MAL_OBJECT_EMBEDDED ||
        object->storage_kind == MAL_OBJECT_DEFERRED ||
        (object->storage_kind != MAL_OBJECT_COMPACT &&
         mal_object_fields(object) != (u8 *) (object + 1) + sizeof(void *))) {
        return 0;
    }
    if (object->inline_payload_eights == 0) {
        if (object->header.storage != MAL_HEAP_STORAGE_DYNAMIC) return 0;
        // Before inline growth, slot capacity still describes the original allocation.
        usize allocation_size = sizeof(MalObject) + sizeof(void *)
            + sizeof(MalValue) * object->slot_capacity;
        object->inline_payload_eights = mal_object_inline_payload_eights(allocation_size);
    }
    return object->inline_payload_eights < MAL_SHAPE_MAX_INLINE_SLOTS
        ? object->inline_payload_eights : MAL_SHAPE_MAX_INLINE_SLOTS;
}

/** Keeps what isn't plain data, or has a value that its type leaves out, from a kept slot. */
static inline void mal_object_leave_slots_before(MalObject *object, const MalShapeProp *added) {
    if (!mal_shape_row_is_plain(added) && added->slot < mal_object_kept_slots(object))
        mal_object_vacate_slots(object);
}

static inline void mal_object_leave_slots_after(MalObject *object, const MalShapeProp *added, MalValue value) {
    if (added->typed) mal_object_check_type(object, added->slot, value);
}

void mal_object_append_shaped_field(MalObject *object, MalShape *child, MalValue value) {
    const MalShapeProp *added = &child->props[child->inline_count - 1];
    assert(child->inline_count == mal_object_shape(object)->inline_count + 1);
    mal_object_leave_slots_before(object, added);
    mal_object_grow_slots(object, mal_object_shape(object)->slot_end, child->slot_end);
    ((MalValue *) mal_object_fields_nonempty(object))[added->slot] = value;
    mal_object_set_shape(object, child);
    // No value was in the slot. Only the two new edges can need a barrier.
    if (mal_heap_mark_is_old(mal_heap_mark_load(&object->header))) {
        mal_gc_card(&object->header, value);
        mal_gc_card(&object->header, added->key);
    }
    mal_object_leave_slots_after(object, added, value);
}

void mal_object_field_initialize(
    MalObject *object, const MalShape *shape, u32 ordinal, MalValue value
) {
    assert(ordinal < shape->slot_end);
    ((MalValue *) mal_object_fields(object))[ordinal] = value;
    mal_gc_card(&object->header, value);
}

MalValue mal_object_new_accessor_pair(MalHeap *heap, MalValue getter, MalValue setter) {
    MalShapedAccessors *pair = mal_heap_alloc(heap, sizeof(*pair), MAL_HEAP_PROPERTY_ACCESSORS);
    pair->kind = MAL_ACCESSOR_ORDINARY;
    pair->accessors = (MalPropertyAccessors) {.getter = getter, .setter = setter};
    mal_gc_remember_if_old(&pair->header);
    return mal_value_from_heap(&pair->header);
}

/* The immutable result occupies the word that a getter without a setter leaves free. */
MalValue mal_object_new_certified_accessor(MalHeap *heap, MalValue getter, MalValue value) {
    MalValue field = mal_object_new_accessor_pair(heap, getter, value);
    ((MalShapedAccessors *) mal_value_to_heap(field))->kind = MAL_ACCESSOR_VALUE;
    return field;
}

MalValue mal_object_new_forwarding_accessor(MalHeap *heap,
    MalValue getter, MalValue source, uptr shape_word, u8 slot
) {
    MalForwardingAccessor *forward = mal_heap_alloc(heap, sizeof(*forward), MAL_HEAP_PROPERTY_ACCESSORS);
    forward->pair.kind = MAL_ACCESSOR_SLOT;
    forward->pair.slot = slot;
    forward->pair.accessors = (MalPropertyAccessors) {.getter = getter, .setter = source};
    forward->shape_word = shape_word;
    mal_gc_remember_if_old(&forward->pair.header);
    return mal_value_from_heap(&forward->pair.header);
}

MalValue mal_object_materialize_empty_array(MalObject *object, u32 ordinal) {
    // The slot and its descriptor already exist. Allocation only requests a poll,
    // so it can fill the reserved value without reentering the VM or changing shape.
    MalValue array = mal_value_from_array_object(
        mal_array_object_new(mal_gc_current_heap(), mal_array_prototype_object));
    mal_object_field_store_shaped(object, ordinal, array);
    return array;
}

static MAL_ISOLATE_LOCAL MalDeferredDataInitializer deferred_data_initializers[MAL_HEAP_TYPE_COUNT];

void mal_object_register_deferred_data_initializer(MalHeapType type, MalDeferredDataInitializer initialize) {
    deferred_data_initializers[type] = initialize;
}

static MalShape *mal_object_deferred_data_shape(MalHeap *heap, const MalShape *source, u32 slot) {
    typedef struct {
        const MalShape *source;
        MalShape *result;
        u64 heap_identity;
        u32 slot;
    } DeferredDataShape;
    static MAL_ISOLATE_LOCAL DeferredDataShape rows[16];
    usize index = (usize) ((((u64) (uptr) source >> 4) * 0x9E3779B97F4A7C15ull) >> 60);
    DeferredDataShape *row = &rows[index & (countof(rows) - 1)];
    if (row->source == source && row->slot == slot && row->heap_identity == heap->identity) return row->result;
    MalShape *result = mal_shape_root(heap);
    for (u32 field = 0; field < source->inline_count; field++) {
        const MalShapeProp *prop = &source->props[field];
        u8 attrs = prop->attrs;
        if (prop->slot == slot) attrs &= ~(MAL_PROPERTY_ACCESSOR | MAL_SHAPE_DEFERRED_DATA);
        result = mal_shape_add_property(result, mal_key_from_value(prop->key), attrs);
    }
    *row = (DeferredDataShape) {.source = source, .result = result, .heap_identity = heap->identity, .slot = slot};
    return result;
}

MalValue mal_object_materialize_deferred_data(MalObject *object, u32 slot) {
    MalValue value = mal_object_field_load_shaped(object, slot);
    if (mal_value_is_object(value)) return value;
    MalDeferredDataInitializer initialize = deferred_data_initializers[object->header.type];
    assert(initialize != nullptr);
    bool replace = false;
    MalHeap *heap = mal_gc_current_heap();
    value = initialize(mal_vm_from_heap(heap), object, value, &replace);
    if (replace) {
        MalShape *shape = mal_object_deferred_data_shape(heap, mal_object_shape(object), slot);
        // Slots and key order stay put. Later reads can cache the realized field.
        bool layout = mal_object_layout_begin(object);
        mal_object_field_store_shaped(object, slot, value);
        mal_object_set_shape(object, shape);
        mal_heap_layout_end(&object->header, layout);
    }
    return value;
}

static void mal_object_init_payload(
    MalHeap *heap, MalObject *object, MalObject *prototype,
    MalObjectStorageKind storage_kind, MalShape *shape
) {
    mal_heap_copy_payload(object, &(MalObject) {
        .extensible = true,
        .storage_kind = storage_kind,
        .shape_word = mal_object_shape_word(
            shape == nullptr ? mal_shape_root(heap) : shape, storage_kind),
    }, sizeof(MalObject));
    if (storage_kind == MAL_OBJECT_COMPACT || storage_kind == MAL_OBJECT_DEFERRED) {
        memcpy(object + 1, &prototype, sizeof(prototype));
    } else {
        *mal_object_storage(object) = (MalObjectStorage) {.prototype = prototype};
    }
    mal_object_mark_as_prototype(prototype);
}

void mal_object_init_deferred(MalHeap *heap, MalObject *object, MalObject *prototype) {
    mal_object_init_payload(heap, object, prototype, MAL_OBJECT_DEFERRED, nullptr);
}

void mal_object_init(MalHeap *heap, MalObject *object, MalHeapType type, MalObject *prototype) {
    mal_heap_header_retype(&object->header, type);
    mal_object_init_payload(heap, object, prototype, MAL_OBJECT_EMBEDDED, nullptr);
}

MalObject *mal_object_new(MalHeap *heap, MalObject *prototype) {
    MalObject *object = mal_heap_alloc(
        heap, sizeof(MalObject) + sizeof(void *), MAL_HEAP_OBJECT);
    mal_object_init_payload(heap, object, prototype, MAL_OBJECT_COMPACT, nullptr);
    return object;
}

MalObject *mal_object_try_new(MalHeap *heap, MalObject *prototype) {
    MalObject *object = mal_heap_try_alloc(
        heap, sizeof(MalObject) + sizeof(void *), MAL_HEAP_OBJECT);
    if (object == nullptr) return nullptr;
    mal_object_init_payload(heap, object, prototype, MAL_OBJECT_COMPACT, nullptr);
    return object;
}

MalObject *mal_object_try_new_dictionary(MalHeap *heap, MalObject *prototype, MalTable *table) {
    MalObject *object = mal_heap_try_alloc_uninitialized(
        heap, sizeof(MalObject) + sizeof(MalObjectStorage), MAL_HEAP_OBJECT);
    if (object == nullptr) return nullptr;
    mal_object_init_payload(heap, object, prototype, MAL_OBJECT_EMBEDDED, mal_shape_dictionary_empty());
    mal_object_storage(object)->overflow = table;
    mal_heap_cell_needs_finalizer(&object->header);
    mal_gc_remember_if_old(&object->header);
    return object;
}

MalTable *mal_object_try_copy_dictionary(const MalObject *source) {
    if (mal_object_shape(source) != mal_shape_dictionary_empty() || source->is_arguments ||
        !mal_object_has_public_overflow(source)) return nullptr;
    const MalTable *table = mal_object_overflow(source);
    // Rebuilding a narrow copy lets its properties live in a shape.
    if (mal_table_size(table) <= MAL_SHAPE_ORDINARY_SLOTS) return nullptr;
    return mal_table_try_copy_enumerable_data(table);
}

bool mal_object_try_copy_dictionary_into(MalObject *target, const MalObject *source) {
    if (mal_object_shape(target)->inline_count != 0 || target->is_arguments ||
        mal_object_is_observed(target) ||
        mal_object_storage_is_borrowed(target) || mal_object_overflow(target) != nullptr) {
        return false;
    }
    MalTable *table = mal_object_try_copy_dictionary(source);
    if (table == nullptr) return false;

    bool layout = mal_object_layout_begin(target);
    mal_object_set_overflow_pointer(target, table);
    mal_object_set_shape(target, mal_shape_dictionary_empty());
    mal_object_release_slots(target);
    mal_heap_layout_end(&target->header, layout);
    mal_gc_remember_if_old(&target->header);
    return true;
}

static bool mal_object_is_first(const MalObject *object);
static MAL_RARELY_RUN void mal_object_teach_constructor(MalObject *object, u32 count);

void mal_object_keep_slots(MalObject *object, const MalShape *before, MalShape *shape) {
    assert(shape->inline_count == before->inline_count);
    if (object->shape_word != mal_shape_word(before) || object->storage_kind != MAL_OBJECT_COMPACT) return;
    if (object->slot_capacity < shape->slot_end) {
        // One of the first instances, which shows less than its cell has room for, has to get the
        // shape that all others will have.
        if (!mal_object_is_first(object) || shape->slot_end >= mal_object_inline_slot_capacity(object)) {
            mal_object_teach_constructor(object, shape->slot_end);
            return;
        }
        mal_object_grow_slots(object, before->slot_end, shape->slot_end);
    }
    // A helper thread may read them.
    _Atomic(MalValue) *fields = mal_object_fields_nonempty(object);
    for (u32 slot = before->slot_end; slot < shape->slot_end; slot++)
        atomic_store_explicit(&fields[slot], MAL_VALUE_VACANT, memory_order_relaxed);
    mal_object_set_shape(object, shape);
    mal_gc_remember_if_old(&object->header);
}

MalObject *mal_object_new_reserved(MalHeap *heap, MalObject *prototype, u8 capacity) {
    if (capacity == 0) return mal_object_new(heap, prototype);
    MalObject *object = mal_heap_alloc(
        heap, sizeof(MalObject) + sizeof(void *) + sizeof(MalValue) * capacity,
        MAL_HEAP_OBJECT);
    mal_object_init_payload(heap, object, prototype, MAL_OBJECT_COMPACT, nullptr);
    object->slot_capacity = capacity;
    mal_object_slot_coallocations++;
    return object;
}

MalObject *mal_object_try_new_reserved(MalHeap *heap, MalObject *prototype, u8 capacity) {
    if (capacity == 0) return mal_object_try_new(heap, prototype);
    MalObject *object = mal_heap_try_alloc(
        heap, sizeof(MalObject) + sizeof(void *) + sizeof(MalValue) * capacity,
        MAL_HEAP_OBJECT);
    if (object == nullptr) return nullptr;
    mal_object_init_payload(heap, object, prototype, MAL_OBJECT_COMPACT, nullptr);
    object->slot_capacity = capacity;
    mal_object_slot_coallocations++;
    return object;
}

MalObject *mal_object_try_new_shaped(
    MalHeap *heap, MalObject *prototype, MalShape *shape,
    const MalValue *values, u32 count
) {
    assert(count >= 1 && count <= MAL_SHAPE_MAX_INLINE_SLOTS);
    assert(shape->slot_end == count);
    MalObject *object = mal_heap_try_alloc(
        heap, sizeof(MalObject) + sizeof(void *) + sizeof(MalValue) * count,
        MAL_HEAP_OBJECT);
    if (object == nullptr) return nullptr;
    mal_object_init_shaped_cell(object, prototype, shape, values, count);
    mal_object_slot_coallocations++;
    return object;
}

MalObject *mal_object_try_new_shaped_reserved(
    MalHeap *heap, MalObject *prototype, MalShape *shape,
    const MalValue *values, u32 count, u8 capacity
) {
    assert(count >= 1 && count <= capacity && capacity <= MAL_SHAPE_MAX_INLINE_SLOTS);
    MalObject *object = mal_heap_try_alloc_uninitialized(
        heap, sizeof(MalObject) + sizeof(void *) + sizeof(MalValue) * capacity,
        MAL_HEAP_OBJECT);
    if (object == nullptr) return nullptr;
    mal_object_init_shaped_cell(object, prototype, shape, values, count);
    mal_object_clear_spare_slots(mal_object_fields_nonempty(object), count, capacity);
    object->slot_capacity = capacity;
    mal_object_slot_coallocations++;
    return object;
}

// Owned slot arrays are raw heap cells like dictionary entries: growing a record one
// property at a time otherwise paid a libc malloc, realloc and free per step.
static MalValue *mal_object_slots_alloc(u32 capacity) {
    return mal_heap_alloc_raw_profiled(
        mal_gc_current_heap(), sizeof(MalValue) * capacity,
        MAL_PROFILE_ALLOCATION_FAMILY_OBJECT);
}

void mal_object_set_shaped_values(
    MalObject *object, MalShape *shape, const MalValue *values, u32 count
) {
    assert(mal_object_shape(object)->inline_count == 0);
    assert(mal_object_fields(object) == nullptr);
    assert(mal_object_overflow(object) == nullptr);
    assert(shape->slot_end == count);
    mal_object_note_prototype_mutation(object);
    if (count == 0) {
        mal_object_set_shape(object, shape);
        return;
    }
    MalValue *slots = mal_object_slots_alloc(count);
    memcpy(slots, values, sizeof(MalValue) * count);
    bool layout = mal_object_layout_begin(object);
    mal_object_set_fields_pointer(object, slots);
    mal_object_set_shape(object, shape);
    object->slots_owned = true;
    mal_heap_cell_needs_finalizer(&object->header);
    object->slot_capacity = (u8) count;
    mal_heap_layout_end(&object->header, layout);
}

#define MAL_OBJECT_FEW_FIELDS 8

/**
 * How many slots the instances of a constructor get once one of them needed `count`. It
 * mostly gets more fields after that one. Half of what it has as spare room is less than what
 * an object that outgrows its cell takes, which is that cell and twice as many slots besides.
 */
static u8 mal_object_slots_for(u32 count) {
    const usize header = sizeof(MalObject) + sizeof(void *);
    if (count > MAL_OBJECT_FEW_FIELDS) count += count / 2;
    usize cell = mal_heap_class_cell_size(mal_heap_size_class(header + sizeof(MalValue) * count));
    usize slots = (cell - header) / sizeof(MalValue);
    // With more than this, `mal_object_can_add_shaped_property` would also let an object have more.
    return slots > MAL_SHAPE_ORDINARY_SLOTS ? MAL_SHAPE_ORDINARY_SLOTS : (u8) slots;
}

/** The constructor whose instances an object with only a cell looks like, or null. */
static MalFunctionObject *mal_object_constructor(MalVm *vm, MalObject *object) {
    if (object->slots_owned || object->header.type != MAL_HEAP_OBJECT || object->header.storage != MAL_HEAP_STORAGE_DYNAMIC)
        return nullptr;
    MalObject *prototype = mal_object_prototype(object);
    if (prototype == nullptr ||
        prototype == mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE])) return nullptr;
    MalPropertyLookup found = mal_object_get_own(
        prototype, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_CONSTRUCTOR));
    return found.present && mal_value_is_function_object(found.desc.value)
        ? mal_value_to_function_object(found.desc.value) : nullptr;
}

/*
 * Tells the constructor of an object that leaves its cell for `count` fields. It counts once,
 * however far it grows after that.
 */
static MAL_RARELY_RUN void mal_object_teach_constructor(MalObject *object, u32 count) {
    if (count > MAL_SHAPE_ORDINARY_SLOTS) return;
    MalFunctionObject *constructor = mal_object_constructor(mal_vm_from_heap(mal_gc_current_heap()), object);
    if (constructor == nullptr) return;
    MalConstructSlack *slack = &constructor->construct_slack;
    // It was made before the constructor learned.
    if (count <= slack->slots) return;
    // Code that makes such objects without a look at this only does so while nothing outgrows.
    if (slack->outgrown == 0) mal_object_invalidate_dependents(&constructor->object, 0);
    slack->outgrown += MAL_CONSTRUCT_OUTGROWN_STEP;
    if (slack->outgrown < MAL_CONSTRUCT_OUTGROWN_LIMIT) return;
    slack->outgrown = 0;
    slack->slots = mal_object_slots_for(count);
}

/*
 * The first objects at a site have an extra slot for the address of the `MalLiteralRoom`,
 * with the object's number in the low bits. Their inline payload capacity includes this slot,
 * while their exposed slot capacity starts smaller and grows as each object needs more.
 * Other compact objects have no gap between those capacities.
 */
MalObject *mal_object_try_new_first(
    MalHeap *heap, MalObject *prototype, MalShape *shape, const MalValue *values, u32 count,
    u8 slots, u8 capacity, MalLiteralRoom *room
) {
    static_assert(MAL_LITERAL_FIRST_OBJECTS <= alignof(MalLiteralRoom));
    assert(count <= slots && slots <= capacity && room->made < MAL_LITERAL_FIRST_OBJECTS);
    const u8 cell = capacity + 1;
    MalObject *object = count == 0
        ? mal_object_try_new_reserved(heap, prototype, cell)
        : mal_object_try_new_shaped_reserved(heap, prototype, shape, values, count, cell);
    if (object == nullptr) return nullptr;
    const u64 lesson = (u64) (uptr) room | room->made++;
    memcpy((MalValue *) mal_object_fields_nonempty(object) + capacity, &lesson, sizeof lesson);
    object->inline_payload_eights = cell;
    object->slot_capacity = slots;
    return object;
}

static bool mal_object_is_first(const MalObject *object) {
    return object->header.type == MAL_HEAP_OBJECT && object->storage_kind == MAL_OBJECT_COMPACT &&
        object->slot_capacity < object->inline_payload_eights;
}

/** Tells the room of a first object that this one needs `slots`. */
static MAL_RARELY_RUN void mal_object_teach_room(MalObject *object, u8 slots) {
    u64 lesson;
    memcpy(&lesson, (const MalValue *) mal_object_fields_nonempty(object) + object->inline_payload_eights - 1, sizeof lesson);
    const u64 ordinal = lesson % alignof(MalLiteralRoom);
    const uptr address = (uptr) (lesson - ordinal);
    MalLiteralRoom *room = (MalLiteralRoom *) address;
    MalVm *vm = mal_vm_from_heap(mal_gc_current_heap());
    MalFunctionObject *constructor = nullptr;
    if (address - (uptr) vm->construct_rooms < sizeof vm->construct_rooms) {
        const MalConstructRoom *place = (const MalConstructRoom *) address;
        // Another constructor has the place by now.
        if (place->prototype != mal_object_prototype(object)) return;
        // A prototype that a program made itself often doesn't name its constructor, which
        // then learns from the room when it makes its next instance.
        constructor = mal_object_constructor(vm, object);
        if (constructor != place->closure) constructor = nullptr;
    }
    room->needed[ordinal] = slots;
    for (u32 i = 0; i < MAL_LITERAL_FIRST_OBJECTS; i++) {
        u32 as_many = 0;
        for (u32 j = 0; j < MAL_LITERAL_FIRST_OBJECTS; j++) as_many += room->needed[j] >= room->needed[i];
        if (2 * as_many > MAL_LITERAL_FIRST_OBJECTS && room->needed[i] > room->slots) room->slots = room->needed[i];
    }
    if (constructor != nullptr && constructor->construct_slack.slots < room->slots) {
        constructor->construct_slack.slots = room->slots;
        mal_object_invalidate_dependents(&constructor->object, 0);
    }
}

static void mal_object_grow_slots_bracketed(MalObject *object, u32 old_count, u32 new_count, bool first);

void mal_object_grow_slots_slow(MalObject *object, u32 old_count, u32 new_count) {
    // Before any other object learns here how much its cell holds.
    const bool first = mal_object_is_first(object);
    if (first) {
        if (new_count <= MAL_SHAPE_ORDINARY_SLOTS) mal_object_teach_room(object, mal_object_slots_for(new_count));
    } else if (new_count > mal_object_inline_slot_capacity(object)) mal_object_teach_constructor(object, new_count);
    bool layout = mal_object_layout_begin(object);
    mal_object_grow_slots_bracketed(object, old_count, new_count, first);
    mal_heap_layout_end(&object->header, layout);
}

/** How many slots in its cell the object has to empty when its fields go elsewhere. */
static inline u32 mal_object_kept_cell_slots(MalObject *object) {
    return mal_object_fields(object) == mal_object_cell_slots(object) ? mal_object_kept_slots(object) : 0;
}

/** How many slots of the cell its storage record can take the place of. Kept ones stay. */
static inline u32 mal_object_replaceable_slots(u32 inline_capacity, u32 kept) {
    return kept == 0 ? inline_capacity : 0;
}

static void mal_object_grow_slots_bracketed(MalObject *object, u32 old_count, u32 new_count, bool first) {
    assert(new_count <= MAL_SHAPE_MAX_INLINE_SLOTS);
    assert(new_count > object->slot_capacity);
    u32 inline_capacity = mal_object_inline_slot_capacity(object) - first;
    if (new_count <= inline_capacity) {
        u32 capacity = inline_capacity;
        // It has to come back here for more than it asks now, to teach that as well.
        if (first && mal_object_slots_for(new_count) < capacity) capacity = mal_object_slots_for(new_count);
        // Cells allocated without clearing keep a previous occupant's bytes past the
        // fields their constructor wrote.
        mal_object_clear_spare_slots(
            (MalValue *) ((u8 *) (object + 1) + sizeof(void *)), old_count, capacity);
        object->slot_capacity = (u8) capacity;
        return;
    }
    u32 capacity = object->slot_capacity < MAL_OBJECT_FIRST_GROWTH_SLOTS
        ? MAL_OBJECT_FIRST_GROWTH_SLOTS : object->slot_capacity;
    while (capacity < new_count) {
        capacity = capacity < MAL_SHAPE_MAX_INLINE_SLOTS / 2
            ? capacity * 2
            : MAL_SHAPE_MAX_INLINE_SLOTS;
    }
    if (object->storage_kind == MAL_OBJECT_DEFERRED || mal_object_storage_is_borrowed(object)) {
        mal_object_reserve_field_storage(object, capacity);
        return;
    }
    // Spare slots stay invisible until callers initialize them and publish the shape.
    if (object->slots_owned) {
        // Concurrent helpers find the new spare slots zero.
        MalValue *slots = mal_heap_grow_storage_raw(
            mal_gc_current_heap(), &object->header, mal_object_fields(object),
            sizeof(MalValue) * old_count, sizeof(MalValue) * capacity,
            MAL_PROFILE_ALLOCATION_FAMILY_OBJECT);
        mal_object_set_fields_pointer(object, slots);
        object->slot_capacity = (u8) capacity;
        return;
    }

    if (old_count > 0 && object->header.storage == MAL_HEAP_STORAGE_DYNAMIC) {
        mal_object_slot_grow_migrations++;
    }
    const u32 kept = mal_object_kept_cell_slots(object);
    bool embed_storage = object->storage_kind == MAL_OBJECT_COMPACT &&
        sizeof(void *) + sizeof(MalValue) * mal_object_replaceable_slots(inline_capacity, kept) >= sizeof(MalObjectStorage);
    if (object->storage_kind == MAL_OBJECT_COMPACT && !embed_storage) {
        mal_object_reserve_field_storage(object, capacity);
        mal_object_clear_kept_slots(object, kept);
        return;
    }

    MalValue *slots = mal_object_slots_alloc(capacity);
    if (old_count != 0) {
        memcpy(slots, mal_object_fields(object), sizeof(MalValue) * old_count);
    }
    mal_object_clear_spare_slots(slots, old_count, capacity);
    if (embed_storage) {
        // After copying the compact fields, their old space can hold the sidecar.
        MalObject *prototype = mal_object_prototype(object);
        mal_object_set_storage_kind(object, MAL_OBJECT_EMBEDDED);
        *mal_object_storage(object) = (MalObjectStorage) {.prototype = prototype, .fields = slots};
        object->shape_word |= MAL_OBJECT_FIELDS_BESIDE;
    } else {
        mal_object_set_fields_pointer(object, slots);
        mal_object_clear_kept_slots(object, kept);
    }
    object->slots_owned = true;
    mal_heap_cell_needs_finalizer(&object->header);
    object->slot_capacity = (u8) capacity;
}

bool mal_object_public_overflow_may_hold(const MalObject *object, MalValue key) {
    const MalTable *overflow = mal_object_overflow(object);
    // A site can hold the text of a numeric key, whose row is under the number.
    return overflow->string_keys || !mal_value_is_string(key) ||
        (overflow->index_keys && !mal_value_to_string(key)->array_index_impossible);
}

void mal_object_record_slot_dictionary_migration(MalObject *object) {
    if (mal_object_fields(object) != nullptr && !object->slots_owned
        && object->header.storage == MAL_HEAP_STORAGE_DYNAMIC) {
        mal_object_slot_dictionary_migrations++;
    }
}

void mal_object_release_slots(MalObject *object) {
    // One that shows fewer slots than its cell has is the first object of a literal or a constructor.
    assert(!mal_object_storage_is_borrowed(object) && object->storage_kind != MAL_OBJECT_COMPACT);
    bool layout = mal_object_layout_begin(object);
    if (object->slots_owned) {
        mal_heap_free_storage_raw(mal_gc_current_heap(), &object->header, mal_object_fields(object));
    }
    if (object->storage_kind == MAL_OBJECT_EMBEDDED ||
        object->storage_kind == MAL_OBJECT_EXTERNAL) {
        mal_object_record_fields(object, nullptr);
    }
    object->slots_owned = false;
    object->slot_capacity = 0;
    mal_heap_layout_end(&object->header, layout);
}
