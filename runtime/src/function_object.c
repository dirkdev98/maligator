#include "function_object.h"

#include <assert.h>

#include "bound_function_object.h"
#include "gc.h"
#include "heap_string.h"
#include "profile.h"
#include "value.h"

static_assert(sizeof(MalFunctionObject) % alignof(MalValue) == 0,
              "script function capture displays are misaligned");
static_assert(sizeof(MalFunctionObject) <= 48, "closure exceeds the 48-byte size class");
static_assert(offsetof(MalClosureMetadata, storage) == 0,
              "borrowed storage must lead the definition's metadata");
static_assert(offsetof(MalFunctionObject, property_storage) == sizeof(MalObject),
              "external storage must follow the object prefix");
static_assert(offsetof(MalNativeFunctionObject, metadata) == sizeof(MalObject) + sizeof(void *),
              "native function fields must follow the prototype word");
#if !MAL_REALMS
static_assert(offsetof(MalNativeFunctionObject, negated_call_entry) == offsetof(MalFunctionObject, negated_call_entry),
              "compiled code enters every callable by the same offset");
static_assert(offsetof(MalBoundFunctionObject, negated_call_entry) == offsetof(MalFunctionObject, negated_call_entry),
              "compiled code enters every callable by the same offset");
#endif
static_assert(offsetof(MalNativeFunctionObject, trailing) % alignof(MalValue) == 0,
              "native function inline closure slots are misaligned");

MalSharedCallEntries mal_shared_call_entries;

static MalShape *mal_function_metadata_shape(
    MalHeap *heap, const MalShape *base, MalKey length_key, MalKey name_key, bool named
) {
    usize index = (named ? 1 : 0) +
        (heap->native_function_length_key != nullptr &&
         length_key.value == mal_value_from_string(heap->native_function_length_key) ? 2 : 0);
    MalShape *shape = heap->function_metadata_shapes[index].shape;
    // The shape's own keys stay alive with it, so identical key pointers prove the
    // same transitions; an equal key in another string merely misses.
    if (shape != nullptr && heap->function_metadata_shapes[index].base == base &&
        shape->props[0].key == length_key.value &&
        (!named || shape->props[1].key == name_key.value)) {
        return shape;
    }
    shape = mal_shape_add_property((MalShape *) base, length_key, MAL_PROPERTY_CONFIGURABLE);
    if (named) shape = mal_shape_add_property(shape, name_key, MAL_PROPERTY_CONFIGURABLE);
    heap->function_metadata_shapes[index].base = base;
    heap->function_metadata_shapes[index].shape = shape;
    return shape;
}

static inline __attribute__((always_inline)) MalNativeFunctionObject *mal_native_function_alloc(
    MalHeap *heap,
    MalObject *prototype,
    MalString *name,
    i32 length,
    MalNativeFunctionCallback callback,
    MalShape *shape,
    u32 count,
    u32 inline_slots
) {
    u32 tail_fields = count > countof(((MalNativeFunctionObject *) nullptr)->metadata) ? count : 0;
    MalNativeFunctionObject *function = mal_heap_alloc_uninitialized(
        heap, sizeof(MalNativeFunctionObject) + (inline_slots + tail_fields) * sizeof(MalValue),
        MAL_HEAP_NATIVE_FUNCTION_OBJECT);
    mal_heap_copy_payload(&function->object, &(MalObject) {
        .extensible = true,
        .storage_kind = tail_fields == 0 ? MAL_OBJECT_COMPACT : MAL_OBJECT_EMBEDDED,
        .slot_capacity = (u8) count,
        // Property growth past the in-cell metadata must preserve the callable state.
        .inline_payload_eights = countof(function->metadata),
        .shape_word = mal_object_shape_word(
            shape, tail_fields == 0 ? MAL_OBJECT_COMPACT : MAL_OBJECT_EMBEDDED),
    }, sizeof(MalObject));
    if (tail_fields == 0) {
        function->property_storage = prototype;
    } else {
        *mal_object_storage(&function->object) = (MalObjectStorage) {
            .prototype = prototype, .fields = function->trailing + inline_slots,
        };
    }
    mal_object_mark_as_prototype(prototype);
    MalValue *fields = mal_object_fields_nonempty(&function->object);
    fields[0] = mal_value_from_i32(length);
    if (name != nullptr) {
        fields[1] = mal_value_from_string(name);
        mal_gc_card(&function->object.header, fields[1]);
    }
    function->negated_call_entry = mal_shared_call_entries.native;
    function->name = name;
    function->callback = callback;
    function->is_constructor = false;
    function->handles_new_target_prototype = false;
    function->ordinary_constructor = false;
    function->is_async = false;
    function->has_getter_leaf = false;
    function->has_direct = false;
    function->forwards = false;
    function->slots = nullptr;
    function->slot_count = 0;
    function->slots_inline = false;
#if MAL_REALMS
    function->realm = heap->current_realm;
#endif
    return function;
}

