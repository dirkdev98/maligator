#include "builtin_iterator.h"

#include <assert.h>

#include "array_object.h"
#include "builtin_array.h"
#include "builtin_generator.h"
#include "builtin_intl.h"
#include "generator_object.h"
#include "regexp_engine.h"
#include "error_text.h"
#include "function_object.h"
#include "gc.h"
#include "heap_string.h"
#include "language_components.h"
#include "map_object.h"
#include "set_object.h"
#include "perf_stats.h"
#include "typed_array_object.h"
#include "value_ops.h"

#include "vm.h"
#include "vm_ops.h"
#include "utf16.h"

// Out of line: the key array would give every result allocation a stack guard.
static __attribute__((cold, noinline)) MalShape *mal_vm_iterator_result_shape_create(MalVm *vm) {
    MalString *keys[2] = {
        mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_VALUE),
        mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_DONE),
    };
    vm->iterator_result_shape = mal_shape_from_string_keys(&vm->heap, keys, 2);
    return vm->iterator_result_shape;
}

/*
 * The interned shape of `{ value, done }` data properties, so `value` is slot 0 and
 * `done` slot 1. Object literals with those keys reach the same shape.
 */
static inline MalShape *mal_vm_iterator_result_shape(MalVm *vm) {
    MalShape *shape = vm->iterator_result_shape;
    return shape != nullptr ? shape : mal_vm_iterator_result_shape_create(vm);
}

MalValue mal_vm_create_iter_result(MalVm *vm, MalValue value, bool done) {
    MalValue values[2] = {value, mal_value_new_boolean(done)};
    MalShape *shape = mal_vm_iterator_result_shape(vm);
    MAL_PERF_COUNT(object_shaped_creations);
    MalObject *prototype =
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    // Allocation cannot collect before the local value pair is copied into the cell.
    return mal_value_from_ordinary_object(
        mal_object_new_shaped(&vm->heap, prototype, shape, values, 2));
}

MalIntrinsic mal_vm_iterator_prototype_slot(MalIteratorKind kind) {
    switch (kind) {
        case MAL_ITERATOR_MAP_KEYS:
        case MAL_ITERATOR_MAP_VALUES:
        case MAL_ITERATOR_MAP_ENTRIES:
            return MAL_INTRINSIC_MAP_ITERATOR_PROTOTYPE;
        case MAL_ITERATOR_SET_VALUES:
        case MAL_ITERATOR_SET_ENTRIES:
            return MAL_INTRINSIC_SET_ITERATOR_PROTOTYPE;
        case MAL_ITERATOR_ARRAY_KEYS:
        case MAL_ITERATOR_ARRAY_VALUES:
        case MAL_ITERATOR_ARRAY_ENTRIES:
            return MAL_INTRINSIC_ARRAY_ITERATOR_PROTOTYPE;
        case MAL_ITERATOR_STRING_VALUES:
            return MAL_INTRINSIC_STRING_ITERATOR_PROTOTYPE;
    }

    return MAL_INTRINSIC_ITERATOR_PROTOTYPE;
}

MalValue mal_vm_new_builtin_iterator(MalVm *vm, MalIteratorKind kind, MalValue target) {
    MAL_PERF_COUNT(iterator_objects);
    MalIteratorObject *iterator = mal_iterator_object_new(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[mal_vm_iterator_prototype_slot(kind)]),
        kind,
        target
    );

    if (mal_value_is_array_object(target)) {
        mal_perf_collection_iteration_start(mal_value_to_array_object(target));
    } else if (mal_value_is_map_object(target) || mal_value_is_set_object(target)) {
        mal_perf_collection_iteration_start(mal_value_to_object(target));
    }

    return mal_value_from_iterator_object(iterator);
}

static MalValue mal_builtin_iterator_pair(MalVm *vm, MalValue first, MalValue second) {
    return mal_value_from_array_object(
        mal_intrinsic_new_dense_pair(vm, first, second));
}

// The builtin iterator `next` functions are factored into an "advance" core that
// writes (value, done) directly into out-params instead of allocating a
// {value,done} result object. The public `next` methods wrap the result
// (CreateIterResultObject), while `mal_vm_iterator_step`'s fast path consumes the
// (value, done) pair directly — skipping the per-step result-object allocation.
// Each returns false (with vm->completion set THROW) on a throwing element/length
// access. The full advance runs with collection suppressed (see iterator_step), so
// values held across an internal allocation (an entries pair) are not swept.

static void mal_builtin_iterator_set_take_entry(
    MalIteratorObject *iterator,
    MalValue *key_out,
    bool *done_out
) {
    MalSetObject *set = mal_value_to_set_object(iterator->target);
    MalSetIter iter;
    mal_set_iter_init(&iter, mal_set_storage(set));
    iter.index = (usize) iterator->index;
    if (!mal_set_iter_next_member(&iter, key_out)) {
        iterator->done = true;
        mal_iterator_object_release_collection_pin(iterator);
        *key_out = MAL_VALUE_UNDEFINED;
        *done_out = true;
        return;
    }
    iterator->index = (u64) iter.index;
    mal_iterator_object_pin_collection(iterator);
    mal_perf_collection_iteration_step(set);
    *done_out = false;
}

static inline __attribute__((always_inline)) void mal_builtin_iterator_map_take_entry(
    MalIteratorObject *iterator,
    MalValue *key_out,
    MalValue *mapped_out,
    bool *done_out
) {
    MalMapObject *map = mal_value_to_map_object(iterator->target);
    MalMapIter iter = {.storage = map->entries, .index = (usize) iterator->index};
    bool keys = key_out != nullptr;
    if (!(keys ? mal_map_iter_next_member(&iter, key_out, mapped_out)
               : mal_map_iter_next_value(&iter, mapped_out))) {
        iterator->done = true;
        mal_iterator_object_release_collection_pin(iterator);
        if (keys) *key_out = mal_value_new_undefined();
        *mapped_out = mal_value_new_undefined();
        *done_out = true;
        return;
    }

    iterator->index = (u64) iter.index;
    mal_iterator_object_pin_collection(iterator);
    mal_perf_collection_iteration_step(map);
    *done_out = false;
}

static bool mal_builtin_iterator_map_advance(
    MalVm *vm, MalIteratorObject *iterator, MalValue *value_out, bool *done_out
) {
    MalValue key;
    MalValue mapped;
    mal_builtin_iterator_map_take_entry(
        iterator, iterator->kind == MAL_ITERATOR_MAP_VALUES ? nullptr : &key, &mapped, done_out);
    if (*done_out) {
        *value_out = mal_value_new_undefined();
        return true;
    }

    switch (iterator->kind) {
        case MAL_ITERATOR_MAP_KEYS:
            *value_out = key;
            return true;
        case MAL_ITERATOR_MAP_VALUES:
            *value_out = mapped;
            return true;
        case MAL_ITERATOR_MAP_ENTRIES:
            *value_out = mal_builtin_iterator_pair(vm, key, mapped);
            return true;
        default:
            *value_out = mal_value_new_undefined();
            *done_out = true;
            return true;
    }
}

static bool mal_builtin_iterator_set_advance(
    MalVm *vm, MalIteratorObject *iterator, MalValue *value_out, bool *done_out
) {
    mal_builtin_iterator_set_take_entry(iterator, value_out, done_out);
    if (!*done_out && iterator->kind == MAL_ITERATOR_SET_ENTRIES) {
        *value_out = mal_builtin_iterator_pair(vm, *value_out, *value_out);
    }
    return true;
}

static bool mal_builtin_iterator_array_advance(
    MalVm *vm, MalIteratorObject *iterator, MalValue *value_out, bool *done_out
) {
    // Fast path: a real array (not an array-like the iterator was .call'd on) reads
    // its live length from the header and a present element straight from the dense
    // vector — no Get calls. A hole or out-of-dense index falls through to the
    // Get-based path so inherited indexed properties remain observable.
    if (mal_value_is_array_object(iterator->target)) {
        MalArrayObject *array = mal_value_to_array_object(iterator->target);
        u64 index = iterator->index;
        if (index >= array->length) {
            iterator->done = true;
            *value_out = mal_value_new_undefined();
            *done_out = true;
            return true;
        }
        if (iterator->kind == MAL_ITERATOR_ARRAY_KEYS) {
            iterator->index++;
            *value_out = mal_ops_number_value((f64) index);
            *done_out = false;
            mal_perf_collection_iteration_step(array);
            return true;
        }
        MalValue element;
        if (mal_array_object_dense_get(array, (u32) index, &element)) {
            iterator->index++;
            *value_out = iterator->kind == MAL_ITERATOR_ARRAY_ENTRIES
                ? mal_builtin_iterator_pair(
                    vm, mal_ops_number_value((f64) index), element)
                : element;
            *done_out = false;
            mal_perf_collection_iteration_step(array);
            return true;
        }
        // Hole / beyond the dense region (still < length): fall through so the
        // Get-based path reads it (prototype-aware → undefined for a clean hole).
    }

    if (mal_value_is_typed_array_object(iterator->target)) {
        MalTypedArrayObject *array =
            mal_value_to_typed_array_object(iterator->target);
        if (mal_typed_array_object_is_out_of_bounds(array)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "TypedArray iterator target is out of bounds");
            return false;
        }
        u64 index = iterator->index;
        if (index >= mal_typed_array_object_length(array)) {
            iterator->done = true;
            *value_out = mal_value_new_undefined();
            *done_out = true;
            return true;
        }
        iterator->index++;
        *done_out = false;
        if (iterator->kind == MAL_ITERATOR_ARRAY_KEYS) {
            *value_out = mal_ops_number_value((f64) index);
            return true;
        }
        MalValue element = mal_typed_array_object_get(vm, array, (u32) index);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
        *value_out = iterator->kind == MAL_ITERATOR_ARRAY_ENTRIES
            ? mal_builtin_iterator_pair(
                vm, mal_ops_number_value((f64) index), element)
            : element;
        return true;
    }

    // Length reads live each step, so growth during iteration is visited.
    MalValue length_value;
    if (!mal_vm_get_property(vm, iterator->target, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_LENGTH), &length_value)) {
        return false;
    }

    f64 length = mal_ops_to_number(length_value);
    if (!(length > 0)) {
        length = 0;
    }

    if ((f64) iterator->index >= length) {
        iterator->done = true;
        *value_out = mal_value_new_undefined();
        *done_out = true;
        return true;
    }

    u64 index = iterator->index;
    iterator->index++;
    *done_out = false;

    if (iterator->kind == MAL_ITERATOR_ARRAY_KEYS) {
        *value_out = mal_ops_number_value((f64) index);
        if (mal_value_is_array_object(iterator->target)) {
            mal_perf_collection_iteration_step(
                mal_value_to_array_object(iterator->target));
        }
        return true;
    }

    MalValue element;
    if (!mal_vm_get_property(
        vm,
        iterator->target,
        mal_key_index(index),
        &element
    )) {
        return false;
    }

    if (iterator->kind == MAL_ITERATOR_ARRAY_ENTRIES) {
        *value_out = mal_builtin_iterator_pair(
            vm, mal_ops_number_value((f64) index), element);
        if (mal_value_is_array_object(iterator->target)) {
            mal_perf_collection_iteration_step(
                mal_value_to_array_object(iterator->target));
        }
        return true;
    }

    *value_out = element;
    if (mal_value_is_array_object(iterator->target)) {
        mal_perf_collection_iteration_step(
            mal_value_to_array_object(iterator->target));
    }
    return true;
}

