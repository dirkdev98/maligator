#include "primordials.h"

#include <stdlib.h>

#include "builtin_object.h"
#include "heap_symbol.h"
#include "intrinsics.h"
#include "object_ops.h"
#include "property_iter.h"
#include "rooted_collection.h"
#include "value_ops.h"
#include "vm_ops.h"

MalValue mal_vm_load_primordial(MalVm *vm, i32 node) {
    enum {
        KIND_MASK = 7,
        SYMBOL_KEY = 8,
        TARGET_SHIFT = 4,
        TARGET_COUNT = 1 << MAL_KNOWN_PRIMORDIAL_TARGET_BITS,
        KEY_SHIFT = TARGET_SHIFT + MAL_KNOWN_PRIMORDIAL_TARGET_BITS,
    };
    static_assert(KEY_SHIFT + MAL_KNOWN_PRIMORDIAL_KEY_BITS == 32);
    static_assert(MAL_INTRINSIC_COUNT <= TARGET_COUNT);
    // One naturally aligned load on a cached access, with no pointer relocations.
    static const u32 bindings[] = {
#define MAL_KNOWN_PRIMORDIAL(index, kind, parent_or_intrinsic, key, symbol_key) \
        [index] = ((u32) (key) << KEY_SHIFT) | ((u32) (parent_or_intrinsic) << TARGET_SHIFT) | \
            ((symbol_key) ? SYMBOL_KEY : 0) | (kind),
#include "generated/known_primordials.inc"
#undef MAL_KNOWN_PRIMORDIAL
    };
    static const byte keys[] = ""
#define MAL_KNOWN_PRIMORDIAL_KEYS
#include "generated/known_primordials.inc"
#undef MAL_KNOWN_PRIMORDIAL_KEYS
        ;
    u32 binding = (u32) node < MAL_KNOWN_PRIMORDIAL_COUNT ? bindings[node] : 0;
    if (binding == 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Unavailable primordial identity");
        return MAL_VALUE_UNDEFINED;
    }
#if !MAL_REALMS
    // Locked graph edges retain these values; the cache does not own additional heap identities.
    if (vm->known_primordial_values[node] != 0) return vm->known_primordial_values[node];
#endif
    u32 kind = binding & KIND_MASK;
    u32 target = (binding >> TARGET_SHIFT) & (TARGET_COUNT - 1);
    MalValue value;
    if (kind == 1) {
        value = vm->intrinsics[target];
    } else {
        MalValue parent = mal_vm_load_primordial(vm, (i32) target);
        if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
        if (!mal_value_is_object(parent)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Unavailable primordial parent");
            return MAL_VALUE_UNDEFINED;
        }
        if (kind == 2) {
            MalObject *prototype = mal_object_get_prototype(mal_value_to_object(parent));
            value = prototype == nullptr ? MAL_VALUE_NULL : mal_value_from_object(prototype);
        } else {
            MalKey key;
            u32 key_index = binding >> KEY_SHIFT;
            if ((binding & SYMBOL_KEY) != 0) {
                MalValue symbol = mal_vm_load_primordial(vm, (i32) key_index);
                if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
                key = mal_key_from_value(symbol);
            } else {
                key = mal_intrinsic_string_key(vm, keys + key_index);
            }
            bool present;
            MalPropertyDesc descriptor;
            if (!mal_vm_get_own_property(vm, parent, key, &present, &descriptor)) return MAL_VALUE_UNDEFINED;
            if (!present) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Unavailable primordial descriptor");
                return MAL_VALUE_UNDEFINED;
            }
            value = kind == 4 ? descriptor.getter
                : kind == 5 ? descriptor.setter : descriptor.value;
        }
    }
#if !MAL_REALMS
    vm->known_primordial_values[node] = value;
#endif
    return value;
}

void mal_primordials_throw_mutation(MalVm *vm, const byte *operation) {
    mal_vm_throw_error(
        vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        operation != nullptr ? operation : "Cannot mutate locked primordial");
}

void mal_primordials_throw_property_mutation(
    MalVm *vm, const byte *operation, MalKey key
) {
    if (key.kind != MAL_KEY_STRING && key.kind != MAL_KEY_INDEX) {
        mal_primordials_throw_mutation(vm, operation);
        return;
    }

    MalValue roots[4] = {
        mal_value_from_string(mal_intrinsic_ascii(vm, operation)),
        key.kind == MAL_KEY_STRING
            ? key.value
            : mal_value_from_string(mal_ops_to_string(&vm->heap, key.value)),
        mal_value_from_string(mal_intrinsic_ascii(vm, "'")),
        mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 4);
    roots[3] = mal_vm_add(vm, roots[0], roots[1]);
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        roots[3] = mal_vm_add(vm, roots[3], roots[2]);
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        mal_vm_throw_error_value(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, roots[3]);
    }
    mal_gc_unroot(&span);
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
    // and indices, so they freeze in place. Other exotic objects and script
    // functions with a lazy `prototype` take the generic pass.
    MalHeapType type = object->header.type;
    if (type == MAL_HEAP_OBJECT || type == MAL_HEAP_NATIVE_FUNCTION_OBJECT ||
        type == MAL_HEAP_ARRAY_OBJECT || type == MAL_HEAP_PRIMITIVE_WRAPPER_OBJECT) {
        mal_object_freeze_primordial(object);
        MalPropertyIter iter;
        mal_property_iter_init(&iter, object, MAL_PROPERTY_ITER_STORAGE_ORDER);
        MalKey key;
        MalPropertyDesc desc;
        while (mal_property_iter_next(&iter, &key, &desc)) {
            if (key.kind == MAL_KEY_SYMBOL &&
                mal_symbol_is_private(mal_value_to_symbol(key.value))) {
                continue;
            }
            mal_primordials_lock_desc_values(
                vm, &desc, is_namespace && key.kind == MAL_KEY_STRING);
        }
        object->immutable_prototype = true;
        object->primordial_locked = true;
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
        if (!(desc.flags & MAL_PROPERTY_ACCESSOR) &&
            (desc.flags & MAL_PROPERTY_WRITABLE)) {
            // Freezing a writable inherited data property must not change
            // OrdinarySet on ordinary descendants. Retain the pre-freeze
            // writability as internal metadata so a distinct receiver can still
            // create an own shadowing property.
            desc.flags |= MAL_PROPERTY_SHADOW_WRITABLE;
            if (mal_object_define_own(object, keys.keys[i], &desc) !=
                MAL_DEFINE_OWN_APPLIED) {
                abort();
            }
        }
        mal_primordials_lock_desc_values(
            vm, &desc, is_namespace && keys.keys[i].kind == MAL_KEY_STRING);
    }
    mal_rooted_key_snapshot_dispose(&keys);

    if (!mal_builtin_object_set_integrity(vm, value, true)) abort();
    object->immutable_prototype = true;
    object->primordial_locked = true;
    object->primordial_closed = closed;
    object->extensible = extensible;
}

static void mal_primordials_protect_global(
    MalVm *vm, MalObject *global, const byte *name
) {
    MalKey key = mal_intrinsic_string_key(vm, name);
    MalPropertyLookup own = mal_object_get_own(global, key);
    if (!own.present) return;

    own.desc.flags &= ~(MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    own.desc.flags |= MAL_PROPERTY_PRIMORDIAL;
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