// Larger slot sets keep the cell in the small size classes and use a RAW vector.
#define MAL_NATIVE_FUNCTION_INLINE_SLOTS_MAX 16

static inline void mal_native_function_init_slots(
    MalHeap *heap, MalNativeFunctionObject *function, const MalValue *slots,
    i32 slot_count, MalValue *inline_storage
) {
    if (slot_count <= 0) return;
    if (inline_storage != nullptr) {
        function->slots = inline_storage;
        function->slots_inline = true;
    } else {
        function->slots = mal_heap_alloc_raw_profiled(
            heap, sizeof(MalValue) * slot_count, MAL_PROFILE_ALLOCATION_FAMILY_FUNCTION);
        mal_heap_cell_needs_finalizer(&function->object.header);
    }
    function->slot_count = slot_count;
    for (i32 i = 0; i < slot_count; i++) {
        function->slots[i] = slots[i];
    }
}

static void mal_native_function_metadata_keys(
    MalHeap *heap,
    bool has_name,
    MalKey *length_key,
    MalKey *name_key
) {
    *length_key = (MalKey) {
        .kind = MAL_KEY_STRING,
        .value = mal_value_from_string(heap->native_function_length_key),
    };
    *name_key = (MalKey) {0};
    if (has_name) {
        *name_key = (MalKey) {
            .kind = MAL_KEY_STRING,
            .value = mal_value_from_string(heap->native_function_name_key),
        };
    }
}

MalShape *mal_function_object_metadata_shape(
    MalHeap *heap, MalKey length_key, MalKey name_key, bool named
) {
    assert(length_key.kind == MAL_KEY_STRING);
    assert(!named || name_key.kind == MAL_KEY_STRING);
    return mal_function_metadata_shape(heap, mal_shape_root(heap), length_key, name_key, named);
}

MalNativeFunctionObject *mal_native_function_object_new(
    MalHeap *heap,
    MalObject *prototype,
    MalString *name,
    MalNativeFunctionCallback callback
) {
    return mal_native_function_object_new_arity(heap, prototype, name, 0, callback);
}

MalNativeFunctionObject *mal_native_function_object_new_arity(
    MalHeap *heap,
    MalObject *prototype,
    MalString *name,
    i32 length,
    MalNativeFunctionCallback callback
) {
    MalKey length_key;
    MalKey name_key;
    mal_native_function_metadata_keys(heap, name != nullptr, &length_key, &name_key);
    MalShape *shape = mal_function_object_metadata_shape(heap, length_key, name_key, name != nullptr);
    return mal_native_function_alloc(heap, prototype, name, length, callback, shape,
                                     name == nullptr ? 1 : 2, 0);
}