static c16 mal_builtin_iterator_string_unit(
    MalIteratorObject *iterator, MalString *string, usize index
) {
    if (iterator->string_cursor == nullptr) {
        if (string->storage == MAL_STRING_STORAGE_DEPENDENT) {
            index += string->slice_offset;
            string = string->parent;
        }
        return mal_string_flat_code_unit_at(string, index);
    }
    MalStringCursor *cursor = iterator->string_cursor;
    MalStringIterator *frontier = cursor->iterator;
    if (cursor->local == frontier->current.length) {
        MalStringSegment segment;
        if (!mal_string_cursor_segment(cursor, &segment)) abort();
    }
    c16 unit = mal_string_flat_code_unit_at(frontier->current.string,
        frontier->current.offset + cursor->local++);
    cursor->position++;
    return unit;
}

static bool mal_builtin_iterator_string_advance(
    MalVm *vm, MalIteratorObject *iterator, MalValue *value_out, bool *done_out
) {
    MalString *string = mal_value_to_string(iterator->target);
    usize length = mal_string_length(string);
    usize index = (usize) iterator->index;

    if (index >= length) {
        iterator->done = true;
        if (iterator->string_cursor != nullptr) {
            mal_string_cursor_dispose(iterator->string_cursor);
            mal_gc_write_barrier(mal_value_from_heap(&iterator->string_cursor->header));
            iterator->string_cursor = nullptr;
        }
        *value_out = mal_value_new_undefined();
        *done_out = true;
        return true;
    }

    if (iterator->string_cursor == nullptr && string->storage == MAL_STRING_STORAGE_CONS) {
        iterator->string_cursor = mal_string_cursor_new(&vm->heap, string);
        mal_gc_card(&iterator->object.header,
            mal_value_from_heap(&iterator->string_cursor->header));
    }
    c16 units[2] = {mal_builtin_iterator_string_unit(iterator, string, index), 0};
    usize count = 1;
    if (mal_utf16_is_lead_surrogate(units[0]) && index + 1 < length) {
        units[1] = mal_builtin_iterator_string_unit(iterator, string, index + 1);
        if (mal_utf16_is_trail_surrogate(units[1])) count = 2;
        else if (iterator->string_cursor != nullptr) {
            // The lookahead can enter the next leaf; leave its first unit pending.
            iterator->string_cursor->local--;
            iterator->string_cursor->position--;
        }
    }

    iterator->index += count;
    *done_out = false;
    *value_out = mal_value_from_string(
        count == 1
            ? mal_intrinsic_code_unit(vm, units[0])
            : mal_string_new_copy(&vm->heap, units, count)
    );
    return true;
}

/**
 * Advance a builtin iterator one step, writing (value, done) without allocating a
 * result object. Dispatches on the iterator's own kind (no family check — callers
 * have already established the receiver matches). Returns false with
 * vm->completion set on a throwing access.
 */
static bool mal_builtin_iterator_object_advance(
    MalVm *vm, MalIteratorObject *iterator, MalValue *value_out, bool *done_out
) {
    if (iterator->done) {
        *value_out = mal_value_new_undefined();
        *done_out = true;
        return true;
    }

    switch (iterator->kind) {
        case MAL_ITERATOR_MAP_KEYS:
        case MAL_ITERATOR_MAP_VALUES:
        case MAL_ITERATOR_MAP_ENTRIES:
            return mal_builtin_iterator_map_advance(vm, iterator, value_out, done_out);
        case MAL_ITERATOR_SET_VALUES:
        case MAL_ITERATOR_SET_ENTRIES:
            return mal_builtin_iterator_set_advance(vm, iterator, value_out, done_out);
        case MAL_ITERATOR_ARRAY_KEYS:
        case MAL_ITERATOR_ARRAY_VALUES:
        case MAL_ITERATOR_ARRAY_ENTRIES:
            return mal_builtin_iterator_array_advance(vm, iterator, value_out, done_out);
        case MAL_ITERATOR_STRING_VALUES:
            return mal_builtin_iterator_string_advance(vm, iterator, value_out, done_out);
    }

    *value_out = mal_value_new_undefined();
    *done_out = true;
    return true;
}

/**
 * Shared next() implementation. family_first/family_last bound the iterator
 * kinds each prototype's next accepts, so e.g. %MapIteratorPrototype%.next
 * rejects a Set iterator receiver. Wraps the (value, done) advance core in a
 * result object.
 */
static MalValue mal_builtin_iterator_next(
    MalVm *vm,
    MalValue this_value,
    MalIteratorKind family_first,
    MalIteratorKind family_last,
    const byte *family_name
) {
    if (!mal_value_is_iterator_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, family_name);
        return mal_value_new_undefined();
    }

    MalIteratorObject *iterator = mal_value_to_iterator_object(this_value);
    if (iterator->kind < family_first || iterator->kind > family_last) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, family_name);
        return mal_value_new_undefined();
    }

    MalValue value;
    bool done;
    if (!mal_builtin_iterator_object_advance(vm, iterator, &value, &done)) {
        return mal_value_new_undefined();
    }
    return mal_vm_create_iter_result(vm, value, done);
}

static MalValue mal_builtin_map_iterator_next(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    return mal_builtin_iterator_next(vm, this_value, MAL_ITERATOR_MAP_KEYS, MAL_ITERATOR_MAP_ENTRIES, "Receiver is not a Map iterator");
}

static MalValue mal_builtin_set_iterator_next(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    return mal_builtin_iterator_next(vm, this_value, MAL_ITERATOR_SET_VALUES, MAL_ITERATOR_SET_ENTRIES, "Receiver is not a Set iterator");
}

static MalValue mal_builtin_array_iterator_next(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    return mal_builtin_iterator_next(vm, this_value, MAL_ITERATOR_ARRAY_KEYS, MAL_ITERATOR_ARRAY_ENTRIES, "Receiver is not an Array iterator");
}

// The steps that read no element from a prototype and run no getter.
static MAL_COMPILED_CALL MalValue mal_array_iterator_next_direct_entry(MAL_NATIVE_DIRECT_PARAMETERS) {
    if (!mal_value_is_iterator_object(receiver)) MAL_NATIVE_DECLINE();
    MalIteratorObject *iterator = mal_value_to_iterator_object(receiver);
    if (iterator->kind != MAL_ITERATOR_ARRAY_VALUES || iterator->done ||
        !mal_value_is_array_object(iterator->target)) MAL_NATIVE_DECLINE();
    const MalArrayObject *array = mal_value_to_array_object(iterator->target);
    MalValue element = MAL_VALUE_UNDEFINED;
    bool done = iterator->index >= array->length;
    if (!done && !mal_array_object_dense_get(array, (u32) iterator->index, &element)) MAL_NATIVE_DECLINE();
    iterator->done = done;
    iterator->index += !done;
    return mal_vm_create_iter_result(vm, element, done);
}

static MalValue mal_builtin_string_iterator_next(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    return mal_builtin_iterator_next(vm, this_value, MAL_ITERATOR_STRING_VALUES, MAL_ITERATOR_STRING_VALUES, "Receiver is not a String iterator");
}

/**
 * The builtin `next` callback installed on the prototype of an iterator of the
 * given kind. `mal_vm_iterator_step` compares an iterator's captured next method
 * against this to decide whether it may advance the iterator directly (bypassing
 * the result-object allocation) — sound only when the method is that exact
 * builtin. Returning the callback keyed on the iterator's OWN kind means a
 * matching pointer also implies the right family, so calling it would not throw.
 */
static MalNativeFunctionCallback mal_builtin_iterator_expected_next(MalIteratorKind kind) {
    switch (kind) {
        case MAL_ITERATOR_MAP_KEYS:
        case MAL_ITERATOR_MAP_VALUES:
        case MAL_ITERATOR_MAP_ENTRIES:
            return mal_builtin_map_iterator_next;
        case MAL_ITERATOR_SET_VALUES:
        case MAL_ITERATOR_SET_ENTRIES:
            return mal_builtin_set_iterator_next;
        case MAL_ITERATOR_ARRAY_KEYS:
        case MAL_ITERATOR_ARRAY_VALUES:
        case MAL_ITERATOR_ARRAY_ENTRIES:
            return mal_builtin_array_iterator_next;
        case MAL_ITERATOR_STRING_VALUES:
            return mal_builtin_string_iterator_next;
    }
    return nullptr;
}

