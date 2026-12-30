#include "primordials.h"

#include <stdlib.h>

#include "error_text.h"
#include "intrinsics.h"
#include "object_ops.h"
#include "property_iter.h"
#include "rooted_collection.h"
#include "value_ops.h"
#include "vm_ops.h"

void mal_primordials_throw_mutation(MalVm *vm, const byte *operation) {
    mal_vm_throw_error(
        vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        operation != nullptr ? operation : "Cannot mutate locked primordial");
}

void mal_primordials_throw_property_mutation(
    MalVm *vm, const byte *operation, MalKey key
) {
    MalTextBuffer text = {.heap = &vm->heap};
    mal_text_buffer_append_ascii(&text, operation);
    mal_error_append_printed(vm, &text, key.value);
    mal_text_buffer_push(&text, '\'');
    mal_error_throw_type(vm, &text);
}

#if MAL_PRIMORDIALS_LOCKED
static void mal_primordials_lock_value(MalVm *vm, MalValue value, bool from_namespace);

static void mal_primordials_lock_desc_values(
    MalVm *vm, const MalPropertyDesc *desc, bool from_namespace
) {
    if (desc->flags & MAL_PROPERTY_ACCESSOR) {
        mal_primordials_lock_value(vm, desc->getter, false);
        mal_primordials_lock_value(vm, desc->setter, false);
    } else {
        mal_primordials_lock_value(vm, desc->value, from_namespace);
    }
}

/*
 * The program may add properties to a function, a constructor or a namespace, but
 * not to a prototype, whose names every instance would resolve. No flag of a
 * prototype tells it apart: Error is the prototype of TypeError, and extending any
 * constructor makes it one. The walk knows, since only the global object and other
 * namespaces hold a namespace: any other object that isn't callable is a prototype
 * or a prototype's data, and %Function.prototype% is the one callable prototype.
 */
static void mal_primordials_lock_value(MalVm *vm, MalValue value, bool from_namespace) {
    if (!mal_value_is_object(value)) return;
    MalObject *object = mal_value_to_object(value);
    if (object->primordial_locked || object->primordial_closed) return;

    bool callable = mal_value_is_callable(value);
    bool closed = callable
        ? value == vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE] : !from_namespace;
    bool is_namespace = !callable && !closed;
    bool extensible = object->extensible && !closed;
    object->primordial_closed = true;

    MalObject *prototype = mal_object_get_prototype(object);
    if (prototype != nullptr) {
        mal_primordials_lock_value(vm, mal_value_from_object(prototype), false);
    }

    // These kinds keep every own property in their shape and table, except an
    // array's `length` and elements and a String wrapper's non-writable `length`
    // and indices, so they lock in place. Other exotic objects and script
    // functions with a lazy `prototype` take the generic pass.
    MalHeapType type = object->header.type;
    if (type == MAL_HEAP_OBJECT || type == MAL_HEAP_NATIVE_FUNCTION_OBJECT ||
        type == MAL_HEAP_ARRAY_OBJECT || type == MAL_HEAP_PRIMITIVE_WRAPPER_OBJECT) {
        mal_object_lock_originals(object);
        if (type != MAL_HEAP_ARRAY_OBJECT && !mal_object_has_public_overflow(object)) {
            const MalShape *shape = mal_object_shape(object);
            for (u32 slot = 0; slot < shape->inline_count; slot++) {
                const MalShapeProp *prop = &shape->props[slot];
                bool string_key = mal_value_is_string(prop->key);
                if (!string_key && mal_symbol_is_private(mal_value_to_symbol(prop->key))) continue;
                MalPropertyDesc desc = mal_object_shaped_descriptor(object, prop);
                mal_primordials_lock_desc_values(vm, &desc, is_namespace && string_key);
            }
        } else {
            MalPropertyIter iter;
            mal_property_iter_init(&iter, object, MAL_PROPERTY_ITER_STORAGE_ORDER);
            MalKey key;
            MalPropertyDesc desc;
            while (mal_property_iter_next(&iter, &key, &desc)) {
                mal_primordials_lock_desc_values(
                    vm, &desc, is_namespace && key.kind == MAL_KEY_STRING);
            }
        }
        object->immutable_prototype = true;
        object->primordial_locked = true;
        object->shape_word |= MAL_OBJECT_OBSERVED;
        object->primordial_closed = closed;
        object->extensible = extensible;
        return;
    }

    MalRootedKeySnapshot keys;
    mal_rooted_key_snapshot_init(&keys);
    if (!mal_rooted_key_snapshot_own_keys(vm, value, &keys)) abort();
    for (usize i = 0; i < keys.count; i++) {
        bool present;
        MalPropertyDesc desc;
        if (!mal_vm_get_own_property(vm, value, keys.keys[i], &present, &desc)) abort();
        if (!present) continue;
        MalPropertyDesc original = desc;
        original.flags = mal_property_flags_lock(desc.flags);
        if (mal_object_define_own(object, keys.keys[i], &original) != MAL_DEFINE_OWN_APPLIED) abort();
        mal_primordials_lock_desc_values(
            vm, &desc, is_namespace && keys.keys[i].kind == MAL_KEY_STRING);
    }
    mal_rooted_key_snapshot_dispose(&keys);

    object->immutable_prototype = true;
    object->primordial_locked = true;
    object->shape_word |= MAL_OBJECT_OBSERVED;
    object->primordial_closed = closed;
    object->extensible = extensible;
}