MalNativeFunctionObject *mal_native_function_object_new_with_slots(
    MalHeap *heap,
    MalObject *prototype,
    MalString *name,
    MalNativeFunctionCallback callback,
    const MalValue *slots,
    i32 slot_count
) {
    return mal_native_function_object_new_with_slots_arity(
        heap, prototype, name, 0, callback, slots, slot_count);
}

MalNativeFunctionObject *mal_native_function_object_new_with_slots_arity(
    MalHeap *heap,
    MalObject *prototype,
    MalString *name,
    i32 length,
    MalNativeFunctionCallback callback,
    const MalValue *slots,
    i32 slot_count
) {
    MalKey length_key;
    MalKey name_key;
    mal_native_function_metadata_keys(heap, name != nullptr, &length_key, &name_key);
    return mal_native_function_object_new_with_slots_arity_keys(
        heap, prototype, name, length, callback, slots, slot_count, length_key, name_key);
}

MalNativeFunctionObject *mal_native_function_object_new_with_slots_arity_keys(
    MalHeap *heap,
    MalObject *prototype,
    MalString *name,
    i32 length,
    MalNativeFunctionCallback callback,
    const MalValue *slots,
    i32 slot_count,
    MalKey length_key,
    MalKey name_key
) {
    MalShape *shape = mal_function_object_metadata_shape(heap, length_key, name_key, name != nullptr);
    u32 inline_slots = slot_count > 0 && slot_count <= MAL_NATIVE_FUNCTION_INLINE_SLOTS_MAX
        ? (u32) slot_count : 0;
    MalNativeFunctionObject *function = mal_native_function_alloc(
        heap, prototype, name, length, callback, shape, name == nullptr ? 1 : 2, inline_slots);
    mal_native_function_init_slots(heap, function, slots, slot_count,
        inline_slots != 0 ? function->trailing : nullptr);
    return function;
}

MalNativeFunctionObject *mal_native_function_object_new_shaped(
    MalHeap *heap, MalObject *prototype, MalString *name, i32 length,
    MalNativeFunctionCallback callback, const MalValue *slots, i32 slot_count,
    MalShape *shape, const MalValue *extra_fields
) {
    u32 inline_slots = slot_count > 0 && slot_count <= MAL_NATIVE_FUNCTION_INLINE_SLOTS_MAX
        ? (u32) slot_count : 0;
    MalNativeFunctionObject *function = mal_native_function_alloc(
        heap, prototype, name, length, callback, shape, shape->inline_count, inline_slots);
    u32 metadata_count = name == nullptr ? 1 : 2;
    for (u32 i = metadata_count; i < shape->inline_count; i++) {
        mal_object_field_initialize(&function->object, shape, i, extra_fields[i - metadata_count]);
    }
    mal_native_function_init_slots(heap, function, slots, slot_count,
        inline_slots != 0 ? function->trailing : nullptr);
    return function;
}

MalNativeFunctionObject *mal_native_function_object_new_direct(
    MalHeap *heap, MalObject *prototype, MalString *name, i32 length,
    MalNativeFunctionCallback callback, MalNativeDirect direct
) {
    return mal_native_function_object_new_direct_with_slots(
        heap, prototype, name, length, callback, direct, nullptr, 0);
}

MalNativeFunctionObject *mal_native_function_object_new_direct_with_slots(
    MalHeap *heap, MalObject *prototype, MalString *name, i32 length,
    MalNativeFunctionCallback callback, MalNativeDirect direct,
    const MalValue *slots, i32 slot_count
) {
    assert(slot_count >= 0 && slot_count <= MAL_NATIVE_FUNCTION_INLINE_SLOTS_MAX);
    MalKey length_key;
    MalKey name_key;
    mal_native_function_metadata_keys(heap, true, &length_key, &name_key);
    MalShape *shape = mal_function_object_metadata_shape(heap, length_key, name_key, true);
    static_assert(sizeof direct <= sizeof(MalValue));
    // Compiled dispatch reads the direct entry at the start of the trailing storage.
    MalNativeFunctionObject *function = mal_native_function_alloc(
        heap, prototype, name, length, callback, shape, 2, 1 + (u32) slot_count);
    memcpy(function->trailing, &direct, sizeof direct);
    mal_native_function_init_slots(heap, function, slots, slot_count, function->trailing + 1);
    function->has_direct = true;
    function->negated_call_entry = mal_shared_call_entries.native_direct;
    return function;
}