MalIteratorObject *mal_vm_iterator_exact_cursor(
    const MalIteratorRecord *record
) {
    if (!mal_value_is_iterator_object(record->iterator) ||
        !mal_value_is_native_function_object(record->next_method)) {
        return nullptr;
    }
    MalIteratorObject *cursor = mal_value_to_iterator_object(record->iterator);
    if (mal_native_function_object_callback(
            mal_value_to_native_function_object(record->next_method)) !=
        mal_builtin_iterator_expected_next(cursor->kind)) {
        return nullptr;
    }
    return cursor;
}

MalIteratorObject *mal_vm_iterator_protocol_cursor(
    const MalIteratorRecord *record, MalIteratorCursorProtocol protocol
) {
    MalIteratorObject *iterator = mal_vm_iterator_exact_cursor(record);
    if (iterator == nullptr) return nullptr;
    switch (protocol) {
        case MAL_ITERATOR_CURSOR_ARRAY_VALUES:
            return iterator->kind == MAL_ITERATOR_ARRAY_VALUES &&
                    mal_value_is_array_object(iterator->target)
                ? iterator
                : nullptr;
        case MAL_ITERATOR_CURSOR_STRING_VALUES:
            return iterator->kind == MAL_ITERATOR_STRING_VALUES &&
                    mal_value_is_string(iterator->target)
                ? iterator
                : nullptr;
        case MAL_ITERATOR_CURSOR_TYPED_ARRAY_VALUES:
            return iterator->kind == MAL_ITERATOR_ARRAY_VALUES &&
                    mal_value_is_typed_array_object(iterator->target)
                ? iterator
                : nullptr;
        case MAL_ITERATOR_CURSOR_MAP:
        case MAL_ITERATOR_CURSOR_SET:
        case MAL_ITERATOR_CURSOR_MAP_OR_SET:
            if (protocol != MAL_ITERATOR_CURSOR_SET &&
                iterator->kind >= MAL_ITERATOR_MAP_KEYS &&
                iterator->kind <= MAL_ITERATOR_MAP_ENTRIES &&
                mal_value_is_map_object(iterator->target)) {
                return iterator;
            }
            if (protocol != MAL_ITERATOR_CURSOR_MAP &&
                iterator->kind >= MAL_ITERATOR_SET_VALUES &&
                iterator->kind <= MAL_ITERATOR_SET_ENTRIES &&
                mal_value_is_set_object(iterator->target)) {
                return iterator;
            }
            return nullptr;
    }
    return nullptr;
}

static inline bool mal_vm_may_have_own_iterator_properties(const MalObject *object) {
    return mal_object_shape(object)->inline_count != 0 || mal_object_overflow(object) != nullptr;
}

// A row hint names a position, not a receiver or a value. Validate the symbol
// on every use so replacements, accessors and a different receiver stay observable.
static MalPropertyReadKind mal_vm_own_iterator_method(
    MalVm *vm, const MalObject *object, MalValue *method_out
) {
    const MalTable *table = mal_object_overflow(object);
    MalKey key = mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ITERATOR);
    MalValue value;
    u8 flags;
    if (table == nullptr || !mal_table_identity_hint_read(table, vm->iterator_symbol_entry_hint,
            MAL_TABLE_SYMBOL | (key.value & MAKS_PTR), &value, &flags)) {
        MalPropertyLookup own = mal_object_get_own(object, key);
        if (!own.present) return MAL_PROPERTY_READ_MISSING;
        vm->iterator_symbol_entry_hint = own.entry;
        flags = own.desc.flags;
        value = own.desc.value;
    }
    if (flags & MAL_PROPERTY_ACCESSOR) return MAL_PROPERTY_READ_ACCESSOR;
    if (method_out != nullptr) *method_out = value;
    return MAL_PROPERTY_READ_DATA;
}

bool mal_vm_deferred_array_values_begin(
    MalVm *vm, MalValue source, MalDeferredValuesCursor *cursor
) {
    cursor->active = false;
    if (!mal_value_is_array_object(source)) return false;
    MalObject *object = mal_value_to_object(source);
    // The protector covers Array.prototype @@iterator and ArrayIterator next/return.
    if (!mal_vm_array_iteration_intact(vm) ||
        mal_object_prototype(object) !=
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]) ||
        (mal_vm_may_have_own_iterator_properties(object) &&
         mal_vm_own_iterator_method(vm, object, nullptr) != MAL_PROPERTY_READ_MISSING)) {
        return false;
    }
    cursor->index = 0;
    cursor->done = false;
    cursor->string = false;
    cursor->collection = false;
    cursor->pinned = false;
    cursor->active = true;
    MAL_OPERATION_CONVERT(vm, source);
    mal_perf_collection_iteration_start(mal_value_to_array_object(source));
    return true;
}

bool mal_vm_deferred_values_begin(
    MalVm *vm, MalValue source, MalDeferredValuesCursor *cursor
) {
    if (!mal_value_is_string(source)) return mal_vm_deferred_array_values_begin(vm, source, cursor);
    cursor->active = false;
    // A rope keeps the ordinary iterator, whose leaf cursor avoids rescanning its spine.
    if (!mal_vm_string_iteration_intact(vm) ||
        mal_value_to_string(source)->storage == MAL_STRING_STORAGE_CONS) {
        return false;
    }
    cursor->index = 0;
    cursor->done = false;
    cursor->string = true;
    cursor->collection = false;
    cursor->pinned = false;
    cursor->active = true;
    MAL_PERF_COUNT(iterator_deferred_string_begins);
    return true;
}

static bool mal_vm_default_iterator_kind(
    MalVm *vm, MalValue value, MalIteratorKind *kind_out, MalValue *own_method);

bool mal_vm_deferred_iterable_values_begin_slow(
    MalVm *vm, MalValue source, MalDeferredValuesCursor *cursor
) {
    MalIteratorKind kind;
    if ((!mal_value_is_set_object(source) && !mal_value_is_map_object(source)) ||
        !mal_vm_default_iterator_kind(vm, source, &kind, nullptr)) {
        return mal_vm_deferred_values_begin(vm, source, cursor);
    }
    cursor->index = 0;
    cursor->done = false;
    cursor->string = false;
    cursor->collection = true;
    cursor->pinned = false;
    cursor->active = true;
    MAL_OPERATION_CONVERT(vm, source);
    mal_perf_collection_iteration_start(mal_value_to_object(source));
    return true;
}

// Done and close release the pin as an exhausted iterator does, compacting the
// storage once no other cursor holds it.
static void mal_vm_deferred_collection_release(
    MalValue source, MalDeferredValuesCursor *cursor
) {
    if (!cursor->pinned) return;
    cursor->pinned = false;
    if (mal_value_is_set_object(source)) {
        MalSetObject *set = mal_value_to_set_object(source);
        mal_set_storage_unpin(mal_set_storage(set));
        mal_set_object_compact(set);
    } else {
        MalMapObject *map = mal_value_to_map_object(source);
        mal_map_storage_unpin(map->entries);
        mal_map_object_compact(map);
    }
}

static inline bool mal_vm_deferred_map_take_entry(
    MalValue source, MalDeferredValuesCursor *cursor, MalValue *key_out, MalValue *value_out
) {
    MalMapObject *map = mal_value_to_map_object(source);
    MalMapIter iter = {.storage = map->entries, .index = (usize) cursor->index};
    if (!mal_map_iter_next_member(&iter, key_out, value_out)) return false;
    cursor->index = (u64) iter.index;
    if (!cursor->pinned) {
        mal_map_storage_pin(map->entries);
        cursor->pinned = true;
    }
    mal_perf_collection_iteration_step(map);
    return true;
}

bool mal_vm_deferred_collection_values_step(
    MalVm *vm, MalValue source, MalDeferredValuesCursor *cursor,
    MalValue *value_out, bool *done_out
) {
    if (!cursor->done) {
        if (mal_value_is_set_object(source)) {
            if (mal_vm_deferred_values_try_step(vm, source, cursor, value_out, done_out)) {
                return true;
            }
        } else {
            MalValue key;
            MalValue mapped;
            if (mal_vm_deferred_map_take_entry(source, cursor, &key, &mapped)) {
                // As in the iterator's advance, the unrooted key and value need the
                // native next's collection suppression across the pair allocation.
                vm->gc_native_frames++;
                *value_out = mal_builtin_iterator_pair(vm, key, mapped);
                vm->gc_native_frames--;
                *done_out = false;
                return true;
            }
        }
        cursor->done = true;
        mal_vm_deferred_collection_release(source, cursor);
    }
    *value_out = mal_value_new_undefined();
    *done_out = true;
    return true;
}

bool mal_vm_deferred_string_values_step(
    MalVm *vm, MalValue string_value, MalDeferredValuesCursor *cursor,
    MalValue *value_out, bool *done_out
) {
    const MalString *string = mal_value_to_string(string_value);
    usize length = mal_string_length(string);
    if (cursor->done || cursor->index >= length) {
        cursor->done = true;
        *value_out = mal_value_new_undefined();
        *done_out = true;
        return true;
    }
    usize index = (usize) cursor->index;
    usize offset = 0;
    if (string->storage == MAL_STRING_STORAGE_DEPENDENT) {
        offset = string->slice_offset;
        string = string->parent;
    }
    c16 units[2] = {mal_string_flat_code_unit_at(string, offset + index), 0};
    usize count = 1;
    if (mal_utf16_is_lead_surrogate(units[0]) && index + 1 < length) {
        units[1] = mal_string_flat_code_unit_at(string, offset + index + 1);
        if (mal_utf16_is_trail_surrogate(units[1])) count = 2;
    }
    *value_out = mal_value_from_string(
        count == 1 ? mal_intrinsic_code_unit(vm, units[0])
                   : mal_string_new_copy(&vm->heap, units, count));
    cursor->index = index + count;
    *done_out = false;
    return true;
}

