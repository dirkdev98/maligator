#include "object_ops.h"

#include <assert.h>
#include <stdlib.h>
#include <string.h>

#include "arguments_object.h"
#include "array_object.h"
#include "ascii.h"
#include "gc.h"
#include "heap_symbol.h"
#include "layout.h"
#include "perf_stats.h"
#include "value_ops.h"
#include "vm.h"

/** Zero is the permanently exhausted state, matching the prototype-chain epoch. */
static void mal_semantic_epoch_bump(u64 *epoch) {
    if (*epoch == 0) return;
    *epoch = *epoch == UINT64_MAX ? 0 : *epoch + 1;
}

void mal_invalidate_array_elements_protector(void) {
    mal_array_elements_protector = false;
    // Object mutation binds the owning mutator's heap before invalidating its epochs.
    MalSemanticEpochs *epochs = &mal_vm_from_heap(mal_gc_current_heap())->semantic_epochs;
    mal_semantic_epoch_bump(&epochs->array_elements);
}

void mal_invalidate_watched_attributes(void) {
    MalSemanticEpochs *epochs = &mal_vm_from_heap(mal_gc_current_heap())->semantic_epochs;
    mal_semantic_epoch_bump(&epochs->watched_objects);
}

void mal_invalidate_watched_protectors(void) {
    MalSemanticEpochs *epochs = &mal_vm_from_heap(mal_gc_current_heap())->semantic_epochs;
    mal_semantic_epoch_bump(&epochs->watched_objects);
    mal_semantic_epoch_bump(&epochs->watched_methods);
    mal_semantic_epoch_bump(&epochs->iterator_lookups);
    mal_semantic_epoch_bump(&epochs->array_iteration);
    mal_semantic_epoch_bump(&epochs->string_iteration);
    mal_semantic_epoch_bump(&epochs->collection_iteration);
    mal_semantic_epoch_bump(&epochs->generator_protocol);
    mal_semantic_epoch_bump(&epochs->primordial_bindings);
}

void mal_invalidate_primordial_binding(void) {
    MalSemanticEpochs *epochs = &mal_vm_from_heap(mal_gc_current_heap())->semantic_epochs;
    mal_semantic_epoch_bump(&epochs->primordial_bindings);
}

enum {
    MAL_WATCHED_ARRAY_ITERATION = 1 << 0,
    MAL_WATCHED_STRING_ITERATION = 1 << 1,
    MAL_WATCHED_COLLECTION_ITERATION = 1 << 2,
    MAL_WATCHED_GENERATOR_PROTOCOL = 1 << 3,
    MAL_WATCHED_ALL_PROTOCOLS = (1 << 4) - 1,
    /** The key is one iterator_lookups covers, wherever it is defined. */
    MAL_WATCHED_ITERATOR_LOOKUP = 1 << 4,
};

/**
 * The protectors `key` on `object` can affect in one realm. Only the objects
 * named here lie on a protected lookup path: the chains from an Array, String,
 * Map or Set end at %Object.prototype%, those from their iterators and a
 * generator's prototype pass %IteratorPrototype% first, and reparenting a watched
 * object breaks every protector instead. A protocol method is an own property of
 * the first object on its path, so its key on a later object is shadowed; `return`
 * and `throw` resolve as absent and count on every object they pass. The two
 * shared tails count every protocol key for all protectors.
 */
static u8 mal_watched_key_protectors(
    const MalValue *intrinsics, const MalObject *object, MalKey key
) {
    bool iterator_symbol = key.kind == MAL_KEY_SYMBOL &&
        key.value == intrinsics[MAL_INTRINSIC_SYMBOL_ITERATOR];
    bool next = false;
    bool closing = false;
    if (key.kind == MAL_KEY_STRING) {
        const MalString *name = mal_value_to_string(key.value);
        next = mal_string_equals_ascii(name, "next");
        closing = !next &&
            (mal_string_equals_ascii(name, "return") || mal_string_equals_ascii(name, "throw"));
    }
    if (!iterator_symbol && !next && !closing) return 0;

    MalValue value = mal_value_from_object((MalObject *) object);
    if (value == intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE] ||
        value == intrinsics[MAL_INTRINSIC_ITERATOR_PROTOTYPE]) {
        return MAL_WATCHED_ITERATOR_LOOKUP | MAL_WATCHED_ALL_PROTOCOLS;
    }
    if (value == intrinsics[MAL_INTRINSIC_GENERATOR_PROTOTYPE]) {
        return MAL_WATCHED_ITERATOR_LOOKUP | MAL_WATCHED_GENERATOR_PROTOCOL;
    }
    if (iterator_symbol) {
        if (value == intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]) {
            return MAL_WATCHED_ITERATOR_LOOKUP | MAL_WATCHED_ARRAY_ITERATION;
        }
        if (value == intrinsics[MAL_INTRINSIC_STRING_PROTOTYPE]) {
            return MAL_WATCHED_ITERATOR_LOOKUP | MAL_WATCHED_STRING_ITERATION;
        }
        if (value == intrinsics[MAL_INTRINSIC_MAP_PROTOTYPE] ||
            value == intrinsics[MAL_INTRINSIC_SET_PROTOTYPE]) {
            return MAL_WATCHED_ITERATOR_LOOKUP | MAL_WATCHED_COLLECTION_ITERATION;
        }
        return MAL_WATCHED_ITERATOR_LOOKUP;
    }
    if (value == intrinsics[MAL_INTRINSIC_ARRAY_ITERATOR_PROTOTYPE]) {
        return MAL_WATCHED_ITERATOR_LOOKUP | MAL_WATCHED_ARRAY_ITERATION;
    }
    if (value == intrinsics[MAL_INTRINSIC_STRING_ITERATOR_PROTOTYPE]) {
        return MAL_WATCHED_ITERATOR_LOOKUP | MAL_WATCHED_STRING_ITERATION;
    }
    if (value == intrinsics[MAL_INTRINSIC_MAP_ITERATOR_PROTOTYPE] ||
        value == intrinsics[MAL_INTRINSIC_SET_ITERATOR_PROTOTYPE]) {
        return MAL_WATCHED_ITERATOR_LOOKUP | MAL_WATCHED_COLLECTION_ITERATION;
    }
    return MAL_WATCHED_ITERATOR_LOOKUP;
}

/**
 * Whether defining, storing or deleting `key` on `object` can change what a lookup
 * through watched built-in objects resolves, which the builtin-identity protector
 * covers. The mutation has not happened yet, so an own `key` is replaced or
 * deleted, and a `key` the prototype chain resolves is shadowed. A new name changes
 * only lookups that found nothing, which no identity relies on, except for the
 * protocol hooks that algorithms look up on built-in receivers expecting absence:
 * the well-known symbols (@@isConcatSpreadable, @@toPrimitive, @@split on a
 * primitive separator, ...), `then` on a resolution value, `toJSON` in JSON and
 * `return` and `throw` on an iterator.
 */
static bool mal_watched_key_changes_identity(const MalObject *object, MalKey key) {
    if (key.kind == MAL_KEY_SYMBOL) {
        const MalSymbol *symbol = mal_value_to_symbol(key.value);
        if (symbol->is_private) return false;
        if (symbol->well_known) return true;
    } else if (key.kind == MAL_KEY_STRING) {
        const MalString *name = mal_value_to_string(key.value);
        if (mal_string_equals_ascii(name, "then") || mal_string_equals_ascii(name, "toJSON") ||
            mal_string_equals_ascii(name, "return") || mal_string_equals_ascii(name, "throw")) {
            return true;
        }
    }
    if (mal_object_get_own(object, key).present) return true;
    const MalObject *prototype = mal_object_prototype(object);
    return prototype != nullptr && mal_object_resolve_property(prototype, key).found;
}

bool mal_object_refuses_addition(const MalObject *object, MalKey key) {
    if (!object->primordial_locked) return false;
    if (object->primordial_closed) return true;
    if (!mal_watched_key_changes_identity(object, key)) return false;
    // Nothing relies on what the program itself added further up, such as to Error
    // when the object is TypeError, so shadowing that is an ordinary addition.
    const MalObject *prototype = mal_object_prototype(object);
    if (prototype == nullptr) return true;
    MalPropertyResolution inherited = mal_object_resolve_property(prototype, key);
    return !inherited.found || mal_property_flags_locked_primordial(inherited.desc.flags);
}

void mal_invalidate_watched_key(const MalObject *object, MalKey key) {
    MalVm *vm = mal_vm_from_heap(mal_gc_current_heap());
    MalSemanticEpochs *epochs = &vm->semantic_epochs;
    mal_semantic_epoch_bump(&epochs->watched_objects);
    if (mal_watched_key_changes_identity(object, key)) {
        mal_semantic_epoch_bump(&epochs->watched_methods);
        mal_semantic_epoch_bump(&epochs->primordial_bindings);
    }
    // Each realm's intrinsics are watched while another realm is current.
    u8 protectors = 0;
#if MAL_REALMS
    for (const MalRealm *realm = vm->realms; realm != nullptr; realm = realm->next) {
        protectors |= mal_watched_key_protectors(realm->intrinsics, object, key);
    }
#else
    protectors = mal_watched_key_protectors(vm->intrinsics, object, key);
#endif
    if (protectors & MAL_WATCHED_ITERATOR_LOOKUP) {
        mal_semantic_epoch_bump(&epochs->iterator_lookups);
    }
    if (protectors & MAL_WATCHED_ARRAY_ITERATION) {
        mal_semantic_epoch_bump(&epochs->array_iteration);
    }
    if (protectors & MAL_WATCHED_STRING_ITERATION) {
        mal_semantic_epoch_bump(&epochs->string_iteration);
    }
    if (protectors & MAL_WATCHED_COLLECTION_ITERATION) {
        mal_semantic_epoch_bump(&epochs->collection_iteration);
    }
    if (protectors & MAL_WATCHED_GENERATOR_PROTOCOL) {
        mal_semantic_epoch_bump(&epochs->generator_protocol);
    }
}