static void mal_primordials_protect_global(
    MalVm *vm, MalObject *global, const byte *name
) {
    MalKey key = mal_intrinsic_string_key(vm, name);
    MalPropertyLookup own = mal_object_get_own(global, key);
    if (!own.present) return;

    own.desc.flags = mal_property_flags_lock(own.desc.flags);
    if (mal_object_define_own(global, key, &own.desc) != MAL_DEFINE_OWN_APPLIED) abort();

    // globalThis itself stays extensible. Every other object-valued registered
    // binding is a root of the ECMAScript primordial graph.
    if (own.desc.value != vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]) {
        mal_primordials_lock_value(vm, own.desc.value, true);
    }
}

static bool mal_primordials_intrinsic_excluded(i32 slot) {
    switch (slot) {
#define MAL_PRIMORDIAL_EXCLUDED_INTRINSIC(intrinsic) case intrinsic: return true;
#include "generated/primordial_registry.inc"
        default: return false;
    }
}
#endif

#if !MAL_PRIMORDIALS_LOCKED
/*
 * Marks a registered global binding without changing its attributes, so each writer
 * that replaces, redefines or deletes it breaks the primordial-bindings protector
 * (see mal_property_entry_write and mal_object_delete_own).
 */
static void mal_primordials_watch_global(
    MalVm *vm, MalObject *global, const byte *name
) {
    MalKey key = mal_intrinsic_string_key(vm, name);
    MalPropertyLookup own = mal_object_get_own(global, key);
    if (!own.present || (own.desc.flags & MAL_PROPERTY_ACCESSOR)) return;
    own.desc.flags |= MAL_PROPERTY_PRIMORDIAL;
    if (mal_object_define_own(global, key, &own.desc) != MAL_DEFINE_OWN_APPLIED) abort();
}
#endif

void mal_primordials_lock(MalVm *vm) {
    MalObject *global = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]);
#if MAL_PRIMORDIALS_LOCKED
#define MAL_PRIMORDIAL_GLOBAL(name, intrinsic) \
    mal_primordials_protect_global(vm, global, (const byte *) name);
#include "generated/primordial_registry.inc"

    // The descriptor registry declares the roots; this pass also covers internal
    // intrinsic objects that are not exposed as globals. Host slots are still
    // undefined here and registry exclusions stay outside the language graph.
    for (i32 slot = 0; slot < MAL_INTRINSIC_COUNT; slot++) {
        if (mal_primordials_intrinsic_excluded(slot)) continue;
        mal_primordials_lock_value(vm, vm->intrinsics[slot], false);
    }
#else
    static const byte *const names[] = {
#define MAL_PRIMORDIAL_GLOBAL(name, intrinsic) (const byte *) name,
#include "generated/primordial_registry.inc"
    };
    for (usize i = 0; i < countof(names); i++) {
        mal_primordials_watch_global(vm, global, names[i]);
    }
#endif
}