bool mal_vm_deferred_array_values_get(
    MalVm *vm, MalValue array, u64 index, MalValue *value_out
) {
    if (!mal_vm_get_property(vm, array, mal_key_index(index), value_out)) {
        return false;
    }
    mal_perf_collection_iteration_step(mal_value_to_array_object(array));
    return true;
}

bool mal_vm_deferred_values_close(
    MalVm *vm,
    MalValue source,
    MalDeferredValuesCursor *cursor,
    bool normal
) {
    if (cursor->collection) {
        // A materialized iterator takes its own pin before the cursor drops its pin.
        if (mal_vm_collection_iteration_intact(vm)) {
            mal_vm_deferred_collection_release(source, cursor);
            return true;
        }
        MalValue roots[1] = {mal_vm_new_builtin_iterator(
            vm,
            mal_value_is_set_object(source) ? MAL_ITERATOR_SET_VALUES : MAL_ITERATOR_MAP_ENTRIES,
            source)};
        MalRootSpan roots_span;
        mal_gc_root(&roots_span, roots, 1);
        MalIteratorObject *iterator = mal_value_to_iterator_object(roots[0]);
        iterator->index = cursor->index;
        iterator->done = cursor->done;
        if (cursor->done) mal_iterator_object_release_collection_pin(iterator);
        mal_vm_deferred_collection_release(source, cursor);
        MalIteratorRecord record = {.iterator = roots[0], .next_method = mal_value_new_undefined()};
        bool ok = true;
        if (normal) {
            ok = mal_vm_iterator_close_normal(vm, &record);
        } else {
            mal_vm_iterator_close(vm, &record);
        }
        mal_gc_unroot(&roots_span);
        return ok;
    }
    // Only the close looks `return` up again; an intact protector proves it absent.
    if (cursor->string ? mal_vm_string_iteration_intact(vm) : mal_vm_array_iteration_intact(vm)) {
        return true;
    }
    MAL_PERF_COUNT(iterator_deferred_array_materializations);
    MalValue roots[1] = {mal_vm_new_builtin_iterator(
        vm, cursor->string ? MAL_ITERATOR_STRING_VALUES : MAL_ITERATOR_ARRAY_VALUES, source)};
    MalRootSpan roots_span;
    mal_gc_root(&roots_span, roots, 1);
    MalIteratorObject *iterator = mal_value_to_iterator_object(roots[0]);
    iterator->index = cursor->index;
    iterator->done = cursor->done;
    MalIteratorRecord record = {.iterator = roots[0], .next_method = mal_value_new_undefined()};
    bool ok = true;
    if (normal) {
        ok = mal_vm_iterator_close_normal(vm, &record);
    } else {
        mal_vm_iterator_close(vm, &record);
    }
    mal_gc_unroot(&roots_span);
    return ok;
}

bool mal_vm_iterator_step_protocol_cursor(
    MalVm *vm,
    MalIteratorObject *cursor,
    const MalIteratorRecord *record,
    MalValue *value_out,
    bool *done_out
) {
#if MAL_REALMS
    // Allocations and errors belong to captured next, not the iterator's creation realm.
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, record->next_method));
#else
    (void) record;
#endif
    // Advance retains unrooted intermediates under native next's GC suppression.
    vm->gc_native_frames++;
    bool ok = mal_builtin_iterator_object_advance(vm, cursor, value_out, done_out);
    vm->gc_native_frames--;
#if MAL_REALMS
    mal_vm_realm_switch_to(vm, saved_realm);
#endif
    return ok;
}

void mal_vm_iterator_step_map_entries_cursor(
    MalIteratorObject *cursor,
    MalValue *key_out,
    MalValue *value_out,
    bool *done_out
) {
    assert(cursor->kind == MAL_ITERATOR_MAP_ENTRIES);
    assert(mal_value_is_map_object(cursor->target));
    if (cursor->done) {
        *key_out = mal_value_new_undefined();
        *value_out = mal_value_new_undefined();
        *done_out = true;
        return;
    }
    mal_builtin_iterator_map_take_entry(cursor, key_out, value_out, done_out);
}

void mal_vm_iterator_step_set_values_cursor(
    MalIteratorObject *cursor,
    MalValue *value_out,
    bool *done_out
) {
    assert(cursor->kind == MAL_ITERATOR_SET_VALUES);
    assert(mal_value_is_set_object(cursor->target));
    if (cursor->done) {
        *value_out = mal_value_new_undefined();
        *done_out = true;
        return;
    }
    mal_builtin_iterator_set_take_entry(cursor, value_out, done_out);
}

static bool mal_vm_iterator_entry_pair_done(
    MalValue *first_out, MalValue *second_out, bool *done_out
) {
    *first_out = mal_value_new_undefined();
    *second_out = mal_value_new_undefined();
    *done_out = true;
    return true;
}

static inline __attribute__((always_inline)) bool mal_vm_iterator_cursor_entry_pair(
    MalVm *vm,
    const MalIteratorRecord *record,
    MalIteratorObject *cursor,
    MalValue *first_out,
    MalValue *second_out,
    bool *done_out
) {
    switch (cursor->kind) {
        case MAL_ITERATOR_MAP_ENTRIES:
            if (!mal_value_is_map_object(cursor->target)) return false;
            if (cursor->done) return mal_vm_iterator_entry_pair_done(first_out, second_out, done_out);
            mal_builtin_iterator_map_take_entry(cursor, first_out, second_out, done_out);
            return true;
        case MAL_ITERATOR_SET_ENTRIES:
            if (!mal_value_is_set_object(cursor->target)) return false;
            if (cursor->done) return mal_vm_iterator_entry_pair_done(first_out, second_out, done_out);
            mal_builtin_iterator_set_take_entry(cursor, first_out, done_out);
            *second_out = *first_out;
            return true;
        case MAL_ITERATOR_ARRAY_ENTRIES: {
            if (!mal_value_is_array_object(cursor->target)) return false;
#if MAL_REALMS
            // A sparse element Get can throw in the captured next method's realm.
            if (mal_vm_callee_realm(vm, record->next_method) != vm->current_realm) {
                return false;
            }
#else
            (void) record;
#endif
            if (cursor->done) return mal_vm_iterator_entry_pair_done(first_out, second_out, done_out);
            MalArrayObject *array = mal_value_to_array_object(cursor->target);
            u64 index = cursor->index;
            if (index >= array->length) {
                cursor->done = true;
                return mal_vm_iterator_entry_pair_done(first_out, second_out, done_out);
            }
            cursor->index++;
            MalValue element;
            if (!mal_array_object_dense_get(array, (u32) index, &element) &&
                !mal_vm_get_property(vm, cursor->target, mal_key_index(index), &element)) {
                return false;
            }
            *first_out = mal_ops_number_value((f64) index);
            *second_out = element;
            *done_out = false;
            return true;
        }
        default:
            return false;
    }
}

bool mal_vm_iterator_step_collection_entry_pair(
    MalVm *vm,
    const MalIteratorRecord *record,
    MalValue *first_out,
    MalValue *second_out,
    bool *done_out
) {
    MalIteratorObject *cursor = mal_vm_iterator_exact_cursor(record);
    return cursor != nullptr &&
        mal_vm_iterator_cursor_entry_pair(vm, record, cursor, first_out, second_out, done_out);
}

static inline __attribute__((always_inline)) bool mal_vm_array_take_element_pair(
    MalVm *vm,
    MalArrayObject *array,
    u64 *index_inout,
    MalValue *first_out,
    MalValue *second_out,
    bool *done_out
) {
    u64 index = *index_inout;
    MalValue element;
    bool first_done;
    bool second_done;
    if (index >= array->length ||
        !mal_array_object_dense_get(array, (u32) index, &element) ||
        !mal_builtin_array_pair_destructure_try(
            vm, element, first_out, &first_done, second_out, &second_done) ||
        second_done) {
        return false;
    }
    *index_inout = index + 1;
    mal_perf_collection_iteration_step(array);
    *done_out = false;
    return true;
}

bool mal_vm_deferred_values_entry_pair_step(
    MalVm *vm,
    MalValue source,
    MalDeferredValuesCursor *cursor,
    MalValue *first_out,
    MalValue *second_out,
    bool *done_out
) {
    if (cursor->collection) {
        if (!mal_value_is_map_object(source)) return false;
        if (!cursor->done && !mal_vm_deferred_map_take_entry(source, cursor, first_out, second_out)) {
            cursor->done = true;
            mal_vm_deferred_collection_release(source, cursor);
        }
        *done_out = cursor->done;
        return true;
    }
    return !cursor->done && !cursor->string &&
        mal_vm_array_take_element_pair(
            vm, mal_value_to_array_object(source), &cursor->index,
            first_out, second_out, done_out);
}

static MalValue mal_builtin_iterator_prototype_iterator(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) vm;
    (void) args;
    (void) arg_count;
    return this_value;
}

/** %IteratorPrototype%[@@dispose] closes an iterator and discards its result. */
static MalValue mal_builtin_iterator_prototype_dispose(
    MalVm *vm,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count,
    MalValue new_target,
    MalValue callee
) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;

    MalValue return_method;
    if (!mal_vm_get_property(
            vm,
            this_value,
            mal_intrinsic_string_key(vm, "return"),
            &return_method)) {
        return mal_value_new_undefined();
    }
    if (mal_value_is_nil(return_method)) {
        return mal_value_new_undefined();
    }
    if (!mal_value_is_callable(return_method)) {
        mal_vm_throw_error(
            vm,
            MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Iterator return is not a function"
        );
        return mal_value_new_undefined();
    }
    MalCompletion completion =
        mal_vm_call_value(vm, return_method, this_value, nullptr, 0);
    return completion.kind == MAL_COMPLETION_NORMAL
        ? mal_value_new_undefined()
        : completion.value;
}

