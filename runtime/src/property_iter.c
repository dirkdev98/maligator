#include "property_iter.h"

#include "arguments_object.h"
#include "array_object.h"
#include "heap_symbol.h"

#define MAL_PROPERTY_ITER_PHASE_INDEX 0
#define MAL_PROPERTY_ITER_PHASE_STRING 1
#define MAL_PROPERTY_ITER_PHASE_SYMBOL 2
#define MAL_PROPERTY_ITER_PHASE_DONE 3

static bool mal_property_iter_is_enumerable_view(const MalPropertyIter *iter) {
    return iter->kind == MAL_PROPERTY_ITER_ENUMERABLE_OWN_PROPERTY_ORDER;
}

static bool mal_property_iter_desc_matches(const MalPropertyIter *iter, MalPropertyDesc desc) {
    if (!mal_property_iter_is_enumerable_view(iter)) {
        return true;
    }

    return (desc.flags & MAL_PROPERTY_ENUMERABLE) != 0;
}

/** Whether the object has a dictionary/overflow table to iterate. */
static bool mal_property_iter_has_overflow(const MalPropertyIter *iter) {
    return mal_object_overflow(iter->object) != nullptr;
}

static bool mal_property_iter_key_is_private(MalValue key) {
    return mal_value_is_symbol(key) && mal_value_to_symbol(key)->is_private;
}

/**
 * Emit the next shaped property of the wanted kind, advancing `shape_index`: strings,
 * public symbols, or both in slot order. Shaped private elements are not properties.
 * Respects the enumerable filter. Returns false when exhausted.
 */
static bool mal_property_iter_next_shape(
    MalPropertyIter *iter, bool strings, bool symbols, MalKey *key_out, MalPropertyDesc *desc_out
) {
    const MalShape *shape = iter->object->shape;
    while (iter->shape_index < shape->inline_count) {
        const MalShapeProp *prop = &shape->props[iter->shape_index++];
        if (mal_value_is_string(prop->key) ? !strings
                : !symbols || mal_property_iter_key_is_private(prop->key)) continue;
        MalPropertyDesc desc = mal_object_shaped_descriptor(iter->object, prop);

        if (!mal_property_iter_desc_matches(iter, desc)) {
            continue;
        }

        *key_out = mal_key_from_value(prop->key);
        *desc_out = desc;
        return true;
    }
    return false;
}

/**
 * Emit the next present (non-hole) dense array element in ascending index order,
 * advancing the monotonic `last_index` cursor (so the whole scan is O(dense_count)).
 * Each element shares the dense vector's uniform data attributes. Returns false for
 * a non-dense object or once the dense region is exhausted. In dense mode no index
 * keys live in the table, so callers fall through to shaped/dictionary keys.
 */
static bool mal_property_iter_next_dense(MalPropertyIter *iter, MalKey *key_out, MalPropertyDesc *desc_out) {
    u32 start = iter->has_last_index ? iter->last_index + 1 : 0;
    if (mal_object_is_arguments(iter->object)) {
        const MalArgumentsObject *arguments = (const MalArgumentsObject *) iter->object;
        if (start >= arguments->dense_count) return false;
        *key_out = mal_key_index(start);
        *desc_out = mal_object_get_own(iter->object, *key_out).desc;
        iter->last_index = start;
        iter->has_last_index = true;
        return true;
    }
    if (iter->object->header.type != MAL_HEAP_ARRAY_OBJECT) {
        return false;
    }
    const MalArrayObject *array = (const MalArrayObject *) iter->object;
    if (!mal_array_object_is_dense(array)) {
        return false;
    }
    for (u32 i = start; i < array->dense_count; i++) {
        MalValue value;
        if (!mal_array_object_dense_get(array, i, &value)) {
            continue; // hole
        }
        iter->last_index = i;
        iter->has_last_index = true;
        *key_out = mal_key_index(i);
        *desc_out = (MalPropertyDesc){
            .flags = mal_array_object_dense_element_flags(array),
            .value = value,
            .getter = mal_value_new_undefined(),
            .setter = mal_value_new_undefined(),
        };
        return true;
    }
    return false;
}

static bool mal_property_iter_next_storage(MalPropertyIter *iter, MalKey *key_out, MalPropertyDesc *desc_out) {
    // Dense array elements first (ascending), then shaped/dictionary string keys.
    if (mal_property_iter_next_dense(iter, key_out, desc_out)) {
        return true;
    }

    // Inline (shaped) properties first, in slot order.
    if (mal_property_iter_next_shape(iter, true, true, key_out, desc_out)) {
        return true;
    }

    if (!mal_property_iter_has_overflow(iter)) {
        return false;
    }

    MalKey key;
    void *entry;
    while (mal_table_iter_next(&iter->table_iter, &key, &entry)) {
        if (mal_property_iter_key_is_private(key.value)) continue;
        MalPropertyDesc desc = mal_property_entry_desc(mal_object_overflow(iter->object), entry);

        if (!mal_property_iter_desc_matches(iter, desc)) {
            continue;
        }

        *key_out = key;
        *desc_out = desc;

        return true;
    }

    return false;
}

static u32 mal_property_iter_index_value(MalKey key) {
    return mal_key_index_value(key);
}