/* A descriptor can introduce young edges through value, getter, or setter. */
static inline void mal_gc_card_desc(MalHeapHeader *owner, const MalPropertyDesc *desc) {
    mal_gc_card(owner, desc->value);
    mal_gc_card(owner, desc->getter);
    mal_gc_card(owner, desc->setter);
}

static bool mal_object_desc_is_accessor(MalPropertyDesc desc) {
    return (desc.flags & MAL_PROPERTY_ACCESSOR) != 0;
}

static bool mal_object_desc_is_configurable(MalPropertyDesc desc) {
    return (desc.flags & MAL_PROPERTY_CONFIGURABLE) != 0;
}

static bool mal_object_desc_is_enumerable(MalPropertyDesc desc) {
    return (desc.flags & MAL_PROPERTY_ENUMERABLE) != 0;
}

static bool mal_object_desc_is_writable(MalPropertyDesc desc) {
    return (desc.flags & MAL_PROPERTY_WRITABLE) != 0;
}

static bool mal_object_define_is_compatible(MalPropertyDesc current, MalPropertyDesc next) {
    if (mal_object_desc_is_configurable(current)) {
        return true;
    }

    if (mal_object_desc_is_configurable(next)) {
        return false;
    }

    if (mal_object_desc_is_enumerable(current) != mal_object_desc_is_enumerable(next)) {
        return false;
    }

    if (mal_object_desc_is_accessor(current) != mal_object_desc_is_accessor(next)) {
        return false;
    }

    if (mal_object_desc_is_accessor(current)) {
        return current.getter == next.getter && current.setter == next.setter;
    }

    if (!mal_object_desc_is_writable(current)) {
        if (mal_object_desc_is_writable(next)) {
            return false;
        }

        // SameValue, not bitwise: equal-but-distinct strings/BigInts (which are
        // not interned) must compare equal so a no-op redefinition is allowed.
        if (!mal_ops_same_value(current.value, next.value)) {
            return false;
        }
    }

    return true;
}

/** Default data-property attribute set (writable + enumerable + configurable). */
static const MalPropertyFlags MAL_DEFAULT_DATA_FLAGS =
    MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;

/* MAL_SHAPE_MAX_INLINE_SLOTS is defined in shape.h (shared with the static
 * object-literal shape builder). */

static MalPropertyDesc mal_object_data_desc(MalValue value, MalPropertyFlags flags) {
    return (MalPropertyDesc){
        .flags = flags,
        .value = value,
        .getter = mal_value_new_undefined(),
        .setter = mal_value_new_undefined(),
    };
}

/** Whether a descriptor is a plain default data property (shape-eligible). */
static bool mal_object_desc_is_default_data(const MalPropertyDesc *desc) {
    return (desc->flags & MAL_PROPERTY_ACCESSOR) == 0
        && (desc->flags & MAL_DEFAULT_DATA_FLAGS) == MAL_DEFAULT_DATA_FLAGS;
}

/** Lazily create and return the object's dictionary/overflow table. */
static MalTable *mal_object_ensure_overflow(MalObject *object) {
    if (mal_object_overflow(object) == nullptr) {
        mal_object_set_overflow_pointer(
            object, mal_table_new());
    }
    return mal_object_overflow(object);
}

/** Shaped objects keep private elements in their shape; dictionaries keep them in the table. */
static bool mal_object_shapes_private(const MalObject *object) {
    return !mal_object_has_public_overflow(object) &&
        mal_object_shape(object) != mal_shape_dictionary_empty();
}

/**
 * A new string-keyed property can join the shape: no table string precedes it.
 * A dictionary-mode object always has a public table, so only a symbol-only one
 * needs the sentinel comparison. A locked built-in keeps additions in its table,
 * so no shaped store path writes to one.
 */
static bool mal_object_shapes_strings(const MalObject *object) {
    return !object->primordial_locked && (!mal_object_has_public_overflow(object) ||
        (mal_object_strings_shaped(object) && mal_object_shape(object) != mal_shape_dictionary_empty()));
}

/** Whether a symbol `key` may be in a shape: a private name or a retained public symbol. */
static bool mal_object_symbol_may_be_shaped(MalKey key) {
    const MalSymbol *symbol = mal_value_to_symbol(key.value);
    return symbol->is_private || symbol->shape_resident;
}

/**
 * A new public symbol-keyed property can join the shape. Own-keys order lists
 * symbols after every string, so only an older table symbol must stay ahead of it.
 * Watched and locked built-ins keep their symbols in tables, where protector
 * fast paths look for them. Admission comes last, since it can spend the heap's
 * symbol budget.
 */
static bool mal_object_shapes_symbol(
    MalObject *object, MalKey key, const MalPropertyDesc *desc, bool script
) {
    MalSymbol *symbol = mal_value_to_symbol(key.value);
    const MalTable *overflow = mal_object_overflow(object);
    // Intrinsic symbol lookups on callables consult their tables directly.
    bool ordinary_names = object->header.type == MAL_HEAP_OBJECT ||
        (script && object->header.type == MAL_HEAP_FUNCTION_OBJECT && !symbol->well_known);
    return ordinary_names && !object->is_arguments &&
        !object->watched_method_proto && !object->primordial_locked && object->extensible &&
        (script || mal_object_desc_is_default_data(desc)) &&
        mal_object_shape(object) != mal_shape_dictionary_empty() &&
        (overflow == nullptr || object->overflow_private_only || !overflow->public_symbol_keys) &&
        mal_object_can_add_shaped_property(object) &&
        mal_shape_admit_symbol(mal_gc_current_heap(), symbol);
}

static void mal_object_dictionarize(MalObject *object);

MalValue *mal_object_private_value_slot(MalObject *object, MalSymbol *symbol) {
    MalValue key = mal_value_from_symbol(symbol);
    i32 index = mal_shape_find(
        mal_object_shape(object), (MalKey) {.kind = MAL_KEY_SYMBOL, .value = key}, MAL_SHAPE_FIND_GET_OWN);
    if (index >= 0) {
        const MalShape *shape = mal_object_shape(object);
        const u32 slot = shape->props[index].slot;
        mal_symbol_set_private_hint(symbol, mal_shape_word(shape), slot + 1);
        return &((MalValue *) mal_object_fields_nonempty(object))[slot];
    }
    return mal_table_private_value_slot(mal_object_overflow(object), symbol);
}

bool mal_object_get_private(MalObject *object, MalSymbol *symbol, MalValue *value) {
    const MalValue *slot = mal_object_private_value_slot(object, symbol);
    if (slot == nullptr) return false;
    *value = *slot;
    return true;
}

bool mal_object_add_private(MalObject *object, MalKey key, MalValue value) {
    assert(key.kind == MAL_KEY_SYMBOL &&
           mal_symbol_is_private(mal_value_to_symbol(key.value)));
    if (mal_object_shape(object)->inline_count != 0 && mal_object_has_public_overflow(object)
        && mal_table_size(mal_object_overflow(object)) >= MAL_SHAPE_ORDINARY_SLOTS) {
        mal_object_dictionarize(object);
    }
    // Only this function adds private names to shapes, after proving them absent, so
    // an existing transition proves the name is not already in the source shape.
    MalShape *child =
        mal_shape_find_add_transition(mal_object_shape(object), key, (u8) MAL_PROPERTY_WRITABLE);
    if (child == nullptr && mal_shape_find(mal_object_shape(object), key, MAL_SHAPE_FIND_DEFINE_OWN) >= 0) {
        return false;
    }
    // PrivateFieldAdd ignores [[Extensible]], so frozen receivers still gain slots.
    if (!mal_value_to_symbol(key.value)->private_table_resident &&
        mal_object_shapes_private(object) && mal_object_can_add_shaped_property(object) &&
        (mal_object_overflow(object) == nullptr ||
         !mal_table_lookup(mal_object_overflow(object), key).present)) {
        if (child == nullptr) {
            child = mal_shape_add_property(mal_object_shape(object), key, (u8) MAL_PROPERTY_WRITABLE);
        }
        mal_object_append_shaped_field(object, child, value);
        mal_symbol_set_private_hint(mal_value_to_symbol(key.value), mal_shape_word(child), mal_shape_last_slot(child) + 1);
        return true;
    }
    bool private_only = !mal_object_has_public_overflow(object);
    MalTable *table = mal_object_ensure_overflow(object);
    MalPropertyDesc desc = mal_object_data_desc(value, MAL_PROPERTY_WRITABLE);
    MalPropertyEnsure ensured = mal_property_ensure(table, key, &desc);
    object->overflow_private_only = private_only;
    if (!ensured.inserted) return false;
    mal_gc_card_desc(&object->header, &desc);
    mal_gc_card(&object->header, key.value);
    return true;
}

/**
 * Gives `table` the rows of `rows`, which this frees. The object keeps the address of its
 * table for as long as it lives, and no handle to a row outlives the change.
 */
static void mal_object_replace_rows(MalTable *table, MalTable *rows) {
    // RAW allocation cannot collect. Publish the complete rows at the same
    // table address and invalidate handles before releasing their old storage.
    u64 epoch = table->handle_epoch + 1;
    MalTable previous = *table;
    *table = *rows;
    *rows = previous;
    table->handle_epoch = epoch == 0 ? 1 : epoch;
    // These are about the object and not about its rows.
    table->named_reads = previous.named_reads;
    table->name_moves = previous.name_moves;
    mal_table_free(rows);
}