// Own protocol methods are read afresh. Only inherited data from watched
// prototypes can be reused while the iterator-lookups protector holds.
static bool mal_vm_try_get_iterator_method(
    MalVm *vm, MalValue receiver, MalKey key, const byte *static_name, MalValue *value_out
) {
    if (!mal_vm_iterator_lookups_intact(vm)) return false;
    const MalObject *prototype;
    if (mal_value_is_string(receiver)) {
        // String exotic own keys are indices and "length".
        if (key.kind != MAL_KEY_SYMBOL) return false;
        prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_STRING_PROTOTYPE]);
    } else {
        bool generator = mal_value_is_heap_type(receiver, MAL_HEAP_GENERATOR_OBJECT);
        if (!generator &&
            !mal_value_is_heap_type(receiver, MAL_HEAP_ARRAY_OBJECT) &&
            !mal_value_is_heap_type(receiver, MAL_HEAP_MAP_OBJECT) &&
            !mal_value_is_heap_type(receiver, MAL_HEAP_SET_OBJECT) &&
            !mal_value_is_heap_type(receiver, MAL_HEAP_ITERATOR_OBJECT) &&
            !mal_value_is_heap_type(receiver, MAL_HEAP_OBJECT)) {
            return false;
        }
        MalObject *object = mal_value_to_object(receiver);
        if (mal_vm_may_have_own_iterator_properties(object)) {
            if (static_name == nullptr) {
                MalPropertyReadKind own = mal_vm_own_iterator_method(vm, object, value_out);
                if (own != MAL_PROPERTY_READ_MISSING) return own == MAL_PROPERTY_READ_DATA;
            } else {
                MalPropertyLookup own = mal_object_get_own_static(vm, object, static_name);
                if (own.present) {
                    if (own.desc.flags & MAL_PROPERTY_ACCESSOR) return false;
                    *value_out = own.desc.value;
                    return true;
                }
            }
        }
        prototype = mal_object_prototype(object);
        // A generator first inherits from its function's ordinary prototype object,
        // which nothing watches, so that one object is checked on every lookup.
        if (generator && prototype != nullptr && !prototype->watched_method_proto) {
            if (prototype->header.type != MAL_HEAP_OBJECT ||
                (mal_vm_may_have_own_iterator_properties(prototype) && mal_object_get_own(prototype, key).present)) {
                return false;
            }
            prototype = mal_object_prototype(prototype);
        }
    }
    if (prototype == nullptr || !prototype->watched_method_proto) return false;
    // Entries are overwritten but never emptied, so an empty slot ends the search.
    // One for-of reads both @@iterator and next from the same prototype; the probe
    // window keeps such keys from evicting each other when they share a home slot.
    u64 hash = ((u64) (uptr) prototype >> 4) ^ (key.value * UINT64_C(0x9e3779b97f4a7c15));
    u32 home = (u32) (hash ^ (hash >> 32));
    MalWatchedLookupEntry *entry = nullptr;
    for (u32 probe = 0; probe < MAL_WATCHED_LOOKUP_CACHE_PROBES; probe++) {
        MalWatchedLookupEntry *candidate = &vm->watched_lookup_cache[
            (home + probe) & (MAL_WATCHED_LOOKUP_CACHE_CAPACITY - 1)];
        if (candidate->prototype == prototype && candidate->key == key.value) {
            *value_out = candidate->value;
            return true;
        }
        if (candidate->prototype == nullptr) {
            entry = candidate;
            break;
        }
    }
    if (entry == nullptr) {
        entry = &vm->watched_lookup_cache[home & (MAL_WATCHED_LOOKUP_CACHE_CAPACITY - 1)];
    }
    MalValue value = mal_value_new_undefined();
    for (MalObject *cursor = (MalObject *) prototype; cursor != nullptr;
         cursor = mal_object_prototype(cursor)) {
        if (!cursor->watched_method_proto) return false;
        MalPropertyLookup own = mal_object_get_own(cursor, key);
        if (own.present) {
            if (own.desc.flags & MAL_PROPERTY_ACCESSOR) return false;
            value = own.desc.value;
            break;
        }
    }
    *entry = (MalWatchedLookupEntry) {.prototype = prototype, .key = key.value, .value = value};
    *value_out = value;
    return true;
}

/** Whether no prototype before the intrinsic one has an @@iterator of its own. */
static bool mal_vm_class_inherits_iteration(
    MalVm *vm, const MalObject *head, const MalObject *intrinsic
) {
    const u64 epoch = vm->isolate->prototype_chain_epoch;
    if (vm->iterated_class.prototype == head && vm->iterated_class.intrinsic == intrinsic &&
        vm->iterated_class.chain_epoch == epoch && vm->iterated_class.heap_epoch == vm->heap.epoch &&
        epoch != 0) return true;
    for (const MalObject *at = head; at != intrinsic; at = mal_object_prototype(at)) {
        if (at == nullptr || at->header.type != MAL_HEAP_OBJECT ||
            (mal_vm_may_have_own_iterator_properties(at) &&
             mal_vm_own_iterator_method(vm, at, nullptr) != MAL_PROPERTY_READ_MISSING)) return false;
    }
    vm->iterated_class.prototype = head;
    vm->iterated_class.intrinsic = intrinsic;
    vm->iterated_class.chain_epoch = epoch;
    vm->iterated_class.heap_epoch = vm->heap.epoch;
    return true;
}

/**
 * The builtin iterator kind `value[@@iterator]()` creates while its iteration
 * protector holds: an Array, Set, or Map on its own realm's intrinsic prototype
 * without an own @@iterator still has the default method.
 */
static bool mal_vm_default_iterator_kind(
    MalVm *vm, MalValue value, MalIteratorKind *kind_out, MalValue *own_method
) {
    MalIntrinsic prototype_slot;
    MalIteratorKind kind;
    if (mal_value_is_array_object(value)) {
        prototype_slot = MAL_INTRINSIC_ARRAY_PROTOTYPE;
        kind = MAL_ITERATOR_ARRAY_VALUES;
    } else if (mal_value_is_set_object(value)) {
        prototype_slot = MAL_INTRINSIC_SET_PROTOTYPE;
        kind = MAL_ITERATOR_SET_VALUES;
    } else if (mal_value_is_map_object(value)) {
        prototype_slot = MAL_INTRINSIC_MAP_PROTOTYPE;
        kind = MAL_ITERATOR_MAP_ENTRIES;
    } else {
        return false;
    }
    if (kind == MAL_ITERATOR_ARRAY_VALUES ? !mal_vm_array_iteration_intact(vm)
                                          : !mal_vm_collection_iteration_intact(vm)) {
        return false;
    }
    MalObject *object = mal_value_to_object(value);
    const MalObject *prototype = mal_object_prototype(object);
    const MalObject *intrinsic = mal_value_to_object(vm->intrinsics[prototype_slot]);
    if (prototype != intrinsic) {
        if (kind == MAL_ITERATOR_ARRAY_VALUES) return false;
        // A collection subclass can inherit the same protocol as a bare Map or Set.
        if (!mal_vm_class_inherits_iteration(vm, prototype, intrinsic)) return false;
        prototype = intrinsic;
    }
    if (prototype == nullptr || !prototype->watched_method_proto) return false;
    if (mal_vm_may_have_own_iterator_properties(object) &&
        mal_vm_own_iterator_method(vm, object, own_method) != MAL_PROPERTY_READ_MISSING) {
        return false;
    }
    *kind_out = kind;
    return true;
}

static bool mal_vm_iterator_record_from(
    MalVm *vm, MalValue iterator, MalIteratorRecord *record_out
) {
    MalValue roots[2] = {iterator, mal_value_new_undefined()};
    MalRootSpan roots_span;
    mal_gc_root(&roots_span, roots, 2);
    MalKey next_key = mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_NEXT);
    if (!mal_vm_try_get_iterator_method(
            vm, roots[0], next_key, (const byte *) "next", &roots[1]) &&
        !mal_vm_get_property(vm, roots[0], next_key, &roots[1])) {
        mal_gc_unroot(&roots_span);
        return false;
    }

    record_out->iterator = roots[0];
    record_out->next_method = roots[1];
    mal_gc_unroot(&roots_span);

    return true;
}

bool mal_vm_generator_prototype_iterates_itself(MalVm *vm, const MalObject *prototype) {
    if (!mal_vm_generator_protocol_intact(vm)) return false;
    const MalObject *intrinsic = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_GENERATOR_PROTOTYPE]);
    return prototype == intrinsic ||
        (prototype != nullptr && prototype->header.type == MAL_HEAP_OBJECT &&
            !mal_vm_may_have_own_iterator_properties(prototype) &&
            mal_object_prototype(prototype) == intrinsic);
}

/* Both the instance and its private prototype can shadow the intrinsic methods. */
static bool mal_vm_generator_iterator_record(MalVm *vm, MalValue value, MalIteratorRecord *record_out) {
    if (!mal_value_is_heap_type(value, MAL_HEAP_GENERATOR_OBJECT)) return false;
    const MalObject *object = mal_value_to_object(value);
    if (mal_vm_may_have_own_iterator_properties(object) ||
        !mal_vm_generator_prototype_iterates_itself(vm, mal_object_prototype(object))) return false;
    *record_out = (MalIteratorRecord) {
        .iterator = value,
        .next_method = vm->intrinsics[MAL_INTRINSIC_GENERATOR_PROTOTYPE_NEXT],
    };
    return true;
}