static bool mal_property_iter_next_index(MalPropertyIter *iter, MalKey *key_out, MalPropertyDesc *desc_out) {
    // Dense array: index elements live in the vector (ascending, no table entries).
    if (mal_property_iter_next_dense(iter, key_out, desc_out)) {
        return true;
    }
    if (iter->object->header.type == MAL_HEAP_ARRAY_OBJECT &&
        mal_array_object_is_dense((const MalArrayObject *) iter->object)) {
        return false; // dense array: index keys are never in the table
    }

    // Index (integer) keys never enter a shape — they only live in the overflow.
    if (!mal_property_iter_has_overflow(iter)) {
        return false;
    }

    MalTableIter table_iter;
    MalKey key;
    void *entry;
    bool found = false;
    u32 next_index = 0;
    MalPropertyDesc next_desc = {0};
    MalKey next_key = {0};

    mal_table_iter_init(&table_iter, mal_object_overflow(iter->object), MAL_TABLE_ITER_STORAGE);

    while (mal_table_iter_next(&table_iter, &key, &entry)) {
        if (key.kind != MAL_KEY_INDEX) {
            continue;
        }

        u32 index = mal_property_iter_index_value(key);

        if (iter->has_last_index && index <= iter->last_index) {
            continue;
        }

        MalPropertyDesc desc = mal_property_entry_desc(mal_object_overflow(iter->object), entry);

        if (!mal_property_iter_desc_matches(iter, desc)) {
            continue;
        }

        if (!found || index < next_index) {
            found = true;
            next_index = index;
            next_desc = desc;
            next_key = key;
        }
    }

    if (!found) {
        return false;
    }

    iter->last_index = next_index;
    iter->has_last_index = true;
    *key_out = next_key;
    *desc_out = next_desc;

    return true;
}

static bool mal_property_iter_next_kind(MalPropertyIter *iter, MalKeyKind kind, MalKey *key_out, MalPropertyDesc *desc_out) {
    if (!mal_property_iter_has_overflow(iter)) {
        return false;
    }

    MalKey key;
    void *entry;

    while (mal_table_iter_next(&iter->table_iter, &key, &entry)) {
        if (key.kind != kind || mal_property_iter_key_is_private(key.value)) {
            continue;
        }

        MalPropertyDesc desc = mal_property_entry_desc(mal_object_overflow(iter->object), entry);

        if (!mal_property_iter_desc_matches(iter, desc)) {
            continue;
        }

        *key_out = key;
        *desc_out = desc;

        return true;
    }

    return false;
}

static void mal_property_iter_start_phase(MalPropertyIter *iter, u32 phase) {
    iter->phase = phase;
    iter->shape_index = 0;
    if (mal_property_iter_has_overflow(iter)) {
        mal_table_iter_init(&iter->table_iter, mal_object_overflow(iter->object), MAL_TABLE_ITER_STORAGE);
    }
}

void mal_property_iter_init(MalPropertyIter *iter, MalObject *object, MalPropertyIterKind kind) {
    iter->object = object;
    iter->kind = kind;
    iter->phase = kind == MAL_PROPERTY_ITER_SYMBOL_OWN_PROPERTY_ORDER
        ? MAL_PROPERTY_ITER_PHASE_SYMBOL : MAL_PROPERTY_ITER_PHASE_INDEX;
    iter->last_index = 0;
    iter->has_last_index = false;
    iter->shape_index = 0;
    if (mal_object_overflow(object) != nullptr) {
        mal_table_iter_init(&iter->table_iter, mal_object_overflow(object), MAL_TABLE_ITER_STORAGE);
    }
}

bool mal_property_iter_next(MalPropertyIter *iter, MalKey *key_out, MalPropertyDesc *desc_out) {
    if (iter->kind == MAL_PROPERTY_ITER_STORAGE_ORDER) {
        return mal_property_iter_next_storage(iter, key_out, desc_out);
    }

    while (iter->phase != MAL_PROPERTY_ITER_PHASE_DONE) {
        if (iter->phase == MAL_PROPERTY_ITER_PHASE_INDEX) {
            if (mal_property_iter_next_index(iter, key_out, desc_out)) {
                return true;
            }

            mal_property_iter_start_phase(iter, MAL_PROPERTY_ITER_PHASE_STRING);
            continue;
        }

        if (iter->phase == MAL_PROPERTY_ITER_PHASE_STRING) {
            // Inline (shaped) string properties first, in slot/insertion order,
            // then any dictionary string keys.
            if (mal_property_iter_next_shape(iter, true, false, key_out, desc_out)) {
                return true;
            }
            if (mal_property_iter_next_kind(iter, MAL_KEY_STRING, key_out, desc_out)) {
                return true;
            }

            mal_property_iter_start_phase(iter, MAL_PROPERTY_ITER_PHASE_SYMBOL);
            continue;
        }

        // A shaped symbol precedes every table symbol, as with strings.
        if (mal_property_iter_next_shape(iter, false, true, key_out, desc_out) ||
            mal_property_iter_next_kind(iter, MAL_KEY_SYMBOL, key_out, desc_out)) {
            return true;
        }

        iter->phase = MAL_PROPERTY_ITER_PHASE_DONE;
    }

    return false;
}