/** Move shaped fields before the overflow tail, preserving property order. */
static void mal_object_dictionarize(MalObject *object) {
    if (mal_object_shape(object)->inline_count == 0) {
        object->overflow_private_only = false;
        return;
    }
    mal_object_note_prototype_mutation(object);
    MalShape *shape = mal_object_shape(object);
    mal_object_leave_slots(object);
    MalTable *table = mal_object_ensure_overflow(object);
    MalTable *destination = mal_object_has_public_overflow(object)
        && mal_table_size(table) != 0 ? mal_table_new() : table;
    if (destination != table) {
        if (!mal_table_reserve(destination, shape->inline_count + mal_table_size(table))) abort();
    }
    for (u32 i = 0; i < shape->inline_count; ++i) {
        const MalShapeProp *prop = &shape->props[i];
        MalPropertyDesc desc = mal_object_shaped_descriptor(object, prop);
        mal_property_define(destination, mal_key_from_value(prop->key), &desc);
        if (desc.flags & MAL_PROPERTY_ACCESSOR) {
            // Moving out of the managed pair replaces one edge with both endpoints.
            mal_gc_write_barrier(mal_object_field_load_shaped(object, prop->slot));
            mal_gc_card_desc(&object->header, &desc);
        }
    }
    if (destination != table) {
        MalTableIter iter;
        mal_table_iter_init(&iter, table, MAL_TABLE_ITER_STORAGE);
        MalKey key;
        void *entry;
        while (mal_table_iter_next(&iter, &key, &entry)) {
            MalPropertyDesc desc = mal_property_entry_desc(table, entry);
            mal_property_define(destination, key, &desc);
        }
        mal_object_replace_rows(table, destination);
    }
    mal_object_set_shape(object, mal_shape_dictionary_empty());
    object->overflow_private_only = false;
    // The values now live in the table. Separately-owned buffers are freed;
    // coallocated storage remains part of the managed object cell.
    mal_object_record_slot_dictionary_migration(object);
    mal_object_release_slots(object);
}

/** Moves the names of an object from its table to a shape. False when some can't be in one. */
static bool mal_object_shape_names(MalObject *object, MalTable *table) {
    // Protectors and native code look in the tables of these.
    if ((object->header.type != MAL_HEAP_OBJECT && object->header.type != MAL_HEAP_FUNCTION_OBJECT) ||
        object->is_arguments || object->watched_method_proto || object->primordial_locked) return false;
    MalHeap *heap = mal_gc_current_heap();
    MalShape *shape = mal_shape_root(heap);
    MalValue values[MAL_SHAPE_MAX_INLINE_SLOTS];
    MalTable *others = mal_table_new();
    bool private_only = true;
    MalTableIter iter;
    mal_table_iter_init(&iter, table, MAL_TABLE_ITER_STORAGE);
    MalKey key;
    void *entry;
    while (mal_table_iter_next(&iter, &key, &entry)) {
        MalPropertyDesc desc = mal_property_entry_desc(table, entry);
        if (key.kind != MAL_KEY_STRING) {
            private_only = private_only && key.kind == MAL_KEY_SYMBOL &&
                mal_symbol_is_private(mal_value_to_symbol(key.value));
            mal_property_define(others, key, &desc);
            continue;
        }
        const u32 slot = shape->inline_count;
        const bool plain = (desc.flags & ~(MalPropertyFlags) MAL_DEFAULT_DATA_FLAGS) == 0;
        if (plain && slot < MAL_SHAPE_MAX_INLINE_SLOTS) {
            values[slot] = desc.value;
            shape = mal_shape_replay_property(heap, shape, key, (u8) desc.flags);
        } else {
            shape = nullptr;
        }
        if (shape == nullptr) {
            mal_table_free(others);
            return false;
        }
    }
    const u32 count = shape->inline_count;
    mal_object_note_prototype_mutation(object);
    if (count > 0) mal_object_grow_slots(object, 0, count);
    bool concurrent = mal_heap_concurrent_objects_possible();
    bool layout = concurrent && mal_heap_layout_begin(heap, &object->header);
    MalValue *fields = (MalValue *) mal_object_fields(object);
    for (u32 i = 0; i < count; i++) {
        mal_gc_write_barrier(values[i]);
        fields[i] = values[i];
    }
    mal_object_set_shape(object, shape);
    mal_object_replace_rows(table, others);
    object->overflow_private_only = private_only;
    mal_heap_layout_end(&object->header, layout);
    mal_gc_remember_if_old(&object->header);
    return true;
}

/** Sites that look up a name in a table before its names move to a shape, and one more per this many rows. */
#define MAL_OBJECT_NAMED_READS 4
#define MAL_OBJECT_ROWS_PER_NAMED_READ 16
/** More names or another attribute can bring them back to the table, so this bounds the work. */
#define MAL_OBJECT_NAME_MOVES 3

void mal_object_note_named_read(MalObject *object) {
    MalTable *table = mal_object_overflow(object);
    if (!table->string_keys || table->named_reads == MAL_TABLE_KEEPS_NAMES) return;
    const u32 reads = ++table->named_reads;
    if (reads < MAL_OBJECT_NAMED_READS ||
        reads * MAL_OBJECT_ROWS_PER_NAMED_READ < mal_table_size(table)) return;
    table->named_reads = 0;
    if (table->name_moves < MAL_OBJECT_NAME_MOVES && mal_object_shape_names(object, table)) {
        table->name_moves++;
    } else {
        table->named_reads = MAL_TABLE_KEEPS_NAMES;
    }
}

void mal_object_materialize_native_prototype(MalObject *object, MalKey key, MalValue prototype) {
    if (mal_object_shape(object)->inline_count == 0) mal_object_note_prototype_mutation(object);
    mal_object_dictionarize(object);
    MalPropertyDesc desc = mal_object_data_desc(prototype, MAL_PROPERTY_WRITABLE);
    mal_property_define(mal_object_overflow(object), key, &desc);
    mal_gc_card(&object->header, prototype);
}

/**
 * Move a full shape's private elements into a private-only table and rebuild the
 * shape from its public properties, so a class with many private fields keeps its
 * public ones shaped. Returns false when the shape holds no private element.
 */
static bool mal_object_evict_shaped_private(MalObject *object) {
    const MalShape *shape = mal_object_shape(object);
    u32 count = shape->inline_count;
    bool shaped_private = false;
    for (u32 i = 0; i < count && !shaped_private; i++) {
        shaped_private = mal_value_is_symbol(shape->props[i].key) &&
            mal_value_to_symbol(shape->props[i].key)->is_private;
    }
    if (!shaped_private || shape->tree_root == nullptr) return false;
    mal_object_note_prototype_mutation(object);
    // The table may already hold public symbols that a shaped string followed.
    bool private_only = !mal_object_has_public_overflow(object);
    MalTable *table = mal_object_ensure_overflow(object);
    MalShape *public_shape = shape->tree_root;
    MalValue values[MAL_SHAPE_MAX_INLINE_SLOTS];
    for (u32 slot = 0; slot < public_shape->slot_end; slot++) values[slot] = MAL_VALUE_VACANT;
    for (u32 i = 0; i < count; i++) {
        const MalShapeProp *prop = &shape->props[i];
        MalValue value = mal_object_field_load(object, prop->slot);
        if (!mal_value_is_symbol(prop->key) || !mal_value_to_symbol(prop->key)->is_private) {
            public_shape = mal_shape_add_property(
                public_shape, mal_key_from_value(prop->key), prop->attrs);
            values[mal_shape_last_slot(public_shape)] = value;
            continue;
        }
        MalPropertyDesc desc = mal_object_data_desc(value, (MalPropertyFlags) prop->attrs);
        mal_property_ensure(table, mal_key_from_value(prop->key), &desc);
        mal_gc_card_desc(&object->header, &desc);
        mal_gc_card(&object->header, prop->key);
        mal_value_to_symbol(prop->key)->private_table_resident = true;
    }
    // Every old slot is overwritten or dropped, so shade each for the snapshot barrier.
    MalValue *fields = mal_object_fields_nonempty(object);
    const u32 kept = public_shape->slot_end;
    const u32 end = shape->slot_end;
    for (u32 i = 0; i < end; i++) mal_gc_write_barrier(fields[i]);
    bool concurrent = mal_heap_concurrent_objects_possible();
    MalHeap *heap = concurrent ? mal_gc_current_heap() : nullptr;
    bool layout = concurrent && mal_heap_layout_begin(heap, &object->header);
    for (u32 i = 0; i < kept; i++) fields[i] = values[i];
    // Concurrent helpers may read the dropped tail as spare slots in a later cycle.
    if (concurrent && heap->concurrent_objects) {
        for (u32 i = kept; i < end; i++) fields[i] = mal_value_new_undefined();
    }
    mal_object_set_shape(object, public_shape);
    object->overflow_private_only = private_only;
    mal_heap_layout_end(&object->header, layout);
    return true;
}

static void mal_arguments_materialize_elements(MalArgumentsObject *arguments) {
    u32 count = arguments->dense_count;
    if (count == 0) return;
    bool layout = mal_heap_concurrent_objects_possible() &&
        mal_heap_layout_begin(mal_gc_current_heap(), &arguments->object.header);
    MalTable *table = mal_object_ensure_overflow(&arguments->object);
    arguments->object.overflow_private_only = false;
    (void) mal_table_reserve(table, mal_table_size(table) + count);
    for (u32 i = 0; i < count; i++) {
        mal_table_append_new_data(table, mal_key_index(i), arguments->elements[i], MAL_DEFAULT_DATA_FLAGS);
    }
    arguments->dense_count = 0;
    mal_heap_layout_end(&arguments->object.header, layout);
}

MalTable *mal_object_properties(MalObject *object) {
    // The table view must reflect every property, so a shaped object is dropped
    // to dictionary mode first. Callers (seal/freeze, array length, Reflect-style
    // direct set) already imply or tolerate dictionarization.
    mal_object_dictionarize(object);
    MalTable *table = mal_object_ensure_overflow(object);
    if (mal_object_is_arguments(object))
        mal_arguments_materialize_elements((MalArgumentsObject *) object);
    // Callers insert rows directly, and process.env relies on its table owning every
    // string key so that no shape store bypasses coercion.
    table->string_keys = true;
    return table;
}

bool mal_object_is_extensible(const MalObject *object) {
    return object->extensible;
}

void mal_object_set_extensible(MalObject *object, bool extensible) {
    object->extensible = extensible;
}