bool mal_vm_get_iterator_with_error(
    MalVm *vm, MalValue value, MalIteratorRecord *record_out,
    MalIteratorTypeError report, MalValue context
) {
    if (report != nullptr && mal_value_is_nil(value)) {
        report(vm, value, context);
        return false;
    }
    MAL_OPERATION_CONVERT(vm, value);
    if (mal_vm_generator_iterator_record(vm, value, record_out)) return true;
    // The default method only creates the builtin iterator, so skip its lookup and call.
    MalIteratorKind kind;
    MalValue method = MAL_VALUE_EMPTY;
    if (mal_vm_default_iterator_kind(vm, value, &kind, &method)) {
        MalRootSpan value_span;
        mal_gc_root(&value_span, &value, 1);
        MalValue iterator = mal_vm_new_builtin_iterator(vm, kind, value);
        mal_gc_unroot(&value_span);
        return mal_vm_iterator_record_from(vm, iterator, record_out);
    }
    if (method == MAL_VALUE_EMPTY) {
        if (!mal_vm_get_iterator_method(vm, value, &method)) return false;
    } else {
        MAL_PERF_COUNT(iterator_method_cached_lookups);
    }
    if (report != nullptr && !mal_value_is_callable(method)) {
        report(vm, value, context);
        return false;
    }
    return mal_vm_get_iterator_from_method(vm, value, method, record_out);
}

bool mal_vm_get_iterator(MalVm *vm, MalValue value, MalIteratorRecord *record_out) {
    return mal_vm_get_iterator_with_error(vm, value, record_out, nullptr, MAL_VALUE_UNDEFINED);
}

bool mal_vm_get_iterator_method(MalVm *vm, MalValue value, MalValue *method_out) {
    MAL_OPERATION_CONVERT(vm, value);
    MalKey key = mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ITERATOR);
    if (mal_vm_try_get_iterator_method(vm, value, key, nullptr, method_out)) {
        MAL_PERF_COUNT(iterator_method_cached_lookups);
        return true;
    }
    return mal_vm_get_property(vm, value, key, method_out);
}

bool mal_vm_get_iterator_from_method(
    MalVm *vm, MalValue value, MalValue method, MalIteratorRecord *record_out) {
    if (!mal_value_is_callable(method)) {
        mal_error_throw_not_iterable(vm, value);
        return false;
    }

    MAL_OPERATION_CONVERT(vm, value);
    MalValue iterator = value;
    // %IteratorPrototype%[@@iterator], which generators inherit, only returns its receiver.
    if (!mal_value_is_native_function_object(method) ||
        mal_native_function_object_callback(mal_value_to_native_function_object(method)) !=
            mal_builtin_iterator_prototype_iterator) {
        iterator = mal_vm_call_cached_value(vm, method, value, nullptr, 0);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            return false;
        }
    }

    if (!mal_value_is_object(iterator)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Result of the Symbol.iterator method is not an object");
        return false;
    }

    return mal_vm_iterator_record_from(vm, iterator, record_out);
}

bool mal_vm_builtin_iterator_size_hint(
    const MalIteratorRecord *record, usize *size_out
) {
    if (!mal_value_is_iterator_object(record->iterator) ||
        !mal_value_is_native_function_object(record->next_method)) {
        return false;
    }

    MalIteratorObject *iterator = mal_value_to_iterator_object(record->iterator);
    if (iterator->done ||
        mal_native_function_object_callback(
            mal_value_to_native_function_object(record->next_method)) !=
            mal_builtin_iterator_expected_next(iterator->kind)) {
        return false;
    }

    switch (iterator->kind) {
        case MAL_ITERATOR_ARRAY_KEYS:
        case MAL_ITERATOR_ARRAY_VALUES:
        case MAL_ITERATOR_ARRAY_ENTRIES:
            if (mal_value_is_array_object(iterator->target)) {
                usize length = mal_array_object_length(
                    mal_value_to_array_object(iterator->target));
                *size_out = iterator->index < length
                    ? length - (usize) iterator->index
                    : 0;
                return true;
            }
            if (mal_value_is_typed_array_object(iterator->target)) {
                MalTypedArrayObject *array =
                    mal_value_to_typed_array_object(iterator->target);
                if (mal_typed_array_object_is_out_of_bounds(array)) {
                    return false;
                }
                usize length = mal_typed_array_object_length(array);
                *size_out = iterator->index < length
                    ? length - (usize) iterator->index
                    : 0;
                return true;
            }
            return false;
        case MAL_ITERATOR_MAP_KEYS:
        case MAL_ITERATOR_MAP_VALUES:
        case MAL_ITERATOR_MAP_ENTRIES:
            if (iterator->index != 0 ||
                !mal_value_is_map_object(iterator->target)) {
                return false;
            }
            *size_out = mal_map_object_size(
                mal_value_to_map_object(iterator->target));
            return true;
        case MAL_ITERATOR_SET_VALUES:
        case MAL_ITERATOR_SET_ENTRIES:
            if (iterator->index != 0 ||
                !mal_value_is_set_object(iterator->target)) {
                return false;
            }
            *size_out = mal_set_object_size(
                mal_value_to_set_object(iterator->target));
            return true;
        case MAL_ITERATOR_STRING_VALUES: {
            usize length = mal_string_length(
                mal_value_to_string(iterator->target));
            *size_out = iterator->index < length
                ? length - (usize) iterator->index
                : 0;
            return true;
        }
    }

    return false;
}

static bool mal_vm_collection_drain_reserve(MalArrayObject *array, usize count) {
    u32 start = array->length;
    if (array->dense_deopted || !array->object.extensible || !array->length_writable ||
        array->dense_count != start || count > UINT32_MAX - start) return false;
    if (start == 0 && array->capacity == 0)
        return mal_array_object_fresh_dense_reserve_exact(array, (u32) count);
    return mal_array_object_dense_reserve(array, start + (u32) count);
}

// Only primitive strings admitted by the iteration protector can skip the protocol.
static const MalString *mal_vm_latin1_iterator_string(MalVm *vm, MalValue source) {
    if (!mal_vm_string_iteration_intact(vm)) return nullptr;
    const MalString *string = mal_value_to_string(source);
    if (string->length == 0 || string->latin1 ||
        (string->storage == MAL_STRING_STORAGE_DEPENDENT && string->parent->latin1)) return string;
    return nullptr;
}

static inline __attribute__((always_inline)) void mal_vm_latin1_iterator_values(
    MalVm *vm, MalArrayObject *array, MalValue *out, MalStringSegment segment
) {
    for (usize index = 0; index < segment.length; index++) {
        // A leaf widened after a rope recorded its encoding still contains Latin-1 text.
        u8 unit = (u8) mal_string_segment_code_unit_at(&segment, index);
        MalString *character = vm->code_unit_strings[unit];
        if (character == nullptr) character = mal_intrinsic_code_unit(vm, unit);
        MalValue value = mal_value_from_string(character);
        out[index] = value;
        mal_perf_array_element_write(array, value);
    }
}

static __attribute__((noinline)) void mal_vm_latin1_iterator_rope_values(
    MalVm *vm, MalArrayObject *array, MalValue *out, const MalString *string
) {
    MalStringIterator iterator;
    MalStringSegment segment;
    mal_string_iterator_init(&iterator, string, 0, string->length);
    while (mal_string_iterator_next(&iterator, &segment)) {
        mal_vm_latin1_iterator_values(vm, array, out, segment);
        out += segment.length;
    }
    mal_string_iterator_dispose(&iterator);
}

static void mal_vm_latin1_iterator_fill(
    MalVm *vm, MalArrayObject *array, const MalString *string
) {
    u32 count = string->length;
    if (count == 0) return;
    u32 start = array->dense_count;
    MalValue *out = array->elements + start;
    const u8 *units = mal_string_contiguous_latin1(string);
    // Each cached unit is a permanent atom root, including units filled by a cache miss
    // while the result's tail is still unpublished. Neither call reenters JavaScript.
    if (units != nullptr) {
        mal_vm_latin1_iterator_values(vm, array, out,
            (MalStringSegment) {.latin1 = true, .length = count, .latin1_units = units});
    } else {
        mal_vm_latin1_iterator_rope_values(vm, array, out, string);
    }
    array->dense_pointer_free = false;
    array->dense_count = start + count;
    array->length = start + count;
    mal_gc_remember_if_old(&array->object.header);
    mal_perf_collection_mutation(array);
}

bool mal_vm_append_latin1_string_values(MalVm *vm, MalArrayObject *array, MalValue source) {
    const MalString *string = mal_vm_latin1_iterator_string(vm, source);
    if (string == nullptr || !mal_vm_collection_drain_reserve(array, string->length)) return false;
    mal_vm_latin1_iterator_fill(vm, array, string);
    return true;
}

MalArrayObject *mal_vm_array_from_latin1_string(MalVm *vm, MalValue source) {
    const MalString *string = mal_vm_latin1_iterator_string(vm, source);
    if (string == nullptr || string->length > MAL_ARRAY_DENSE_MAX) return nullptr;

    MalValue roots[] = {source, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalObject *prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]);
    MalArrayObject *array = mal_array_object_new_reserved(&vm->heap, prototype, string->length);
    roots[1] = mal_value_from_array_object(array);
    mal_vm_latin1_iterator_fill(vm, array, string);
    mal_gc_unroot(&span);
    return array;
}

static inline __attribute__((always_inline)) void mal_vm_typed_array_read_all(
    MalValue *out, const byte *data, usize count, MalTypedArrayKind kind
) {
    for (usize at = 0; at < count; at++)
        out[at] = mal_vm_numeric_typed_array_load_at(data, (u32) at, kind, false);
}