MalNativeFunctionObject *mal_native_function_object_new_getter_leaf(
    MalHeap *heap, MalObject *prototype, MalString *name, MalNativeFunctionCallback callback,
    const MalValue *slots, i32 slot_count, MalNativeGetterLeaf read
) {
    assert(slot_count >= 0 && slot_count <= MAL_NATIVE_FUNCTION_INLINE_SLOTS_MAX);
    MalKey length_key;
    MalKey name_key;
    mal_native_function_metadata_keys(heap, name != nullptr, &length_key, &name_key);
    MalShape *shape = mal_function_object_metadata_shape(heap, length_key, name_key, name != nullptr);
    u32 reader_units = (sizeof(read) + sizeof(MalValue) - 1) / sizeof(MalValue);
    MalNativeFunctionObject *function = mal_native_function_alloc(
        heap, prototype, name, 0, callback, shape, name == nullptr ? 1 : 2, (u32) slot_count + reader_units);
    mal_native_function_init_slots(heap, function, slots, slot_count, function->trailing);
    memcpy(function->trailing + slot_count, &read, sizeof(read));
    function->has_getter_leaf = true;
    return function;
}

MalString *mal_native_function_object_name(const MalNativeFunctionObject *function) {
    return function->name;
}

bool mal_native_function_object_is_constructor(const MalNativeFunctionObject *function) {
    return function->is_constructor;
}

void mal_native_function_object_set_forwards(MalNativeFunctionObject *function, uptr negated_entry) {
    function->forwards = true;
    function->negated_call_entry = negated_entry;
}

void mal_native_function_object_set_constructor(MalNativeFunctionObject *function) {
    function->is_constructor = true;
}

void mal_native_function_object_set_ordinary_constructor(MalNativeFunctionObject *function) {
    function->is_constructor = true;
    function->ordinary_constructor = true;
    function->handles_new_target_prototype = true;
}

bool mal_native_function_object_is_async(const MalNativeFunctionObject *function) {
    return function->is_async;
}

void mal_native_function_object_set_async(MalNativeFunctionObject *function) {
    function->is_async = true;
}

bool mal_native_function_object_handles_new_target_prototype(
    const MalNativeFunctionObject *function
) {
    return function->handles_new_target_prototype;
}

void mal_native_function_object_set_handles_new_target_prototype(
    MalNativeFunctionObject *function
) {
    function->handles_new_target_prototype = true;
}

MalValue mal_native_constant_getter(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count,
    MalValue new_target, MalValue callee
) {
    (void) vm, (void) this_value, (void) args, (void) arg_count, (void) new_target;
    const MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    return mal_native_function_object_get_slot(function, function->slot_count - 1);
}

MalValue mal_native_function_object_get_slot(const MalNativeFunctionObject *function, i32 index) {
    if (index < 0 || index >= function->slot_count) {
        return mal_value_new_undefined();
    }
    return function->slots[index];
}

void mal_native_function_object_set_slot(MalNativeFunctionObject *function, i32 index, MalValue value) {
    if (index >= 0 && index < function->slot_count) {
        // SATB: internal-slot closures (promise combinators, from-async step
        // machine, proxy revoke) re-store their slots; all slots are initialized at
        // construction, so shade the dropped value. Folds out off-cycle.
        mal_gc_write_barrier(function->slots[index]);
        function->slots[index] = value;
        // Generational: an old internal-slot closure gaining a young slot value
        // needs a remembered-set entry or a minor sweep frees the young target.
        mal_gc_card(&function->object.header, value);
    }
}