static MAL_RARELY_RUN void mal_object_set_general_integrity_level(MalObject *object, bool clear_writable) {
    bool changed_dense_elements = false;
    if (object->header.type == MAL_HEAP_ARRAY_OBJECT) {
        MalArrayObject *array = (MalArrayObject *) object;
        bool packed_dense = !array->dense_deopted &&
            (array->elements != nullptr || array->length == 0) &&
            array->dense_count == array->length && !array->dense_maybe_holey;
        if (packed_dense) {
            changed_dense_elements = array->dense_count != 0 &&
                (array->dense_elements_configurable ||
                 (clear_writable && array->dense_elements_writable));
            array->dense_elements_configurable = false;
            if (clear_writable) array->dense_elements_writable = false;
        } else {
            mal_object_array_deoptimize(array);
        }
        if (clear_writable) {
            array->length_writable = false;
            array->length_shown_writable = false;
        }
    }
    bool has_shape_properties = mal_object_shape(object)->inline_count != 0;
    bool has_overflow_properties =
        mal_object_has_public_overflow(object) && mal_table_size(mal_object_overflow(object)) != 0;
    bool noted_prototype_mutation = false;
    if (changed_dense_elements) {
        if (object->watched_method_proto) {
            mal_invalidate_watched_attributes();
        }
        noted_prototype_mutation = mal_object_note_prototype_mutation(object);
    }
    if (!has_shape_properties && !has_overflow_properties) return;

    if (object->watched_method_proto && !changed_dense_elements) {
        mal_invalidate_watched_attributes();
    }
    if (!noted_prototype_mutation) mal_object_note_prototype_mutation(object);
    mal_object_leave_slots(object);
    // Seal/freeze changes the attributes of shaped data uniformly, so move to the
    // canonical integrity variant without moving any values.
    if (has_shape_properties) mal_object_set_shape(object, mal_shape_set_integrity(mal_object_shape(object), clear_writable));
    if (!has_overflow_properties) return;

    MalTableIter iter;
    mal_table_iter_init(&iter, mal_object_overflow(object), MAL_TABLE_ITER_STORAGE);
    MalKey key;
    void *entry;
    while (mal_table_iter_next(&iter, &key, &entry)) {
        if (key.kind == MAL_KEY_SYMBOL &&
            mal_symbol_is_private(mal_value_to_symbol(key.value))) {
            continue;
        }
        MalPropertyDesc desc = mal_property_entry_desc(mal_object_overflow(object), entry);
        desc.flags = mal_property_flags_restrict(desc.flags, clear_writable);
        mal_property_write_entry(mal_object_overflow(object), entry, &desc);
    }
}

void mal_object_set_integrity_level(MalObject *object, bool clear_writable) {
    object->extensible = false;
    // Programs freeze the records that they make, which have all there is to change in their shape.
    if (object->header.type != MAL_HEAP_OBJECT || mal_object_is_observed(object) ||
        mal_object_has_public_overflow(object)) {
        mal_object_set_general_integrity_level(object, clear_writable);
        return;
    }
    MalShape *shape = mal_object_shape(object);
    if (shape->inline_count == 0) return;
    mal_object_leave_slots(object);
    mal_object_set_shape(object, mal_shape_set_integrity(shape, clear_writable));
}

void mal_object_lock_originals(MalObject *object) {
    if (object->header.type == MAL_HEAP_ARRAY_OBJECT) {
        MalArrayObject *array = (MalArrayObject *) object;
        // Dense elements share one attribute set, which has no room for the marks.
        if (array->dense_count != 0) mal_object_array_deoptimize(array);
        array->length_shown_writable = array->length_writable;
        array->length_writable = false;
    }
    mal_object_leave_slots(object);
    mal_object_set_shape(object, mal_shape_lock(mal_object_shape(object)));
    if (!mal_object_has_public_overflow(object)) return;
    MalTable *table = mal_object_overflow(object);
    MalTableIter iter;
    mal_table_iter_init(&iter, table, MAL_TABLE_ITER_STORAGE);
    MalKey key;
    void *entry;
    while (mal_table_iter_next(&iter, &key, &entry)) {
        if (key.kind == MAL_KEY_SYMBOL &&
            mal_symbol_is_private(mal_value_to_symbol(key.value))) {
            continue;
        }
        MalPropertyFlags flags = (MalPropertyFlags) mal_table_entry_property_flags(table, entry);
        mal_table_entry_set_property_flags(table, entry, (u8) mal_property_flags_lock(flags));
    }
}

void mal_object_restrict_original(MalObject *object, MalKey key, MalPropertyFlags flags) {
    // An heir may no longer shadow a property that stops being writable.
    mal_object_note_prototype_mutation(object);
    if (object->watched_method_proto) mal_invalidate_watched_attributes();
    mal_object_dictionarize(object);
    MalTable *table = mal_object_overflow(object);
    mal_table_entry_set_property_flags(
        table, mal_table_lookup(table, key).entry, (u8) mal_property_flags_lock(flags));
}

MalObject *mal_object_get_prototype(const MalObject *object) {
    return mal_object_prototype(object);
}

bool mal_object_set_prototype(MalObject *object, MalObject *prototype) {
    if (mal_object_prototype(object) == prototype) {
        return true;
    }

    // SetImmutablePrototype: an immutable-prototype exotic object (e.g.
    // %Object.prototype%) only accepts its current prototype (handled above);
    // any other value fails.
    if (object->immutable_prototype) {
        return false;
    }

    if (!object->extensible) {
        return false;
    }

    for (MalObject *cursor = prototype; cursor != nullptr; cursor = mal_object_prototype(cursor)) {
        if (cursor == object) {
            return false;
        }
    }

    // Reparenting a watched prototype changes every default-proto array's inherited
    // chain, so the fast-elements protector no longer holds.
    if (object->fast_elements_proto) {
        mal_invalidate_array_elements_protector();
    }
    if (object->watched_method_proto) {
        mal_invalidate_watched_protectors();
    }

    // SATB: reparenting overwrites the traced prototype edge; shade the old
    // prototype (boxed, since prototype is a MalObject* not a MalValue) before it
    // is dropped. Early-returned above when unchanged, so this is a real overwrite.
    if (mal_object_prototype(object) != nullptr) {
        mal_gc_write_barrier(mal_value_from_heap(&mal_object_prototype(object)->header));
    }
    mal_object_set_prototype_pointer(object, prototype);
    mal_object_mark_as_prototype(prototype);
    // Old object reparented onto a young prototype: remember it (the prototype is a
    // MalObject*, not a MalValue, so card on its boxed form).
    if (prototype != nullptr) {
        mal_gc_card(&object->header, mal_value_from_heap(&prototype->header));
    }
    return true;
}

/**
 * Deoptimize an array from the dense element vector to legacy table storage: move
 * every present dense element into the property table under its index key, free the
 * vector, and mark the array table-mode forever. Called when an index needs an
 * attribute the dense vector cannot express (non-default-data, accessor) or is too
 * sparse to store densely. Safe on an already-table-mode array (no-op).
 */
void mal_object_array_deoptimize(MalArrayObject *array) {
    if (array->dense_deopted) {
        return;
    }
    MalValue *buffer = array->elements;
    MalValue *base = mal_array_object_elements_base(array);
    bool inline_buffer = mal_array_object_elements_inline(array);
    u32 count = array->dense_count;
    // Concurrent helpers must not see the elements before they all reach the table.
    bool layout = mal_heap_concurrent_objects_possible() &&
        mal_heap_layout_begin(mal_gc_current_heap(), &array->object.header);
    // Switch to table mode FIRST so the mal_object_define_own calls below take the
    // ordinary table path instead of recursing into the dense path.
    array->elements = nullptr;
    array->capacity = 0;
    array->dense_count = 0;
    array->dense_has_head = false;
    array->dense_deopted = true;
    array->dense_maybe_holey = false;
    MalPropertyFlags element_flags =
        mal_array_object_dense_element_flags(array);
    array->dense_elements_writable = true;
    array->dense_elements_configurable = true;
    if (buffer == nullptr) {
        mal_heap_layout_end(&array->object.header, layout);
        return; // lazy-empty array: nothing to migrate
    }
    // The detached buffer is otherwise unreachable; a table insert below can trigger
    // GC, so root the not-yet-migrated values across the migration.
    MalRootSpan span;
    mal_gc_root(&span, buffer, (i32) count);
    // This is a representation change of properties that already exist, not an
    // observable extension. Permit the table inserts even after
    // [[PreventExtensions]] has run (for example, while freezing an array).
    bool extensible = array->object.extensible;
    array->object.extensible = true;
    for (u32 i = 0; i < count; i++) {
        if (mal_value_is_array_hole(buffer[i])) {
            continue;
        }
        MalPropertyDesc desc = mal_object_data_desc(buffer[i], element_flags);
        MalKey key = mal_key_index(i);
        mal_object_define_own(&array->object, key, &desc);
    }
    array->object.extensible = extensible;
    mal_gc_unroot(&span);
    if (!inline_buffer) mal_heap_free_storage_raw(mal_gc_current_heap(), &array->object.header, base);
    mal_heap_layout_end(&array->object.header, layout);
}