/** Append what a cursor has left of a typed array of Numbers. */
static bool mal_vm_typed_array_drain(const MalIteratorObject *cursor, MalArrayObject *array) {
    const MalTypedArrayObject *view = mal_value_to_typed_array_object(cursor->target);
    MalTypedArraySpan span;
    if (mal_typed_array_is_bigint(view->kind) ||
        !mal_typed_array_object_fixed_span(view, &span)) return false;
    usize count = cursor->index < span.length ? span.length - (usize) cursor->index : 0;
    if (!mal_vm_collection_drain_reserve(array, count)) return false;
    if (count == 0) return true;
    // Numbers are no cells, and no tracer looks at the slots until the array has them.
    MalValue *out = array->elements + array->length;
    const byte *data = span.data + (usize) cursor->index * span.element_size;
    switch (span.kind) {
        case MAL_TA_UINT8: mal_vm_typed_array_read_all(out, data, count, MAL_TA_UINT8); break;
        case MAL_TA_INT32: mal_vm_typed_array_read_all(out, data, count, MAL_TA_INT32); break;
        case MAL_TA_FLOAT64: mal_vm_typed_array_read_all(out, data, count, MAL_TA_FLOAT64); break;
        default: mal_vm_typed_array_read_all(out, data, count, span.kind); break;
    }
    array->dense_count += (u32) count;
    array->length = array->dense_count;
    mal_perf_collection_mutation(array);
    return true;
}

bool mal_vm_iterator_drain_collection_scalars(
    const MalIteratorRecord *record, MalArrayObject *array
) {
    MalIteratorObject *cursor = mal_vm_iterator_exact_cursor(record);
    if (cursor == nullptr || cursor->done) return false;
    usize index = (usize) cursor->index;

    bool keys = cursor->kind == MAL_ITERATOR_MAP_KEYS;
    if ((keys || cursor->kind == MAL_ITERATOR_MAP_VALUES) && mal_value_is_map_object(cursor->target)) {
        MalMapObject *map = mal_value_to_map_object(cursor->target);
        MalMapStorage *storage = map->entries;
        usize size = mal_map_object_size(map);
        usize length = mal_map_storage_order_length(storage);
        usize remaining = index < length ? length - index : 0;
        if (!mal_vm_collection_drain_reserve(array, size < remaining ? size : remaining)) return false;
        const MalValue *values = keys ? nullptr : mal_map_storage_dense_values(storage);
        if (values != nullptr && index <= size) {
            if (!mal_array_object_dense_append_many(array, values + index, (u32) (size - index))) return false;
        } else {
            MalMapIter iter = {.storage = storage, .index = index};
            MalValue key;
            MalValue value;
            while (keys ? mal_map_iter_next_member(&iter, &key, &value)
                        : mal_map_iter_next_value(&iter, &value)) {
                mal_array_object_fresh_dense_append_reserved(array, keys ? key : value);
                mal_perf_collection_iteration_step(map);
            }
        }
    } else if (cursor->kind == MAL_ITERATOR_SET_VALUES && mal_value_is_set_object(cursor->target)) {
        MalSetObject *set = mal_value_to_set_object(cursor->target);
        MalSetStorage *storage = mal_set_storage(set);
        usize size = mal_set_object_size(set);
        usize length = mal_set_storage_order_length(storage);
        usize remaining = index < length ? length - index : 0;
        if (!mal_vm_collection_drain_reserve(array, size < remaining ? size : remaining)) return false;
        const MalValue *dense = mal_set_storage_dense_members(storage);
        if (dense != nullptr && index <= size) {
            if (!mal_array_object_dense_append_many(array, dense + index, (u32) (size - index))) return false;
            for (usize at = index; at < size; at++) mal_perf_collection_iteration_step(set);
        } else {
            MalSetIter iter = {.storage = storage, .index = index};
            MalValue key;
            while (mal_set_iter_next_member(&iter, &key)) {
                mal_array_object_fresh_dense_append_reserved(array, key);
                mal_perf_collection_iteration_step(set);
            }
        }
    } else if (cursor->kind == MAL_ITERATOR_ARRAY_VALUES &&
        mal_value_is_typed_array_object(cursor->target)) {
        if (!mal_vm_typed_array_drain(cursor, array)) return false;
    } else {
        return false;
    }
    cursor->done = true;
    mal_iterator_object_release_collection_pin(cursor);
    return true;
}

static bool mal_vm_iterator_result_get(
    MalVm *vm, MalValue result, const byte *name, MalHotIntrinsicKey key, MalValue *out
) {
    MalObject *object = mal_value_to_object(result);
    if (object->header.type == MAL_HEAP_OBJECT) {
        MalPropertyLookup own = mal_object_get_own_static(vm, object, name);
        if (own.present && !(own.desc.flags & MAL_PROPERTY_ACCESSOR)) {
            *out = own.desc.value;
            return true;
        }
    }
    return mal_vm_get_property(vm, result, mal_intrinsic_hot_string_key(vm, key), out);
}

__attribute__((noinline)) bool mal_vm_iterator_read_result_general(
    MalVm *vm, MalValue result, MalValue *value_out, bool *done_out
) {
    if (!mal_value_is_object(result)) {
        mal_error_throw_iterator_result(vm, result);
        return false;
    }

    const MalObject *object = mal_value_to_object(result);
    if (object->header.type == MAL_HEAP_OBJECT && object->storage_kind == MAL_OBJECT_COMPACT) {
        // Creating the shared shape lets later `{ value, done }` literals take the inline read.
        mal_vm_iterator_result_shape(vm);
        // The key and attributes must agree before reading the slots together:
        // a getter on done may change what a subsequent read of value returns.
        const MalShape *shape = mal_object_shape(object);
        const MalShapeProp *props = shape->props;
        MalValue done_key = mal_value_from_string(vm->hot_intrinsic_keys[MAL_HOT_KEY_DONE]);
        if (shape->inline_count == 2) {
            MalValue value_key = mal_value_from_string(vm->hot_intrinsic_keys[MAL_HOT_KEY_VALUE]);
            u32 done = props[0].key == done_key ? 0 : 1;
            u32 value = done ^ 1;
            if (props[done].key == done_key && props[value].key == value_key &&
                ((props[done].attrs | props[value].attrs) & MAL_PROPERTY_ACCESSOR) == 0) {
                const MalValue *fields = mal_object_fields_nonempty(object);
                if (mal_value_is_truthy(fields[props[done].slot])) {
                    *done_out = true;
                } else if (value_out != nullptr) {
                    *value_out = fields[props[value].slot];
                }
                return true;
            }
        } else if (shape->inline_count == 1 && props[0].key == done_key &&
                   !(props[0].attrs & MAL_PROPERTY_ACCESSOR)) {
            // A finished `{ done: true }` is never asked for its value. An unfinished
            // one inherits `value`, which the prototype walk below reads.
            const MalValue *fields = mal_object_fields_nonempty(object);
            if (mal_value_is_truthy(fields[props[0].slot])) {
                *done_out = true;
                return true;
            }
        }
    }

    // Getting `done` can re-enter user code and collect. Keep the iterator result
    // alive until the subsequent `value` read has finished as well.
    MalRootSpan result_span;
    mal_gc_root(&result_span, &result, 1);

    MalValue done;
    if (!mal_vm_iterator_result_get(vm, result, (const byte *) "done", MAL_HOT_KEY_DONE, &done)) {
        mal_gc_unroot(&result_span);
        return false;
    }

    if (mal_value_is_truthy(done) || value_out == nullptr) {
        mal_gc_unroot(&result_span);
        *done_out = mal_value_is_truthy(done);
        return true;
    }

    bool ok = mal_vm_iterator_result_get(
        vm, result, (const byte *) "value", MAL_HOT_KEY_VALUE, value_out);
    mal_gc_unroot(&result_span);
    return ok;
}

/*
 * The step of a builtin iterator that does not go through its next method: 1 after a
 * step, -1 after a throw, 0 when the caller still calls next. A generator that delegates
 * and an `Iterator.from` wrapper hand over the result object of another iterator, whose
 * `value` a skip leaves unread.
 */
static __attribute__((noinline)) int mal_vm_iterator_builtin_step(
    MalVm *vm, const MalIteratorRecord *record, MalValue *value_out, bool *done_out, bool skip
) {
    // The step stands for a call of the next method, so what it does is that builtin's.
    MAL_OPERATION_NATIVE_ENTRY(vm, record->next_method);
    MalIteratorObject *cursor = mal_vm_iterator_exact_cursor(record);
    if (cursor != nullptr) {
        if (mal_vm_iterator_try_step_in_place(cursor, value_out, done_out)) return 1;
        return mal_vm_iterator_step_protocol_cursor(vm, cursor, record, value_out, done_out) ? 1 : -1;
    }

    if (mal_value_is_heap_type(record->iterator, MAL_HEAP_GENERATOR_OBJECT)) {
        int generator_step = mal_generator_try_iterator_resume(
            vm, record->iterator, record->next_method, MAL_VALUE_UNDEFINED, MAL_GENERATOR_RESUME_NEXT, value_out, done_out);
        if (generator_step == 2) {
            MalValue result = *value_out;
            *value_out = mal_value_new_undefined();
            bool read = skip
                ? mal_vm_iterator_read_result_general(vm, result, nullptr, done_out)
                : mal_vm_iterator_read_result(vm, result, value_out, done_out);
            return read ? 1 : -1;
        }
        if (generator_step != 0 && *done_out) *value_out = mal_value_new_undefined();
        return generator_step;
    }
    if (mal_value_is_heap_type(record->iterator, MAL_HEAP_ITERATOR_HELPER_OBJECT)) {
        return vm->iterator_helper_step(vm, record, value_out, done_out, skip);
    }
    if (mal_value_is_heap_type(record->iterator, MAL_HEAP_REGEXP_STRING_ITERATOR_OBJECT)) {
        return mal_regexp_require_engine()->exact_iterator_step(
            vm, record->iterator, record->next_method, value_out, done_out);
    }
    if (mal_value_is_heap_type(record->iterator, MAL_HEAP_INTL_OBJECT)) {
        // Only Intl.Segmenter has iterators.
        const MalIntlServiceOperations *segmenter =
            mal_language_component_operations(MAL_LANGUAGE_COMPONENT_INTL_SEGMENTER);
        return segmenter == nullptr ? 0 : segmenter->step_iterator(vm, record, value_out, done_out, skip);
    }
    return 0;
}