MalPropertyLookup mal_object_get_own(const MalObject *object, MalKey key) {
    if (key.kind == MAL_KEY_INDEX && mal_object_is_arguments(object)) {
        const MalArgumentsObject *arguments = (const MalArgumentsObject *) object;
        u32 index = mal_key_index_value(key);
        MalPropertyLookup own = {0};
        if (index < arguments->dense_count) {
            own.present = true;
            own.desc = mal_object_data_desc(arguments->elements[index], MAL_DEFAULT_DATA_FLAGS);
        } else if (mal_object_overflow(object) != nullptr) {
            own = mal_property_lookup(mal_object_overflow(object), key);
        }
        i32 slot = mal_arguments_object_mapped_slot(arguments, key);
        if (own.present && slot >= 0) own.desc.value = mal_arguments_object_read_parameter(arguments, slot);
        return own;
    }
    // Dense array element: an in-range, non-hole index reads straight from the
    // vector (a synthesized default-data descriptor). In dense mode no index keys
    // live in the table, so a dense miss is absent — do not consult the overflow.
    if (key.kind == MAL_KEY_INDEX && object->header.type == MAL_HEAP_ARRAY_OBJECT) {
        const MalArrayObject *array = (const MalArrayObject *) object;
        if (mal_array_object_is_dense(array)) {
            u32 index = mal_key_index_value(key);
            MalValue value;
            if (mal_array_object_dense_get(array, index, &value)) {
                return (MalPropertyLookup){
                    .present = true,
                    .entry = nullptr,
                    .desc = mal_object_data_desc(
                        value, mal_array_object_dense_element_flags(array)),
                };
            }
            return (MalPropertyLookup){.present = false, .entry = nullptr};
        }
        // Table-mode array (deopted or lazy-empty): fall through to the table lookup.
    }
    bool private_key = key.kind == MAL_KEY_SYMBOL &&
        mal_symbol_is_private(mal_value_to_symbol(key.value));
    // Shaped string and symbol properties have no table entry.
    if (key.kind == MAL_KEY_STRING ||
        (key.kind == MAL_KEY_SYMBOL && mal_object_symbol_may_be_shaped(key))) {
        i32 idx = mal_shape_find(mal_object_shape(object), key, MAL_SHAPE_FIND_GET_OWN);
        if (idx >= 0) {
            const MalShapeProp *prop = &mal_object_shape(object)->props[idx];
            return (MalPropertyLookup){
                .present = true,
                .entry = nullptr, // shaped props have no table entry
                .desc = mal_object_shaped_descriptor(object, prop),
            };
        }
    }
    // Index keys, other symbols and dictionary-mode objects live in the overflow table.
    if (mal_object_overflow(object) != nullptr &&
        (!object->overflow_private_only || private_key)) {
        return mal_property_lookup(mal_object_overflow(object), key);
    }
    return (MalPropertyLookup){.present = false, .entry = nullptr};
}

MalPropertyResolution mal_object_resolve_property_with_entry(
    const MalObject *object, MalKey key, void **entry_out
) {
    if (entry_out != nullptr) {
        *entry_out = nullptr;
    }
    for (const MalObject *cursor = object; cursor != nullptr; cursor = mal_object_prototype(cursor)) {
        MalPropertyLookup lookup = mal_object_get_own(cursor, key);

        if (lookup.present) {
            if (entry_out != nullptr) {
                *entry_out = lookup.entry;
            }
            return (MalPropertyResolution) {
                .found = true,
                .own = cursor == object,
                .holder = (MalObject *) cursor,
                .desc = lookup.desc,
            };
        }
    }

    return (MalPropertyResolution) {.found = false, .own = false, .holder = nullptr};
}

MalPropertyResolution mal_object_resolve_property(const MalObject *object, MalKey key) {
    return mal_object_resolve_property_with_entry(object, key, nullptr);
}

// Requiring an ordinary data prefix preserves intrinsic installation in tables.
// Script functions already keep their attributed metadata in shapes.
static bool mal_object_shapes_attributed_data(
    const MalObject *object, const MalPropertyDesc *desc
) {
    return (object->header.type == MAL_HEAP_FUNCTION_OBJECT ||
        (object->header.type == MAL_HEAP_OBJECT && !object->is_arguments &&
            mal_object_shape(object)->inline_count != 0)) &&
        !mal_object_desc_is_accessor(*desc) &&
        (desc->flags & ~(MalPropertyFlags) MAL_DEFAULT_DATA_FLAGS) == 0;
}

static MalValue mal_object_descriptor_field(const MalPropertyDesc *desc) {
    if (!mal_object_desc_is_accessor(*desc)) return desc->value;
    if (mal_value_is_undefined(desc->setter)) return desc->getter;
    return mal_object_new_accessor_pair(mal_gc_current_heap(), desc->getter, desc->setter);
}

static bool mal_object_can_shape_script_descriptor(const MalObject *object) {
    return (object->header.type == MAL_HEAP_OBJECT || object->header.type == MAL_HEAP_FUNCTION_OBJECT) &&
        !object->is_arguments && !object->watched_method_proto && !object->primordial_locked;
}

/** Only the earliest table string may cross the boundary before later table strings. */
static bool mal_object_promote_table_string(MalObject *object, MalTable *table) {
    if (!table->string_keys || table->iterator_pins != 0 ||
        table->name_moves == MAL_OBJECT_NAME_MOVES ||
        mal_table_size(table) >= MAL_SHAPE_ORDINARY_SLOTS ||
        !mal_object_can_add_shaped_property(object) || mal_object_shape(object)->tree_root == nullptr) return false;

    MalTableIter iter;
    mal_table_iter_init(&iter, table, MAL_TABLE_ITER_STORAGE);
    MalKey key;
    void *entry;
    do {
        if (!mal_table_iter_next(&iter, &key, &entry)) return false;
    } while (key.kind != MAL_KEY_STRING);
    MalPropertyDesc desc = mal_property_entry_desc(table, entry);
    if (desc.flags & MAL_PROPERTY_INTERNAL_FLAGS) return false;
    MalShape *child = mal_shape_replay_property(
        mal_gc_current_heap(), mal_object_shape(object), key, (u8) desc.flags);
    if (child == nullptr) return false;

    MalValue field = mal_object_descriptor_field(&desc);
    // Deletion keeps the table address and existing handle indices. The tables'
    // conservative key-kind flags can be reset only after checking every survivor.
    mal_gc_write_barrier(desc.getter);
    mal_gc_write_barrier(desc.setter);
    mal_object_append_shaped_field(object, child, field);
    if (!mal_table_delete(table, key)) abort();
    bool private_only = true;
    bool strings = false;
    bool public_symbols = false;
    mal_table_iter_init(&iter, table, MAL_TABLE_ITER_STORAGE);
    while (mal_table_iter_next(&iter, &key, &entry)) {
        bool public_symbol = key.kind == MAL_KEY_SYMBOL && !mal_symbol_is_private(mal_value_to_symbol(key.value));
        private_only = private_only && key.kind == MAL_KEY_SYMBOL && !public_symbol;
        strings = strings || key.kind == MAL_KEY_STRING;
        public_symbols = public_symbols || public_symbol;
    }
    table->string_keys = strings;
    table->public_symbol_keys = public_symbols;
    table->name_moves++;
    object->overflow_private_only = private_only;
    return true;
}