int mal_vm_try_script_iterator_next(
    MalVm *vm, const MalIteratorRecord *record, MalValue *value, bool *done
) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) return -1;
    MalValue callee = record->next_method;
    i32 index = mal_vm_compiled_call_index(vm, callee);
    if (index < 0 || index >= vm->runtime_image->function_count) return 0;
    const MalFunction *function = mal_vm_function(vm, index);
    if (!function->has_iterator_next) return 0;
    MalCompiledFunction entry = function->iterator_next;
    MalFunctionObject *closure = mal_value_to_function_object(callee);
#if MAL_REALMS
    if (closure->realm != vm->current_realm) return 0;
#endif

    // The receiver is always an object and a class never has this entry, so the call needs
    // neither a sloppy receiver nor the check of a class constructor.
    // A private entry leaves its further result in the writable argument vector.
    // IteratorNext supplies no arguments, so the one word is output storage alone.
    MalValue out = mal_value_new_undefined();
    MalValue completed = MAL_OPERATION_PROGRAM_CALL(vm, callee,
        entry(record->iterator, 0, &out, MAL_VALUE_UNDEFINED,
            closure->creation_env, callee, nullptr, vm));
    if (vm->completion.kind == MAL_COMPLETION_THROW) return -1;
    *done = mal_value_is_truthy(completed);
    *value = out;
    return 1;
}

bool mal_vm_iterator_step(MalVm *vm, const MalIteratorRecord *record, MalValue *value_out, bool *done_out) {
    *value_out = mal_value_new_undefined();
    *done_out = false;

    // An ordinary object, the usual user-defined iterator, has no builtin step.
    if (!mal_value_is_heap_type(record->iterator, MAL_HEAP_OBJECT)) {
        int builtin_step = mal_vm_iterator_builtin_step(vm, record, value_out, done_out, false);
        if (builtin_step != 0) return builtin_step > 0;
    }

    int script_step = mal_vm_try_script_iterator_next(vm, record, value_out, done_out);
    if (script_step != 0) {
        if (script_step > 0 && *done_out) *value_out = mal_value_new_undefined();
        return script_step > 0;
    }

    MalValue result = mal_vm_call_cached_value(vm, record->next_method, record->iterator, nullptr, 0);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return false;
    }
    return mal_vm_iterator_read_result(vm, result, value_out, done_out);
}

bool mal_vm_iterator_skip(MalVm *vm, const MalIteratorRecord *record, bool *done_out) {
    *done_out = false;
    if (!mal_value_is_heap_type(record->iterator, MAL_HEAP_OBJECT)) {
        MalValue skipped = mal_value_new_undefined();
        int builtin_step = mal_vm_iterator_builtin_step(vm, record, &skipped, done_out, true);
        if (builtin_step != 0) return builtin_step > 0;
    }

    MalValue skipped;
    int script_step = mal_vm_try_script_iterator_next(vm, record, &skipped, done_out);
    if (script_step != 0) return script_step > 0;

    MalValue result = mal_vm_call_cached_value(vm, record->next_method, record->iterator, nullptr, 0);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return false;
    }
    return mal_vm_iterator_read_result_general(vm, result, nullptr, done_out);
}

static bool mal_vm_iterator_close_normal_impl(MalVm *vm, const MalIteratorRecord *record);

void mal_vm_iterator_close(MalVm *vm, const MalIteratorRecord *record) {
    // The pending completion (usually a throw) must survive the return()
    // call, and the sticky-throw guard would refuse calls while it is set.
    MalCompletion pending = vm->completion;
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};

    // Clearing vm->completion drops the only root for the pending throw value, and
    // return() re-enters JS (which can collect), so root it (and the record's
    // iterator/next_method) across the call. Cast away const: the scan only reads.
    MalRootSpan pending_span, record_span;
    mal_gc_root(&pending_span, &pending.value, 1);
    mal_gc_root(&record_span, (MalValue *) &record->iterator, 2);

    MalValue return_method;
    if (mal_vm_get_property(vm, record->iterator, mal_intrinsic_string_key(vm, "return"), &return_method) &&
        mal_value_is_callable(return_method)) {
        mal_vm_call_value(vm, return_method, record->iterator, nullptr, 0);
    }

    mal_gc_unroot(&record_span);
    mal_gc_unroot(&pending_span);

    // Secondary errors from return() are swallowed in favor of the original.
    vm->completion = pending;
}

bool mal_vm_iterator_close_normal(MalVm *vm, const MalIteratorRecord *record) {
    // return() re-enters JS and can collect; root the record's iterator/next_method
    // so the caller's record stays valid across the call (the caller roots any
    // value it carries past the close itself).
    MalRootSpan record_span;
    mal_gc_root(&record_span, (MalValue *) &record->iterator, 2);
    bool result = mal_vm_iterator_close_normal_impl(vm, record);
    mal_gc_unroot(&record_span);
    return result;
}

static bool mal_vm_iterator_close_normal_impl(MalVm *vm, const MalIteratorRecord *record) {
    MalValue return_method;
    MalKey return_key = mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_RETURN);
    if (!mal_vm_try_get_iterator_method(
            vm, record->iterator, return_key, (const byte *) "return", &return_method) &&
        !mal_vm_get_property(vm, record->iterator, return_key, &return_method)) {
        return false; // a throwing return getter propagates
    }

    // GetMethod: undefined/null means "no return", which is a no-op close.
    if (mal_value_is_nil(return_method)) {
        return true;
    }

    if (!mal_value_is_callable(return_method)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator return is not a function");
        return false;
    }

    // IteratorClose only requires an object. The intrinsic return supplies one for
    // every normal completion, including a yield from a finally during the close.
    if (mal_value_is_heap_type(record->iterator, MAL_HEAP_GENERATOR_OBJECT)) {
        MalValue value;
        bool done;
        int closed = mal_generator_try_iterator_resume(
            vm, record->iterator, return_method, MAL_VALUE_UNDEFINED, MAL_GENERATOR_RESUME_RETURN, &value, &done);
        if (closed != 0) return closed > 0;
    }

    MalValue result = mal_vm_call_cached_value(vm, return_method, record->iterator, nullptr, 0);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return false; // a throwing return propagates
    }

    if (!mal_value_is_object(result)) {
        mal_error_throw_iterator_result(vm, result);
        return false;
    }

    return true;
}

static MalObject *mal_builtin_iterator_prototype_new(MalVm *vm, MalIntrinsic slot, MalObject *parent, const byte *tag) {
    MalObject *prototype = mal_object_new(&vm->heap, parent);
    vm->intrinsics[slot] = mal_value_from_object(prototype);

    MalPropertyDesc tag_desc = mal_intrinsic_data_desc(
        mal_value_from_string(mal_intrinsic_ascii(vm, tag)),
        MAL_PROPERTY_CONFIGURABLE
    );
    mal_object_define_own(prototype, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG), &tag_desc);

    return prototype;
}

MAL_RARELY_RUN void mal_builtin_iterator_install(MalVm *vm) {
    MalObject *iterator_prototype = mal_object_new(&vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
    vm->intrinsics[MAL_INTRINSIC_ITERATOR_PROTOTYPE] = mal_value_from_object(iterator_prototype);
    mal_intrinsic_define_symbol_method(vm, iterator_prototype, MAL_INTRINSIC_SYMBOL_ITERATOR, "[Symbol.iterator]", mal_builtin_iterator_prototype_iterator);
    mal_intrinsic_define_symbol_method(vm, iterator_prototype, MAL_INTRINSIC_SYMBOL_DISPOSE, "[Symbol.dispose]", mal_builtin_iterator_prototype_dispose);

    MalObject *map_iterator = mal_builtin_iterator_prototype_new(vm, MAL_INTRINSIC_MAP_ITERATOR_PROTOTYPE, iterator_prototype, "Map Iterator");
    mal_intrinsic_define_method_n(vm, map_iterator, "next", 0, mal_builtin_map_iterator_next);

    MalObject *set_iterator = mal_builtin_iterator_prototype_new(vm, MAL_INTRINSIC_SET_ITERATOR_PROTOTYPE, iterator_prototype, "Set Iterator");
    mal_intrinsic_define_method_n(vm, set_iterator, "next", 0, mal_builtin_set_iterator_next);

    MalObject *array_iterator = mal_builtin_iterator_prototype_new(vm, MAL_INTRINSIC_ARRAY_ITERATOR_PROTOTYPE, iterator_prototype, "Array Iterator");
    vm->intrinsics[MAL_INTRINSIC_ARRAY_ITERATOR_PROTOTYPE_NEXT] =
        mal_intrinsic_define_direct_method(vm, array_iterator, "next", 0,
            mal_builtin_array_iterator_next, mal_array_iterator_next_direct_entry);
    // Cache the array-iterator next for the inline iterator-step fast path's
    // protocol-intact check (mal_vm_iterator_step_fast).
    mal_array_iterator_next_callback = mal_builtin_array_iterator_next;

    MalObject *string_iterator = mal_builtin_iterator_prototype_new(vm, MAL_INTRINSIC_STRING_ITERATOR_PROTOTYPE, iterator_prototype, "String Iterator");
    mal_intrinsic_define_method_n(vm, string_iterator, "next", 0, mal_builtin_string_iterator_next);
}