// Specializing native definitions keeps script-only transitions out of startup.
static inline __attribute__((always_inline)) MalDefineOwnStatus mal_object_define_descriptor(
    MalObject *object, MalKey key, const MalPropertyDesc *desc, bool script
) {
    if (object->primordial_locked &&
        !(key.kind == MAL_KEY_SYMBOL && mal_symbol_is_private(mal_value_to_symbol(key.value))) &&
        !mal_object_get_own(object, key).present && mal_object_refuses_addition(object, key)) {
        return MAL_DEFINE_OWN_REJECTED;
    }
    mal_object_note_prototype_mutation(object);
    // Defining an integer-index property on a watched prototype (%Array.prototype% or
    // %Object.prototype%) dirties the fast-elements protector — an inherited indexed
    // property could now intercept an array's fresh-index store.
    if (key.kind == MAL_KEY_INDEX && object->fast_elements_proto) {
        mal_invalidate_array_elements_protector();
    }
    // A new or changed property on a watched built-in can shadow or replace a
    // cached lookup.
    if (object->watched_method_proto) {
        mal_invalidate_watched_key(object, key);
    }

    if (key.kind == MAL_KEY_SYMBOL &&
        mal_symbol_is_private(mal_value_to_symbol(key.value))) {
        if (mal_object_shape(object)->inline_count != 0 && mal_object_has_public_overflow(object)
            && mal_table_size(mal_object_overflow(object)) >= MAL_SHAPE_ORDINARY_SLOTS) {
            mal_object_dictionarize(object);
        }
        i32 index = mal_shape_find(mal_object_shape(object), key, MAL_SHAPE_FIND_DEFINE_OWN);
        bool shaped_data = !mal_object_desc_is_accessor(*desc);
        if (index >= 0) {
            const MalShapeProp *prop = &mal_object_shape(object)->props[index];
            if (shaped_data && desc->flags == (MalPropertyFlags) prop->attrs) {
                MalPropertyDesc current =
                    mal_object_data_desc(mal_object_field_load(object, prop->slot), prop->attrs);
                if (!mal_object_define_is_compatible(current, *desc)) {
                    return MAL_DEFINE_OWN_REJECTED;
                }
                mal_object_field_store(object, prop->slot, desc->value);
                return MAL_DEFINE_OWN_APPLIED;
            }
            // Attribute transitions keep the dictionary's descriptor machinery.
            mal_object_dictionarize(object);
        } else if (shaped_data && desc->flags == MAL_PROPERTY_WRITABLE &&
                   mal_object_shapes_private(object) &&
                   mal_object_can_add_shaped_property(object) &&
                   (mal_object_overflow(object) == nullptr ||
                    !mal_table_lookup(mal_object_overflow(object), key).present)) {
            return mal_object_add_private(object, key, desc->value)
                ? MAL_DEFINE_OWN_APPLIED : MAL_DEFINE_OWN_REJECTED;
        }
        bool private_only = !mal_object_has_public_overflow(object);
        MalTable *table = mal_object_ensure_overflow(object);
        MalPropertyEnsure ensured = mal_property_ensure(table, key, desc);
        object->overflow_private_only = private_only;
        if (ensured.inserted) {
            mal_gc_card_desc(&object->header, desc);
            mal_gc_card(&object->header, key.value);
            return MAL_DEFINE_OWN_APPLIED;
        }
        if (!mal_object_define_is_compatible(ensured.desc, *desc)) {
            return MAL_DEFINE_OWN_REJECTED;
        }
        MalPropertyDesc stored = *desc;
        stored.flags |= ensured.desc.flags & MAL_PROPERTY_INTERNAL_FLAGS;
        mal_property_write_entry(table, ensured.entry, &stored);
        mal_gc_card_desc(&object->header, &stored);
        return MAL_DEFINE_OWN_APPLIED;
    }

    if (key.kind == MAL_KEY_INDEX && mal_object_is_arguments(object)) {
        MalArgumentsObject *arguments = (MalArgumentsObject *) object;
        u32 index = mal_key_index_value(key);
        if (index < arguments->dense_count && desc->flags == MAL_DEFAULT_DATA_FLAGS) {
            mal_arguments_element_store(arguments, index, desc->value);
            return MAL_DEFINE_OWN_APPLIED;
        }
        // Sparse additions and descriptor changes use the ordinary compatibility and order rules.
        mal_arguments_materialize_elements(arguments);
    }
    // Dense array element fast path. A default-data store at an integer index goes
    // straight into the vector; anything the vector cannot represent (non-default
    // attributes, an accessor, or a too-sparse index) deoptimizes the array to table
    // storage, then falls through to the ordinary define below.
    if (key.kind == MAL_KEY_INDEX && object->header.type == MAL_HEAP_ARRAY_OBJECT) {
        MalArrayObject *array = (MalArrayObject *) object;
        if (!array->dense_deopted) {
            u32 index = mal_key_index_value(key);
            bool present = mal_array_object_dense_has(array, index);
            MalPropertyFlags element_flags =
                mal_array_object_dense_element_flags(array);
            if (present) {
                MalPropertyDesc current = mal_object_data_desc(
                    array->elements[index], element_flags);
                if (!mal_object_define_is_compatible(current, *desc)) {
                    return MAL_DEFINE_OWN_REJECTED;
                }
            }
            bool exact_dense_data =
                !mal_object_desc_is_accessor(*desc) &&
                desc->flags == element_flags;
            if (exact_dense_data) {
                // Defining a NEW index on a non-extensible array is rejected;
                // overwriting an existing element is allowed.
                if (!object->extensible && !present) {
                    return MAL_DEFINE_OWN_REJECTED;
                }
                if (mal_array_object_dense_store(array, index, desc->value) ==
                    MAL_ARRAY_DENSE_APPLIED) {
                    return MAL_DEFINE_OWN_APPLIED;
                }
            }
            // Not dense-storable: deopt, then continue to the table path below.
            mal_object_array_deoptimize(array);
        }
    }

    bool symbol_key = key.kind == MAL_KEY_SYMBOL;
    bool accessor = mal_object_desc_is_accessor(*desc);
    bool shaped_script = script && (key.kind == MAL_KEY_STRING || symbol_key) &&
        mal_object_can_shape_script_descriptor(object);
    if ((key.kind == MAL_KEY_STRING || symbol_key) && (!accessor || shaped_script)) {
        i32 idx = !symbol_key || mal_object_symbol_may_be_shaped(key)
            ? mal_shape_find(mal_object_shape(object), key, MAL_SHAPE_FIND_DEFINE_OWN) : -1;
        if (idx < 0 && shaped_script && !symbol_key && mal_object_has_public_overflow(object)) {
            MalTable *table = mal_object_overflow(object);
            if (table->named_reads != MAL_TABLE_KEEPS_NAMES && !table->process_environment &&
                mal_object_promote_table_string(object, table)) {
                idx = mal_shape_find(mal_object_shape(object), key, MAL_SHAPE_FIND_DEFINE_OWN);
            }
        }
        if (idx >= 0) {
            const MalShapeProp *prop = &mal_object_shape(object)->props[idx];
            if (prop->attrs == (u8) desc->flags ||
                (shaped_script && !(prop->attrs & MAL_SHAPE_DEFERRED_DATA))) {
                MalPropertyDesc current = mal_object_shaped_descriptor(object, prop);
                if (!mal_object_define_is_compatible(current, *desc)) {
                    return MAL_DEFINE_OWN_REJECTED;
                }
                MalShape *next = mal_object_shape(object);
                u8 attrs = desc->flags | (current.flags & MAL_PROPERTY_INTERNAL_FLAGS);
                if (prop->attrs != attrs) {
                    next = mal_shape_redefine_property(mal_gc_current_heap(), next, (u32) idx, attrs);
                }
                if (next != nullptr) {
                    if (mal_object_storage_is_borrowed(object)) {
                        mal_object_materialize_borrowed_storage(object);
                    }
                    mal_object_leave_slots_for(object, next);
                    MalValue field = mal_object_descriptor_field(desc);
                    bool layout = next != mal_object_shape(object) && mal_heap_concurrent_objects_possible() &&
                        mal_heap_layout_begin(mal_gc_current_heap(), &object->header);
                    mal_object_field_store(object, prop->slot, field);
                    mal_object_set_shape(object, next);
                    mal_heap_layout_end(&object->header, layout);
                    return MAL_DEFINE_OWN_APPLIED;
                }
            }
        }
        if (idx < 0 && (symbol_key ? mal_object_shapes_symbol(object, key, desc, shaped_script) :
            mal_object_shapes_strings(object) &&
            (shaped_script || mal_object_desc_is_default_data(desc) ||
                mal_object_shapes_attributed_data(object, desc)) &&
            (mal_object_can_add_shaped_property(object) ||
             (object->extensible && mal_object_evict_shaped_private(object))))) {
            if (!object->extensible) {
                return MAL_DEFINE_OWN_REJECTED;
            }
            const bool default_data = mal_object_desc_is_default_data(desc);
            u8 attrs = default_data ? MAL_DEFAULT_DATA_FLAGS : desc->flags;
            MalShape *child = shaped_script && !default_data
                ? mal_shape_replay_property(mal_gc_current_heap(), mal_object_shape(object), key, attrs)
                : mal_shape_add_property(mal_object_shape(object), key, attrs);
            if (child != nullptr) {
                mal_object_append_shaped_field(object, child, mal_object_descriptor_field(desc));
                return MAL_DEFINE_OWN_APPLIED;
            }
            mal_object_dictionarize(object);
        }
        // Object already carries dictionary props: fall through to the table path.
    }

    // New symbols and appended accessors can keep the existing slots in place.
    // String additions after a table string follow it in the tail so reflection
    // preserves insertion order. A shaped key changing its attributes moves every
    // property to the table instead.
    bool tail_property = object->header.type == MAL_HEAP_OBJECT && !object->is_arguments
        && mal_object_shape(object)->inline_count != 0
        && ((symbol_key && (!mal_object_symbol_may_be_shaped(key) ||
                mal_shape_find(mal_object_shape(object), key, MAL_SHAPE_FIND_DEFINE_OWN) < 0)) ||
            (key.kind == MAL_KEY_STRING
                && (mal_object_desc_is_accessor(*desc) || !mal_object_shapes_strings(object))
                && mal_shape_find(mal_object_shape(object), key, MAL_SHAPE_FIND_DEFINE_OWN) < 0))
        && (mal_object_overflow(object) == nullptr
            || mal_table_size(mal_object_overflow(object)) < MAL_SHAPE_ORDINARY_SLOTS);
    // Integer keys precede every named field regardless of when they entered the table.
    if (tail_property || key.kind == MAL_KEY_INDEX) {
        object->overflow_private_only = false;
    } else {
        mal_object_dictionarize(object);
    }
    MalTable *table = mal_object_ensure_overflow(object);
    MalPropertyLookup lookup;
    if (object->extensible) {
        MalPropertyEnsure ensured = mal_property_ensure(table, key, desc);
        if (ensured.inserted) {
            mal_gc_card_desc(&object->header, desc); // old object -> young desc refs
            mal_gc_card(&object->header, key.value); // ... and the (string/symbol) key
            return MAL_DEFINE_OWN_APPLIED;
        }
        lookup = (MalPropertyLookup) {
            .present = true,
            .entry = ensured.entry,
            .desc = ensured.desc,
        };
    } else {
        lookup = mal_property_lookup(table, key);
        if (!lookup.present) {
            return MAL_DEFINE_OWN_REJECTED;
        }
    }

    if (!mal_object_define_is_compatible(lookup.desc, *desc)) {
        return MAL_DEFINE_OWN_REJECTED;
    }

    MalPropertyDesc stored = *desc;
    stored.flags |= lookup.desc.flags & MAL_PROPERTY_INTERNAL_FLAGS;
    mal_property_write_entry(table, lookup.entry, &stored);
    mal_gc_card_desc(&object->header, &stored); // old object -> young desc refs
    return MAL_DEFINE_OWN_APPLIED;
}

MalDefineOwnStatus mal_object_define_own(MalObject *object, MalKey key, const MalPropertyDesc *desc) {
    return mal_object_define_descriptor(object, key, desc, false);
}

MalDefineOwnStatus mal_object_define_own_script(
    MalObject *object, MalKey key, const MalPropertyDesc *desc
) {
    return mal_object_define_descriptor(object, key, desc, true);
}

MAL_RARELY_RUN bool mal_object_append_plan_init(
    MalShapeAppendPlan *plan, MalShape *source, MalShape *final, u32 count
) {
    if (plan == nullptr) return false;
    *plan = (MalShapeAppendPlan) {0};
    if (source == nullptr || final == nullptr || count == 0) {
        return false;
    }
    // A non-null source also records that a caller attempted initialization.
    // Keeping final null on failure makes the plan unusable while letting lazy
    // caches avoid rebuilding the same immutable shapes on every fallback.
    plan->source = source;

    u32 source_count = source->inline_count;
    if (source_count > MAL_SHAPE_MAX_INLINE_SLOTS
        || count > MAL_SHAPE_MAX_INLINE_SLOTS - source_count
        || final->inline_count != source_count + count) {
        return false;
    }

    for (u32 i = 0; i < source_count; ++i) {
        const MalShapeProp *source_prop = &source->props[i];
        const MalShapeProp *final_prop = &final->props[i];
        if (source_prop->key != final_prop->key
            || source_prop->slot != final_prop->slot
            || source_prop->attrs != final_prop->attrs) {
            return false;
        }
    }
    for (u32 i = source_count; i < final->inline_count; ++i) {
        const MalShapeProp *prop = &final->props[i];
        if (!mal_shape_attrs_are_default(prop->attrs)) {
            return false;
        }
        for (u32 prior = 0; prior < i; ++prior) {
            if (mal_key_value_equals(final->props[prior].key, prop->key)) {
                return false;
            }
        }
    }

    plan->final = final;
    return true;
}

bool mal_object_try_append_shaped_values(
    MalObject *object, const MalShapeAppendPlan *plan, const MalValue *values,
    u32 count
) {
    if (object == nullptr || plan == nullptr || plan->source == nullptr
        || plan->final == nullptr || values == nullptr || count == 0
        || object->header.type != MAL_HEAP_OBJECT || mal_object_shape(object) != plan->source
        || mal_object_has_public_overflow(object) || !object->extensible) {
        return false;
    }

    u32 source_count = plan->source->inline_count;
    u32 final_count = plan->final->inline_count;
    if (source_count > MAL_SHAPE_MAX_INLINE_SLOTS || final_count <= source_count
        || final_count > MAL_SHAPE_MAX_INLINE_SLOTS
        || count != final_count - source_count
        || (source_count > 0 && mal_object_fields(object) == nullptr)
        || (source_count == 0 && object->slots_owned)) {
        return false;
    }

    if (object->watched_method_proto) {
        for (u32 i = source_count; i < final_count; ++i) {
            mal_invalidate_watched_key(object, mal_key_from_value(plan->final->props[i].key));
        }
    }
    mal_object_note_prototype_mutation(object);
    mal_object_grow_slots(object, plan->source->slot_end, plan->final->slot_end);
    for (u32 i = 0; i < count; ++i) {
        const MalShapeProp *prop = &plan->final->props[source_count + i];
        mal_object_field_initialize(object, plan->final, prop->slot, values[i]);
        mal_gc_card(&object->header, values[i]);
        mal_gc_card(&object->header, prop->key);
    }
    mal_object_set_shape(object, plan->final);
    mal_object_check_types(object);
    return true;
}

/** Moves every field of an object of `shape` to where `next`, which lacks property `index`, has it. */
static void mal_object_close_gap(MalValue *fields, const MalShape *shape, const MalShape *next, u32 index) {
    const u32 count = shape->inline_count;
    if (mal_shape_is_in_order(shape)) {
        memmove(fields + index, fields + index + 1, sizeof(MalValue) * (count - 1 - index));
        fields[count - 1] = mal_value_new_undefined();
        return;
    }
    // A slot that is kept for a name has the same field after that. The others follow their order.
    const u32 kept = shape->tree_root->slot_end;
    MalValue values[MAL_SHAPE_MAX_INLINE_SLOTS];
    for (u32 i = 0; i < next->inline_count; i++)
        values[next->props[i].slot] = fields[shape->props[i < index ? i : i + 1].slot];
    if (shape->props[index].slot < kept) fields[shape->props[index].slot] = MAL_VALUE_VACANT;
    for (u32 slot = kept; slot < shape->slot_end; slot++)
        fields[slot] = slot < next->slot_end ? values[slot] : mal_value_new_undefined();
}

// Gives the object the shape that a fresh one with the remaining properties has, so deletion
// keeps the object shaped and its sites shared.
static bool mal_object_remove_shaped(MalObject *object, u32 index) {
    MalShape *shape = mal_object_shape(object);
    MalShape *next = mal_shape_remove_property(mal_gc_current_heap(), shape, index);
    if (next == nullptr) return false;
    if (mal_object_storage_is_borrowed(object)) mal_object_materialize_borrowed_storage(object);
    const bool dictionary = next->inline_count == 0 && !mal_object_strings_shaped(object);
    // The table can move names back to shaped storage in a different slot order.
    if (dictionary) mal_object_leave_slots(object);
    MalValue *fields = mal_object_fields_nonempty(object);
    // Every moved slot is overwritten, so shade each for the snapshot barrier.
    for (u32 slot = mal_shape_is_in_order(shape) ? index : 0; slot < shape->slot_end; slot++)
        mal_gc_write_barrier(fields[slot]);
    bool layout = mal_heap_concurrent_objects_possible() &&
        mal_heap_layout_begin(mal_gc_current_heap(), &object->header);
    mal_object_close_gap(fields, shape, next, index);
    // Names in the table stay behind every name that the object gets later.
    mal_object_set_shape(object, dictionary ? mal_shape_dictionary_empty() : next);
    mal_heap_layout_end(&object->header, layout);
    return true;
}

bool mal_object_try_delete_shaped_field(MalObject *object, MalKey key, u32 field) {
    const MalShape *shape = mal_object_shape(object);
    if (object->header.type != MAL_HEAP_OBJECT || mal_object_is_observed(object)
        || field >= shape->inline_count) {
        return false;
    }
    const MalShapeProp *prop = &shape->props[field];
    if (prop->key != key.value || (prop->attrs & (MAL_PROPERTY_ACCESSOR | MAL_PROPERTY_CONFIGURABLE
                                                  | MAL_PROPERTY_PRIMORDIAL)) != MAL_PROPERTY_CONFIGURABLE) {
        return false;
    }
    return mal_object_remove_shaped(object, field);
}

bool mal_object_delete_own(MalObject *object, MalKey key) {
    mal_object_note_prototype_mutation(object);
    if (object->watched_method_proto) {
        mal_invalidate_watched_key(object, key);
    }
    if (key.kind == MAL_KEY_INDEX && mal_object_is_arguments(object) &&
        mal_key_index_value(key) < ((MalArgumentsObject *) object)->dense_count) {
        mal_arguments_materialize_elements((MalArgumentsObject *) object);
    }
    // Dense array element: a configurable present index becomes a hole. In dense
    // mode no index keys live in the table, so this is the whole operation.
    if (key.kind == MAL_KEY_INDEX && object->header.type == MAL_HEAP_ARRAY_OBJECT) {
        MalArrayObject *array = (MalArrayObject *) object;
        if (mal_array_object_is_dense(array)) {
            u32 index = mal_key_index_value(key);
            if (mal_array_object_dense_has(array, index) &&
                !array->dense_elements_configurable) {
                return false;
            }
            mal_array_object_dense_delete(array, index);
            return true;
        }
    }

    // A shaped key has no table entry, so its shape slot is the whole own lookup;
    // searching once serves both the descriptor checks and the removal.
    i32 shaped = -1;
    if (key.kind == MAL_KEY_STRING ||
        (key.kind == MAL_KEY_SYMBOL && mal_object_symbol_may_be_shaped(key))) {
        shaped = mal_shape_find(mal_object_shape(object), key, MAL_SHAPE_FIND_DELETE_OWN);
    }
    MalPropertyLookup lookup = shaped >= 0
        ? (MalPropertyLookup) {
              .present = true,
              .desc = mal_object_shaped_descriptor(object, &mal_object_shape(object)->props[shaped]),
          }
        : mal_object_get_own(object, key);

    if (!lookup.present) {
        return true;
    }

    if (!mal_object_desc_is_configurable(lookup.desc)) {
        return false;
    }
    if (lookup.desc.flags & MAL_PROPERTY_PRIMORDIAL) {
        mal_invalidate_primordial_binding();
    }

    if (object->header.type == MAL_HEAP_FUNCTION_OBJECT && key.kind == MAL_KEY_STRING) {
        MalFunctionObject *function = (MalFunctionObject *) object;
        const MalString *name = mal_value_to_string(key.value);
        if (mal_string_equals_ascii(name, "length")) {
            function->initial_own_keys &= ~MAL_FUNCTION_OWN_LENGTH;
        } else if (mal_string_equals_ascii(name, "name")) {
            function->initial_own_keys &= ~MAL_FUNCTION_OWN_NAME;
        }
    }

    // SATB: shade the deleted property's descriptor refs. mal_table_delete shades
    // the key + inline value generically, but a property's value/getter/setter
    // live in the descriptor, so shade them here where the descriptor is known.
    mal_gc_write_barrier(lookup.desc.value);
    mal_gc_write_barrier(lookup.desc.getter);
    mal_gc_write_barrier(lookup.desc.setter);

    if (shaped >= 0) {
        if (mal_object_remove_shaped(object, (u32) shaped)) return true;
        mal_object_dictionarize(object);
    }
    MalTable *table = mal_object_overflow(object);
    if (table == nullptr) return true;
    // Names that come and go would make a shape for each set of them.
    if (key.kind == MAL_KEY_STRING) table->named_reads = MAL_TABLE_KEEPS_NAMES;
    return mal_table_delete(table, key);
}

/**
 * How mal_object_set last wrote `key` on objects of `shape`: into an own writable
 * slot, or by adding a default data property, which stays valid while the
 * prototype chain epoch holds. Runtime code builds and updates its objects with
 * mal_object_set, which otherwise resolves the key through the prototype chain and
 * then searches the shape again.
 */
static MAL_ISOLATE_LOCAL MalObjectSetSite g_object_set_sites[MAL_OBJECT_SET_SITES];

/**
 * Where a row for `key` goes. What is there moves to the place next to it, so that two
 * additions that take turns don't each have to prove theirs again.
 */
static MalObjectSetSite *mal_object_set_site(
    const MalShape *shape, const MalObject *prototype, MalValue key
) {
    MalIsolateLocals *isolate = mal_isolate_locals();
    MalObjectSetSite *sites = isolate->object_set_sites;
    if (__builtin_expect(sites == nullptr, 0)) {
        memset(g_object_set_sites, 0, sizeof(g_object_set_sites));
        sites = isolate->object_set_sites = g_object_set_sites;
    }
    const u32 home = mal_object_set_entry(shape, prototype, key);
    if (sites[home].shape != nullptr && (sites[home].shape != shape || sites[home].key != key))
        sites[home ^ 1] = sites[home];
    return &sites[home];
}

// Prototype mutations bump the epoch, and so does freeing a prototype before its
// address can return; the receiver's own keys are exactly its shape's. A symbol key
// must be one the shape tree retains, so no later symbol reuses its address. The own
// keys of a builtin with internal state, such as the state of a stream or an abort
// signal, are its shape's as well, and each construction repeats the same additions.
static bool mal_object_set_receiver_cacheable(const MalObject *object, MalKey key) {
    return (key.kind == MAL_KEY_STRING ||
            (key.kind == MAL_KEY_SYMBOL && mal_value_to_symbol(key.value)->shape_resident)) &&
        (object->header.type == MAL_HEAP_OBJECT ||
         object->header.type == MAL_HEAP_NODE_STREAM_STATE_OBJECT ||
         mal_object_is_builtin_storage(object->header.type)) &&
        !mal_object_is_observed(object) && object->extensible &&
        !mal_object_has_public_overflow(object);
}

static bool mal_object_set_is_cacheable(const MalObject *object, MalKey key) {
    return mal_object_set_receiver_cacheable(object, key) && mal_prototype_chain_epoch != 0;
}

static inline __attribute__((always_inline)) bool mal_object_try_cached_set(
    MalObject *object, MalKey key, MalValue value, bool additions_only
) {
    if (!mal_object_set_receiver_cacheable(object, key)) return false;
    MalIsolateLocals *isolate = mal_isolate_locals();
    MalObjectSetSite *sites = isolate->object_set_sites;
    if (sites == nullptr || isolate->prototype_chain_epoch == 0) return false;
    const MalObject *prototype = mal_object_prototype(object);
    const MalObjectSetSite *site = mal_object_find_set_site(sites, mal_object_shape(object), prototype, key.value);
    if (site->shape != mal_object_shape(object) || site->key != key.value) {
        return false;
    }
    if (site->child_word == 0) {
        if (additions_only) return false;
        mal_object_field_store_shaped(object, site->slot, value);
        return true;
    }
    if (site->prototype != prototype ||
        site->epoch != isolate->prototype_chain_epoch) {
        return false;
    }
    mal_object_append_shaped_field(object, mal_shape_of_word(site->child_word), value);
    return true;
}

static void mal_object_record_add(
    const MalObject *object, const MalShape *shape, MalKey key
) {
    const MalShape *child = mal_object_shape(object);
    if (child->inline_count != shape->inline_count + 1 ||
        child->props[child->inline_count - 1].key != key.value ||
        child->props[child->inline_count - 1].attrs != (u8) MAL_DEFAULT_DATA_FLAGS ||
        child->props[child->inline_count - 1].typed) {
        return;
    }
    for (const MalObject *cursor = mal_object_prototype(object); cursor != nullptr;
         cursor = mal_object_prototype(cursor)) {
        if (cursor->header.type != MAL_HEAP_OBJECT &&
            mal_tag_for_heap_type(cursor->header.type) != MAL_VALUE_CALLABLE) {
            return;
        }
    }
    const MalObject *prototype = mal_object_prototype(object);
    *mal_object_set_site(shape, prototype, key.value) = (MalObjectSetSite) {
        .shape = shape,
        .key = key.value,
        .prototype = prototype,
        .epoch = mal_prototype_chain_epoch,
        .child_word = mal_shape_word(child),
        .slot = child->props[child->inline_count - 1].slot,
    };
}

void mal_object_set_fields(
    MalHeap *heap, MalObject *object, MalObjectFieldsCache *cache,
    const MalKey *keys, const MalValue *values, u32 count
) {
    const MalShape *start = mal_object_shape(object);
    const MalObject *prototype = mal_object_prototype(object);
    bool cacheable = count > 0 && mal_object_set_is_cacheable(object, keys[0]);
    if (cacheable && cache->final != nullptr && cache->heap_identity == heap->identity &&
        cache->start == start && cache->prototype == prototype &&
        cache->epoch == mal_prototype_chain_epoch) {
        MalShape *final = cache->final;
        mal_object_grow_slots(object, start->slot_end, final->slot_end);
        for (u32 index = 0; index < count; index++)
            mal_object_field_initialize(
                object, final, final->props[start->inline_count + index].slot, values[index]);
        mal_object_set_shape(object, final);
        mal_object_check_types(object);
        return;
    }
    for (u32 index = 0; index < count; index++) {
        mal_object_set(object, keys[index], values[index]);
        cacheable = cacheable && mal_object_set_is_cacheable(object, keys[index]);
    }
    // Only a run that appended exactly these keys as default data properties repeats.
    const MalShape *final = mal_object_shape(object);
    if (!cacheable || final->inline_count != start->inline_count + count ||
        mal_object_prototype(object) != prototype) {
        return;
    }
    for (u32 index = 0; index < count; index++) {
        const MalShapeProp *prop = &final->props[start->inline_count + index];
        if (prop->key != keys[index].value || prop->attrs != (u8) MAL_DEFAULT_DATA_FLAGS) return;
    }
    for (const MalObject *cursor = prototype; cursor != nullptr;
         cursor = mal_object_prototype(cursor)) {
        if (cursor->header.type != MAL_HEAP_OBJECT &&
            mal_tag_for_heap_type(cursor->header.type) != MAL_VALUE_CALLABLE) {
            return;
        }
    }
    *cache = (MalObjectFieldsCache) {
        .heap_identity = heap->identity,
        .epoch = mal_prototype_chain_epoch,
        .start = start,
        .prototype = prototype,
        .final = (MalShape *) final,
    };
}

bool mal_object_add_cached(MalObject *object, MalKey key, MalValue value) {
    return mal_object_try_cached_set(object, key, value, true);
}

/**
 * Stands for the prototype in the row of a definition, which asks nothing of the prototypes
 * but has flags of its own. No object is at this address, so a row for a store never matches.
 */
static inline const MalObject *mal_object_definition_mark(MalPropertyFlags flags) {
    return (const MalObject *) (uptr) (((uptr) flags << 1) | 1);
}

bool mal_object_define_cached(MalObject *object, MalKey key, MalValue value, MalPropertyFlags flags) {
    if (!mal_object_set_receiver_cacheable(object, key)) return false;
    MalObjectSetSite *sites = mal_isolate_locals()->object_set_sites;
    if (sites == nullptr) return false;
    const MalObject *mark = mal_object_definition_mark(flags);
    const MalObjectSetSite *site = mal_object_find_set_site(sites, mal_object_shape(object), mark, key.value);
    if (site->shape != mal_object_shape(object) || site->key != key.value || site->prototype != mark) return false;
    mal_object_append_shaped_field(object, mal_shape_of_word(site->child_word), value);
    return true;
}

void mal_object_note_defined_property(
    const MalObject *object, const MalShape *shape, MalKey key, MalPropertyFlags flags
) {
    const MalShape *child = mal_object_shape(object);
    if (!mal_object_set_receiver_cacheable(object, key) || child->inline_count != shape->inline_count + 1) return;
    const MalShapeProp *added = &child->props[child->inline_count - 1];
    if (added->key != key.value || added->attrs != (u8) flags || added->typed) return;
    const MalObject *mark = mal_object_definition_mark(flags);
    *mal_object_set_site(shape, mark, key.value) = (MalObjectSetSite) {
        .shape = shape,
        .key = key.value,
        .prototype = mark,
        .child_word = mal_shape_word(child),
        .slot = added->slot,
    };
}

void mal_object_note_added_property(const MalObject *object, const MalShape *shape, MalKey key) {
    if (mal_object_set_is_cacheable(object, key)) mal_object_record_add(object, shape, key);
}

static bool mal_object_set_new_own(MalObject *object, MalKey key, MalValue value) {
    bool cacheable = mal_object_set_is_cacheable(object, key);
    const MalShape *shape = mal_object_shape(object);
    MalPropertyDesc desc = mal_object_data_desc(value, MAL_DEFAULT_DATA_FLAGS);
    if (mal_object_define_own(object, key, &desc) != MAL_DEFINE_OWN_APPLIED) return false;
    if (cacheable) mal_object_record_add(object, shape, key);
    return true;
}

static __attribute__((noinline)) bool mal_object_set_slow(MalObject *object, MalKey key, MalValue value) {
    // Reassigning or adding a property on a watched built-in, such as
    // `String.prototype.charCodeAt = fn`, invalidates the lookups it can reach.
    if (object->watched_method_proto) {
        mal_invalidate_watched_key(object, key);
    }
    void *resolved_entry;
    MalPropertyResolution resolution =
        mal_object_resolve_property_with_entry(object, key, &resolved_entry);

    if (!resolution.found) {
        if (!object->extensible) {
            return false;
        }

        return mal_object_set_new_own(object, key, value);
    }

    if (mal_object_desc_is_accessor(resolution.desc)) {
        return false;
    }

    // An original refuses its own change, but an heir gets a property of its own.
    if (!((resolution.own ? resolution.desc.flags : mal_property_flags_shown(resolution.desc.flags)) &
          MAL_PROPERTY_WRITABLE)) {
        return false;
    }

    if (!resolution.own) {
        if (!object->extensible) {
            return false;
        }

        return mal_object_set_new_own(object, key, value);
    }

    mal_object_note_prototype_mutation(object);
    // Own writable data property. Fast path: write the inline slot directly.
    if (key.kind == MAL_KEY_STRING) {
        i32 idx = mal_shape_find(mal_object_shape(object), key, MAL_SHAPE_FIND_SET_OWN);
        if (idx >= 0) {
            u32 slot = mal_object_shape(object)->props[idx].slot;
            mal_object_field_store(object, slot, value);
            if (mal_object_set_is_cacheable(object, key)) {
                *mal_object_set_site(mal_object_shape(object), mal_object_prototype(object), key.value) = (MalObjectSetSite) {
                    .shape = mal_object_shape(object),
                    .key = key.value,
                    .slot = slot,
                };
            }
            return true;
        }
    }

    if (resolved_entry != nullptr) {
        resolution.desc.value = value;
        mal_property_write_entry(mal_object_overflow(object), resolved_entry, &resolution.desc);
        mal_gc_card_desc(&object->header, &resolution.desc);
        return true;
    }

    resolution.desc.value = value;
    mal_object_define_own(object, key, &resolution.desc);

    return true;
}

bool mal_object_set(MalObject *object, MalKey key, MalValue value) {
    if (mal_object_try_cached_set(object, key, value, false)) {
        return true;
    }
    return mal_object_set_slow(object, key, value);
}
