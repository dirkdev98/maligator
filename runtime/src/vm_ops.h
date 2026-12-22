#pragma once

#include <stdlib.h>

#include "./defaults.h"
#include "array_object.h"
#include "bound_function_object.h"
#include "builtin_array.h"
#include "builtin_data_view.h"
#include "builtin_function.h"
#include "builtin_iterator.h"
#include "float16.h"
#include "function_object.h" // mal_function_object_function_index, for the call guard
#include "heap_symbol.h"
#include "map_object.h"
#include "number_text.h"
#include "set_object.h"
#include "weak_collection.h"
#include "object_ops.h"
#include "perf_stats.h"
#include "scalar_bits.h"
#include "table.h"
#include "typed_array_object.h"
#include "utf16.h"
#include "value_ops.h" // mal_ops_number_value, for the numeric-index fast paths
#include "vm.h"

/*
 * Inline paths that read the locked primordial graph directly. The eval compiler's
 * native overlay (`MAL_COMPILER_NATIVE`) leaves them out: the locked and the mutable
 * eval runtimes then preprocess its units to the same text and share their cached
 * objects, instead of compiling a second copy of the overlay for one flavour. The
 * out-of-line paths they skip stay correct under every flavour.
 */
#if MAL_PRIMORDIALS_LOCKED && !MAL_REALMS && !defined(MAL_COMPILER_NATIVE)
#define MAL_VM_LOCKED_PRIMORDIAL_FAST_PATHS 1
#else
#define MAL_VM_LOCKED_PRIMORDIAL_FAST_PATHS 0
#endif

#if defined(__clang__) && !defined(__wasm__) && __has_attribute(preserve_most)
/** Slow-path calls that save the registers they use, so callers' fast paths need not. */
#define MAL_PRESERVE_MOST __attribute__((preserve_most))
#else
#define MAL_PRESERVE_MOST
#endif

/* A primitive bitwise operand projected to a tagged int32, or EMPTY when conversion
 * can call JavaScript or throw. String parsing stays outside the numeric leaf. */
MAL_PRESERVE_MOST MalValue mal_leaf_non_number_i32(MalValue value);

static inline MalValue mal_op_value_operand(MalCallable *callable, i32 operand) {
    if (operand >= 0) return callable->registers[operand];
    switch (operand) {
        case MAL_VALUE_OPERAND_UNDEFINED: return MAL_VALUE_UNDEFINED;
        case MAL_VALUE_OPERAND_NULL: return MAL_VALUE_NULL;
        case MAL_VALUE_OPERAND_FALSE: return MAL_VALUE_FALSE;
        case MAL_VALUE_OPERAND_TRUE: return MAL_VALUE_TRUE;
    }
    if (operand <= MAL_VALUE_OPERAND_STRING_BASE && operand >= MAL_VALUE_OPERAND_STRING_MIN) {
        i32 index = MAL_VALUE_OPERAND_STRING_BASE - operand;
        return mal_value_from_string(mal_vm_string_constant(callable->vm, index));
    }
    if (operand <= MAL_VALUE_OPERAND_I28_BASE && operand >= MAL_VALUE_OPERAND_I28_MIN) {
        i32 payload = MAL_VALUE_OPERAND_I28_BASE - operand;
        i32 value = (payload & 1) == 0 ? payload / 2 : -(payload + 1) / 2;
        return mal_value_from_i32(value);
    }
    abort();
}

static inline MalValue mal_vm_numeric_typed_array_load_at(
    const byte *data, u32 index, MalTypedArrayKind kind, bool shared
) {
    switch (kind) {
        case MAL_TA_INT8:
            return mal_value_from_i32(mal_scalar_i8_from_bits(
                (u8) mal_typed_array_load_bits(data + (usize) index * 1, 1, shared)));
        case MAL_TA_UINT8:
        case MAL_TA_UINT8_CLAMPED:
            return mal_value_from_i32((u8) mal_typed_array_load_bits(data + (usize) index * 1, 1, shared));
        case MAL_TA_INT16:
            return mal_value_from_i32(mal_scalar_i16_from_bits(
                (u16) mal_typed_array_load_bits(data + (usize) index * 2, 2, shared)));
        case MAL_TA_UINT16:
            return mal_value_from_i32((u16) mal_typed_array_load_bits(data + (usize) index * 2, 2, shared));
        case MAL_TA_INT32:
            return mal_value_from_i32(mal_scalar_i32_from_bits(
                (u32) mal_typed_array_load_bits(data + (usize) index * 4, 4, shared)));
        case MAL_TA_UINT32: {
            u32 value = (u32) mal_typed_array_load_bits(data + (usize) index * 4, 4, shared);
            return value <= INT32_MAX
                ? mal_value_from_i32((i32) value)
                : mal_ops_number_value((f64) value);
        }
        case MAL_TA_FLOAT16:
            return mal_value_from_f64_convert_nan(mal_float16_bits_to_f64(
                (u16) mal_typed_array_load_bits(data + (usize) index * 2, 2, shared)));
        case MAL_TA_FLOAT32:
            return mal_value_from_f64_convert_nan((f64) mal_scalar_f32_from_bits(
                (u32) mal_typed_array_load_bits(data + (usize) index * 4, 4, shared)));
        case MAL_TA_FLOAT64:
            return mal_value_from_f64_convert_nan(mal_scalar_f64_from_bits(
                mal_typed_array_load_bits(data + (usize) index * 8, 8, shared)));
        default:
            return MAL_VALUE_UNDEFINED;
    }
}

/*
 * Each protector holds while its epoch keeps the initial value, so a caller holding
 * the VM reads it without a thread-local access (a `_tlv_get_addr` call on Darwin).
 */

/** No watched built-in object has changed, for a consumer that relies on an absent name. */
static inline bool mal_vm_watched_objects_intact(const MalVm *vm) {
    return vm->semantic_epochs.watched_objects == MAL_SEMANTIC_EPOCH_INITIAL;
}

/** See MalSemanticEpochs.watched_methods: every builtin identity still holds. */
static inline bool mal_vm_watched_methods_intact(const MalVm *vm) {
    return vm->semantic_epochs.watched_methods == MAL_SEMANTIC_EPOCH_INITIAL;
}

/** `mal_array_elements_protector` as seen by this VM. */
static inline bool mal_vm_array_elements_intact(const MalVm *vm) {
    return vm->semantic_epochs.array_elements == MAL_SEMANTIC_EPOCH_INITIAL;
}

/** See MalSemanticEpochs.iterator_lookups. */
static inline bool mal_vm_iterator_lookups_intact(const MalVm *vm) {
    return vm->semantic_epochs.iterator_lookups == MAL_SEMANTIC_EPOCH_INITIAL;
}

/** See MalSemanticEpochs.array_iteration. */
static inline bool mal_vm_array_iteration_intact(const MalVm *vm) {
    return vm->semantic_epochs.array_iteration == MAL_SEMANTIC_EPOCH_INITIAL;
}

/** See MalSemanticEpochs.string_iteration. */
static inline bool mal_vm_string_iteration_intact(const MalVm *vm) {
    return vm->semantic_epochs.string_iteration == MAL_SEMANTIC_EPOCH_INITIAL;
}

/** See MalSemanticEpochs.collection_iteration. */
static inline bool mal_vm_collection_iteration_intact(const MalVm *vm) {
    return vm->semantic_epochs.collection_iteration == MAL_SEMANTIC_EPOCH_INITIAL;
}

/** See MalSemanticEpochs.generator_protocol. */
static inline bool mal_vm_generator_protocol_intact(const MalVm *vm) {
    return vm->semantic_epochs.generator_protocol == MAL_SEMANTIC_EPOCH_INITIAL;
}

/** See MalSemanticEpochs.primordial_bindings. */
static inline bool mal_vm_primordial_bindings_intact(const MalVm *vm) {
    return vm->semantic_epochs.primordial_bindings == MAL_SEMANTIC_EPOCH_INITIAL;
}

static inline bool mal_vm_semantic_dependencies_hold(
    const MalVm *vm, u8 dependencies
) {
    const u8 watched =
        MAL_SEMANTIC_DEPENDENCY_PRIMITIVE_METHODS |
        MAL_SEMANTIC_DEPENDENCY_WATCHED_METHODS;
    if ((dependencies & watched) != 0 && !mal_vm_watched_methods_intact(vm)) {
        return false;
    }
    if ((dependencies & MAL_SEMANTIC_DEPENDENCY_ARRAY_ELEMENTS) != 0 &&
        !mal_vm_array_elements_intact(vm)) {
        return false;
    }
    if ((dependencies & MAL_SEMANTIC_DEPENDENCY_ARRAY_ITERATION) != 0 &&
        !mal_vm_array_iteration_intact(vm)) {
        return false;
    }
    if ((dependencies & MAL_SEMANTIC_DEPENDENCY_GENERATOR_PROTOCOL) != 0 &&
        !mal_vm_generator_protocol_intact(vm)) {
        return false;
    }
    if ((dependencies & MAL_SEMANTIC_DEPENDENCY_PRIMORDIAL_BINDINGS) != 0 &&
        !mal_vm_primordial_bindings_intact(vm)) {
        return false;
    }
    return true;
}

/**
 * A compiled speculation's entry check: true while every protector in
 * `dependencies` holds, so the speculation may run instead of its generic twin.
 */
static inline bool mal_vm_guard_semantic_epoch(const MalVm *vm, u8 dependencies) {
    bool holds = mal_vm_semantic_dependencies_hold(vm, dependencies);
    if (holds) {
        MAL_PERF_COUNT(semantic_guard_admissions);
        if (dependencies == MAL_SEMANTIC_DEPENDENCY_PRIMORDIAL_BINDINGS) {
            MAL_PERF_COUNT(primordial_binding_guard_admissions);
        }
    } else {
        MAL_PERF_COUNT(semantic_guard_rejections);
        if (dependencies == MAL_SEMANTIC_DEPENDENCY_PRIMORDIAL_BINDINGS) {
            MAL_PERF_COUNT(primordial_binding_guard_rejections);
        }
    }
    return holds;
}

static inline bool mal_vm_semantic_dependencies_admit(
    const MalVm *vm, u8 dependencies, u64 *activity_epoch_out
) {
    if (!mal_vm_semantic_dependencies_hold(vm, dependencies)) return false;
    if (activity_epoch_out == nullptr) return true;
    *activity_epoch_out = vm->semantic_epochs.activity;
    return *activity_epoch_out != 0;
}

static inline bool mal_vm_semantic_dependencies_validate(
    const MalVm *vm, u8 dependencies, u64 activity_epoch
) {
    return activity_epoch != 0 &&
        activity_epoch == vm->semantic_epochs.activity &&
        mal_vm_semantic_dependencies_hold(vm, dependencies);
}

static inline bool mal_vm_try_capture_collection_method(
    MalVm *vm,
    MalGuardedBuiltinCallOp operation,
    MalValue receiver,
    MalValue *method_out
) {
    if (!mal_vm_watched_methods_intact(vm)) return false;

    MalObject *collection;
    MalIntrinsic prototype_intrinsic;
    MalIntrinsic method_intrinsic;
    const byte *method_name;
    const bool map_receiver = mal_value_is_map_object(receiver);
    const bool set_receiver = mal_value_is_set_object(receiver);
    if (map_receiver) {
        MalMapObject *map = mal_value_to_map_object(receiver);
        collection = &map->object;
        prototype_intrinsic = MAL_INTRINSIC_MAP_PROTOTYPE;
        switch (operation) {
            case MAL_GUARDED_BUILTIN_MAP_GET:
            case MAL_GUARDED_BUILTIN_WEAK_MAP_GET:
                method_intrinsic = MAL_INTRINSIC_MAP_PROTOTYPE_GET;
                method_name = "get";
                break;
            case MAL_GUARDED_BUILTIN_MAP_SET:
            case MAL_GUARDED_BUILTIN_WEAK_MAP_SET:
                method_intrinsic = MAL_INTRINSIC_MAP_PROTOTYPE_SET;
                method_name = "set";
                break;
            case MAL_GUARDED_BUILTIN_MAP_HAS:
            case MAL_GUARDED_BUILTIN_SET_HAS:
            case MAL_GUARDED_BUILTIN_WEAK_MAP_HAS:
            case MAL_GUARDED_BUILTIN_WEAK_SET_HAS:
                method_intrinsic = MAL_INTRINSIC_MAP_PROTOTYPE_HAS;
                method_name = "has";
                break;
            case MAL_GUARDED_BUILTIN_MAP_DELETE:
            case MAL_GUARDED_BUILTIN_SET_DELETE:
            case MAL_GUARDED_BUILTIN_WEAK_MAP_DELETE:
            case MAL_GUARDED_BUILTIN_WEAK_SET_DELETE:
                method_intrinsic = MAL_INTRINSIC_MAP_PROTOTYPE_DELETE;
                method_name = "delete";
                break;
            default:
                return false;
        }
    } else if (set_receiver) {
        MalSetObject *set = mal_value_to_set_object(receiver);
        collection = &set->object;
        prototype_intrinsic = MAL_INTRINSIC_SET_PROTOTYPE;
        switch (operation) {
            case MAL_GUARDED_BUILTIN_SET_ADD:
            case MAL_GUARDED_BUILTIN_WEAK_SET_ADD:
                method_intrinsic = MAL_INTRINSIC_SET_PROTOTYPE_ADD;
                method_name = "add";
                break;
            case MAL_GUARDED_BUILTIN_MAP_HAS:
            case MAL_GUARDED_BUILTIN_SET_HAS:
            case MAL_GUARDED_BUILTIN_WEAK_MAP_HAS:
            case MAL_GUARDED_BUILTIN_WEAK_SET_HAS:
                method_intrinsic = MAL_INTRINSIC_SET_PROTOTYPE_HAS;
                method_name = "has";
                break;
            case MAL_GUARDED_BUILTIN_MAP_DELETE:
            case MAL_GUARDED_BUILTIN_SET_DELETE:
            case MAL_GUARDED_BUILTIN_WEAK_MAP_DELETE:
            case MAL_GUARDED_BUILTIN_WEAK_SET_DELETE:
                method_intrinsic = MAL_INTRINSIC_SET_PROTOTYPE_DELETE;
                method_name = "delete";
                break;
            default:
                return false;
        }
    } else if (mal_value_is_weak_map_object(receiver)) {
        MalWeakMapObject *weak = mal_value_to_weak_map_object(receiver);
        collection = &weak->object;
        prototype_intrinsic = MAL_INTRINSIC_WEAK_MAP_PROTOTYPE;
        switch (operation) {
            case MAL_GUARDED_BUILTIN_MAP_SET:
            case MAL_GUARDED_BUILTIN_WEAK_MAP_SET:
                method_intrinsic = MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_SET;
                method_name = "set";
                break;
            case MAL_GUARDED_BUILTIN_MAP_GET:
            case MAL_GUARDED_BUILTIN_WEAK_MAP_GET:
                method_intrinsic = MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_GET;
                method_name = "get";
                break;
            case MAL_GUARDED_BUILTIN_MAP_HAS:
            case MAL_GUARDED_BUILTIN_SET_HAS:
            case MAL_GUARDED_BUILTIN_WEAK_MAP_HAS:
            case MAL_GUARDED_BUILTIN_WEAK_SET_HAS:
                method_intrinsic = MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_HAS;
                method_name = "has";
                break;
            case MAL_GUARDED_BUILTIN_MAP_DELETE:
            case MAL_GUARDED_BUILTIN_SET_DELETE:
            case MAL_GUARDED_BUILTIN_WEAK_MAP_DELETE:
            case MAL_GUARDED_BUILTIN_WEAK_SET_DELETE:
                method_intrinsic = MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_DELETE;
                method_name = "delete";
                break;
            default:
                return false;
        }
    } else if (mal_value_is_weak_set_object(receiver)) {
        MalWeakSetObject *weak = mal_value_to_weak_set_object(receiver);
        collection = &weak->object;
        prototype_intrinsic = MAL_INTRINSIC_WEAK_SET_PROTOTYPE;
        switch (operation) {
            case MAL_GUARDED_BUILTIN_SET_ADD:
            case MAL_GUARDED_BUILTIN_WEAK_SET_ADD:
                method_intrinsic = MAL_INTRINSIC_WEAK_SET_PROTOTYPE_ADD;
                method_name = "add";
                break;
            case MAL_GUARDED_BUILTIN_MAP_HAS:
            case MAL_GUARDED_BUILTIN_SET_HAS:
            case MAL_GUARDED_BUILTIN_WEAK_MAP_HAS:
            case MAL_GUARDED_BUILTIN_WEAK_SET_HAS:
                method_intrinsic = MAL_INTRINSIC_WEAK_SET_PROTOTYPE_HAS;
                method_name = "has";
                break;
            case MAL_GUARDED_BUILTIN_MAP_DELETE:
            case MAL_GUARDED_BUILTIN_SET_DELETE:
            case MAL_GUARDED_BUILTIN_WEAK_MAP_DELETE:
            case MAL_GUARDED_BUILTIN_WEAK_SET_DELETE:
                method_intrinsic = MAL_INTRINSIC_WEAK_SET_PROTOTYPE_DELETE;
                method_name = "delete";
                break;
            default:
                return false;
        }
    } else {
        return false;
    }

    if (mal_object_prototype(collection) !=
            mal_value_to_object(vm->intrinsics[prototype_intrinsic])) {
        return false;
    }
    // An empty own-property layout cannot shadow a prototype method.
    if (((collection->shape != nullptr && collection->shape->inline_count != 0) ||
         mal_object_has_public_overflow(collection)) &&
        mal_object_get_own(
            collection,
            mal_intrinsic_string_key(vm, method_name)).present) {
        return false;
    }
    *method_out = vm->intrinsics[method_intrinsic];
    return true;
}

/** Deferred objects have no own named properties to shadow the intrinsic prototype. */
static inline bool mal_vm_has_deferred_intrinsic_prototype(
    const MalVm *vm, const MalObject *object, MalIntrinsic prototype
) {
    return mal_vm_watched_methods_intact(vm) && object->storage_kind == MAL_OBJECT_DEFERRED &&
        mal_object_prototype(object) == mal_value_to_object(vm->intrinsics[prototype]);
}

static inline bool mal_vm_try_capture_array_method(
    const MalVm *vm, MalValue receiver, MalIntrinsic method, MalValue *out
) {
    if (!mal_value_is_array_object(receiver) ||
        !mal_vm_has_deferred_intrinsic_prototype(vm, mal_value_to_object(receiver), MAL_INTRINSIC_ARRAY_PROTOTYPE) ||
        !mal_value_is_native_function_object(vm->intrinsics[method])) return false;
    *out = vm->intrinsics[method];
    MAL_PERF_COUNT(array_method_captures);
    return true;
}

/**
 * `mal_vm_try_capture_collection_method` for a receiver the compiler proved has the
 * collection brand whose `prototype_intrinsic` and `method_intrinsic` the site names.
 * With the brand and the method fixed at compile time, the capture reduces to the
 * protector and the receiver's prototype and own-property state. A receiver with any
 * own property, not just a shadowing one, is left to the site's generic load:
 * collections rarely carry own properties, and the load produces the same method.
 */
static inline bool mal_vm_try_capture_exact_collection_method(
    const MalVm *vm,
    MalValue receiver,
    MalIntrinsic prototype_intrinsic,
    MalIntrinsic method_intrinsic,
    MalValue *method_out
) {
    const MalObject *collection = mal_value_to_object(receiver);
    if (!mal_vm_has_deferred_intrinsic_prototype(vm, collection, prototype_intrinsic)) {
        MAL_PERF_COUNT(collection_exact_capture_misses);
        return false;
    }
    MAL_PERF_COUNT(collection_exact_capture_hits);
    *method_out = vm->intrinsics[method_intrinsic];
    return true;
}

/**
 * Speculative-call-inlining guard: whether `callee` is a plain function object with the
 * given function index — the candidate the call site was inlined against. A miss deopts to
 * the real call (so a reassigned global, a bound/native/proxy callee, or any other function
 * simply takes the un-inlined path). The heap-type test is inline; the index accessor is the
 * only out-of-line bit and is reached only when the type already matched.
 */
static inline bool mal_vm_callee_has_index(MalVm *vm, MalValue callee, i32 function_index) {
    if (!mal_value_is_heap_type(callee, MAL_HEAP_FUNCTION_OBJECT)) return false;
    const MalFunctionObject *function = (const MalFunctionObject *) mal_value_to_heap(callee);
    if (mal_function_object_function_index(function) != function_index) return false;
#if MAL_REALMS
    return function->realm == nullptr || function->realm == vm->current_realm;
#else
    (void) vm;
    return true;
#endif
}

/**
 * Whether `callee` is a closure of `function_index` whose creation environment
 * resolves `owner_function_index` to `scope`, the executing frame's scope for that
 * owner. Scope chains never relink, so a copy of the closure's body that resolves
 * the owner from the frame then reaches the bindings the call would. A closure
 * holding copied capture values names no scope and never matches.
 * Forced inline: guarded inline copies of closures check it on every call, and clang
 * otherwise keeps one out-of-line copy per program whose call costs more than the check.
 */
static inline __attribute__((always_inline)) bool mal_vm_guard_closure_environment(
    MalVm *vm, MalValue callee, i32 function_index, i32 owner_function_index, MalEnv *scope
) {
    if (scope == nullptr || !mal_vm_callee_has_index(vm, callee, function_index)) return false;
    MalEnv *creation = mal_value_to_function_object(callee)->creation_env;
    if (mal_env_is_single_owner(creation)) {
        return mal_env_untag_single_owner(creation) == scope && scope->function_index == owner_function_index;
    }
    return mal_vm_capture_owner(creation, owner_function_index) == scope;
}

/**
 * Whether `callee` is a bound function exotic object with exactly `bound_count` bound
 * arguments. Only %Function.prototype.bind% creates one and its internal slots never
 * change, so calling it is calling its target with its bound this and arguments,
 * whoever produced it.
 */
static inline bool mal_vm_guard_bound_function(MalValue callee, i32 bound_count) {
    bool matches = mal_value_is_bound_function_object(callee) &&
        mal_value_to_bound_function_object(callee)->bound_count == bound_count;
    if (matches) {
        MAL_PERF_COUNT(bound_function_guard_hits);
    } else {
        MAL_PERF_COUNT(bound_function_guard_misses);
    }
    return matches;
}

/**
 * A bound function's internal slot: 0 is [[BoundTargetFunction]], 1 [[BoundThis]] and
 * 2 + i [[BoundArguments]][i]. Any other value, or a missing argument, reads as
 * undefined, so the read is safe even where an optimizer moved it above its guard.
 */
static inline MalValue mal_vm_load_bound_function_slot(MalValue callee, i32 slot) {
    if (!mal_value_is_bound_function_object(callee)) return MAL_VALUE_UNDEFINED;
    const MalBoundFunctionObject *bound = mal_value_to_bound_function_object(callee);
    if (slot == 0) return bound->target;
    if (slot == 1) return bound->bound_this;
    return slot - 2 < bound->bound_count
        ? mal_bound_function_object_args(bound)[slot - 2] : MAL_VALUE_UNDEFINED;
}

/**
 * Normalize a value into a property key, converting canonical numeric strings
 * to index keys and non-key values through ToString.
 */
bool mal_vm_value_to_property_key(MalVm *vm, MalValue value, MalKey *key_out);

bool mal_vm_to_property_key(MalVm *vm, MalValue value, MalKey *key_out);

/** ToPropertyKey without inserting unseen strings into the VM atom table.
 * The caller must root the returned key across collection or JS reentry. */
bool mal_vm_to_property_query(MalVm *vm, MalValue value, MalKey *key_out);

/**
 * Read a resolved descriptor's value, invoking accessor getters with the
 * original receiver. Returns false when the getter threw; the throw
 * completion is left on the vm for the caller to propagate.
 */
bool mal_vm_desc_read(MalVm *vm, MalPropertyDesc desc, MalValue receiver, MalValue *out);

/**
 * CreateListFromArrayLike for Function/Reflect call seams. Small lists reuse the
 * caller-provided storage; larger lists are malloc-owned and must be freed by
 * the caller when the returned pointer differs from `inline_items`.
 */
bool mal_vm_create_list_from_array_like(
    MalVm *vm, MalValue list, MalValue *inline_items, i32 inline_capacity,
    MalValue **items_out, i32 *count_out);

/**
 * Spec [[OwnPropertyKeys]] over an object, including Proxy traps and the engine's
 * Array, TypedArray, String-wrapper, and module-namespace exotic own keys. The
 * returned dense array contains String/Symbol key values in property order.
 */
void mal_vm_prepare_script_function_own_keys(MalVm *vm, MalValue object);
bool mal_vm_own_property_keys(MalVm *vm, MalValue object, MalValue *keys_out);

/**
 * Spec [[GetOwnProperty]] over an object, including Proxy traps and exotic own
 * descriptors. A clean miss returns true with *present_out false.
 */
bool mal_vm_get_own_property(
    MalVm *vm, MalValue object, MalKey key, bool *present_out, MalPropertyDesc *desc_out);

/** Spec IsExtensible over ordinary and Proxy objects. */
bool mal_vm_is_extensible_object(MalVm *vm, MalValue object, bool *extensible_out);

/** [[PreventExtensions]], including lazy own properties; false reports an exception. */
bool mal_vm_prevent_extensions(MalVm *vm, MalValue object, bool *prevented_out);

/** Spec IsArray: recurse through Proxy targets and throw for a revoked Proxy. */
bool mal_vm_is_array(MalVm *vm, MalValue value, bool *is_array_out);

/**
 * Spec-flavored Get(receiver, key) over any value: nil receivers throw,
 * primitives resolve against their prototype intrinsics (string length and
 * index reads answered by the string itself), synthetic properties and
 * accessors are honored. Returns false when something threw; the missing
 * property reads as undefined.
 */
bool mal_vm_get_property(MalVm *vm, MalValue object_value, MalKey key, MalValue *out);

/**
 * CanonicalNumericIndexString (7.1.21): whether a string key is the canonical
 * string form of a Number (so a TypedArray treats it as an integer-index key).
 */
bool mal_vm_string_is_canonical_numeric_index(MalVm *vm, MalString *string);

/**
 * Whether a load of `key`, a stable string, is known to find nothing on the receiver:
 * it owns no named property and an earlier load found its builtin prototype chain
 * without the name. False only means unknown.
 */
bool mal_vm_builtin_chain_missing(const MalVm *vm, MalValue receiver, MalValue key);

/**
 * Record, after a load of `key` from the receiver found undefined, whether the name is
 * absent from its builtin chain, so `mal_vm_builtin_chain_missing` can answer later
 * loads until a prototype on that chain changes.
 */
void mal_vm_builtin_chain_note_missing(MalVm *vm, MalValue receiver, MalValue key);

/**
 * mal_vm_get_property with an explicit receiver passed to accessor getters,
 * implementing the spec [[Get]](P, Receiver). Used by Reflect.get.
 */
bool mal_vm_get_property_with_receiver(MalVm *vm, MalValue object_value, MalKey key, MalValue receiver, MalValue *out);

/**
 * Spec HasProperty(O, P) over an object: synthetic properties plus the ordinary
 * prototype chain. Backs the `in` operator and Reflect.has.
 */
bool mal_vm_has_property(MalVm *vm, MalValue object_value, MalKey key);

/**
 * Spec [[Set]] returning the boolean success (no throw on plain rejection); a
 * throwing user setter propagates via vm->completion. Backs Reflect.set.
 */
bool mal_vm_set_property(MalVm *vm, MalValue target, MalKey key, MalValue value, MalValue receiver);

/**
 * Spec [[Delete]] returning the boolean success. Backs the delete operator and
 * Reflect.deleteProperty.
 */
bool mal_vm_delete_property(MalVm *vm, MalValue object_value, MalKey key);

/**
 * Hint passed to ToPrimitive (spec OrdinaryToPrimitive): "default" and "number"
 * try valueOf before toString, "string" tries toString first. A @@toPrimitive
 * method receives the hint string.
 */
typedef enum MalToPrimitiveHint {
    MAL_TO_PRIMITIVE_DEFAULT,
    MAL_TO_PRIMITIVE_NUMBER,
    MAL_TO_PRIMITIVE_STRING,
} MalToPrimitiveHint;

/**
 * Spec ToPrimitive(input, hint). A non-object passes through unchanged. An
 * object is converted via @@toPrimitive (given the hint string) else
 * OrdinaryToPrimitive (valueOf/toString ordered by hint). Returns false and
 * leaves a pending throw completion on a non-callable @@toPrimitive, a
 * non-primitive result, a thrown method, or when no method yields a primitive.
 */
bool mal_vm_to_primitive(MalVm *vm, MalValue value, MalToPrimitiveHint hint, MalValue *out);

/**
 * Spec ToNumber with full ToPrimitive(number) for objects (@@toPrimitive, else
 * valueOf → toString). Throws TypeError on BigInt/Symbol (or a non-primitive
 * ToPrimitive result) and returns false; otherwise writes the number.
 */
bool mal_vm_to_number(MalVm *vm, MalValue value, f64 *out);

/**
 * Spec ToString with ToPrimitive(string) for objects. Throws TypeError on a
 * Symbol (or a non-primitive ToPrimitive result) and returns false; otherwise
 * writes the resulting string.
 */
bool mal_vm_to_string(MalVm *vm, MalValue value, MalString **out);
bool mal_vm_set_process_env(MalVm *vm, MalValue env, MalKey key, MalValue value);

/**
 * Spec ToNumeric: ToPrimitive(number) then, if the primitive is a BigInt, keep
 * it; else ToNumber. The result is either a Number value or a BigInt value.
 * Throws (returns false) on a Symbol operand or a thrown coercion method.
 */
bool mal_vm_to_numeric(MalVm *vm, MalValue value, MalValue *out);

/**
 * Add already-coerced primitives, throwing RangeError when a string result would
 * exceed the engine's UTF-16 length limit. Preserves an existing pending throw.
 */
MalValue mal_vm_add(MalVm *vm, MalValue left, MalValue right);

// Inputs are rooted primitive strings; pending throws and length-limit errors are preserved.
MalValue mal_vm_concat_strings_known(MalVm *vm, MalString *left, MalString *right);
// `+` over a String and a primitive whose ToString cannot call user code or throw.
MalValue mal_vm_concat_primitive_strings(MalVm *vm, MalValue left, MalValue right);
MalValue mal_vm_string_concat_length_slow(
    MalVm *vm, MalValue prefix_length, MalValue part, u32 following_quasi_length
);
// The caller supplies a scratch array. Converted parts stay rooted until the result is built.
MalValue mal_vm_concat_strings(MalVm *vm, MalValue *parts, i32 count, bool template);

/** UTF-16 units a compiled function's string accumulator keeps outside the heap. */
#define MAL_LOCAL_STRING_BUILDER_CAPACITY ((u32) 128)

/**
 * A compiled function's string accumulator. While `active`, the units are the value of
 * the one live register that holds the accumulator, and `synced` says whether that
 * register already holds an equal heap string; an inactive builder leaves the value in
 * the register. Units take one byte each until a unit above Latin-1 arrives. The
 * compiler proves that a reset precedes every other use, so the state starts
 * uninitialized.
 */
typedef struct MalLocalStringBuilder {
    u32 length;
    bool active;
    bool synced;
    bool wide;
    union {
        u8 latin1[MAL_LOCAL_STRING_BUILDER_CAPACITY];
        c16 utf16[MAL_LOCAL_STRING_BUILDER_CAPACITY];
    } units;
} MalLocalStringBuilder;

/** Start from the empty string, which the register holds. */
static inline void mal_local_string_builder_clear(MalLocalStringBuilder *builder) {
    builder->length = 0;
    builder->wide = false;
    builder->active = true;
    builder->synced = true;
}

bool mal_local_string_builder_adopt_string(MalLocalStringBuilder *builder, MalString *string);

/**
 * Activate an inactive builder from the String VALUE its register holds, unless it is
 * too long to keep outside the heap.
 */
static inline bool mal_local_string_builder_adopt(MalLocalStringBuilder *builder, MalValue value) {
    MalString *string = mal_value_to_string(value);
    return string->length <= MAL_LOCAL_STRING_BUILDER_CAPACITY &&
        mal_local_string_builder_adopt_string(builder, string);
}

bool mal_local_string_builder_append_string(MalLocalStringBuilder *builder, MalString *string);

/**
 * Append VALUE to an active builder. A value that is not a String, or that would not fit,
 * returns false without changing the builder: the caller then takes the ordinary `+`.
 */
static inline bool mal_local_string_builder_append(MalLocalStringBuilder *builder, MalValue value) {
    if (!mal_value_is_string(value)) return false;
    MalString *string = mal_value_to_string(value);
    if (string->length == 1 && string->storage < MAL_STRING_STORAGE_DEPENDENT &&
        builder->length < MAL_LOCAL_STRING_BUILDER_CAPACITY) {
        c16 unit = mal_string_flat_code_unit_at(string, 0);
        if (builder->wide) {
            builder->units.utf16[builder->length++] = unit;
        } else if (unit <= UINT8_MAX) {
            builder->units.latin1[builder->length++] = (u8) unit;
        } else {
            return mal_local_string_builder_append_string(builder, string);
        }
        builder->synced = false;
        MAL_PERF_COUNT(string_builder_appends);
        return true;
    }
    return mal_local_string_builder_append_string(builder, string);
}

/** The builder's value as a heap string, which the caller stores in the live register. */
MalValue mal_local_string_builder_materialize(MalVm *vm, MalLocalStringBuilder *builder);

/** Append an iterator's scalar while preserving lone surrogates and paired units. */
static inline bool mal_local_string_builder_append_code_point(
    MalLocalStringBuilder *builder, u32 point
) {
    u32 width = point > UINT16_MAX ? 2 : 1;
    if (builder->length > MAL_LOCAL_STRING_BUILDER_CAPACITY - width) return false;
    if (!builder->wide && point > UINT8_MAX) {
        for (u32 index = builder->length; index > 0; index--)
            builder->units.utf16[index - 1] = builder->units.latin1[index - 1];
        builder->wide = true;
    }
    if (!builder->wide) {
        builder->units.latin1[builder->length] = (u8) point;
    } else if (width == 1) {
        builder->units.utf16[builder->length] = (c16) point;
    } else {
        mal_utf16_emit_pair(point, builder->units.utf16 + builder->length);
    }
    builder->length += width;
    builder->synced = false;
    MAL_PERF_COUNT(string_builder_appends);
    return true;
}

MalValue mal_vm_string_from_code_point(MalVm *vm, u32 point);

bool mal_local_string_builder_equals_string(
    const MalLocalStringBuilder *builder, MalString *string);

/** Strict equality of the builder's value with VALUE, without materializing it. */
static inline bool mal_local_string_builder_equals(
    const MalLocalStringBuilder *builder, MalValue value
) {
    MAL_PERF_COUNT(string_builder_projections);
    if (!mal_value_is_string(value)) return false;
    MalString *string = mal_value_to_string(value);
    return string->length == builder->length &&
        mal_local_string_builder_equals_string(builder, string);
}

/**
 * Spec InstanceofOperator(value, target): `value instanceof target`, deciding by
 * target's @@hasInstance when it has one and by OrdinaryHasInstance otherwise.
 * A throw is left in vm->completion and answers false.
 */
bool mal_vm_instanceof(MalVm *vm, MalValue value, MalValue target);

/**
 * Spec OrdinaryHasInstance: non-callable targets answer false, a bound function
 * answers InstanceofOperator for its target (that target's own @@hasInstance
 * included), then the value's prototype chain is walked looking for
 * target.prototype. A throw is left in vm->completion and answers false.
 */
bool mal_vm_ordinary_has_instance(MalVm *vm, MalValue target, MalValue value);

/**
 * Spec IsConstructor: bound functions defer to their target, proxies retain the
 * [[Construct]] slot fixed at creation (including after revocation), native
 * functions consult their [[Construct]] flag, and ordinary script functions are
 * constructors iff non-generator/non-async.
 */
bool mal_vm_is_constructor(MalVm *vm, MalValue value);

void mal_op_move(MalCallable *callable, const MalInstruction *instruction);

void mal_op_base_construct_result(
    MalCallable *callable, const MalInstruction *instruction);

void mal_op_create_number(MalCallable *callable, const MalInstruction *instruction);

void mal_op_create_f64(MalCallable *callable, const MalInstruction *instruction);

void mal_op_create_boolean(MalCallable *callable, const MalInstruction *instruction);

void mal_op_create_string(MalCallable *callable, const MalInstruction *instruction);

void mal_op_create_bigint(MalCallable *callable, const MalInstruction *instruction);

void mal_op_create_object(MalCallable *callable, const MalInstruction *instruction);
void mal_op_create_base_construct_receiver(
    MalCallable *callable, const MalInstruction *instruction);

void mal_op_create_object_shaped(MalCallable *callable, const MalInstruction *instruction);

void mal_op_create_array(MalCallable *callable, const MalInstruction *instruction);
void mal_op_instantiate_literal_template(MalCallable *callable, const MalInstruction *instruction);
void mal_op_query_static_data(MalCallable *callable, const MalInstruction *instruction);
void mal_op_create_module_namespace(MalCallable *callable, const MalInstruction *instruction);
void mal_op_create_template_object(MalCallable *callable, const MalInstruction *instruction);
void mal_op_with_enter(MalCallable *callable, const MalInstruction *instruction);
void mal_op_with_exit(MalCallable *callable, const MalInstruction *instruction);
void mal_op_with_get(MalCallable *callable, const MalInstruction *instruction);
void mal_op_with_resolve_base(MalCallable *callable, const MalInstruction *instruction);
void mal_op_with_set(MalCallable *callable, const MalInstruction *instruction);
void mal_op_is_empty(MalCallable *callable, const MalInstruction *instruction);

void mal_op_create_undefined(MalCallable *callable, const MalInstruction *instruction);
void mal_op_create_empty(MalCallable *callable, const MalInstruction *instruction);
void mal_op_throw_if_tdz(MalCallable *callable, const MalInstruction *instruction);

void mal_op_create_null(MalCallable *callable, const MalInstruction *instruction);

void mal_op_create_function(MalCallable *callable, const MalInstruction *instruction);

void mal_op_create_arguments_object(MalCallable *callable, const MalInstruction *instruction);
void mal_op_load_argument_count(MalCallable *callable, const MalInstruction *instruction);
void mal_op_load_argument(MalCallable *callable, const MalInstruction *instruction);
void mal_op_load_static_argument(MalCallable *callable, const MalInstruction *instruction);

/** Read an incoming value without observing an arguments object's properties. */
static inline MalValue mal_vm_load_dynamic_argument(
    const MalValue *arguments, i32 count, MalValue key
) {
    if (!mal_ops_is_number(key)) return MAL_VALUE_UNDEFINED;
    f64 number = mal_ops_number_as_f64(key);
    if (!(number >= 0.0 && number < (f64) count)) return MAL_VALUE_UNDEFINED;
    u32 index = (u32) number;
    return number == (f64) index ? arguments[index] : MAL_VALUE_UNDEFINED;
}

// Build an arguments object over `args`; a non-empty map aliases indexed
// properties to the owning function's captured formals, across object and block
// environments on the active chain. Shared by both execution backends.
MalValue mal_create_arguments_object(
    MalVm *vm, const MalValue *args, i32 arg_count, MalValue callee, MalEnv *env,
    i32 owner_function_index, bool mapped, i32 mapped_argument_count,
    const i32 *mapped_argument_slots
);

/**
 * Whether a static read of an index at or beyond the supplied count is undefined
 * without materializing the arguments object, given the activation's materialized
 * object or undefined. A fresh arguments object owns no such index, and its
 * prototype is %Object.prototype%, which has none to inherit while the
 * indexed-prototype protector holds.
 */
static inline bool mal_vm_static_argument_absent(MalValue materialized) {
    return mal_value_is_undefined(materialized) && mal_array_elements_protector;
}

void mal_op_load_this(MalCallable *callable, const MalInstruction *instruction);

void mal_op_load_new_target(MalCallable *callable, const MalInstruction *instruction);

void mal_op_load_callee(MalCallable *callable, const MalInstruction *instruction);

void mal_op_call(
    MalCallable *callable, const MalInstruction *instruction, const i32 *data,
    MalValue callee, MalHeapType callee_type
);
bool mal_op_call_guarded_math(
    MalCallable *callable, const MalInstruction *instruction);
bool mal_op_call_guarded_builtin(
    MalCallable *callable, const MalInstruction *instruction);
/**
 * A CALL of a primordial DataView accessor, performed in place when its Number
 * operands need no conversion and the access fits a fixed view over an attached,
 * unshared buffer; false leaves the call, and every error it raises, to the builtin.
 */
MAL_PRESERVE_MOST bool mal_op_call_data_view(
    MalCallable *callable, const MalInstruction *instruction, const i32 *data, MalValue receiver
);
#include "generated/known_native_entries.inc"
MalValue mal_vm_call_known_dispatch(MalVm *vm, MalNativeFunctionCallback callback, i32 node, MalValue receiver, const MalValue *args, i32 count, i32 flags);

/**
 * A compiled plain call names the exact callback and its locked primordial. The
 * primordial graph retains the callee, so one span over the receiver and arguments
 * covers every operand across user code or an explicit collection inside the builtin.
 */
static inline MalValue mal_vm_call_known_native(
    MalVm *vm, MalNativeFunctionCallback callback, i32 node, MalValue *operands, i32 count, i32 flags
) {
    const MalValue *args = count == 0 ? nullptr : operands + 1;
#if MAL_VM_LOCKED_PRIMORDIAL_FAST_PATHS && !(MAL_PROFILE && MAL_PERF_STATS)
    if (flags == 0 && !mal_perf_stats_enabled) {
        MalValue callee = vm->known_primordial_values[node];
        if (callee != 0 && vm->completion.kind != MAL_COMPLETION_THROW) {
            MalIsolateLocals *isolate = vm->isolate;
            MalRootSpan roots = {.slots = operands, .count = count + 1, .prev = isolate->root_span_head};
            isolate->root_span_head = &roots;
            vm->gc_native_frames++;
            MalValue result = callback(vm, operands[0], args, count, MAL_VALUE_UNDEFINED, callee);
            vm->gc_native_frames--;
            isolate->root_span_head = roots.prev;
            return vm->completion.kind == MAL_COMPLETION_THROW ? vm->completion.value : result;
        }
    }
#endif
    return mal_vm_call_known_dispatch(vm, callback, node, operands[0], args, count, flags);
}
MalValue mal_vm_call_known(MalVm *vm, i32 operation, MalValue receiver, const MalValue *args, i32 count, i32 flags);
void mal_op_call_known(MalCallable *callable, const MalInstruction *instruction);
#if !MAL_REALMS
/** The offset that marks a binary Math kernel in `MalVm.known_math_operations`. */
#define MAL_VM_KNOWN_MATH_BINARY 64
/**
 * A CALL_KNOWN of a loaded Math primordial on Number arguments, computed in place;
 * false leaves the call, and any conversion it performs, to the builtin.
 */
bool mal_op_call_known_math(MalCallable *callable, const MalInstruction *instruction);
#endif


void mal_op_call_spread(MalCallable *callable, const MalInstruction *instruction);
void mal_op_call_rest_arguments(MalCallable *callable, const MalInstruction *instruction);
/** A private, unmaterialized argument list has no observable reads under this protocol. */
static inline bool mal_vm_rest_arguments_can_forward(
    MalVm *vm, MalValue callee, MalValue this_value, bool apply
) {
    if (!apply) return mal_builtin_array_iterator_protocol_guard(vm);
    if (!mal_value_is_native_function_object(callee)) return false;
    MalNativeFunctionObject *native = mal_value_to_native_function_object(callee);
    if (mal_native_function_object_callback(native) != mal_builtin_function_prototype_apply)
        return false;
#if MAL_REALMS
    if (native->realm != vm->current_realm) return false;
#endif
    return mal_value_is_callable(this_value);
}

MalCompletion mal_vm_op_call_rest_arguments(MalVm *vm, MalValue callee, MalValue this_value, MalValue receiver, const MalValue *args, i32 arg_count, i32 start, i32 flags, MalValue *state, const MalValue *prefix, i32 prefix_count, MalValue owner_callee, MalEnv *owner_env, i32 owner_index);

void mal_op_call_spread_iterable(
    MalCallable *callable, const MalInstruction *instruction);

void mal_op_construct(MalCallable *callable, const MalInstruction *instruction);

void mal_op_construct_spread(MalCallable *callable, const MalInstruction *instruction);
void mal_op_construct_spread_iterable(MalCallable *callable, const MalInstruction *instruction);

/**
 * `super(a, b)`: [[Construct]] the parent forwarding the derived constructor's
 * new.target, then bind the result as `this`. The parent comes from
 * registers[parent], the argument registers from the instruction's side data.
 */
void mal_op_construct_super(MalCallable *callable, const MalInstruction *instruction);

/** The default derived constructor's super(): mal_op_construct_super with this frame's arguments. */
void mal_op_construct_super_forward(MalCallable *callable, const MalInstruction *instruction);

/** `super(...args)`: mal_op_construct_super with the arguments in an array register. */
void mal_op_construct_super_spread(MalCallable *callable, const MalInstruction *instruction);

void mal_op_construct_super_explicit(MalCallable *callable, const MalInstruction *instruction);

void mal_op_set_this(MalCallable *callable, const MalInstruction *instruction);

void mal_op_throw(MalCallable *callable, const MalInstruction *instruction);

void mal_op_catch(MalCallable *callable, const MalInstruction *instruction);

void mal_op_binary(MalCallable *callable, const MalInstruction *instruction);

/**
 * Fast path for a binary operation over two boxed Numbers.
 * It performs no coercion and returns false for every other operand/operator, so
 * the caller can preserve the generic operation's observable fallback exactly.
 */
static inline bool mal_vm_try_binary_number_fast(
    MalBinaryOp op, MalValue left, MalValue right, MalValue *out
) {
    if (op == MAL_BIN_ADD && mal_value_is_int32(left) && mal_value_is_int32(right)) {
        MAL_PERF_COUNT(binary_number_arithmetic_hits);
        *out = mal_ops_add_numbers(left, right);
        return true;
    }

    if (op == MAL_BIN_SUB && mal_value_is_int32(left) && mal_value_is_int32(right)) {
        i64 result = (i64) mal_value_to_i32(left) - (i64) mal_value_to_i32(right);
        MAL_PERF_COUNT(binary_number_arithmetic_hits);
        *out = result >= INT32_MIN && result <= INT32_MAX
            ? mal_value_from_i32((i32) result)
            : mal_ops_number_value((f64) result);
        return true;
    }

    if (op == MAL_BIN_MUL && mal_value_is_int32(left) && mal_value_is_int32(right)) {
        i32 l = mal_value_to_i32(left);
        i32 r = mal_value_to_i32(right);
        MAL_PERF_COUNT(binary_number_arithmetic_hits);
        if ((l == 0 || r == 0) && ((l < 0) != (r < 0))) {
            *out = MAL_VALUE_NEGATIVE_ZERO;
            return true;
        }
        i64 result = (i64) l * (i64) r;
        *out = result >= INT32_MIN && result <= INT32_MAX
            ? mal_value_from_i32((i32) result)
            : mal_ops_number_value((f64) result);
        return true;
    }

    if (op == MAL_BIN_DIV && mal_value_is_int32(left) && mal_value_is_int32(right)) {
        i32 l = mal_value_to_i32(left);
        i32 r = mal_value_to_i32(right);
        MAL_PERF_COUNT(binary_number_arithmetic_hits);
        // An exact quotient stays int32 unless it is -0 (zero dividend, negative
        // divisor) or 2^31 (INT32_MIN / -1); those, a zero divisor and inexact
        // quotients take the double division. Excluding -1 keeps C `/` defined.
        if (r > 0 || (r < -1 && l != 0)) {
            i32 quotient = l / r;
            if (quotient * r == l) {
                *out = mal_value_from_i32(quotient);
                return true;
            }
        }
        *out = mal_ops_number_value((f64) l / (f64) r);
        return true;
    }

    // C `%` truncates toward zero, so its result has the dividend's sign like
    // Number::remainder, except that a zero result of a negative dividend is -0.
    // A zero divisor (NaN) and -1 (INT32_MIN % -1 is undefined in C) take the
    // double path below.
    if (op == MAL_BIN_REM && mal_value_is_int32(left) && mal_value_is_int32(right)) {
        i32 l = mal_value_to_i32(left);
        i32 r = mal_value_to_i32(right);
        if (r != 0 && r != -1) {
            i32 result = l % r;
            MAL_PERF_COUNT(binary_number_arithmetic_hits);
            *out = result == 0 && l < 0 ? MAL_VALUE_NEGATIVE_ZERO : mal_value_from_i32(result);
            return true;
        }
    }

    if (op >= MAL_BIN_LT && op <= MAL_BIN_STRICT_NEQ &&
        mal_value_is_int32(left) && mal_value_is_int32(right)) {
        i32 l = mal_value_to_i32(left);
        i32 r = mal_value_to_i32(right);
        bool result;
        switch (op) {
            case MAL_BIN_LT: result = l < r; break;
            case MAL_BIN_LTE: result = l <= r; break;
            case MAL_BIN_GT: result = l > r; break;
            case MAL_BIN_GTE: result = l >= r; break;
            case MAL_BIN_EQ:
            case MAL_BIN_STRICT_EQ: result = l == r; break;
            case MAL_BIN_NEQ:
            case MAL_BIN_STRICT_NEQ: result = l != r; break;
            default: return false;
        }
        MAL_PERF_COUNT(binary_number_comparison_hits);
        if (op == MAL_BIN_STRICT_EQ || op == MAL_BIN_STRICT_NEQ) {
            MAL_PERF_COUNT(interpreter_strict_direct_hits);
        }
        *out = mal_value_new_boolean(result);
        return true;
    }

    if (!mal_ops_is_number(left) || !mal_ops_is_number(right)) {
        return false;
    }

    if (op == MAL_BIN_BIT_AND && mal_value_is_int32(left) && mal_value_is_int32(right)) {
        MAL_PERF_COUNT(binary_number_bitwise_hits);
        *out = mal_value_from_i32(mal_value_to_i32(left) & mal_value_to_i32(right));
        return true;
    }

    f64 l = mal_ops_number_as_f64(left);
    f64 r = mal_ops_number_as_f64(right);
    switch (op) {
        case MAL_BIN_ADD:
            MAL_PERF_COUNT(binary_number_arithmetic_hits);
            *out = mal_ops_add_numbers(left, right);
            return true;
        case MAL_BIN_SUB:
            MAL_PERF_COUNT(binary_number_arithmetic_hits);
            *out = mal_ops_number_value(l - r);
            return true;
        case MAL_BIN_MUL:
            MAL_PERF_COUNT(binary_number_arithmetic_hits);
            *out = mal_ops_number_value(l * r);
            return true;
        case MAL_BIN_DIV:
            MAL_PERF_COUNT(binary_number_arithmetic_hits);
            *out = mal_ops_number_value(l / r);
            return true;
        case MAL_BIN_REM:
            MAL_PERF_COUNT(binary_number_arithmetic_hits);
            *out = mal_ops_number_value(mal_number_remainder(l, r));
            return true;
        case MAL_BIN_POW:
            MAL_PERF_COUNT(binary_number_arithmetic_hits);
            *out = mal_ops_number_value(mal_number_exponentiate(l, r));
            return true;
        case MAL_BIN_BIT_AND:
            MAL_PERF_COUNT(binary_number_bitwise_hits);
            *out = mal_value_from_i32(mal_ops_number_to_i32(l) & mal_ops_number_to_i32(r));
            return true;
        case MAL_BIN_BIT_OR:
            MAL_PERF_COUNT(binary_number_bitwise_hits);
            *out = mal_value_from_i32(mal_ops_number_to_i32(l) | mal_ops_number_to_i32(r));
            return true;
        case MAL_BIN_BIT_XOR:
            MAL_PERF_COUNT(binary_number_bitwise_hits);
            *out = mal_value_from_i32(mal_ops_number_to_i32(l) ^ mal_ops_number_to_i32(r));
            return true;
        case MAL_BIN_SHL: {
            MAL_PERF_COUNT(binary_number_bitwise_hits);
            u32 result = (u32) mal_ops_number_to_i32(l) << (mal_ops_number_to_i32(r) & 0x1F);
            *out = mal_value_from_i32(mal_ops_u32_to_i32(result));
            return true;
        }
        case MAL_BIN_SHR:
            MAL_PERF_COUNT(binary_number_bitwise_hits);
            *out = mal_value_from_i32(
                mal_ops_number_to_i32(l) >> (mal_ops_number_to_i32(r) & 0x1F));
            return true;
        case MAL_BIN_USHR: {
            MAL_PERF_COUNT(binary_number_bitwise_hits);
            u32 result = (u32) mal_ops_number_to_i32(l) >> (mal_ops_number_to_i32(r) & 0x1F);
            *out = result <= INT32_MAX ? mal_value_from_i32((i32) result) : mal_ops_number_value((f64) result);
            return true;
        }
        case MAL_BIN_LT:
            MAL_PERF_COUNT(binary_number_comparison_hits);
            *out = mal_value_new_boolean(l < r);
            return true;
        case MAL_BIN_LTE:
            MAL_PERF_COUNT(binary_number_comparison_hits);
            *out = mal_value_new_boolean(l <= r);
            return true;
        case MAL_BIN_GT:
            MAL_PERF_COUNT(binary_number_comparison_hits);
            *out = mal_value_new_boolean(l > r);
            return true;
        case MAL_BIN_GTE:
            MAL_PERF_COUNT(binary_number_comparison_hits);
            *out = mal_value_new_boolean(l >= r);
            return true;
        case MAL_BIN_EQ:
            MAL_PERF_COUNT(binary_number_comparison_hits);
            *out = mal_value_new_boolean(l == r);
            return true;
        case MAL_BIN_STRICT_EQ:
            MAL_PERF_COUNT(binary_number_comparison_hits);
            MAL_PERF_COUNT(interpreter_strict_direct_hits);
            *out = mal_value_new_boolean(l == r);
            return true;
        case MAL_BIN_NEQ:
            MAL_PERF_COUNT(binary_number_comparison_hits);
            *out = mal_value_new_boolean(l != r);
            return true;
        case MAL_BIN_STRICT_NEQ:
            MAL_PERF_COUNT(binary_number_comparison_hits);
            MAL_PERF_COUNT(interpreter_strict_direct_hits);
            *out = mal_value_new_boolean(l != r);
            return true;
        case MAL_BIN_IN:
        case MAL_BIN_INSTANCEOF:
            return false;
    }
    return false;
}

/**
 * Strict equality is a pure leaf unless two distinct strings need a content
 * comparison. That comparison may flatten cons strings, so it retains the
 * synchronized generic boundary. Loose equality is a leaf when either side is
 * undefined or null, which `?.` and `??` test: it converts nothing and holds exactly
 * when both sides are.
 */
static inline bool mal_vm_try_binary_equality_fast(
    MalBinaryOp op, MalValue left, MalValue right, MalValue *out
) {
    if (op == MAL_BIN_EQ || op == MAL_BIN_NEQ) {
        if (!mal_value_is_nil(left) && !mal_value_is_nil(right)) return false;
        bool equal = mal_value_is_nil(left) && mal_value_is_nil(right);
        *out = mal_value_new_boolean(op == MAL_BIN_EQ ? equal : !equal);
        return true;
    }
    if (op != MAL_BIN_STRICT_EQ && op != MAL_BIN_STRICT_NEQ) {
        return false;
    }
    if (left != right && mal_value_is_string(left) && mal_value_is_string(right)) {
        MAL_PERF_COUNT(interpreter_strict_string_fallbacks);
        return false;
    }

    bool equal = mal_ops_strict_equal_bool(left, right);
    MAL_PERF_COUNT(interpreter_strict_direct_hits);
    *out = mal_value_new_boolean(op == MAL_BIN_STRICT_EQ ? equal : !equal);
    return true;
}

static inline void mal_perf_binary_number_fallback(MalBinaryOp op) {
    switch (op) {
        case MAL_BIN_ADD:
        case MAL_BIN_SUB:
        case MAL_BIN_MUL:
        case MAL_BIN_DIV:
        case MAL_BIN_REM:
        case MAL_BIN_POW:
            MAL_PERF_COUNT(binary_number_arithmetic_fallbacks);
            return;
        case MAL_BIN_LT:
        case MAL_BIN_LTE:
        case MAL_BIN_GT:
        case MAL_BIN_GTE:
        case MAL_BIN_EQ:
        case MAL_BIN_NEQ:
        case MAL_BIN_STRICT_EQ:
        case MAL_BIN_STRICT_NEQ:
            MAL_PERF_COUNT(binary_number_comparison_fallbacks);
            return;
        case MAL_BIN_BIT_AND:
        case MAL_BIN_BIT_OR:
        case MAL_BIN_BIT_XOR:
        case MAL_BIN_SHL:
        case MAL_BIN_SHR:
        case MAL_BIN_USHR:
            MAL_PERF_COUNT(binary_number_bitwise_fallbacks);
            return;
        case MAL_BIN_IN:
        case MAL_BIN_INSTANCEOF:
            MAL_PERF_COUNT(binary_number_other_fallbacks);
            return;
    }
}

/**
 * Value-returning core of a binary operator, shared by mal_op_binary and the
 * compiled-function backend. Throws (via vm->completion) on bad `in`/
 * `instanceof` operands or BigInt domain errors, returning undefined.
 */
MalValue mal_vm_binary_op(MalVm *vm, MalBinaryOp op, MalValue left, MalValue right);

#define MAL_INSTANCEOF_WALK_LIMIT 64u

/**
 * OrdinaryHasInstance once the target is known to use it and its `prototype` is read.
 * Declines a non-object `prototype`, a Proxy in the chain and a chain past the walk
 * limit.
 */
static inline __attribute__((always_inline)) bool mal_vm_default_instanceof_walk(
    MalValue value, MalValue prototype_value, MalValue *out
) {
    // OrdinaryHasInstance answers a primitive before it reads `prototype`.
    if (!mal_value_is_object(value)) {
        MAL_PERF_COUNT(instanceof_default_hits);
        *out = MAL_VALUE_FALSE;
        return true;
    }
    if (!mal_value_is_object(prototype_value)) return false;
    const MalObject *prototype = mal_value_to_object(prototype_value);
    const MalObject *link = mal_value_to_object(value);
    // Leaf entries share this walk and keep their work bounded, so a longer chain
    // declines to the full operator.
    for (u32 hop = 0; hop < MAL_INSTANCEOF_WALK_LIMIT; hop++) {
        if (link->header.type == MAL_HEAP_PROXY_OBJECT) return false;
        link = mal_object_prototype(link);
        if (link == prototype || link == nullptr) {
            MAL_PERF_COUNT(instanceof_default_hits);
            *out = mal_value_new_boolean(link != nullptr);
            return true;
        }
    }
    return false;
}

/**
 * InstanceofOperator for a script or native function whose [[Prototype]] is this realm's
 * %Function.prototype% and that has no own @@hasInstance. %Function.prototype%[@@hasInstance]
 * is non-writable and non-configurable, so such a target always runs the intrinsic
 * OrdinaryHasInstance. Every other target declines, as do a `prototype` that is not an own
 * data property holding an object (absent, lazily created, or the TypeError case) and a
 * Proxy in `value`'s chain, whose getPrototypeOf trap is observable. Never allocates or
 * throws.
 */
static inline __attribute__((always_inline)) bool mal_vm_try_default_instanceof(
    MalVm *vm, MalValue value, MalValue target, MalValue *out
) {
    if (!mal_value_is_function_object(target) && !mal_value_is_native_function_object(target))
        return false;
    const MalObject *callable = mal_value_to_object(target);
    const MalObject *parent = mal_object_prototype(callable);
    MalValue prototype_value;
    if (parent == nullptr ||
        parent != mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]) ||
        !mal_vm_lacks_own_has_instance(vm, callable) ||
        !(mal_vm_try_constructor_prototype_shape(vm, callable, &prototype_value) ||
            mal_vm_constructor_prototype_data(vm, callable, &prototype_value))) {
        return false;
    }
    return mal_vm_default_instanceof_walk(value, prototype_value, out);
}

/** `value instanceof target`, the operator compiled code calls. */
MalValue mal_vm_instanceof_value(MalVm *vm, MalValue value, MalValue target);

MalValue mal_vm_add_number_left(MalVm *vm, f64 left, MalValue right);

/**
 * Arithmetic, bitwise or shift operator over two BigInt operands, excluding `>>>`.
 * Compiled code calls it once both operand kinds are proven, so a constant operator
 * reduces to one leaf call. Failures throw and return a null BigInt value.
 */
static inline MalValue mal_vm_bigint_binary(MalVm *vm, MalBinaryOp op, MalValue left, MalValue right) {
    const MalBigInt *a = mal_value_to_bigint(left), *b = mal_value_to_bigint(right);
    MalBigInt *result;
    switch (op) {
        case MAL_BIN_ADD: result = mal_bigint_add(&vm->heap, a, b); break;
        case MAL_BIN_SUB: result = mal_bigint_subtract(&vm->heap, a, b); break;
        case MAL_BIN_MUL: result = mal_bigint_multiply(&vm->heap, a, b); break;
        case MAL_BIN_DIV: result = mal_bigint_divide(&vm->heap, a, b, false); break;
        case MAL_BIN_REM: result = mal_bigint_divide(&vm->heap, a, b, true); break;
        case MAL_BIN_POW: result = mal_bigint_power(&vm->heap, a, b); break;
        case MAL_BIN_BIT_AND: result = mal_bigint_bitwise(&vm->heap, a, b, '&'); break;
        case MAL_BIN_BIT_OR: result = mal_bigint_bitwise(&vm->heap, a, b, '|'); break;
        case MAL_BIN_BIT_XOR: result = mal_bigint_bitwise(&vm->heap, a, b, '^'); break;
        case MAL_BIN_SHL: result = mal_bigint_shift(&vm->heap, a, b, false); break;
        case MAL_BIN_SHR: result = mal_bigint_shift(&vm->heap, a, b, true); break;
        default: __builtin_unreachable();
    }
    return mal_value_from_bigint(result);
}

void mal_op_unary(MalCallable *callable, const MalInstruction *instruction);

/**
 * Value-returning core of a unary operator, shared by mal_op_unary and the
 * compiled-function backend. Unary `+` on a BigInt throws via vm->completion.
 */
MalValue mal_vm_unary_op(MalVm *vm, MalUnaryOp op, MalValue value);

static inline MalValue mal_vm_unary_op_fast(MalVm *vm, MalUnaryOp op, MalValue value) {
    if (op == MAL_UNARY_TO_NUMERIC &&
        (mal_ops_is_number(value) || mal_value_is_bigint(value))) {
        return value;
    }
    if (op == MAL_UNARY_PLUS && mal_ops_is_number(value)) return value;
    // Template substitutions of untyped parts are mostly strings and numbers.
    if (op == MAL_UNARY_TO_STRING) {
        if (mal_value_is_string(value)) return value;
        if (mal_ops_is_number(value)) {
            return mal_value_from_string(mal_ops_to_string(&vm->heap, value));
        }
    }
    // ToNumber of a String, undefined, null and a Boolean runs no user code and cannot throw.
    // Compiled code may evaluate a coercion before the branch that tests for these,
    // as in `sum += values[index] ?? 0` over a holey array.
    if (op == MAL_UNARY_PLUS || op == MAL_UNARY_TO_NUMERIC) {
        if (mal_value_is_string(value)) return mal_ops_string_value_to_number(mal_value_to_string(value));
        if (mal_value_is_undefined(value)) return MAL_VALUE_NAN;
        if (mal_value_is_null(value)) return mal_value_from_i32(0);
        if (mal_value_is_boolean(value)) return mal_value_from_i32(mal_value_to_boolean(value) ? 1 : 0);
    }
    if (op == MAL_UNARY_NEGATE && mal_ops_is_number(value)) {
        // Zero and INT32_MIN leave the int32 range or produce -0 when negated.
        if (mal_value_is_int32(value) && mal_value_to_i32(value) != 0 &&
            mal_value_to_i32(value) != INT32_MIN) {
            return mal_value_from_i32(-mal_value_to_i32(value));
        }
        return mal_value_from_f64_convert_nan(-mal_ops_number_as_f64(value));
    }
    if (op == MAL_UNARY_INCREMENT || op == MAL_UNARY_DECREMENT) {
        if (mal_value_is_int32(value)) {
            i32 number = mal_value_to_i32(value);
            if (op == MAL_UNARY_INCREMENT && number < INT32_MAX) {
                return mal_value_from_i32(number + 1);
            }
            if (op == MAL_UNARY_DECREMENT && number > INT32_MIN) {
                return mal_value_from_i32(number - 1);
            }
        }
        if (mal_ops_is_number(value)) {
            return mal_ops_number_value(mal_ops_number_as_f64(value) +
                (op == MAL_UNARY_INCREMENT ? 1.0 : -1.0));
        }
    }
    return mal_vm_unary_op(vm, op, value);
}

/** Classify a value using the exact result categories of the typeof operator. */
MalTypeofResult mal_vm_typeof_result(MalValue value);

/** Non-allocating canonical typeof predicate used by both execution backends. */
static inline bool mal_vm_typeof_compare(MalValue value, MalTypeofResult expected) {
    switch (expected) {
        case MAL_TYPEOF_UNDEFINED:
            return mal_value_is_undefined(value);
        case MAL_TYPEOF_OBJECT: {
            if (mal_value_is_null(value)) {
                return true;
            }
            MalValue value_class = value & MAL_VALUE_CLASS_MASK;
            if (value_class == MAL_VALUE_ARRAY) {
                return true;
            }
            return value_class == MAL_VALUE_OBJECT && !mal_value_is_callable(value);
        }
        case MAL_TYPEOF_BOOLEAN:
            return mal_value_is_boolean(value);
        case MAL_TYPEOF_NUMBER:
            return mal_ops_is_number(value);
        case MAL_TYPEOF_STRING:
            return mal_value_is_string(value);
        case MAL_TYPEOF_SYMBOL:
            return mal_value_is_symbol(value);
        case MAL_TYPEOF_BIGINT:
            return mal_value_is_bigint(value);
        case MAL_TYPEOF_FUNCTION:
            return mal_value_is_callable(value);
        case MAL_TYPEOF_RESULT_COUNT:
            return false;
    }
    return false;
}

void mal_op_typeof_compare(MalCallable *callable, const MalInstruction *instruction);

void mal_op_store_global(MalCallable *callable, const MalInstruction *instruction);

void mal_op_load_global(MalCallable *callable, const MalInstruction *instruction);

MalValue mal_vm_load_primordial(MalVm *vm, i32 node);
void mal_op_load_primordial(MalCallable *callable, const MalInstruction *instruction);
void mal_op_load_intrinsic(MalCallable *callable, const MalInstruction *instruction);

void mal_op_load_captured(MalCallable *callable, const MalInstruction *instruction);
void mal_op_guard_function_index(MalCallable *callable, const MalInstruction *instruction);
void mal_op_guard_base_constructor_layout(
    MalCallable *callable, const MalInstruction *instruction);

struct MalInlineCache;
bool mal_vm_guard_base_constructor_layout(
	MalVm *vm, MalValue callee, i32 function_index, i32 key_count,
	const i32 *key_string_indices, i32 method_string_index,
	i32 method_function_index, struct MalInlineCache *ic);

void mal_op_store_captured(MalCallable *callable, const MalInstruction *instruction);

void mal_op_env_push(MalCallable *callable, const MalInstruction *instruction);
void mal_op_env_copy(MalCallable *callable, const MalInstruction *instruction);
void mal_op_env_pop(MalCallable *callable);
void mal_op_env_restore(MalCallable *callable, const MalInstruction *instruction);

/**
 * Read/write a captured binding by walking the environment chain to the owning
 * activation. Shared by the load/store-captured ops and the compiled backend.
 */
MalValue mal_vm_load_captured_slow(MalEnv *env, i32 owner_function_index, i32 index);

/** A hit in the nearest (possibly single-owner) scope stays inline; other layouts walk out of line. */
static inline MalValue mal_vm_load_captured(MalEnv *env, i32 owner_function_index, i32 index) {
    const MalEnv *scope = mal_env_untag_single_owner(env);
    if (scope != nullptr && scope->function_index == owner_function_index &&
        index >= 0 && index < scope->slot_count) {
        return mal_env_slot_load(scope, index);
    }
    return mal_vm_load_captured_slow(env, owner_function_index, index);
}

static inline MalValue mal_vm_load_captured_value_at(
    MalEnv *env, i32 owner_function_index, i32 index, i32 capture_index
) {
    if (mal_env_is_single_owner(env)) {
        MalEnv *owner = mal_env_untag_single_owner(env);
        return owner->function_index == owner_function_index && index >= 0 && index < owner->slot_count
            ? mal_env_slot_load(owner, index) : MAL_VALUE_UNDEFINED;
    }
    if (env != nullptr && env->function_index == MAL_ENV_CAPTURE_VALUES &&
            capture_index >= 0 && capture_index < env->slot_count) {
        const MalClosureCaptureValue *capture = &mal_env_capture_values_layout(env)[capture_index];
        if (capture->owner_function_index == owner_function_index && capture->captured_index == index)
            return mal_env_slot_load(env, capture_index + 1);
    }
    return mal_vm_load_captured(env, owner_function_index, index);
}

// The old slot is atomic. Load it only while the snapshot-at-the-beginning barrier needs it.
static inline void mal_vm_replace_capture(MalEnv *scope, i32 index, MalValue value) {
    if (mal_gc_marking_active) mal_gc_satb_record(mal_env_slot_load(scope, index));
    mal_env_slot_store(scope, index, value);
}

static inline __attribute__((always_inline)) void mal_vm_store_captured_kernel(
    MalEnv *env, i32 owner_function_index, i32 index, MalValue value, bool needs_card
) {
    MalEnv *scope = mal_env_untag_single_owner(env);
    if (scope == nullptr || scope->function_index != owner_function_index) {
        scope = mal_vm_capture_owner(env, owner_function_index);
    }
    if (scope == nullptr) return;
    mal_vm_replace_capture(scope, index, value);
    if (needs_card) mal_gc_card(&scope->header, value);
}

static inline void mal_vm_store_captured(
    MalEnv *env, i32 owner_function_index, i32 index, MalValue value
) {
    mal_vm_store_captured_kernel(env, owner_function_index, index, value, true);
}

static inline void mal_vm_store_captured_non_heap(
    MalEnv *env, i32 owner_function_index, i32 index, MalValue value
) {
    mal_vm_store_captured_kernel(env, owner_function_index, index, value, false);
}

void mal_op_load_property(MalCallable *callable, const MalInstruction *instruction);
void mal_op_load_property_static(MalCallable *callable, const MalInstruction *instruction);
void mal_op_load_property_static_known_own_slot_fallback(
    MalCallable *callable, const MalInstruction *instruction);
void mal_op_load_property_static_shape_case_fallback(
    MalCallable *callable, const MalInstruction *instruction);

void mal_op_store_property(MalCallable *callable, const MalInstruction *instruction);
void mal_op_store_property_static(MalCallable *callable, const MalInstruction *instruction);
void mal_op_store_property_static_known_own_slot_fallback(
    MalCallable *callable, const MalInstruction *instruction);

/**
 * Value-returning Get / completion-signalling Set with an already-evaluated key
 * value, shared by the load/store-property ops and the compiled backend. A load
 * returns undefined and a store signals through vm->completion on a throw; the
 * compiled caller passes its statically-known strictness to the store.
 */
MalValue mal_vm_op_load_property(MalVm *vm, MalValue object_value, MalValue key_value);

void mal_vm_op_store_property(MalVm *vm, MalValue object_value, MalValue key_value, MalValue value, bool strict);

// Extra polymorphic shapes cached inline for one fixed-key object-property site
// (beyond the monomorphic primary) before it is treated as megamorphic. 3 extra +
// the primary = a 4-way site, matching the common "handful of shapes" case.
#define MAL_IC_POLY_EXTRA 3

/**
 * Inline cache for a single property-access site. The primary entry (shape/slot,
 * or a protector-gated special entry) is the monomorphic fast path; a fixed-key
 * object site that sees more than one shape accumulates the alternates in the
 * inline polymorphic overflow (`poly_shape`/`poly_slot`), checked right after the
 * primary so a 2-4-shape site stays on the inline fast path instead of an
 * out-of-line re-resolve. A shape is immutable and shares the owning VM/heap
 * lifetime with these cache rows, so a cached (shape -> slot) remains valid for
 * the life of the site. Zero-initialized
 * (shape == nullptr, poly_count == 0) means empty — the overflow is inline (no
 * heap allocation), so there is nothing to free on teardown.
 *
 * Shape slots fit in one byte (the runtime caps inline shapes at 64). The shared
 * polymorphic payload packs either three byte-sized slots or one 64-bit
 * deep-chain fallback epoch. This keeps the full typed site in 72 bytes without
 * reducing four-way polymorphism.
 */
typedef struct MalInlineCache {
    union {
        const struct MalShape *shape;
        // Exact current-realm primitive prototype for a primitive-value entry.
        const struct MalObject *prototype;
        const MalTable *global_table;
    };
    // Computed sites can change keys. Only stable names, such as a program literal,
    // a property atom or a retained symbol, can serve as untraced identities.
    // MAL_IC_MODE_GLOBAL_DATA uses this word for the receiver identity. Its
    // fixed property name is owned by the access site.
    MalValue key;
    // `value` caches a resolved property value for protector-gated modes and
    // dependency-registered inherited rows:
    //  - primitive-method: `mode == MAL_IC_MODE_PRIMITIVE_VALUE` — `value` is
    //    `key` on that primitive kind's (unmodified) prototype chain.
    //  - watched-intrinsic own property: `mode == MAL_IC_MODE_WATCHED_VALUE` —
    //    `value` is `key`'s own value on a watched intrinsic (String, Math, …),
    //    which lives in the overflow table (no shape slot).
    // Both value modes hold only while no watched built-in object changed since
    // the row was filled (see `watched_epoch`). Under MAL_REALMS a primitive-method
    // entry is additionally tagged with its exact realm; `prototype` guards the
    // current intrinsic in all builds.
    // A plain object-shape entry has `prim_kind` 0 and a real `slot` (uses
    // object->slots).
    union {
        MalValue value;
        const struct MalShape *alternate_missing_shape;
        // MAL_IC_MODE_INHERITED_TABLE: generation of the holder's entry handle.
        u64 table_handle_epoch;
        // A super data row validates the identity stored in the holder's table.
        u64 table_key_identity;
    };
    // For a watched-value entry, the exact watched
    // object the value belongs to. Shape is NOT a unique discriminator — the
    // typed-array constructors (and other same-layout intrinsics) share one
    // shape yet hold different overflow-table values (e.g. BYTES_PER_ELEMENT), so
    // a polymorphic site reading `.BYTES_PER_ELEMENT` off different constructors
    // would false-hit on shape+key alone. Watched intrinsics are immortal, so this
    // pointer is stable (never freed/reused — no ABA). Under MAL_REALMS this
    // storage is the realm tag for primitive-method entries; the modes are
    // mutually exclusive. NULL for other entries.
#if MAL_REALMS
    union {
        const struct MalObject *obj;
        const MalRealm *realm;
        void *entry;
    };
#else
    union {
        const struct MalObject *obj;
        void *entry;
    };
#endif
    // Polymorphic overflow, stored SoA (parallel `poly_shape[i]` / `poly_slot[i]`)
    // for own-slot modes. A transition-store entry uses `poly_shape[0]` for its
    // exact child shape. In inherited modes the same pointer storage retains
    // exact prototype objects: [0] is the receiver's first prototype and [1] is
    // the resolved holder. Missing mode either retains a short all-shaped chain
    // here (polymorphic across equal-layout prototype objects) or one exact
    // deep/dictionary first prototype. Exact identity matters because equal
    // receiver shapes do not imply equal prototype objects or dictionary state.
    // The watched value rows (primitive-value, watched-value, and an
    // inherited-value row without polymorphic entries) use none of it and keep
    // the builtin-identity epoch they were filled under instead: each caches a
    // value a lookup found through watched objects, so a polyfill's later installs
    // of new names keep it. The epoch is 32 bits wide to keep the 32-bit layout;
    // see mal_vm_watched_rows_fillable.
    union {
        const struct MalShape *poly_shape[MAL_IC_POLY_EXTRA];
        const struct MalObject *proto_object[MAL_IC_POLY_EXTRA];
        // An exact missing chain retains only its first prototype. The other
        // words can remember additional receiver shapes that lack the same key.
        struct {
            const struct MalObject *prototype;
            const struct MalShape *shapes[MAL_IC_POLY_EXTRA - 1];
        } exact_missing;
        u32 watched_epoch;
#if UINTPTR_MAX == UINT64_MAX
        // Exact encoded descriptor key for the 64-bit pack's global-data row.
        u64 global_key_word;
#endif
    };
    u8 slot;
    byte poly_data[8];
    u8 prim_kind;
    u8 poly_count;
    // In inherited modes, receiver shape + null overflow guard own absence.
    // A positive dependency-registered value row has poly_count > 0; exact
    // first-prototype identity plus eager chain invalidation keeps its cached value
    // sound at arbitrary depth. The poly_count == 0 value row retains the watched
    // built-in protector fallback. Slot/table rows are the global-epoch fallback.
    u8 mode;
    u8 receiver_type;
    bool megamorphic;
} MalInlineCache;

static_assert(sizeof(MalInlineCache) == (sizeof(void *) == 8 ? 72 : 56), "MalInlineCache must retain its pointer-width-specific layout");

/**
 * Whether a row proven under `epoch` may be filled now, so that it records the
 * epoch. Rows hold 32 bits: once the epoch passes that range, or is exhausted and
 * no longer advances, no row fills, so a stored epoch never repeats.
 */
static inline bool mal_vm_epoch_row_fillable(u64 epoch) {
    return epoch != 0 && epoch <= UINT32_MAX;
}

/**
 * Whether a watched value row may be filled now. Every change that can alter a
 * value found through watched built-in objects advances the builtin-identity
 * epoch, so a row records the epoch it was proven under.
 */
static inline bool mal_vm_watched_rows_fillable(const MalVm *vm) {
    return mal_vm_epoch_row_fillable(vm->semantic_epochs.watched_methods);
}

/** Whether every builtin identity held since a watched value row was filled. */
static inline bool mal_vm_watched_row_current(const MalVm *vm, u32 watched_epoch) {
    return watched_epoch == vm->semantic_epochs.watched_methods;
}

/**
 * A number-record field's last proven shape row, held in a native frame local
 * across loop iterations. Shapes live as long as the heap, so the row stays sound
 * after its cache row changes, and C compilers keep it in registers across the
 * field stores that force cache-row reloads. A null shape never matches.
 */
typedef struct MalShapeSnapshot {
    const struct MalShape *shape;
    u8 slot;
} MalShapeSnapshot;

static inline u8 mal_ic_poly_slot(const MalInlineCache *ic, u8 index) {
    return ic->poly_data[index];
}

static inline void mal_ic_set_poly_slot(MalInlineCache *ic, u8 index, u32 slot) {
    if (slot >= UINT8_MAX) abort();
    ic->poly_data[index] = (u8) slot;
}

static inline void mal_ic_promote_poly_slot(MalInlineCache *ic, u8 index) {
    const MalShape *shape = ic->shape;
    u8 slot = ic->slot;
    ic->shape = ic->poly_shape[index];
    ic->slot = mal_ic_poly_slot(ic, index);
    ic->poly_shape[index] = shape;
    mal_ic_set_poly_slot(ic, index, slot);
}

/** Packed deep-chain fallback epoch in the first eight payload bytes. */
static inline u64 mal_ic_unpack_prototype_epoch(const MalInlineCache *ic) {
    u64 epoch = 0;
    for (u8 i = 0; i < 8; i++) {
        epoch |= (u64) ic->poly_data[i] << (i * 8);
    }
    return epoch;
}

static inline void mal_ic_set_recorded_prototype_epoch(MalInlineCache *ic, u64 epoch) {
    for (u8 i = 0; i < 8; i++) {
        ic->poly_data[i] = (byte) (epoch >> (i * 8));
    }
}

// `slot` sentinel marking a protector-gated value entry (`value` holds the result,
// there is no object slot). A real shape slot is a small inline index.
#define MAL_IC_VALUE_SLOT UINT8_MAX

#define MAL_IC_MODE_SHAPE 0u
#define MAL_IC_MODE_INHERITED_VALUE 1u
#define MAL_IC_MODE_PRIMITIVE_VALUE 2u
#define MAL_IC_MODE_STRING_LENGTH 3u
#define MAL_IC_MODE_ARRAY_LENGTH 4u
#define MAL_IC_MODE_INHERITED_SLOT 5u
#define MAL_IC_MODE_INHERITED_TABLE 6u
#define MAL_IC_MODE_MISSING 7u
#define MAL_IC_MODE_TRANSITION 8u
#define MAL_IC_MODE_OWN_TABLE 9u
#define MAL_IC_MODE_TYPED_ARRAY_LENGTH 10u
#define MAL_IC_MODE_CONSTRUCTOR_LAYOUT 11u
#define MAL_IC_MODE_COLLECTION_SIZE 12u
// `value` is the getter of an accessor on an ordinary prototype chain, called on a hit.
#define MAL_IC_MODE_INHERITED_GETTER 13u
// `value` is the setter of such an accessor; a store site calls it on a hit.
#define MAL_IC_MODE_INHERITED_SETTER 14u
// `value` is `key`'s own value on the exact watched intrinsic `obj`, valid while the
// primitive-method protector holds; shape-mode rows therefore always name a real slot.
#define MAL_IC_MODE_WATCHED_VALUE 15u
// An accessor probe's site resolved to something other than its accessor, so the probe
// leaves every access to the site's own load or store.
#define MAL_IC_MODE_ACCESSOR_DECLINED 16u
// `entry` hints `key`'s own accessor in a dictionary receiver's table. Same-layout
// receivers own different getter closures, so a hit reads the getter from the receiver.
#define MAL_IC_MODE_OWN_GETTER 17u
// A DataView's `byteLength` through the intact accessor; the view's extent is read per hit.
#define MAL_IC_MODE_DATA_VIEW_BYTE_LENGTH 18u
// A typed array's or ArrayBuffer's `byteLength` through the intrinsic getter, under the
// same dependency-registered chain proof as MAL_IC_MODE_TYPED_ARRAY_LENGTH. The extent is
// read per hit.
#define MAL_IC_MODE_TYPED_ARRAY_BYTE_LENGTH 19u
#define MAL_IC_MODE_ARRAY_BUFFER_BYTE_LENGTH 20u
#define MAL_IC_MODE_FUNCTION_METADATA 21u
#define MAL_IC_MODE_PROTOTYPE_MEMBER 22u
// A super row watches its base through the holder. A data hit reads the current
// value because native builtins can overwrite a field without changing its layout.
#define MAL_IC_MODE_SUPER_GETTER 23u
#define MAL_IC_MODE_SUPER_SLOT 24u
#define MAL_IC_MODE_SUPER_TABLE 25u
#define MAL_IC_MODE_GLOBAL_DATA 26u

#define MAL_IC_MISSING_SHAPE_CHAIN 0u
#define MAL_IC_MISSING_EXACT_CHAIN 1u
#define MAL_IC_RECEIVER_DICTIONARY UINT8_MAX

/*
 * A constructor-layout guard whose row already watches this callee. The row is filled
 * only after its site's function-index and chain checks pass, and a mutation of the
 * constructor or its prototype chain clears it, so a hit needs neither check again.
 * A guard that also proves a prototype method still compares the callee's realm, which
 * the row does not record and the out-of-line guard checks before its own hit.
 */
static inline __attribute__((always_inline)) bool mal_vm_guard_base_constructor_layout_hit(
    MalVm *vm, MalValue callee, i32 function_index, bool proves_method, const MalInlineCache *ic
) {
    if (ic->mode != MAL_IC_MODE_CONSTRUCTOR_LAYOUT ||
        !mal_vm_callee_has_index(vm, callee, function_index) ||
        ic->obj != &mal_value_to_function_object(callee)->object) {
        return false;
    }
#if MAL_REALMS
    if (proves_method && mal_value_to_function_object(callee)->realm != vm->current_realm) {
        return false;
    }
#else
    (void) proves_method;
#endif
    return true;
}

// Primitive kinds for MAL_IC_MODE_PRIMITIVE_VALUE (0 = not cacheable).
enum {
    MAL_PRIM_KIND_STRING = 1,
    MAL_PRIM_KIND_NUMBER,
    MAL_PRIM_KIND_BOOLEAN,
    MAL_PRIM_KIND_SYMBOL,
    MAL_PRIM_KIND_BIGINT,
};

static inline u8 mal_vm_primitive_method_kind(MalValue value) {
    if (mal_value_is_string(value)) return MAL_PRIM_KIND_STRING;
    if (mal_ops_is_number(value)) return MAL_PRIM_KIND_NUMBER;
    if (mal_value_is_boolean(value)) return MAL_PRIM_KIND_BOOLEAN;
    if (mal_value_is_symbol(value)) return MAL_PRIM_KIND_SYMBOL;
    if (mal_value_is_bigint(value)) return MAL_PRIM_KIND_BIGINT;
    return 0;
}

static inline MalIntrinsic mal_vm_primitive_method_proto_slot(u8 kind) {
    switch (kind) {
        case MAL_PRIM_KIND_STRING: return MAL_INTRINSIC_STRING_PROTOTYPE;
        case MAL_PRIM_KIND_NUMBER: return MAL_INTRINSIC_NUMBER_PROTOTYPE;
        case MAL_PRIM_KIND_BOOLEAN: return MAL_INTRINSIC_BOOLEAN_PROTOTYPE;
        case MAL_PRIM_KIND_SYMBOL: return MAL_INTRINSIC_SYMBOL_PROTOTYPE;
        default: return MAL_INTRINSIC_BIGINT_PROTOTYPE;
    }
}

// Megamorphic stub cache: a shared, per-VM, direct-mapped (shape, key) -> data slot
// table consulted when a per-site cache has gone megamorphic (saw more shapes than
// the inline N-way holds). It scales to any number of shapes and bounds the
// megamorphic worst case — an O(1) probe instead of a per-access shape search that
// also thrashes the single site cache. Loads accept any data slot; stores additionally
// require the cached attributes to be default-writable. Direct-mapped: a collision
// just re-resolves and overwrites, so a stale/absent entry is only a perf miss.
#define MAL_STUB_CACHE_BITS 14
#define MAL_STUB_CACHE_SIZE (1u << MAL_STUB_CACHE_BITS)

// Each registered row owns its dependencies; a second bank preserves the first probe.
#define MAL_INHERITED_STUB_CACHE_BITS 12
#define MAL_INHERITED_STUB_CACHE_SET_COUNT (1u << MAL_INHERITED_STUB_CACHE_BITS)
#define MAL_INHERITED_STUB_CACHE_ROW_COUNT (2u * MAL_INHERITED_STUB_CACHE_SET_COUNT)

typedef struct MalPropertyStubEntry {
    const struct MalShape *shape;
    MalValue key;
    u32 slot;
    u8 attrs;
} MalPropertyStubEntry;

static_assert(sizeof(MalPropertyStubEntry) == 24,
              "property stub entry must stay in three words");

/** Direct-mapped index for (shape, key) in the stub cache. */
static inline u32 mal_stub_hash(const struct MalShape *shape, MalValue key) {
    // Heap size classes make nearby shapes share many low address bits, so the row comes
    // from the product's high bits, which every input bit reaches. Shapes and key atoms
    // are both allocated in runs with small strides, so a plain sum of the two addresses
    // repeats across different (shape, key) pairs, and those pairs would evict each other
    // on every probe of a record loop. Multiplying the key first spreads its differences
    // over the whole word, where nearby shape addresses cannot cancel them.
    u64 h = ((u64) (uptr) shape ^ ((u64) key * UINT64_C(0xff51afd7ed558ccd))) *
        UINT64_C(0x9e3779b97f4a7c15);
    return (u32) (h >> (64 - MAL_STUB_CACHE_BITS));
}

/** Set index for an exact inherited receiver family. */
static inline u32 mal_inherited_stub_hash(
    const struct MalShape *shape, const struct MalObject *prototype, MalValue key
) {
    // Classes declared in sequence get their prototypes, and later their instances'
    // shapes, at fixed strides, so a plain sum of the shape and a shifted prototype can
    // be equal for two receivers of one polymorphic site. Two receivers in a set whose
    // first way is held evict each other from the second way on every call. Rotating
    // the prototype and key into the other halves of the word keeps small differences
    // in one address from cancelling those in another.
    u64 p = (u64) (uptr) prototype;
    u64 k = (u64) key;
    u64 h = ((u64) (uptr) shape ^ ((p << 32) | (p >> 32)) ^ ((k << 16) | (k >> 48))) *
        UINT64_C(0x9e3779b97f4a7c15);
    return (u32) (h >> (64 - MAL_INHERITED_STUB_CACHE_BITS));
}

/**
 * Inline-cached property load/store miss handlers. Generated code and the
 * interpreter first probe plain-object slots and guarded value/length entries;
 * everything else falls through here for polymorphic probes, generic semantics,
 * and cache refill. Stores remain limited to plain shaped data slots.
 */
MalValue mal_vm_op_load_property_ic(MalVm *vm, MalValue object_value, MalValue key_value, MalInlineCache *ic);
#if MAL_PROFILE && MAL_PERF_STATS
MalValue mal_vm_op_load_property_ic_profiled(
    MalVm *vm, MalValue object_value, MalValue key_value, MalInlineCache *ic, i32 profile_site_id);
#endif
/**
 * [[Get]] of the C string literal `name` through a per-VM inline cache keyed by
 * the literal's address, for runtime code that reads the same names, such as a
 * stream's `emit`, from objects of a few recurring shapes and prototype chains.
 * Returns false with a pending throw.
 */
bool mal_vm_get_static(MalVm *vm, MalValue receiver, const byte *name, MalValue *out);

/**
 * Continue immediately after the complete generated static-name cache probe misses.
 * `atom` indexes `vm->string_constant_atoms` for the static property name.
 */
MalValue mal_vm_op_load_property_ic_static_miss(
    MalVm *vm, MalValue object_value, i32 atom, MalInlineCache *ic);
#if MAL_PROFILE && MAL_PERF_STATS
MalValue mal_vm_op_load_property_ic_static_miss_profiled(
    MalVm *vm, MalValue object_value, i32 atom, MalInlineCache *ic, i32 profile_site_id);
#endif

void mal_vm_op_store_property_ic(MalVm *vm, MalValue object_value, MalValue key_value, MalValue value, bool strict, MalInlineCache *ic);

typedef struct MalPropertyCachePool {
    MalInlineCache *sites;
} MalPropertyCachePool;

/** Address a lazily allocated dense property cache entry. */
static inline MalInlineCache *mal_vm_property_ic_at(
    MalCallable *callable, i32 ic_index
) {
    MalPropertyCachePool *pool =
        &callable->vm->property_cache[callable->function_index];
    MalInlineCache *caches = pool->sites;
    if (__builtin_expect(caches == nullptr, 0)) {
        mal_vm_ensure_function_caches(callable->vm, callable->function_index);
        caches = pool->sites;
    }
    return &caches[ic_index];
}

/** Lazily allocate the shared megamorphic property stub array. */
MalPropertyStubEntry *mal_vm_property_stub_cache(MalVm *vm);

/** Lazily allocate inherited rows, or return null without a cache on allocation failure. */
MalInlineCache *mal_vm_inherited_property_stub_cache(MalVm *vm);

#define MAL_BUILTIN_MISSING_ROW_BITS 8
#define MAL_BUILTIN_MISSING_ROW_COUNT (1u << MAL_BUILTIN_MISSING_ROW_BITS)

typedef struct MalBuiltinMissingRow {
    MalValue key;
    // Realms use the same intrinsic slot for distinct prototype chains.
    MalValue prototype;
    /**
     * The watched-objects epoch the absence was proven under: a new name on any
     * watched object can answer it. See mal_vm_epoch_row_fillable.
     */
    u32 watched_epoch;
} MalBuiltinMissingRow;

/**
 * Inline dense-array index access for the native backend (render-native-c), so a `obj[i]`
 * read/write of a dense array is a direct vector load/store rather than a nested
 * runtime call. A non-array object, a non-int32 key, or a dense miss falls back to
 * the inline-cached op (which handles every other case identically). At -O2 the
 * C compiler inlines the dense check into the caller; the fallback call survives only
 * on the slow path. These mirror the runtime fast paths in mal_vm_op_store_property_keyed
 * / mal_vm_get_property_with_receiver, so the interpreter and native backends agree.
 */
/**
 * Plain-object (`MAL_HEAP_OBJECT`) guard for a property-access region: returns the
 * object pointer, or null for any non-plain-object receiver (array/function/primitive
 * wrapper/…), which then takes the general IC path. Like mal_vm_as_array, the guard is
 * sound across a whole region even past a call/allocation — the heap type is invariant,
 * the collector is non-moving, and the object register keeps it rooted.
 */
static inline MalObject *mal_vm_as_object(MalValue v) {
    return mal_value_is_heap_type(v, MAL_HEAP_OBJECT) ? (MalObject *) mal_value_to_heap(v) : nullptr;
}

// Named own slots use MalObject storage; indexed and internal properties require their original lookup.
static inline MalObject *mal_vm_as_own_slot_object(MalValue v) {
    if ((v & MAL_VALUE_CLASS_MASK) == MAL_VALUE_CALLABLE) {
        return (MalObject *) mal_value_to_heap(v);
    }
    if (!mal_value_is_object(v)) return nullptr;
    switch (mal_value_heap_type(v)) {
        case MAL_HEAP_OBJECT:
        case MAL_HEAP_ARGUMENTS_OBJECT:
        case MAL_HEAP_ARRAY_OBJECT:
        case MAL_HEAP_TYPED_ARRAY_OBJECT:
        case MAL_HEAP_MAP_OBJECT:
        case MAL_HEAP_SET_OBJECT:
        case MAL_HEAP_DATE_OBJECT:
        case MAL_HEAP_REGEXP_OBJECT:
        case MAL_HEAP_PROMISE_OBJECT:
        case MAL_HEAP_ARRAY_BUFFER_OBJECT:
        case MAL_HEAP_DATA_VIEW_OBJECT:
            return (MalObject *) mal_value_to_heap(v);
        default:
            return nullptr;
    }
}

/** Return the exact precompiled literal-shape case for a plain object, or -1. */
static inline i32 mal_vm_select_shape_case(
    MalVm *vm, MalValue receiver, i32 candidate_count, const i32 *candidates
) {
    MAL_PERF_COUNT(shape_case_probes);
    MalObject *object = mal_vm_as_object(receiver);
    if (object == nullptr) {
        MAL_PERF_COUNT(shape_case_fallbacks);
        return -1;
    }
    for (i32 index = 0; index < candidate_count; index++) {
        i32 function_index = candidates[index * 2];
        i32 shape_cache_index = candidates[index * 2 + 1];
        if (function_index < 0 ||
            function_index >= vm->runtime_image->function_count ||
            shape_cache_index < 0 ||
            shape_cache_index >=
                vm->runtime_image->functions[function_index].literal_shape_count) {
            continue;
        }
        MalShape **row = vm->literal_shape_cache[function_index];
        MalShape *shape = row == nullptr ? nullptr : row[shape_cache_index];
        if (shape != nullptr && object->shape == shape) {
            MAL_PERF_COUNT(shape_case_hits);
            return index;
        }
    }
    MAL_PERF_COUNT(shape_case_fallbacks);
    return -1;
}

/** Read the slot licensed by a preceding, still-live exact shape case. */
static inline bool mal_vm_try_load_shape_case(
    MalValue receiver,
    i32 shape_case,
    i32 slot_count,
    const i32 *slots,
    MalValue *out
) {
    MAL_PERF_COUNT(shape_case_load_probes);
    if (shape_case < 0 || shape_case >= slot_count) {
        MAL_PERF_COUNT(shape_case_load_fallbacks);
        return false;
    }
    MalObject *object = mal_vm_as_object(receiver);
    if (object == nullptr) {
        MAL_PERF_COUNT(shape_case_load_fallbacks);
        return false;
    }
    i32 slot = slots[shape_case];
    if (slot < 0 || (u32) slot >= object->shape->inline_count) {
        MAL_PERF_COUNT(shape_case_load_fallbacks);
        return false;
    }
    *out = mal_object_field_load_shaped(object, slot);
    MAL_PERF_COUNT(shape_case_load_hits);
    return true;
}

static inline bool mal_vm_object_try_load_static(
    const MalObject *object, MalInlineCache *ic, MalValue *out
);

/** Warm one empty property IC from portable compiler-certified shape rows. */
static inline void mal_vm_seed_known_own_slot_ic(
    MalVm *vm,
    MalInlineCache *ic,
    MalValue key,
    i32 candidate_count,
    const i32 *candidates
) {
    if (ic->key != 0) return;
    for (i32 index = 0; index < candidate_count; index++) {
        i32 shape_function_index = candidates[index * 3];
        i32 shape_cache_index = candidates[index * 3 + 1];
        i32 slot = candidates[index * 3 + 2];
        if (shape_function_index < 0 ||
            shape_function_index >= vm->runtime_image->function_count ||
            shape_cache_index < 0 ||
            shape_cache_index >=
                vm->runtime_image->functions[shape_function_index].literal_shape_count ||
            slot < 0 || slot >= UINT8_MAX) {
            continue;
        }
        MalShape **row = vm->literal_shape_cache[shape_function_index];
        MalShape *shape = row == nullptr ? nullptr : row[shape_cache_index];
        if (shape == nullptr || (u32) slot >= shape->inline_count) continue;
        if (ic->shape == nullptr) {
            ic->shape = shape;
            ic->key = key;
            ic->slot = (u8) slot;
            ic->prim_kind = 0;
            ic->poly_count = 0;
            ic->mode = MAL_IC_MODE_SHAPE;
            ic->receiver_type = 0;
            ic->megamorphic = false;
#if MAL_REALMS
            ic->realm = nullptr;
#else
            ic->obj = nullptr;
#endif
            continue;
        }
        bool duplicate = ic->shape == shape;
        for (u8 candidate = 0; !duplicate && candidate < ic->poly_count; candidate++) {
            duplicate = ic->poly_shape[candidate] == shape;
        }
        if (duplicate || ic->poly_count >= MAL_IC_POLY_EXTRA) continue;
        ic->poly_shape[ic->poly_count] = shape;
        mal_ic_set_poly_slot(ic, ic->poly_count, (u32) slot);
        ic->poly_count++;
    }
}

void mal_vm_record_own_slot(MalInlineCache *ic, const MalShape *shape, MalValue key, u32 slot);

bool mal_vm_load_known_own_slot_miss(
    MalVm *vm, MalObject *object, MalInlineCache *ic,
    i32 candidate_count, const i32 *candidates, MalValue *out
);

// Literal candidates describe logical properties; hits must cache their physical layout.
static inline __attribute__((always_inline)) bool mal_vm_try_load_known_own_slots(
    MalVm *vm,
    MalValue receiver,
    MalInlineCache *ic,
    i32 candidate_count,
    const i32 *candidates,
    MalValue *out
) {
    MAL_PERF_COUNT(known_own_slot_load_probes);
    MalObject *object = mal_vm_as_object(receiver);
    if (object != nullptr && ic->mode == MAL_IC_MODE_SHAPE && object->shape == ic->shape) {
        *out = mal_object_field_load_shaped(object, ic->slot);
        mal_perf_ic_load_mono_hit();
        MAL_PERF_COUNT(known_own_slot_load_hits);
        return true;
    }
    return mal_vm_load_known_own_slot_miss(vm, object, ic, candidate_count, candidates, out);
}

/** `static_name` sites only name strings, so their rows skip the key-kind dispatch. */
static inline bool mal_vm_own_table_row_try_load(
    const MalObject *object, const MalInlineCache *ic, bool static_name, MalValue *out
) {
    if (object->shape->inline_count != 0) return false;
    const MalTable *table = mal_object_overflow(object);
    if (table == nullptr) return false;
    MalValue value;
    u8 flags;
    if (!(static_name ? mal_table_string_hint_read(table, ic->entry, ic->key, &value, &flags)
                      : mal_table_named_hint_read(table, ic->entry, ic->key, &value, &flags)) ||
        (flags & MAL_PROPERTY_ACCESSOR)) {
        return false;
    }
    *out = value;
    MAL_PERF_COUNT(ic_load_own_table_hits);
    return true;
}

// The caller has checked MAL_IC_MODE_OWN_TABLE; entry keys and attributes remain untrusted.
bool mal_vm_own_table_try_load(
    const MalObject *object, MalValue key, const MalInlineCache *ic, MalValue *out
);

// Own-data hits run no user code, so property regions can omit the throw check.
static inline bool mal_vm_object_try_load_monomorphic(
    const MalObject *object, MalValue key, const MalInlineCache *ic, MalValue *out
) {
    if (ic->mode == MAL_IC_MODE_SHAPE && object->shape == ic->shape && key == ic->key) {
        mal_perf_ic_load_mono_hit();
        *out = mal_object_field_load_shaped(object, ic->slot);
        return true;
    }
    return false;
}

/**
 * Read an alternate-shape entry in place. Promoting it to the primary entry would
 * make receivers that alternate between shapes rewrite the cache on every access.
 */
static inline MalValue mal_vm_object_poly_load(
    const MalObject *object, const MalInlineCache *ic, u8 index
) {
    return mal_object_field_load_shaped(object, mal_ic_poly_slot(ic, index));
}

/** Whether `shape` keeps the data property `key` in inline field `slot`. */
static inline __attribute__((always_inline)) bool mal_shape_slot_holds_data_key(
    const MalShape *shape, u32 slot, MalValue key
) {
    return slot < shape->inline_count && shape->props[slot].key == key &&
        !(shape->props[slot].attrs & MAL_PROPERTY_ACCESSOR);
}

// Record loops can meet more shapes than the cache holds while their fields
// alternate between the same few slots. Each slot is only a hint on a new shape.
static inline __attribute__((always_inline)) bool mal_vm_object_try_load_polymorphic(
    const MalObject *object, MalValue key, const MalInlineCache *ic, bool allow_shared_slot,
    MalValue *out
) {
    if (ic->mode == MAL_IC_MODE_SHAPE && ic->poly_count > 0 && key == ic->key) {
        for (u8 i = 0; i < ic->poly_count; i++) {
            if (object->shape == ic->poly_shape[i]) {
                MAL_PERF_COUNT(ic_load_poly_hits);
                *out = mal_vm_object_poly_load(object, ic, i);
                return true;
            }
            if (allow_shared_slot && ic->prim_kind == 0) {
                u8 slot = mal_ic_poly_slot(ic, i);
                if (mal_shape_slot_holds_data_key(object->shape, slot, key)) {
                    MAL_PERF_COUNT(ic_load_slot_key_hits);
                    *out = mal_object_field_load_shaped(object, slot);
                    return true;
                }
            }
        }
    }
    return false;
}

static inline __attribute__((always_inline)) bool mal_vm_object_try_load_slot_key(
    const MalObject *object, const MalInlineCache *ic, MalValue *out
) {
    u8 slot = ic->slot;
    if (ic->mode != MAL_IC_MODE_SHAPE || ic->prim_kind != 0 ||
        !mal_shape_slot_holds_data_key(object->shape, slot, ic->key)) {
        return false;
    }
    MAL_PERF_COUNT(ic_load_slot_key_hits);
    *out = mal_object_field_load_shaped(object, slot);
    return true;
}

static inline bool mal_vm_object_try_load_remaining(
    const MalObject *object, MalValue key, MalInlineCache *ic, MalValue *out
) {
    if (ic->mode == MAL_IC_MODE_OWN_TABLE) {
        return mal_vm_own_table_try_load(object, key, ic, out);
    }
    return (key == ic->key && mal_vm_object_try_load_slot_key(object, ic, out)) ||
        mal_vm_object_try_load_polymorphic(object, key, ic, false, out);
}

static inline bool mal_vm_object_try_load(const MalObject *object, MalValue key, MalInlineCache *ic,
                                          MalValue *out) {
    return mal_vm_object_try_load_monomorphic(object, key, ic, out) ||
        mal_vm_object_try_load_remaining(object, key, ic, out);
}

/**
 * Static-name variant of mal_vm_object_try_load. The instruction owns one cache
 * and can only ever fill it for its baked-in name, so the cached key is already
 * the site's key. Passing it back through the common inline probe lets the C
 * optimizer erase the otherwise-redundant key equality from the hit path.
 */
static inline bool mal_vm_object_try_load_static(const MalObject *object,
                                                 MalInlineCache *ic, MalValue *out) {
    return mal_vm_object_try_load(object, ic->key, ic, out);
}

MalValue mal_vm_load_known_own_data_miss(MalObject *object, MalValue key, MalInlineCache *ic);

// Core proves own data presence; neither a cache miss nor an unknown value kind licenses user code.
static inline MalValue mal_vm_load_known_own_data(MalValue receiver, MalValue key, MalInlineCache *ic) {
    MalObject *object = mal_value_to_object(receiver);
    MalValue value;
    if (ic != nullptr && mal_vm_object_try_load_static(object, ic, &value)) return value;
    return mal_vm_load_known_own_data_miss(object, key, ic);
}

// Every inherited-method hit outside the inline probe runs this check. The inherited
// value rows keep the plain public-overflow test instead of the key-aware
// `mal_object_overflow_may_hold`: inlined into every hit, the key check measurably slows
// untagged receivers, and a symbol-tagged receiver still hits through the out-of-line
// stub and holder probes.
static inline __attribute__((always_inline)) bool mal_vm_local_inherited_value_try_load_static(
    const MalObject *object, const MalInlineCache *ic, MalValue *out
) {
    if (object == nullptr || ic->mode != MAL_IC_MODE_INHERITED_VALUE ||
        ic->poly_count == 0 || ic->receiver_type != MAL_HEAP_OBJECT ||
        object->shape != ic->shape ||
        mal_object_prototype(object) != ic->proto_object[0] || mal_object_has_public_overflow(object)) {
        return false;
    }
    *out = ic->value;
    mal_perf_ic_load_inherited_hit();
    return true;
}

/**
 * Static-name loop probe for one watched inherited value. The compiler admits the
 * protector once at function entry and supplies its family epoch; the row must have
 * been filled under that epoch, and any intervening JavaScript mutation bumps it and
 * makes this probe fail closed.
 */
static inline bool mal_vm_local_watched_inherited_value_try_load_static(
    const MalVm *vm, u64 watched_methods_epoch, MalValue receiver,
    const MalInlineCache *ic, MalValue *out
) {
    if (watched_methods_epoch == 0 ||
        watched_methods_epoch != vm->semantic_epochs.watched_methods ||
        ic->mode != MAL_IC_MODE_INHERITED_VALUE || ic->poly_count != 0 ||
        ic->watched_epoch != watched_methods_epoch || !mal_value_is_object(receiver)) {
        return false;
    }
    const MalObject *object = (const MalObject *) mal_value_to_heap(receiver);
    if ((u8) object->header.type != ic->receiver_type || object->shape != ic->shape ||
        mal_object_prototype(object) != ic->obj || mal_object_has_public_overflow(object)) {
        return false;
    }
    *out = ic->value;
    mal_perf_ic_load_inherited_hit();
    return true;
}

/**
 * Static-name proof for a watched primitive method inside compiled optimistic
 * regions. The function-entry snapshot is zero unless the watched-methods protector
 * was intact, and the row must have been filled under it; every later watched-method
 * mutation bumps the family epoch. Exact Realm and prototype identity keep a cache
 * row from crossing intrinsic families.
 *
 * `expected_kind` is supplied by compiler metadata for the fused builtin
 * protocol. The receiver is deliberately not inspected here: a region may
 * process many primitive values under the same licensed method row, and its
 * per-operation brand proof/check remains separate.
 */
static inline bool mal_vm_local_watched_primitive_value_try_load_static(
    const MalVm *vm, u64 watched_methods_epoch, u8 expected_kind,
    const MalInlineCache *ic, MalValue *out
) {
    if (watched_methods_epoch == 0 ||
        watched_methods_epoch != vm->semantic_epochs.watched_methods ||
        ic->mode != MAL_IC_MODE_PRIMITIVE_VALUE || ic->prim_kind != expected_kind ||
        ic->watched_epoch != watched_methods_epoch
#if MAL_REALMS
        || ic->realm != vm->current_realm
#endif
    ) {
        return false;
    }
    MalIntrinsic slot = mal_vm_primitive_method_proto_slot(expected_kind);
    if (ic->prototype != (const MalObject *) mal_value_to_heap(vm->intrinsics[slot])) {
        return false;
    }
    *out = ic->value;
    mal_perf_ic_load_primitive_hit();
    return true;
}


/** An INHERITED_VALUE row's hit: a prototype data value proven by shape and chain identity. */
static inline __attribute__((always_inline)) bool mal_vm_inherited_value_row_try_load(
    const MalVm *vm, MalValue receiver, const MalInlineCache *ic, MalValue *out
) {
    if (ic->poly_count > 0) {
        bool dictionary_receiver =
            ic->receiver_type == MAL_IC_RECEIVER_DICTIONARY;
        // A dictionary row names its receiver, whose identity implies its type.
        if (dictionary_receiver
                ? !mal_value_is_object(receiver)
                : !mal_value_is_heap_type(receiver, ic->receiver_type)) {
            return false;
        }
        const MalObject *object = (const MalObject *) mal_value_to_heap(receiver);
        if (object->shape != ic->shape ||
            mal_object_prototype(object) != ic->proto_object[0] ||
            (dictionary_receiver
                 ? object != ic->obj || !mal_object_has_public_overflow(object)
                 : mal_object_has_public_overflow(object))) {
            return false;
        }
        *out = ic->value;
        mal_perf_ic_load_inherited_hit();
        return true;
    }
    if (!mal_vm_watched_row_current(vm, ic->watched_epoch) || !mal_value_is_object(receiver)) {
        return false;
    }
    const MalObject *object = (const MalObject *) mal_value_to_heap(receiver);
    if ((u8) object->header.type != ic->receiver_type || object->shape != ic->shape ||
        mal_object_prototype(object) != ic->obj || mal_object_has_public_overflow(object)) {
        return false;
    }
    *out = ic->value;
    mal_perf_ic_load_inherited_hit();
    return true;
}

static inline MAL_PRESERVE_MOST bool mal_vm_inherited_value_try_load(
    const MalVm *vm, MalValue receiver, const MalInlineCache *ic, MalValue *out
) {
    return mal_vm_inherited_value_row_try_load(vm, receiver, ic, out);
}

bool mal_vm_inherited_missing_try_load(
    MalValue receiver, const MalInlineCache *ic, MalValue *out
);
bool mal_vm_inherited_holder_try_load(
    MalValue receiver, const MalInlineCache *ic, MalValue *out
);

// Stub banks can reject a different key before the chain probe needs a frame.
static inline __attribute__((always_inline)) bool mal_vm_inherited_try_load(
    const MalVm *vm, MalValue receiver, MalValue key, const MalInlineCache *ic, MalValue *out
) {
    if (key != ic->key) return false;
    switch (ic->mode) {
        case MAL_IC_MODE_INHERITED_VALUE:
            return mal_vm_inherited_value_try_load(vm, receiver, ic, out);
        case MAL_IC_MODE_MISSING:
            return mal_vm_inherited_missing_try_load(receiver, ic, out);
        case MAL_IC_MODE_INHERITED_SLOT:
        case MAL_IC_MODE_INHERITED_TABLE:
            return mal_vm_inherited_holder_try_load(receiver, ic, out);
        default:
            return false;
    }
}

static inline bool mal_vm_inherited_try_load_static(const MalVm *vm, MalValue receiver,
                                                     const MalInlineCache *ic, MalValue *out) {
    return mal_vm_inherited_try_load(vm, receiver, ic->key, ic, out);
}

/** Probe the VM-wide inherited/negative handler cache after local site misses. */
bool mal_vm_inherited_stub_try_load_static(
    const MalVm *vm, MalValue receiver, const MalObject *object,
    const MalInlineCache *site, MalValue *out
);

/** Guarded own-value hit for watched built-ins whose properties live in overflow tables. */
static inline bool mal_vm_watched_try_load(const MalVm *vm, MalValue receiver, MalValue key,
                                           const MalInlineCache *ic, MalValue *out) {
    if (ic->mode != MAL_IC_MODE_WATCHED_VALUE || !mal_vm_watched_row_current(vm, ic->watched_epoch) ||
        ic->prim_kind != 0 || key != ic->key ||
        !mal_value_is_object(receiver) || mal_value_to_object(receiver) != ic->obj) {
        return false;
    }
    *out = ic->value;
    MAL_PERF_COUNT(ic_load_watched_hits);
    return true;
}

static inline bool mal_vm_watched_try_load_static(const MalVm *vm, MalValue receiver,
                                                   const MalInlineCache *ic, MalValue *out) {
    return mal_vm_watched_try_load(vm, receiver, ic->key, ic, out);
}

static inline bool mal_vm_try_typed_array_length(
    MalValue receiver, const MalInlineCache *ic,
    MalTypedArrayObject **out, u32 *length
);

/**
 * A fixed DataView whose `byteLength` resolves to the intact intrinsic getter, read
 * while its buffer is attached, unshared and still covers it. Other buffer states
 * need the builtin's current extent witness.
 */
static inline bool mal_vm_admit_data_view_byte_length(
    const MalVm *vm, MalValue receiver, u32 *length
) {
    if (!mal_vm_watched_methods_intact(vm) ||
        !mal_value_is_heap_type(receiver, MAL_HEAP_DATA_VIEW_OBJECT)) {
        return false;
    }
    const MalDataViewObject *view = (const MalDataViewObject *) mal_value_to_heap(receiver);
    const MalArrayBufferObject *buffer = view->buffer;
    if (mal_object_prototype(&view->object) !=
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_DATA_VIEW_PROTOTYPE]) ||
        (view->object.shape != nullptr && view->object.shape->inline_count != 0) ||
        mal_object_has_public_overflow(&view->object) || view->length_tracking ||
        buffer->detached || buffer->shared_memory != nullptr ||
        (u64) view->byte_offset + view->byte_length > buffer->byte_length) {
        return false;
    }
    *length = view->byte_length;
    return true;
}

typedef struct MalDataViewSpan {
    byte *data;
    u32 length;
} MalDataViewSpan;

/**
 * A fixed DataView's bytes, borrowed like typed-array bytes until a poll. The same
 * conditions that make `byteLength` the intrinsic getter make every accessor the
 * intrinsic method, and a numeric region runs no code that could change either.
 */
static inline bool mal_vm_fixed_data_view_storage(
    const MalVm *vm, MalValue receiver, bool writable, MalDataViewSpan *span
) {
    u32 length;
    if (!mal_vm_admit_data_view_byte_length(vm, receiver, &length)) return false;
    const MalDataViewObject *view = (const MalDataViewObject *) mal_value_to_heap(receiver);
    if ((writable && view->buffer->immutable) || view->buffer->data == nullptr) return false;
    *span = (MalDataViewSpan) {
        .data = view->buffer->data + view->byte_offset,
        .length = length,
    };
    return true;
}

/**
 * A Map or Set whose `size` resolves to the intact intrinsic getter: the watched
 * prototype protector holds, the receiver uses its intrinsic prototype, and an
 * empty own-property layout cannot shadow the accessor.
 */
static inline bool mal_vm_admit_collection_size(MalVm *vm, MalValue receiver, usize *size) {
    if (!mal_vm_watched_methods_intact(vm)) return false;
    const MalObject *collection;
    MalIntrinsic prototype;
    if (mal_value_is_map_object(receiver)) {
        const MalMapObject *map = mal_value_to_map_object(receiver);
        collection = &map->object;
        prototype = MAL_INTRINSIC_MAP_PROTOTYPE;
        *size = mal_map_object_size(map);
    } else if (mal_value_is_set_object(receiver)) {
        const MalSetObject *set = mal_value_to_set_object(receiver);
        collection = &set->object;
        prototype = MAL_INTRINSIC_SET_PROTOTYPE;
        *size = mal_set_object_size(set);
    } else {
        return false;
    }
    return mal_object_prototype(collection) == mal_value_to_object(vm->intrinsics[prototype]) &&
        (collection->shape == nullptr || collection->shape->inline_count == 0) &&
        !mal_object_has_public_overflow(collection);
}

static inline __attribute__((always_inline)) bool mal_vm_function_metadata_try_load(
    MalValue receiver, const MalInlineCache *ic, MalValue *out
) {
    if (ic->mode != MAL_IC_MODE_FUNCTION_METADATA ||
        !mal_function_metadata_try_load(receiver, ic->slot, out)) {
        return false;
    }
    mal_perf_ic_load_mono_hit();
    return true;
}

static inline __attribute__((always_inline)) bool mal_vm_primitive_value_row_try_load(
    const MalVm *vm, MalValue receiver, const MalInlineCache *ic, MalValue *out
) {
    if (!mal_vm_watched_row_current(vm, ic->watched_epoch)
#if MAL_REALMS
        || ic->realm != vm->current_realm
#endif
    ) {
        return false;
    }
    const u8 kind = ic->prim_kind;
    MalIntrinsic slot;
    if (kind == MAL_PRIM_KIND_STRING) {
        if (!mal_value_is_string(receiver)) return false;
        slot = MAL_INTRINSIC_STRING_PROTOTYPE;
    } else if (kind == MAL_PRIM_KIND_NUMBER) {
        if (!mal_ops_is_number(receiver)) return false;
        slot = MAL_INTRINSIC_NUMBER_PROTOTYPE;
    } else {
        if (mal_vm_primitive_method_kind(receiver) != kind) return false;
        slot = mal_vm_primitive_method_proto_slot(kind);
    }
    if (ic->prototype != (const MalObject *) mal_value_to_heap(vm->intrinsics[slot])) {
        return false;
    }
    *out = ic->value;
    mal_perf_ic_load_primitive_hit();
    return true;
}

/**
 * Protector/type-gated value and exotic-length entries. Fill sites admit only
 * VM-lifetime canonical string atoms, so identity is stable and a computed-key
 * site cannot use a result cached for an alternating key. Length is read from
 * the receiver on every hit; only the resolution is cached.
 */
static inline bool mal_vm_special_try_load(MalVm *vm, MalValue receiver, MalValue key,
                                           const MalInlineCache *ic, MalValue *out) {
    if (key != ic->key) {
        return false;
    }
    if (ic->mode == MAL_IC_MODE_PRIMITIVE_VALUE) {
        return mal_vm_primitive_value_row_try_load(vm, receiver, ic, out);
    }
    if (ic->mode == MAL_IC_MODE_STRING_LENGTH && mal_value_is_string(receiver)) {
        *out = mal_value_from_i32((i32) mal_value_to_string(receiver)->length);
        mal_perf_ic_load_string_length_hit();
        return true;
    }
    if (ic->mode == MAL_IC_MODE_ARRAY_LENGTH &&
        mal_value_is_heap_type(receiver, MAL_HEAP_ARRAY_OBJECT)) {
        const MalArrayObject *array = (const MalArrayObject *) mal_value_to_heap(receiver);
        *out = mal_ops_number_value((f64) array->length);
        mal_perf_ic_load_array_length_hit();
        return true;
    }
    if (ic->mode == MAL_IC_MODE_TYPED_ARRAY_LENGTH) {
        MalTypedArrayObject *array;
        u32 length;
        if (mal_vm_try_typed_array_length(receiver, ic, &array, &length)) {
            *out = mal_value_from_u32(length);
            mal_perf_ic_load_typed_array_length_hit();
            return true;
        }
    }
    if (ic->mode == MAL_IC_MODE_DATA_VIEW_BYTE_LENGTH) {
        u32 length;
        if (mal_vm_admit_data_view_byte_length(vm, receiver, &length)) {
            *out = mal_value_from_u32(length);
            return true;
        }
    }
    if (ic->mode == MAL_IC_MODE_COLLECTION_SIZE) {
        usize size;
        if (mal_vm_admit_collection_size(vm, receiver, &size)) {
            *out = mal_value_from_i32((i32) size);
            MAL_PERF_COUNT(ic_load_collection_size_hits);
            return true;
        }
    }
    return mal_vm_function_metadata_try_load(receiver, ic, out);
}

static inline bool mal_vm_special_try_load_static(MalVm *vm, MalValue receiver,
                                                   const MalInlineCache *ic, MalValue *out) {
    return mal_vm_special_try_load(vm, receiver, ic->key, ic, out);
}

/** Apply only a proven, nonallocating property-load cache hit. */
static inline bool mal_vm_property_try_load(MalVm *vm, MalValue receiver, MalValue key,
                                            MalInlineCache *ic, MalValue *out) {
    if (ic->mode == MAL_IC_MODE_INHERITED_VALUE ||
        ic->mode == MAL_IC_MODE_INHERITED_SLOT ||
        ic->mode == MAL_IC_MODE_INHERITED_TABLE ||
        ic->mode == MAL_IC_MODE_MISSING) {
        return mal_vm_inherited_try_load(vm, receiver, key, ic, out);
    }
    MalObject *object = mal_vm_as_object(receiver);
    return (object != nullptr && mal_vm_object_try_load(object, key, ic, out)) ||
        mal_vm_watched_try_load(vm, receiver, key, ic, out) ||
        mal_vm_special_try_load(vm, receiver, key, ic, out);
}

static inline bool mal_vm_inherited_stub_value_row_holds(
    const MalInlineCache *row, const MalObject *object, const MalObject *prototype, MalValue key
) {
    return row->key == key && row->mode == MAL_IC_MODE_INHERITED_VALUE && row->poly_count > 0 &&
        row->receiver_type == MAL_HEAP_OBJECT && object->shape == row->shape &&
        prototype == row->proto_object[0];
}

/** An ordinary receiver's dependency-registered inherited value in either stub bank. */
static inline __attribute__((always_inline)) bool mal_vm_inherited_stub_value_try_load(
    const MalVm *vm, const MalObject *object, MalValue key, MalValue *out
) {
    if ((u8) object->header.type != MAL_HEAP_OBJECT || mal_object_overflow_may_hold(object, key)) {
        return false;
    }
    const MalObject *prototype = mal_object_prototype(object);
    const MalInlineCache *row = &vm->inherited_property_stub[
        mal_inherited_stub_hash(object->shape, prototype, key)];
    if (!mal_vm_inherited_stub_value_row_holds(row, object, prototype, key)) {
        row += MAL_INHERITED_STUB_CACHE_SET_COUNT;
        if (!mal_vm_inherited_stub_value_row_holds(row, object, prototype, key)) return false;
    }
    mal_perf_ic_load_inherited_hit();
    *out = row->value;
    return true;
}

/** Return status and value without exposing the caller's result temporary. */
typedef struct MalStaticPropertyProbeResult {
    bool hit;
    MalValue value;
} MalStaticPropertyProbeResult;


/** The noncollecting tiers after the inline own-field checks miss. */
__attribute__((noinline)) MAL_PRESERVE_MOST MalStaticPropertyProbeResult
mal_vm_property_try_load_static_after_own_slot(
    MalVm *vm, MalValue receiver, const MalObject *object,
    MalInlineCache *ic
);

/** The shared row search after the own-slot and inherited-value tiers miss. */
__attribute__((noinline)) MAL_PRESERVE_MOST MalStaticPropertyProbeResult
mal_vm_property_try_load_static_remaining(
    MalVm *vm, MalValue receiver, const MalObject *object,
    MalInlineCache *ic
);

/**
 * The out-of-line probe's watched-intrinsic row inline, for sites that load a
 * guarded Math call's callee such as `Math.round`.
 */
static inline __attribute__((always_inline)) bool mal_vm_watched_own_value_try_load_static(
    const MalVm *vm, MalValue receiver, const MalInlineCache *ic, MalValue *out
) {
    if (ic->mode != MAL_IC_MODE_WATCHED_VALUE || ic->prim_kind != 0 ||
        !mal_value_is_object(receiver) ||
        (const MalObject *) mal_value_to_heap(receiver) != ic->obj ||
        !mal_vm_watched_row_current(vm, ic->watched_epoch)) {
        return false;
    }
    MAL_PERF_COUNT(ic_load_watched_hits);
    *out = ic->value;
    return true;
}

/** Static-name property probe: the site identity supplies the key guard. */
static inline __attribute__((always_inline)) bool mal_vm_property_try_load_static(
    MalVm *vm, MalValue receiver, MalInlineCache *ic, MalValue *out
) {
    const MalObject *object = mal_vm_as_object(receiver);
    if (object != nullptr && ic->mode == MAL_IC_MODE_SHAPE) {
        if (object->shape == ic->shape) {
            mal_perf_ic_load_mono_hit();
            *out = mal_object_field_load_shaped(object, ic->slot);
            return true;
        }
        if (mal_vm_object_try_load_slot_key(object, ic, out)) return true;
    }
    if (ic->mode == MAL_IC_MODE_INHERITED_VALUE &&
        mal_vm_inherited_value_try_load(vm, receiver, ic, out)) {
        return true;
    }
    MalStaticPropertyProbeResult result =
        mal_vm_property_try_load_static_remaining(vm, receiver, object, ic);
    if (!result.hit) return false;
    *out = result.value;
    return true;
}

/** Share the field read between both own-slot hits in size-optimized code. */
static inline __attribute__((always_inline)) bool mal_vm_property_try_load_static_compact(
    MalVm *vm, MalValue receiver, MalInlineCache *ic, MalValue *out
) {
    const MalObject *object = mal_vm_as_object(receiver);
    if (object != nullptr && ic->mode == MAL_IC_MODE_SHAPE) {
        bool primary = object->shape == ic->shape;
        if (primary || (ic->prim_kind == 0 &&
            mal_shape_slot_holds_data_key(object->shape, ic->slot, ic->key))) {
            if (primary) mal_perf_ic_load_mono_hit();
            else MAL_PERF_COUNT(ic_load_slot_key_hits);
            *out = mal_object_field_load_shaped(object, ic->slot);
            return true;
        }
    }
    MalStaticPropertyProbeResult result =
        mal_vm_property_try_load_static_after_own_slot(vm, receiver, object, ic);
    if (!result.hit) return false;
    *out = result.value;
    return true;
}

/**
 * The compact probe for a load whose value is called, which usually finds a
 * prototype method. A compact receiver's ordinary inherited row answers inline:
 * its prototype sits in the cell and it has no overflow table that could shadow
 * the method. Other receivers and rows take the compact probe's call.
 */
static inline __attribute__((always_inline)) bool mal_vm_property_try_load_static_method(
    MalVm *vm, MalValue receiver, MalInlineCache *ic, MalValue *out
) {
    const MalObject *object = mal_vm_as_object(receiver);
    if (object != nullptr && ic->mode == MAL_IC_MODE_INHERITED_VALUE &&
        object->shape == ic->shape && object->storage_kind == MAL_OBJECT_COMPACT &&
        ic->poly_count > 0 && ic->receiver_type == MAL_HEAP_OBJECT &&
        mal_object_prototype(object) == ic->proto_object[0]) {
        mal_perf_ic_load_inherited_hit();
        *out = ic->value;
        return true;
    }
    return mal_vm_property_try_load_static_compact(vm, receiver, ic, out);
}

MalValue mal_vm_loop_invariant_load_miss(
    MalVm *vm, MalValue receiver, i32 atom, MalInlineCache *ic
);

/**
 * A numeric loop region's entry load of a named property from an object its loop never
 * replaces. Only reads that run no code answer, and nothing in a region runs JavaScript
 * or stores a named property, so every iteration would read this value. Anything else,
 * including a receiver still in its temporal dead zone, answers empty, and the region
 * declines.
 */
static inline MalValue mal_vm_loop_invariant_load(
    MalVm *vm, MalValue receiver, i32 atom, MalInlineCache *ic
) {
    MalValue value;
    if (mal_value_is_empty(receiver)) return MAL_VALUE_EMPTY;
    if (mal_vm_property_try_load_static(vm, receiver, ic, &value)) return value;
    return mal_vm_loop_invariant_load_miss(vm, receiver, atom, ic);
}

/**
 * The static probe for a method whose call dispatches over several classes: each
 * class's row lives in the shared stub, so both banks are probed inline before
 * the out-of-line remainder. Ordinary sites leave the stub out of line, since
 * every static load inlining it made the self-compile binary 11% larger.
 */
static inline __attribute__((always_inline)) bool mal_vm_property_try_load_static_polymorphic(
    MalVm *vm, MalValue receiver, MalInlineCache *ic, MalValue *out
) {
    const MalObject *object = mal_vm_as_object(receiver);
    if (object != nullptr && ic->mode == MAL_IC_MODE_INHERITED_VALUE && ic->poly_count > 0 &&
        vm->inherited_property_stub != nullptr &&
        mal_vm_inherited_stub_value_try_load(vm, object, ic->key, out)) {
        return true;
    }
    return mal_vm_property_try_load_static(vm, receiver, ic, out);
}

/**
 * A typed-array `length` row: a view whose prototype is its kind's prototype or this
 * site's registered intermediate prototype answers when it has no own named
 * properties. Only a dispatch site shared by every static load inlines it; a site
 * expanded per load reaches it through the out-of-line remainder, since only the
 * Array row may grow every such site.
 */
static inline __attribute__((always_inline)) bool mal_vm_typed_array_length_try_load(
    MalVm *vm, MalValue receiver, const MalInlineCache *ic, MalValue *out,
    bool in_interpreter_loop
) {
    if (ic->mode != MAL_IC_MODE_TYPED_ARRAY_LENGTH || !mal_vm_watched_methods_intact(vm) ||
        !mal_value_is_typed_array_object(receiver)) {
        return false;
    }
    const MalTypedArrayObject *array = mal_value_to_typed_array_object(receiver);
    const MalObject *prototype = mal_object_prototype(&array->object);
    const MalArrayBufferObject *buffer = array->buffer;
    if (prototype == nullptr ||
        (prototype != ic->proto_object[0] &&
         prototype != mal_value_to_object(
             vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_KIND_PROTOTYPE_BASE + array->kind])) ||
        array->object.shape->inline_count != 0 ||
        mal_object_has_public_overflow(&array->object) ||
        // A view whose bounds were recorded at construction keeps them until detach.
        (!array->fixed_element_bounds &&
         (array->length_tracking || buffer == nullptr || buffer->resizable || buffer->shared)) ||
        buffer->detached) {
        return false;
    }
    *out = mal_value_from_u32(array->length);
    mal_perf_ic_load_typed_array_length_hit();
    if (in_interpreter_loop) MAL_PERF_COUNT(interpreter_typed_array_length_hits);
    return true;
}

__attribute__((noinline)) MAL_PRESERVE_MOST bool mal_vm_property_try_load_length_static_remaining(
    MalVm *vm, MalValue receiver, MalInlineCache *ic, MalValue *out);

/** Static `.length` loads; only the Array row expands at each site. */

static inline __attribute__((always_inline)) bool mal_vm_property_try_load_length_static(
    MalVm *vm, MalValue receiver, MalInlineCache *ic, MalValue *out
) {
    if (ic->mode == MAL_IC_MODE_ARRAY_LENGTH &&
        mal_value_is_heap_type(receiver, MAL_HEAP_ARRAY_OBJECT)) {
        *out = mal_ops_number_value(
            (f64) ((const MalArrayObject *) mal_value_to_heap(receiver))->length);
        mal_perf_ic_load_array_length_hit();
        return true;
    }
    // String length is a non-writable own property no prototype can shadow.
    if (ic->mode == MAL_IC_MODE_STRING_LENGTH && mal_value_is_string(receiver)) {
        mal_perf_ic_load_string_length_hit();
        *out = mal_value_from_i32((i32) mal_value_to_string(receiver)->length);
        return true;
    }
    return mal_vm_property_try_load_length_static_remaining(vm, receiver, ic, out);
}

/** Captured storage is usable only before the region's first generic continuation. */
typedef struct MalNativePropertyReadRegion {
    const MalObject *object;
    const MalShape *shape;
    const void *fields;
    bool active;
} MalNativePropertyReadRegion;

static inline __attribute__((always_inline)) MalNativePropertyReadRegion
mal_vm_property_read_region_begin(MalValue receiver) {
    const MalObject *object = mal_vm_as_own_slot_object(receiver);
    if (object == nullptr) {
        return (MalNativePropertyReadRegion) {0};
    }
    const void *fields = mal_object_fields(object);
    // Scalar-backed stack objects have no field buffer until materialization.
    if (fields == nullptr && object->shape->inline_count != 0) {
        return (MalNativePropertyReadRegion) {0};
    }
    MAL_PERF_COUNT(property_read_region_admissions);
    return (MalNativePropertyReadRegion) {
        .object = object,
        .shape = object->shape,
        .fields = fields,
        .active = true,
    };
}

/**
 * A miss ends this admission before its generic twin can collect or reenter.
 * Callers retain the same state through the remaining original instructions;
 * they must not begin another admission inside that continuation.
 */
static inline __attribute__((always_inline)) bool mal_vm_property_read_region_try_load(
    MalNativePropertyReadRegion *region, const MalInlineCache *ic, MalValue *out
) {
    // The borrowed object and storage must not be inspected after a generic continuation.
    if (!region->active) return false;
    if (region->shape == ic->shape) {
        // Keep own-slot hits on the mode-dispatch fallthrough.
        if (__builtin_expect(ic->mode == MAL_IC_MODE_SHAPE, 1)) {
            *out = ((const MalValue *) region->fields)[ic->slot];
            MAL_PERF_COUNT(property_read_region_hits);
            mal_perf_ic_load_mono_hit();
            return true;
        } else if (ic->mode == MAL_IC_MODE_INHERITED_VALUE && ic->poly_count > 0 &&
            ic->receiver_type == MAL_HEAP_OBJECT && region->object->header.type == MAL_HEAP_OBJECT &&
            !mal_object_has_public_overflow(region->object) &&
            mal_object_prototype(region->object) == ic->proto_object[0]) {
            *out = ic->value;
            MAL_PERF_COUNT(property_read_region_hits);
            mal_perf_ic_load_inherited_hit();
            return true;
        }
    }
    if (ic->mode == MAL_IC_MODE_SHAPE) {
        for (u8 index = 0; index < ic->poly_count; index++) {
            if (region->shape == ic->poly_shape[index]) {
                *out = ((const MalValue *) region->fields)[mal_ic_poly_slot(ic, index)];
                MAL_PERF_COUNT(property_read_region_hits);
                MAL_PERF_COUNT(property_read_region_poly_hits);
                MAL_PERF_COUNT(ic_load_poly_hits);
                return true;
            }
        }
    }
    region->active = false;
    MAL_PERF_COUNT(property_read_region_continuations);
    return false;
}

/**
 * One field of a static projection whose receiver already matched the row's shape: an
 * own slot, or an ordinary receiver's dependency-registered prototype data value. Both
 * row kinds key on the receiver's shape, so one shape guard covers a mix of them.
 */
static inline __attribute__((always_inline)) bool mal_vm_static_projection_field(
    const MalObject *object, const MalValue *slots, const MalInlineCache *ic, MalValue *out
) {
    if (__builtin_expect(ic->mode == MAL_IC_MODE_SHAPE, 1)) {
        *out = slots[ic->slot];
        mal_perf_ic_load_mono_hit();
        return true;
    }
    return (u8) object->header.type == MAL_HEAP_OBJECT &&
        mal_vm_local_inherited_value_try_load_static(object, ic, out);
}

/** Fixed-name reads of one receiver share its shape guard and field storage. */
static inline __attribute__((always_inline)) bool mal_vm_static_projection_load(
    MalValue receiver, const MalInlineCache *const *ics, u32 count, MalValue *out
) {
    MalObject *object = mal_vm_as_own_slot_object(receiver);
    if (object == nullptr) return false;
    for (u32 i = 0; i < count; i++) {
        if (object->shape != ics[i]->shape) return false;
    }
    const MalValue *slots = mal_object_fields_nonempty(object);
    if (slots == nullptr) return false;
    for (u32 i = 0; i < count; i++) {
        if (!mal_vm_static_projection_field(object, slots, ics[i], &out[i])) return false;
    }
    return true;
}

/** Two adjacent fixed-name reads can share one receiver and shape guard. */
static inline __attribute__((always_inline)) bool mal_vm_property_try_load_static_pair(
    MalValue receiver,
    const MalInlineCache *first,
    const MalInlineCache *second,
    MalValue *first_out,
    MalValue *second_out
) {
    MalValue values[2];
    if (!mal_vm_static_projection_load(receiver, (const MalInlineCache *[]) {first, second}, 2, values)) {
        return false;
    }
    *first_out = values[0];
    *second_out = values[1];
    return true;
}

/**
 * A closure still borrowing its definition has only own length and name, and its
 * original function-kind prototype chain. All those chains inherit the realm's call.
 */
static inline bool mal_vm_locked_function_call_try_load(MalVm *vm, MalValue receiver, MalValue *out) {
#if MAL_VM_LOCKED_PRIMORDIAL_FAST_PATHS
    if (mal_value_is_function_object(receiver) &&
        mal_object_storage_is_borrowed(&mal_value_to_function_object(receiver)->object)) {
        *out = vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE_CALL];
        return true;
    }
#else
    (void) vm;
    (void) receiver;
    (void) out;
#endif
    return false;
}

__attribute__((noinline)) MAL_PRESERVE_MOST bool mal_vm_learn_prototype_member(
    MalVm *vm, MalValue receiver, i32 member_index, MalInlineCache *ic,
    MalValue *prototype, MalValue *member
);

static inline __attribute__((always_inline)) bool mal_vm_try_load_prototype_member(
    MalVm *vm, MalValue receiver, i32 member_index, MalInlineCache *ic,
    MalValue *prototype, MalValue *member
) {
    if (ic->mode == MAL_IC_MODE_PROTOTYPE_MEMBER) {
        if (receiver == mal_value_from_function_object((MalFunctionObject *) ic->obj)) {
            *prototype = mal_value_from_object((MalObject *) ic->proto_object[0]);
            *member = ic->value;
            return true;
        }
        // Polymorphic sites fall back to the independent property caches.
        if (ic->poly_count >= MAL_IC_POLY_EXTRA + 1) return false;
    } else if (ic->mode != MAL_IC_MODE_SHAPE || ic->shape != nullptr) {
        return false;
    }
    return mal_vm_learn_prototype_member(vm, receiver, member_index, ic, prototype, member);
}

/** Integer records are the common case, so all-int32 fields decode behind one branch. */
static inline __attribute__((always_inline)) bool mal_vm_try_load_number_fields(
    const MalValue *values, u32 count, f64 *out
) {
    bool integers = true;
    for (u32 i = 0; i < count; i++) integers &= mal_value_is_int32(values[i]);
    if (__builtin_expect(integers, 1)) {
        for (u32 i = 0; i < count; i++) out[i] = (f64) mal_value_to_i32(values[i]);
        return true;
    }
    for (u32 i = 0; i < count; i++) {
        if (!mal_ops_try_number_as_f64(values[i], &out[i])) return false;
    }
    return true;
}

/** Share one shape guard and keep numeric field values unboxed. */
static inline __attribute__((always_inline)) bool mal_vm_static_projection_load_numbers(
    MalValue receiver, const MalInlineCache *const *ics, u32 count, f64 *out
) {
    MalValue boxed[4];
    return mal_vm_static_projection_load(receiver, ics, count, boxed) &&
        mal_vm_try_load_number_fields(boxed, count, out);
}

static inline __attribute__((always_inline)) bool mal_vm_property_try_load_static_number_pair(
    MalValue receiver,
    const MalInlineCache *first,
    const MalInlineCache *second,
    f64 *first_out,
    f64 *second_out
) {
    f64 values[2];
    if (!mal_vm_static_projection_load_numbers(
            receiver, (const MalInlineCache *[]) {first, second}, 2, values)) {
        return false;
    }
    *first_out = values[0];
    *second_out = values[1];
    return true;
}

static inline __attribute__((always_inline)) bool mal_vm_property_try_load_static_number_triple(
    MalValue receiver,
    const MalInlineCache *first,
    const MalInlineCache *second,
    const MalInlineCache *third,
    f64 *first_out,
    f64 *second_out,
    f64 *third_out
) {
    f64 values[3];
    if (!mal_vm_static_projection_load_numbers(
            receiver, (const MalInlineCache *[]) {first, second, third}, 3, values)) {
        return false;
    }
    *first_out = values[0];
    *second_out = values[1];
    *third_out = values[2];
    return true;
}

static inline __attribute__((always_inline)) bool mal_vm_property_try_load_static_number_quad(
    MalValue receiver,
    const MalInlineCache *first,
    const MalInlineCache *second,
    const MalInlineCache *third,
    const MalInlineCache *fourth,
    f64 *first_out,
    f64 *second_out,
    f64 *third_out,
    f64 *fourth_out
) {
    f64 values[4];
    if (!mal_vm_static_projection_load_numbers(
            receiver, (const MalInlineCache *[]) {first, second, third, fourth}, 4, values)) {
        return false;
    }
    *first_out = values[0];
    *second_out = values[1];
    *third_out = values[2];
    *fourth_out = values[3];
    return true;
}

typedef struct MalNativeNumericFieldUpdate {
    MalValue *field;
} MalNativeNumericFieldUpdate;

static inline bool mal_vm_property_numeric_update_begin_same(
    MalValue receiver, const MalInlineCache *store,
    MalNativeNumericFieldUpdate *update, f64 *old_value
) {
    MalObject *object = mal_vm_as_object(receiver);
    if (object == nullptr || object->storage_kind != MAL_OBJECT_COMPACT ||
        object->is_prototype || object->watched_method_proto ||
        object->primordial_locked || store->mode != MAL_IC_MODE_SHAPE ||
        store->shape != object->shape) {
        return false;
    }
    void *fields = mal_object_fields_nonempty(object);
    if (!mal_ops_try_number_as_f64(((const MalValue *) fields)[store->slot], old_value)) return false;
    *update = (MalNativeNumericFieldUpdate) {
        .field = (MalValue *) fields + store->slot,
    };
    return true;
}

static inline bool mal_vm_property_numeric_update_begin(
    MalValue receiver, const MalInlineCache *load, const MalInlineCache *store,
    MalNativeNumericFieldUpdate *update, f64 *old_value
) {
    // A shape-mode store row is filled only for a default writable data field.
    MalObject *object = mal_vm_as_object(receiver);
    if (object == nullptr || object->storage_kind != MAL_OBJECT_COMPACT ||
        object->is_prototype || object->watched_method_proto ||
        object->primordial_locked ||
        load->mode != MAL_IC_MODE_SHAPE || store->mode != MAL_IC_MODE_SHAPE ||
        load->shape != object->shape || store->shape != object->shape) {
        return false;
    }
    void *fields = mal_object_fields_nonempty(object);
    if (!mal_ops_try_number_as_f64(((const MalValue *) fields)[load->slot], old_value)) return false;
    *update = (MalNativeNumericFieldUpdate) {
        .field = (MalValue *) fields + store->slot,
    };
    return true;
}

static inline bool mal_vm_property_numeric_update_commit(
    const MalNativeNumericFieldUpdate *update, f64 number, MalValue *out
) {
    MalValue result = mal_ops_number_value(number);
    *update->field = result;
    if (out != nullptr) *out = result;
    mal_perf_ic_load_mono_hit();
    mal_perf_ic_store_mono_hit();
    return true;
}

/**
 * One receiver admitted for a bounded run of number field reads and writes.
 * Nothing between admission and write-back can collect, reenter JavaScript,
 * or change the receiver's layout.
 */
typedef struct MalNumberRecord {
    MalObject *object;
    const MalShape *shape;
    void *fields;
} MalNumberRecord;

typedef struct MalNumberRecordField {
    u8 slot;
} MalNumberRecordField;

static inline __attribute__((always_inline)) bool mal_vm_number_record_begin(
    MalValue receiver, bool writable, MalNumberRecord *record
) {
    MAL_PERF_COUNT(number_record_attempts);
    MalObject *object = writable ? mal_vm_as_object(receiver) : mal_vm_as_own_slot_object(receiver);
    // Write-back skips the prototype-epoch and watched-method notifications.
    if (object == nullptr ||
        (writable && (object->storage_kind == MAL_OBJECT_EMBEDDED ||
                      object->is_prototype || object->watched_method_proto ||
                      object->primordial_locked))) {
        return false;
    }
    void *fields = mal_object_fields_nonempty(object);
    if (fields == nullptr) return false;
    *record = (MalNumberRecord) {
        .object = object,
        .shape = object->shape,
        .fields = fields,
    };
    return true;
}

/** Resolve a loop's own data slot without needing an earlier load or store at its site. */
static inline bool mal_vm_number_record_own_field(
    const MalNumberRecord *record, MalValue key, bool writable,
    MalNumberRecordField *field, f64 *value
) {
    MAL_PERF_COUNT(number_record_field_checks);
    if (record->object->header.type != MAL_HEAP_OBJECT ||
        mal_object_has_public_overflow(record->object)) {
        return false;
    }
    i32 found = mal_shape_find(record->shape, mal_key_from_value(key), MAL_SHAPE_FIND_GET_OWN);
    if (found < 0) return false;
    const MalShapeProp *prop = &record->shape->props[found];
    if ((prop->attrs & MAL_PROPERTY_ACCESSOR) ||
        (writable && !(prop->attrs & MAL_PROPERTY_WRITABLE)) ||
        prop->slot > UINT8_MAX) {
        return false;
    }
    *field = (MalNumberRecordField) {.slot = (u8) prop->slot};
    return mal_ops_try_number_as_f64(((const MalValue *) record->fields)[prop->slot], value);
}

/** A shape-mode row proves an own data field, and a store row also proves it writable. */
static inline __attribute__((always_inline)) bool mal_vm_number_record_field_value(
    const MalNumberRecord *record, const MalInlineCache *ic, MalShapeSnapshot *snapshot,
    MalNumberRecordField *field, MalValue *value
) {
    MAL_PERF_COUNT(number_record_field_checks);
    u8 slot;
    bool polymorphic = false;
    if (snapshot->shape != nullptr && snapshot->shape == record->shape) {
        MAL_PERF_COUNT(ic_snapshot_hits);
        slot = snapshot->slot;
    } else {
        if (ic->mode != MAL_IC_MODE_SHAPE || ic->shape == nullptr) {
            return false;
        }
        slot = ic->slot;
        if (__builtin_expect(ic->shape != record->shape, 0)) {
            bool found = false;
            for (u8 index = 0; index < ic->poly_count; index++) {
                if (record->shape == ic->poly_shape[index]) {
                    slot = mal_ic_poly_slot(ic, index);
                    found = true;
                    break;
                }
            }
            if (!found) return false;
            polymorphic = true;
        }
        *snapshot = (MalShapeSnapshot) {.shape = record->shape, .slot = slot};
    }
    *value = ((const MalValue *) record->fields)[slot];
    *field = (MalNumberRecordField) {.slot = slot};
    if (polymorphic) MAL_PERF_COUNT(number_record_poly_fields);
    return true;
}

static inline __attribute__((always_inline)) bool mal_vm_number_record_field(
    const MalNumberRecord *record, const MalInlineCache *ic, MalShapeSnapshot *snapshot,
    MalNumberRecordField *field, f64 *value
) {
    MalValue boxed;
    return mal_vm_number_record_field_value(record, ic, snapshot, field, &boxed) &&
        mal_ops_try_number_as_f64(boxed, value);
}

/**
 * A read-only field can reuse a proven data slot on another shape or an
 * inherited data row. Only the own slot survives in the shape snapshot:
 * prototype answers must check the live cache row on each read.
 */
static inline __attribute__((always_inline)) bool mal_vm_number_record_read_field(
    const MalVm *vm, const MalNumberRecord *record, const MalInlineCache *ic,
    MalShapeSnapshot *snapshot, MalNumberRecordField *field, f64 *value
) {
    MalValue boxed;
    if (!mal_vm_number_record_field_value(record, ic, snapshot, field, &boxed)) {
        if (record->object->header.type != MAL_HEAP_OBJECT) return false;
        if (mal_vm_object_try_load_slot_key(record->object, ic, &boxed)) {
            *snapshot = (MalShapeSnapshot) {.shape = record->shape, .slot = ic->slot};
            field->slot = ic->slot;
        } else if (!mal_vm_local_inherited_value_try_load_static(record->object, ic, &boxed) &&
                   !mal_vm_inherited_stub_try_load_static(vm, mal_value_from_object(record->object),
                       record->object, ic, &boxed)) {
            return false;
        }
    }
    return mal_ops_try_number_as_f64(boxed, value);
}

static inline void mal_vm_number_record_admitted(const MalNumberRecord *record) {
    MAL_PERF_COUNT(number_record_admissions);
    if (record->object->storage_kind == MAL_OBJECT_EXTERNAL) {
        MAL_PERF_COUNT(number_record_external_admissions);
    }
}

static inline __attribute__((always_inline)) void mal_vm_number_record_store(
    const MalNumberRecord *record, MalNumberRecordField field, f64 value
) {
    // Admission read a Number from this field, so neither the overwritten nor the
    // stored value is a reference: SATB and card barriers have nothing to record.
    ((MalValue *) record->fields)[field.slot] = mal_ops_number_value(value);
}

/**
 * Monomorphic shape-slot overwrite or proven fresh-property shape transition.
 * Returns true when applied; false leaves the store to the general [[Set]].
 * Successful hits run no user code. Existing-slot overwrites need the SATB
 * write barrier; both paths card new references for the generational collector.
 */
static inline bool mal_vm_object_try_store(MalObject *object, MalValue key, MalValue value,
                                           MalInlineCache *ic) {
    if (ic->mode == MAL_IC_MODE_SHAPE && object->shape == ic->shape && key == ic->key) {
        mal_perf_ic_store_mono_hit();
        if (mal_object_note_prototype_mutation(object)) {
            MAL_PERF_COUNT(prototype_epoch_define_invalidations);
        }
        mal_object_field_store_shaped(object, ic->slot, value);
        return true;
    }
    if (ic->mode == MAL_IC_MODE_SHAPE && ic->poly_count > 0 && key == ic->key) {
        for (u8 i = 0; i < ic->poly_count; i++) {
            if (object->shape == ic->poly_shape[i]) {
                MAL_PERF_COUNT(ic_store_poly_hits);
                u8 slot = mal_ic_poly_slot(ic, i);
                if (mal_object_note_prototype_mutation(object)) {
                    MAL_PERF_COUNT(prototype_epoch_define_invalidations);
                }
                mal_object_field_store_shaped(object, slot, value);
                return true;
            }
        }
    }
    // The slow fill proved that the ordinary prototype chain permits creating
    // this own property and registered the cache row against every prototype.
    // Structural mutations eagerly invalidate it, leaving an O(1) hit guard.
    if (ic->mode == MAL_IC_MODE_TRANSITION && object->shape == ic->shape &&
        key == ic->key && mal_object_prototype(object) == ic->obj &&
        mal_object_strings_shaped(object) && object->extensible) {
        if (object->watched_method_proto) {
            mal_invalidate_watched_key(object, mal_key_from_value(key));
        }
        if (mal_object_note_prototype_mutation(object)) {
            MAL_PERF_COUNT(prototype_epoch_define_invalidations);
        }
        mal_object_append_shaped_field(object, (MalShape *) ic->poly_shape[0], value);
        MAL_PERF_COUNT(ic_store_transition_hits);
        return true;
    }
    return false;
}

/** The static store probe's polymorphic, transition and prototype-object rows. */
__attribute__((noinline)) bool mal_vm_object_try_store_static_remaining(
    MalObject *object, MalValue value, MalInlineCache *ic);

/** A store hit's overwrite while incremental marking runs: SATB record, store, card. */
__attribute__((noinline, cold)) void mal_vm_object_store_hit_marking(
    MalObject *object, MalValue *field, MalValue value);

/** A store hit's card for a heap value just stored into an old object. */
__attribute__((noinline)) void mal_vm_object_store_hit_card(MalObject *object, MalValue value);

/*
 * Overwrite a data field whose receiver and descriptor the caller has proved.
 * Loading the marking flag through `vm->isolate` is sound because only the
 * mutator flips it, inside a safepoint or collection that a call reaches.
 */
static inline __attribute__((always_inline)) void mal_vm_object_store_data_hit(
    const MalVm *vm, MalObject *object, MalValue *field, MalValue value
) {
    if (__builtin_expect(vm->isolate->gc_marking_active, 0)) {
        mal_vm_object_store_hit_marking(object, field, value);
        return;
    }
    *field = value;
    // The OLD bit changes only while the mutator is parked, so a relaxed read is
    // current; a young owner can't hold an old-to-young edge.
    if (mal_value_is_heap(value) && mal_heap_mark_is_old(mal_heap_mark_load(&object->header))) {
        mal_vm_object_store_hit_card(object, value);
    }
}

static inline __attribute__((always_inline)) void mal_vm_object_store_hit(
    const MalVm *vm, MalObject *object, u32 slot, MalValue value
) {
    mal_vm_object_store_data_hit(vm, object, (MalValue *) mal_object_fields_nonempty(object) + slot, value);
}

/*
 * The hit write of a value that is never a heap reference (Number, Boolean,
 * undefined, null). The SATB deletion barrier still records the overwritten value,
 * which may be a reference; storing a non-reference creates no old-to-young edge, so
 * there is no card.
 */
static inline __attribute__((always_inline)) void mal_vm_object_store_hit_primitive(
    const MalVm *vm, MalObject *object, u32 slot, MalValue value
) {
    MalValue *field = (MalValue *) mal_object_fields_nonempty(object) + slot;
    if (__builtin_expect(vm->isolate->gc_marking_active, 0)) mal_gc_satb_record(*field);
    *field = value;
}

/*
 * Static-name variant of mal_vm_object_try_store; the site identity supplies the key
 * guard. Only the monomorphic overwrite of an ordinary object expands at each site:
 * inlining the transition row's slot growth too made clang outline the whole probe,
 * so every store paid a call even on a monomorphic hit.
 */
static inline __attribute__((always_inline)) bool mal_vm_object_try_store_static(
    const MalVm *vm, MalObject *object, MalValue value, MalInlineCache *ic
) {
    if (ic->mode == MAL_IC_MODE_SHAPE && object->shape == ic->shape && !object->is_prototype) {
        mal_perf_ic_store_mono_hit();
        mal_vm_object_store_hit(vm, object, ic->slot, value);
        return true;
    }
    return mal_vm_object_try_store_static_remaining(object, value, ic);
}

/** The static store probe for a value the compiler proves is never a heap reference. */
static inline __attribute__((always_inline)) bool mal_vm_object_try_store_static_primitive(
    const MalVm *vm, MalObject *object, MalValue value, MalInlineCache *ic
) {
    if (ic->mode == MAL_IC_MODE_SHAPE && object->shape == ic->shape && !object->is_prototype) {
        mal_perf_ic_store_mono_hit();
        mal_vm_object_store_hit_primitive(vm, object, ic->slot, value);
        return true;
    }
    return mal_vm_object_try_store_static_remaining(object, value, ic);
}

/**
 * The static store probe's tier for a callable receiver, such as a class constructor
 * whose static field is updated. Functions keep named own properties under their shape
 * like plain objects, so a shape row's writable slot is overwritten the same way. Only
 * overwrite rows answer; the plain-object probe's transition rows could add a key the
 * function holds lazily. Out of line, so plain-object store sites don't grow.
 */
__attribute__((noinline)) MAL_PRESERVE_MOST bool mal_vm_callable_try_store_static(
    MalValue receiver, MalValue value, MalInlineCache *ic);

/** Apply only a proven writable-slot overwrite or fresh-property transition. */
static inline bool mal_vm_property_try_store(MalValue receiver, MalValue key, MalValue value,
                                             MalInlineCache *ic) {
    MalObject *object = mal_vm_as_object(receiver);
    return object != nullptr && mal_vm_object_try_store(object, key, value, ic);
}

/* Shapes keep attributes immutable, while table entries require a descriptor guard. */
static inline bool mal_vm_can_overwrite_data(u8 flags) {
    return (flags & (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ACCESSOR | MAL_PROPERTY_INTERNAL_FLAGS)) ==
        MAL_PROPERTY_WRITABLE;
}

/** Static-name store probe: the site identity supplies the key guard. */
static inline bool mal_vm_property_try_store_static(const MalVm *vm, MalValue receiver,
                                                    MalValue value, MalInlineCache *ic) {
    MalObject *object = mal_vm_as_object(receiver);
    return object != nullptr && mal_vm_object_try_store_static(vm, object, value, ic);
}

/** Invalidates the caches that depend on a prototype object before a slot store into it. */
__attribute__((noinline, cold)) void mal_vm_object_slot_store_prototype(MalObject *object);

/*
 * A store to a slot that Core or a matched class layout proves within the shape. It
 * takes the store hit's inline write: as a plain inline call, clang outlined the
 * whole store in large generated functions, so each one paid a call and a frame.
 */
static inline __attribute__((always_inline)) void mal_vm_object_slot_store(
    const MalVm *vm, MalObject *object, u32 slot, MalValue value
) {
    if (__builtin_expect(object->is_prototype, 0)) mal_vm_object_slot_store_prototype(object);
    mal_vm_object_store_hit(vm, object, slot, value);
}

/** The slot store of a value the compiler proves is never a heap reference. */
static inline __attribute__((always_inline)) void mal_vm_object_slot_store_primitive(
    const MalVm *vm, MalObject *object, u32 slot, MalValue value
) {
    if (__builtin_expect(object->is_prototype, 0)) mal_vm_object_slot_store_prototype(object);
    mal_vm_object_store_hit_primitive(vm, object, slot, value);
}

void mal_vm_store_known_own_data_miss(
    const MalVm *vm, MalObject *object, MalValue key, MalValue value, MalInlineCache *ic);

// Core proves writability and own presence; cache misses only resolve the physical slot.
static inline void mal_vm_store_known_own_data(
    const MalVm *vm, MalValue receiver, MalValue key, MalValue value, MalInlineCache *ic
) {
    MalObject *object = mal_value_to_object(receiver);
    if (ic != nullptr && ic->mode == MAL_IC_MODE_SHAPE && mal_vm_object_try_store_static(vm, object, value, ic)) return;
    mal_vm_store_known_own_data_miss(vm, object, key, value, ic);
}

static inline bool mal_vm_constructor_try_begin_initialization(
    MalObject *object,
    const MalInlineCache *const *sites,
    u32 site_count
) {
    if (site_count < 2 || mal_object_has_public_overflow(object) ||
        !object->extensible || object->is_prototype || object->watched_method_proto) {
        return false;
    }
    const MalShape *shape = object->shape;
    for (u32 index = 0; index < site_count; index++) {
        const MalInlineCache *site = sites[index];
        if (site->mode == MAL_IC_MODE_TRANSITION &&
            site->shape == shape &&
            site->obj == mal_object_prototype(object) &&
            site->poly_shape[0] != nullptr &&
            site->slot != MAL_IC_VALUE_SLOT) {
            shape = site->poly_shape[0];
            continue;
        }
        if (site->mode != MAL_IC_MODE_SHAPE || site->shape != shape) {
            return false;
        }
    }
    u32 old_count = object->shape->inline_count;
    u32 final_count = shape->inline_count;
    if (final_count > object->slot_capacity) return false;
    // The new slots held no property value, so overwriting them needs no SATB record,
    // and undefined is not a heap reference, so they need no card.
    MalValue *fields = (MalValue *) mal_object_fields_nonempty(object);
    for (u32 slot = old_count; slot < final_count; slot++) fields[slot] = MAL_VALUE_UNDEFINED;
    object->shape = (MalShape *) shape;
    return true;
}

/*
 * A store of an admitted constructor initialization. Admission checked every site
 * against the shape chain it published and rejected prototype receivers, and the
 * region between the stores runs no user code or safepoint, so the slot is within
 * the receiver's shape and the receiver is still no prototype. The barriers stay: the
 * receiver may have been promoted, or marking started, before admission.
 */
static inline __attribute__((always_inline)) void mal_vm_constructor_initialization_store(
    const MalVm *vm, MalObject *object, const MalInlineCache *site, MalValue value
) {
    mal_vm_object_store_hit(vm, object, site->slot, value);
}

/** An admitted constructor store of a value the compiler proves is never a heap reference. */
static inline __attribute__((always_inline)) void mal_vm_constructor_initialization_store_primitive(
    const MalVm *vm, MalObject *object, const MalInlineCache *site, MalValue value
) {
    mal_vm_object_store_hit_primitive(vm, object, site->slot, value);
}

/** Exact shaped-literal writable-slot overwrite with the ordinary store as fallback. */
static inline bool mal_vm_try_store_known_own_slots(
    MalVm *vm,
    MalValue receiver,
    MalValue value,
    MalInlineCache *ic,
    i32 candidate_count,
    const i32 *candidates
) {
    MAL_PERF_COUNT(known_own_slot_store_probes);
    MalObject *object = mal_vm_as_object(receiver);
    if (object != nullptr && mal_vm_object_try_store_static(vm, object, value, ic)) {
        MAL_PERF_COUNT(known_own_slot_store_hits);
        return true;
    }
    if (object != nullptr) {
        for (i32 index = 0; index < candidate_count; index++) {
            i32 shape_function_index = candidates[index * 3];
            i32 shape_cache_index = candidates[index * 3 + 1];
            i32 slot = candidates[index * 3 + 2];
            MalShape **row = vm->literal_shape_cache[shape_function_index];
            MalShape *expected = row == nullptr ? nullptr : row[shape_cache_index];
            if (expected == nullptr || object->shape != expected) continue;
            mal_vm_object_slot_store(vm, object, (u32) slot, value);
            mal_vm_record_own_slot(ic, object->shape, expected->props[slot].key, (u32) slot);
            MAL_PERF_COUNT(known_own_slot_store_hits);
            return true;
        }
    }
    MAL_PERF_COUNT(known_own_slot_store_fallbacks);
    return false;
}

static inline bool mal_vm_array_try_get_index(const MalArrayObject *arr, f64 index, MalValue *out);
static inline bool mal_vm_array_try_get_proven_index(
    const MalArrayObject *arr, u32 index, MalValue *out
);
static inline bool mal_vm_private_array_try_get_index(
    const MalArrayObject *arr, f64 index, MalValue *out
);
static inline bool mal_vm_private_array_try_get_proven_index(
    const MalArrayObject *arr, u32 index, MalValue *out
);
static inline bool mal_vm_array_try_store(MalArrayObject *arr, f64 index, MalValue value);

static inline u32 mal_vm_typed_array_numeric_index(f64 index) {
    if (index >= 0 && index < (f64) UINT32_MAX) {
        u32 integer = (u32) index;
        if ((f64) integer == index) return integer;
    }
    return UINT32_MAX;
}

// A negative int32 wraps above INT32_MAX. With u32 byte lengths it can only
// alias a valid index in a one-byte view.
static inline u32 mal_vm_typed_array_int32_index(i32 index, u32 element_size) {
    return element_size == 1 && index < 0 ? UINT32_MAX : (u32) index;
}

static inline u32 mal_vm_typed_array_boxed_numeric_index(MalValue key, u32 element_size) {
    return mal_value_is_int32(key) ? mal_vm_typed_array_int32_index(mal_value_to_i32(key), element_size) :
        mal_vm_typed_array_numeric_index(mal_ops_number_as_f64(key));
}

// Borrowed bytes are used only until a poll; the numeric region cannot collect or re-enter JS.
static inline bool mal_vm_fixed_numeric_storage_span(
    MalValue receiver, u32 count, bool writable, bool allow_shared, MalTypedArraySpan *span
) {
    if (!mal_value_is_typed_array_object(receiver)) return false;
    MalTypedArrayObject *array = mal_value_to_typed_array_object(receiver);
    const MalArrayBufferObject *buffer = array->buffer;
    if (mal_typed_array_is_bigint(array->kind) || array->length_tracking ||
        buffer == nullptr || buffer->detached || buffer->resizable ||
        (!allow_shared && (buffer->shared || buffer->shared_memory != nullptr)) ||
        (writable && buffer->immutable) || count > array->length ||
        buffer->data == nullptr)
        return false;
    u32 size = mal_typed_array_element_size(array->kind);
    if ((u64) array->byte_offset + (u64) array->length * size > buffer->byte_length)
        return false;
    *span = (MalTypedArraySpan) {
        .data = buffer->data + array->byte_offset,
        .length = array->length,
        .kind = array->kind,
        .element_size = size,
        .shared = buffer->shared_memory != nullptr,
    };
    return true;
}

static inline bool mal_vm_fixed_numeric_storage(
    MalValue receiver, u32 count, bool writable, MalTypedArraySpan *span
) {
    return mal_vm_fixed_numeric_storage_span(receiver, count, writable, false, span);
}

/** The caller uses the span's sharing mode for every element access. */
static inline bool mal_vm_fixed_numeric_region_storage(
    MalValue receiver, bool writable, MalTypedArraySpan *span
) {
    return mal_vm_fixed_numeric_storage_span(receiver, 0, writable, true, span);
}

/**
 * Dense Array storage borrowed until a poll. Callers establish each loaded value's
 * kind before unboxing and preserve the deletion barrier when overwriting a slot.
 */
typedef struct MalDenseNumberSpan {
    MalValue *elements;
    u32 length;
    u32 count;
} MalDenseNumberSpan;

static inline bool mal_vm_dense_number_storage(
    MalValue receiver, bool writable, MalDenseNumberSpan *span
) {
    if (!mal_value_is_heap_type(receiver, MAL_HEAP_ARRAY_OBJECT)) return false;
    const MalArrayObject *array = (const MalArrayObject *) mal_value_to_heap(receiver);
    if (array->dense_deopted || (writable && !array->dense_elements_writable)) return false;
    *span = (MalDenseNumberSpan) {
        .elements = array->elements,
        .length = array->length,
        .count = array->elements == nullptr ? 0
            : array->dense_count < array->length ? array->dense_count : array->length,
    };
    return true;
}

// Until the next poll, an int32-only region can overwrite these immediates
// without either side of the GC write barrier.
static inline bool mal_vm_dense_int32_prefix(const MalDenseNumberSpan *span, u32 length) {
    if (length > span->count) return false;
    for (u32 i = 0; i < length; i++) {
        if (!mal_value_is_int32(span->elements[i])) return false;
    }
    return true;
}

static inline bool mal_vm_dense_number_store(
    const MalDenseNumberSpan *span, u32 index, f64 value
) {
    if (index >= span->count) return false;
    MalValue *slot = &span->elements[index];
    MalValue previous = *slot;
    if (mal_value_is_array_hole(previous)) return false;
    // Number stores introduce no young edge, but replaced heap values still need SATB.
    mal_gc_write_barrier(previous);
    *slot = mal_ops_number_value(value);
    MAL_PERF_COUNT(dense_array_number_region_stores);
    return true;
}

// Each width scales the index by a constant, which keeps a multiply by the span's
// element size out of every element address.
static inline f64 mal_vm_fixed_numeric_load(const MalTypedArraySpan *span, u32 index) {
    if (span->kind == MAL_TA_FLOAT64)
        return mal_scalar_f64_from_bits(
            mal_typed_array_load_bits(span->data + (usize) index * 8, 8, span->shared));
    if (span->element_size == 1) {
        u8 bits = (u8) mal_typed_array_load_bits(span->data + index, 1, span->shared);
        return span->kind == MAL_TA_INT8 ? (f64) mal_scalar_i8_from_bits(bits) : (f64) bits;
    }
    if (span->element_size == 2) {
        u16 bits = (u16) mal_typed_array_load_bits(span->data + (usize) index * 2, 2, span->shared);
        if (span->kind == MAL_TA_FLOAT16) return mal_float16_bits_to_f64(bits);
        return span->kind == MAL_TA_INT16 ? (f64) mal_scalar_i16_from_bits(bits) : (f64) bits;
    }
    u32 bits = (u32) mal_typed_array_load_bits(span->data + (usize) index * 4, 4, span->shared);
    if (span->kind == MAL_TA_FLOAT32) return (f64) mal_scalar_f32_from_bits(bits);
    return span->kind == MAL_TA_INT32 ? (f64) mal_scalar_i32_from_bits(bits) : (f64) bits;
}

/**
 * Requires an integer kind below MAL_TA_FLOAT32. Each width scales the index by a
 * constant, which keeps a multiply off loop-carried chains such as table lookups.
 */
static inline i64 mal_vm_fixed_integer_load(const MalTypedArraySpan *span, u32 index) {
    if (span->element_size == 1) {
        u8 bits = (u8) mal_typed_array_load_bits(span->data + index, 1, span->shared);
        return span->kind == MAL_TA_INT8 ? (i64) mal_scalar_i8_from_bits(bits) : (i64) bits;
    }
    if (span->element_size == 2) {
        u16 bits = (u16) mal_typed_array_load_bits(span->data + (usize) index * 2, 2, span->shared);
        return span->kind == MAL_TA_INT16 ? (i64) mal_scalar_i16_from_bits(bits) : (i64) bits;
    }
    u32 bits = (u32) mal_typed_array_load_bits(span->data + (usize) index * 4, 4, span->shared);
    return span->kind == MAL_TA_INT32 ? (i64) mal_scalar_i32_from_bits(bits) : (i64) bits;
}

static inline void mal_vm_fixed_numeric_store(
    const MalTypedArraySpan *span, u32 index, f64 number
) {
    if (span->kind == MAL_TA_FLOAT64) {
        mal_typed_array_store_bits(span->data + (usize) index * 8, 8, span->shared, mal_scalar_f64_to_bits(number));
    } else if (span->kind == MAL_TA_FLOAT16) {
        mal_typed_array_store_bits(span->data + (usize) index * 2, 2, span->shared, mal_float16_f64_to_bits((f64) number));
    } else if (span->kind == MAL_TA_UINT8_CLAMPED) {
        mal_typed_array_store_bits(span->data + index, 1, span->shared, mal_typed_array_to_uint8_clamp(number));
    } else {
        u32 bits = span->kind == MAL_TA_FLOAT32
            ? mal_scalar_f32_to_bits((f32) number)
            : mal_ops_number_to_uint32(number);
        if (span->element_size == 1) mal_typed_array_store_bits(span->data + index, 1, span->shared, (u8) bits);
        else if (span->element_size == 2)
            mal_typed_array_store_bits(span->data + (usize) index * 2, 2, span->shared, (u16) bits);
        else mal_typed_array_store_bits(span->data + (usize) index * 4, 4, span->shared, bits);
    }
}

/** A safe integer stores modulo the integer element width; floating views convert once. */
static inline void mal_vm_fixed_integer_store(
    const MalTypedArraySpan *span, u32 index, i64 number
) {
    if (span->kind == MAL_TA_FLOAT64) {
        mal_typed_array_store_bits(span->data + (usize) index * 8, 8, span->shared, mal_scalar_f64_to_bits((f64) number));
    } else if (span->kind == MAL_TA_FLOAT16) {
        mal_typed_array_store_bits(span->data + (usize) index * 2, 2, span->shared, mal_float16_f64_to_bits((f64) number));
    } else if (span->kind == MAL_TA_UINT8_CLAMPED) {
        mal_typed_array_store_bits(span->data + index, 1, span->shared,
            (u8) (number <= 0 ? 0 : number >= 255 ? 255 : number));
    } else {
        u32 bits = span->kind == MAL_TA_FLOAT32
            ? mal_scalar_f32_to_bits((f32) number)
            : (u32) (u64) number;
        if (span->element_size == 1) mal_typed_array_store_bits(span->data + index, 1, span->shared, (u8) bits);
        else if (span->element_size == 2)
            mal_typed_array_store_bits(span->data + (usize) index * 2, 2, span->shared, (u16) bits);
        else mal_typed_array_store_bits(span->data + (usize) index * 4, 4, span->shared, bits);
    }
}

bool mal_vm_resolve_typed_array_length(
    MalVm *vm, MalValue receiver, MalInlineCache *ic,
    MalTypedArrayObject **out, u32 *length
);

static inline bool mal_vm_try_typed_array_length(
    MalValue receiver, const MalInlineCache *ic,
    MalTypedArrayObject **out, u32 *length
) {
    if (ic->mode != MAL_IC_MODE_TYPED_ARRAY_LENGTH ||
        !mal_value_is_typed_array_object(receiver)) return false;
    MalTypedArrayObject *array = mal_value_to_typed_array_object(receiver);
    if (array->object.shape != ic->shape ||
        mal_object_has_public_overflow(&array->object) ||
        mal_object_prototype(&array->object) != ic->proto_object[0]) return false;
    *out = array;
    *length = mal_typed_array_object_length(array);
    return true;
}

static inline bool mal_vm_admit_typed_array_length(
    MalVm *vm, MalValue receiver, MalInlineCache *ic,
    MalTypedArrayObject **out, u32 *length
) {
    return mal_vm_try_typed_array_length(receiver, ic, out, length) ||
        mal_vm_resolve_typed_array_length(vm, receiver, ic, out, length);
}

static inline bool mal_vm_admit_numeric_typed_array_length(
    MalVm *vm, MalValue receiver, MalInlineCache *ic,
    MalTypedArrayObject **out, u32 *length
) {
    return mal_vm_admit_typed_array_length(vm, receiver, ic, out, length) &&
        !mal_typed_array_is_bigint((*out)->kind);
}

/**
 * mal_vm_admit_numeric_typed_array_length for code that may not allocate: it declines
 * instead of resolving a cache the receiver's `length` has not filled yet.
 */
static inline bool mal_vm_try_numeric_typed_array_length(
    MalValue receiver, const MalInlineCache *ic, MalTypedArrayObject **out, u32 *length
) {
    return mal_vm_try_typed_array_length(receiver, ic, out, length) &&
        !mal_typed_array_is_bigint((*out)->kind);
}

static inline void mal_vm_numeric_typed_array_store_at(
    byte *data, u32 index, MalTypedArrayKind kind, MalValue value, bool shared
) {
    switch (kind) {
        case MAL_TA_FLOAT64:
            mal_typed_array_store_bits(data + (usize) index * 8, 8, shared, mal_scalar_f64_to_bits(mal_ops_number_as_f64(value)));
            break;
        case MAL_TA_FLOAT16:
            mal_typed_array_store_bits(data + (usize) index * 2, 2, shared, mal_float16_f64_to_bits(mal_ops_number_as_f64(value)));
            break;
        case MAL_TA_FLOAT32:
            mal_typed_array_store_bits(data + (usize) index * 4, 4, shared, mal_scalar_f32_to_bits((f32) mal_ops_number_as_f64(value)));
            break;
        case MAL_TA_UINT8_CLAMPED:
            mal_typed_array_store_bits(data + index, 1, shared, mal_typed_array_to_uint8_clamp(mal_ops_number_as_f64(value)));
            break;
        case MAL_TA_INT8:
        case MAL_TA_UINT8:
            mal_typed_array_store_bits(data + index, 1, shared, (u8) mal_ops_number_value_to_i32(value));
            break;
        case MAL_TA_INT16:
        case MAL_TA_UINT16:
            mal_typed_array_store_bits(data + (usize) index * 2, 2, shared, (u16) mal_ops_number_value_to_i32(value));
            break;
        case MAL_TA_INT32:
        case MAL_TA_UINT32:
            mal_typed_array_store_bits(data + (usize) index * 4, 4, shared, (u32) mal_ops_number_value_to_i32(value));
            break;
        default: break;
    }
}

static inline void mal_vm_numeric_typed_array_store_known_receiver(
    MalVm *vm, MalTypedArrayObject *array, u32 index, MalValue value, bool strict,
    MalTypedArrayKind kind
) {
    if (!array->fixed_element_bounds && array->buffer->immutable) {
        if (strict) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot assign to read only property");
        }
        return;
    }
    if (mal_ops_is_number(value)) {
        byte *data = mal_typed_array_element_base(array, index);
        if (data != nullptr) {
            mal_vm_numeric_typed_array_store_at(
                data, index, kind, value, array->buffer->shared_memory != nullptr);
        }
        return;
    }
    // Coercion can run JavaScript and change the extent before the write.
    mal_typed_array_object_set(vm, array, index, value);
}

/** A proven numeric kind selects the native load width even when the view escaped. */
static inline MalValue mal_vm_exact_numeric_typed_array_load(
    const MalTypedArrayObject *array, u32 index, MalTypedArrayKind kind,
    u32 element_size
) {
    const byte *data = mal_typed_array_element_base(array, index);
    return data == nullptr ? MAL_VALUE_UNDEFINED : mal_vm_numeric_typed_array_load_at(
        data + (usize) index * element_size, 0, kind, array->buffer->shared_memory != nullptr);
}

static inline MalValue mal_vm_contained_fixed_numeric_typed_array_load(
    const MalTypedArrayObject *array, u32 index, MalTypedArrayKind kind,
    u32 element_size
) {
    // Core containment excludes external buffers, detachment, resizing, and escape.
    if (index >= array->length) return MAL_VALUE_UNDEFINED;
    return mal_vm_numeric_typed_array_load_at(
        array->buffer->data + array->byte_offset + (usize) index * element_size, 0, kind, false);
}

/** Read an in-bounds UTF-16 code unit. An uncached unit can allocate. */
static inline MalValue mal_vm_string_index_value(MalVm *vm, MalString *string, usize index) {
    c16 unit = mal_string_code_unit_at(string, index);
    MalString *cached = mal_vm_cached_code_unit(vm, unit);
    return mal_value_from_string(cached != nullptr ? cached : mal_intrinsic_code_unit(vm, unit));
}

static inline MalValue mal_vm_indexed_fast_load_full(MalVm *vm, MalValue object_value, MalValue key_value, MalInlineCache *ic) {
    if (mal_ops_is_number(key_value)) {
        f64 index = mal_ops_number_as_f64(key_value);
        if (mal_value_is_heap_type(object_value, MAL_HEAP_ARRAY_OBJECT)) {
            MalValue out;
            if (mal_vm_array_try_get_index(
                    (const MalArrayObject *) mal_value_to_heap(object_value), index, &out)) {
                return out;
            }
        } else if (mal_value_is_typed_array_object(object_value)) {
            // Every Number property key becomes a CanonicalNumericIndexString.
            // Integer-indexed exotic [[Get]] therefore owns the miss as well as
            // the hit: invalid, detached, and out-of-bounds indices are undefined
            // and never continue into the prototype/property machinery.
            MalTypedArrayObject *array = mal_value_to_typed_array_object(object_value);
            u32 element = mal_vm_typed_array_numeric_index(index);
            if (!mal_typed_array_is_bigint(array->kind)) {
                return mal_vm_exact_numeric_typed_array_load(
                    array, element, array->kind, mal_typed_array_element_size(array->kind));
            }
            return mal_typed_array_object_get(vm, array, element);
        } else if (mal_value_is_string(object_value)) {
            // An integer index below the length is an own property of the String
            // exotic object, so no prototype property can shadow its code unit.
            MalString *string = mal_value_to_string(object_value);
            if (index >= 0.0 && index < (f64) mal_string_length(string) && index == (f64) (u32) index) {
                return mal_vm_string_index_value(vm, string, (usize) index);
            }
        }
    }
    // Inline the monomorphic object-shape hit so a repeat `o.k` read is a shape +
    // key compare and a slot load in the caller, not an out-of-line call. The
    // value-slot (watched-intrinsic) and miss cases defer to mal_vm_op_load_property_ic,
    // which also refills the cache.
    MalValue out;
    if (mal_vm_property_try_load(vm, object_value, key_value, ic, &out)) {
        return out;
    }
    // Everything past the monomorphic hit (polymorphic overflow, megamorphic stub
    // probe, and the miss/refill) lives in mal_vm_op_load_property_ic, out of line:
    // keeping this inline fast path tiny stops the poly/mega logic from bloating
    // every compiled property site (which regressed the monomorphic hot path).
    return mal_vm_op_load_property_ic(vm, object_value, key_value, ic);
}

static inline bool mal_vm_typed_array_try_get_element(
    MalValue receiver, u32 index, MalValue *out
) {
    if (!mal_value_is_typed_array_object(receiver)) return false;
    const MalTypedArrayObject *array = mal_value_to_typed_array_object(receiver);
    MalTypedArrayKind kind = array->kind;
    if (mal_typed_array_is_bigint(kind)) return false;
    const byte *data = mal_typed_array_element_base(array, index);
    *out = data == nullptr ? MAL_VALUE_UNDEFINED : mal_vm_numeric_typed_array_load_at(
        data, index, kind, array->buffer->shared_memory != nullptr);
    return true;
}

static inline bool mal_vm_typed_array_try_set_element(
    MalValue receiver, u32 index, MalValue value
) {
    if (!mal_value_is_typed_array_object(receiver) || !mal_ops_is_number(value)) return false;
    MalTypedArrayObject *array = mal_value_to_typed_array_object(receiver);
    MalTypedArrayKind kind = array->kind;
    if (mal_typed_array_is_bigint(kind) || (!array->fixed_element_bounds && array->buffer->immutable)) {
        return false;
    }
    byte *data = mal_typed_array_element_base(array, index);
    if (data != nullptr) {
        mal_vm_numeric_typed_array_store_at(
            data, index, kind, value, array->buffer->shared_memory != nullptr);
    }
    return true;
}

static inline bool mal_vm_typed_array_try_get_index(MalValue receiver, f64 index, MalValue *out) {
    return mal_vm_typed_array_try_get_element(receiver, mal_vm_typed_array_numeric_index(index), out);
}

static inline bool mal_vm_typed_array_try_set_index(MalValue receiver, f64 index, MalValue value) {
    return mal_vm_typed_array_try_set_element(receiver, mal_vm_typed_array_numeric_index(index), value);
}

/* The same registration traces the string key and owns this private cache site. */
MalValue mal_vm_load_registered_string_property(
    MalVm *vm, MalValue receiver, MalValue key, MalInlineCache *site
);

/** The complete keyed load, kept out of line so its callers stay small. */
__attribute__((noinline)) MalValue mal_vm_indexed_load_keyed(
    MalVm *vm, MalValue object_value, MalValue key_value, MalInlineCache *ic
);

/**
 * `string[index]` for an integral in-bounds index into a flat string or a slice of
 * one, when the unit's one-unit string is cached. A primitive string's index below
 * its length is an own property, so no prototype can shadow it. Ropes and uncached
 * units defer to the keyed load, which reads through a rope without flattening it.
 * Storage is read afresh: widening a Latin-1 string rewrites its payload in place.
 */
static inline __attribute__((always_inline)) bool mal_vm_string_try_get_index(
    MalVm *vm, const MalString *string, f64 index, MalValue *out
) {
    if (!(index >= 0 && index < (f64) string->length)) return false;
    usize position = (usize) index;
    if ((f64) position != index) return false;
    if (string->storage >= MAL_STRING_STORAGE_DEPENDENT) {
        if (string->storage != MAL_STRING_STORAGE_DEPENDENT) return false;
        position += string->slice_offset;
        string = string->parent;
    }
    c16 unit = mal_string_flat_code_unit_at(string, position);
    MalString *character = mal_vm_cached_code_unit(vm, unit);
    if (character == nullptr) return false;
    *out = mal_value_from_string(character);
    return true;
}

static inline bool mal_ic_key_is_stable_string(MalValue key) {
    // Inline caches and shared stubs hold untraced keys.
    if (!mal_value_is_string(key)) return false;
    const MalString *string = mal_value_to_string(key);
    return string->property_atom || string->header.storage == MAL_HEAP_STORAGE_IMMORTAL;
}

/** Latin-1 character reads from flat strings and numeric typed array reads drive
 * text and kernel loops; test them before the complete keyed load. */
static inline __attribute__((always_inline)) MalValue mal_vm_indexed_fast_load(
    MalVm *vm, MalValue object_value, MalValue key_value, MalInlineCache *ic
) {
    if (mal_ops_is_number(key_value) && mal_value_is_string(object_value)) {
        MalValue character;
        if (mal_vm_string_try_get_index(
                vm, mal_value_to_string(object_value), mal_ops_number_as_f64(key_value),
                &character)) {
            return character;
        }
    } else if (mal_ops_is_number(key_value)) {
        MalValue element;
        if (mal_vm_typed_array_try_get_index(
                object_value, mal_ops_number_as_f64(key_value), &element)) {
            return element;
        }
    } else if (mal_value_is_string(key_value)) {
        // Reconstructed short names can match the cached atom without another
        // property-key conversion. Bound content work when names vary at the site.
        const MalObject *object = mal_vm_as_object(object_value);
        if (object != nullptr && ic->mode == MAL_IC_MODE_SHAPE && object->shape == ic->shape) {
            bool same_key = key_value == ic->key;
            // A computed read visiting the next own data field can advance its single shape row.
            if (!same_key && ic->poly_count == 0 && ic->prim_kind == 0 && !ic->megamorphic) {
                const MalShape *shape = object->shape;
                u32 next = (u32) ic->slot + 1;
                if (next >= shape->inline_count) next = 0;
                if (mal_shape_slot_holds_data_key(shape, next, key_value) &&
                    mal_ic_key_is_stable_string(key_value)) {
                    ic->key = key_value;
                    ic->slot = (u8) next;
                    MAL_PERF_COUNT(ic_load_sequential_slot_hits);
                    return mal_object_field_load_shaped(object, next);
                }
            }
            if (!same_key && mal_value_is_string(ic->key) &&
                mal_string_length(mal_value_to_string(key_value)) <= MAL_STRING_INLINE_LATIN1_CODE_UNITS) {
                same_key = mal_string_equals(
                    mal_value_to_string(key_value), mal_value_to_string(ic->key));
            }
            if (same_key) {
                mal_perf_ic_load_mono_hit();
                return mal_object_field_load_shaped(object, ic->slot);
            }
        }
    }
    return mal_vm_indexed_load_keyed(vm, object_value, key_value, ic);
}

static inline void mal_vm_indexed_fast_store(MalVm *vm, MalValue object_value, MalValue key_value, MalValue value, bool strict, MalInlineCache *ic) {
    if (mal_ops_is_number(key_value)) {
        f64 index = mal_ops_number_as_f64(key_value);
        if (mal_value_is_heap_type(object_value, MAL_HEAP_ARRAY_OBJECT)) {
            if (mal_vm_array_try_store(
                    (MalArrayObject *) mal_value_to_heap(object_value), index, value)) {
                return;
            }
        } else if (mal_value_is_typed_array_object(object_value)) {
            if (mal_vm_typed_array_try_set_index(object_value, index, value)) return;
            MalTypedArrayObject *array = mal_value_to_typed_array_object(object_value);
            if (array->buffer->immutable) {
                if (strict) {
                    mal_vm_throw_error(
                        vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                        "Cannot assign to read only property");
                }
                return;
            }
            // IntegerIndexedElementSet coerces the value before validating the
            // current view extent. UINT32_MAX is the existing invalid-index
            // sentinel, so fractional/negative/infinite/NaN and out-of-bounds
            // numeric keys retain the generic path's observable coercion order.
            mal_typed_array_object_set(
                vm, array, mal_vm_typed_array_numeric_index(index), value);
            return;
        }
    }
    // Inline the monomorphic object-shape hit (mirrors the top of
    // mal_vm_op_store_property_ic): a repeat `o.k = v` overwrite of an existing default
    // (writable) data slot is a barriered slot store in the caller. Everything else
    // (miss, value-slot, accessor, fresh key) defers.
    if (mal_vm_property_try_store(object_value, key_value, value, ic)) {
        return;
    }
    // Polymorphic overflow + miss/refill live out of line in mal_vm_op_store_property_ic
    // (see the load fast path for why the inline path stays monomorphic-only).
    mal_vm_op_store_property_ic(vm, object_value, key_value, value, strict, ic);
}

/**
 * Guarded-access-region primitives (native backend, Phase 1). A run of `arr[i]`
 * accesses on the same array register within a basic block hoists one array guard
 * (`mal_vm_as_array`) instead of re-testing the heap type at every access, then each
 * access attempts a dense hit via `try_load`/`try_store`. A dense hit returns a value
 * already stored in the vector (load) or writes one (store) — it runs NO user code, so
 * the emitted region omits the per-access `completion.kind` throw check on the hit path
 * (only the miss fallback, which routes to the proto chain / a setter, keeps it).
 *
 * The hoisted guard is sound across the whole region even past a call/allocation: an
 * array object's heap type never changes, the collector is non-moving (so the raw
 * `MalArrayObject*` stays valid), and the array register keeps the object rooted. Each
 * access still re-reads `elements`/`dense_count`/`length` fresh, so an intervening store
 * or user callback that grows/reshapes the array is observed correctly.
 */
static inline MalArrayObject *mal_vm_as_array(MalValue v) {
    return mal_value_is_heap_type(v, MAL_HEAP_ARRAY_OBJECT) ? (MalArrayObject *) mal_value_to_heap(v)
                                                            : nullptr;
}

/** An absent dense element reads as undefined while the indexed-prototype protector holds. */
__attribute__((noinline)) bool mal_vm_array_try_get_absent_index(
    const MalArrayObject *arr, MalValue *out);

/** `index` must be an ECMAScript Array index, which excludes UINT32_MAX. */
static inline __attribute__((always_inline)) bool mal_vm_array_try_get_proven_index(
    const MalArrayObject *arr, u32 index, MalValue *out
) {
    if (__builtin_expect(mal_array_object_dense_get(arr, index, out), 1)) {
        return true;
    }
    return mal_vm_array_try_get_absent_index(arr, out);
}

static inline __attribute__((always_inline)) bool mal_vm_array_try_get_index(
    const MalArrayObject *arr, f64 index, MalValue *out
) {
    if (!(index >= 0 && index < (f64) UINT32_MAX)) {
        return false;
    }
    u32 integer = (u32) index;
    return (f64) integer == index && mal_vm_array_try_get_proven_index(arr, integer, out);
}

/** A non-negative boxed int32, which is always an Array index; any other key returns false. */
static inline __attribute__((always_inline)) bool mal_vm_int32_index(MalValue key, u32 *index) {
    u64 offset = key - MAL_VALUE_INT32;
    *index = (u32) offset;
    return offset <= INT32_MAX;
}

/**
 * A template's running length after `part` and the quasi that follows it. A Number
 * `part` counts as its Number::toString spelling, which is never materialized. An int32
 * prefix and a string or int32 part with an in-range result stay inline; anything else,
 * including the RangeError past the string limit, takes the out-of-line check.
 */
static inline __attribute__((always_inline)) MalValue mal_vm_string_concat_length(
    MalVm *vm, MalValue prefix_length, MalValue part, u32 following_quasi_length
) {
    u32 prefix;
    if (vm->completion.kind != MAL_COMPLETION_THROW && mal_vm_int32_index(prefix_length, &prefix) &&
        (mal_value_is_string(part) || mal_value_is_int32(part))) {
        u64 length = (u64) prefix + following_quasi_length + (mal_value_is_string(part)
            ? mal_string_length(mal_value_to_string(part))
            : mal_number_int32_decimal_length(mal_value_to_i32(part)));
        if (length <= MAL_STRING_MAX_CODE_UNITS) return mal_value_from_i32((i32) length);
    }
    return mal_vm_string_concat_length_slow(vm, prefix_length, part, following_quasi_length);
}

/** A boxed Number key reads its element without a detour through double when it is an int32. */
static inline __attribute__((always_inline)) bool mal_vm_array_try_get_value_index(
    const MalArrayObject *arr, MalValue key, MalValue *out
) {
    u32 index;
    if (__builtin_expect(mal_vm_int32_index(key, &index), 1)) {
        return mal_vm_array_try_get_proven_index(arr, index, out);
    }
    return mal_ops_is_number(key) &&
        mal_vm_array_try_get_index(arr, mal_ops_number_as_f64(key), out);
}

/*
 * Leaf variants for frameless fast entries, which may restart in their full body at
 * any point. A call anywhere in such an entry, even on a rare path that rejoins the
 * common one, makes it save callee-saved registers on every call and reload its guards
 * after the join. These decide inline what the shared helpers decide out of line, and
 * report anything else to the caller, which declines. They carry no branch hints:
 * Clang's hot/cold splitting outlines a hinted-cold path into a called function,
 * which brings the frame back.
 */

/** ToBoolean: 1 or 0, or -1 for a BigInt. */
static inline __attribute__((always_inline)) i32 mal_value_leaf_truthiness(MalValue value) {
    if (value == MAL_VALUE_TRUE || mal_value_is_object(value)) return 1;
    if (value == MAL_VALUE_FALSE || mal_value_is_nil(value)) return 0;
    if (mal_value_is_int32(value)) return mal_value_to_i32(value) != 0;
    if (mal_ops_is_number(value)) return mal_number_is_truthy(mal_ops_number_as_f64(value));
    if (mal_value_is_string(value)) return mal_string_length(mal_value_to_string(value)) != 0;
    return mal_value_is_bigint(value) ? -1 : 1;
}

/** `mal_object_field_load_shaped` with embedded and external storage read inline. */
static inline __attribute__((always_inline)) MalValue mal_object_leaf_field_load_shaped(
    const MalObject *object, u32 ordinal
) {
    if (object->storage_kind == MAL_OBJECT_COMPACT) {
        return ((const MalValue *) ((const u8 *) (object + 1) + sizeof(void *)))[ordinal];
    }
    const MalObjectStorage *storage;
    if (object->storage_kind == MAL_OBJECT_EMBEDDED) {
        storage = (const MalObjectStorage *) (object + 1);
    } else {
        memcpy(&storage, object + 1, sizeof(storage));
    }
    return ((const MalValue *) storage->fields)[ordinal];
}

/**
 * `mal_vm_array_try_get_proven_index` with the absent element's proof inline. On macOS
 * the isolate record is read only while it is the sole one, since the per-thread lookup
 * is a call.
 */
static inline __attribute__((always_inline)) bool mal_vm_array_leaf_get_proven_index(
    const MalArrayObject *arr, u32 index, MalValue *out
) {
    if (mal_array_object_dense_get(arr, index, out)) return true;
#if defined(__APPLE__) && !defined(__wasi__)
    const MalIsolateLocals *isolate =
        atomic_load_explicit(&mal_sole_isolate, memory_order_relaxed);
    if (isolate == nullptr) return false;
#else
    const MalIsolateLocals *isolate = mal_isolate_locals();
#endif
    if (arr->dense_deopted || !isolate->array_elements_protector ||
        isolate->array_prototype_object == nullptr ||
        arr->object.storage_kind == MAL_OBJECT_EXTERNAL) {
        return false;
    }
    MalObject *prototype;
    memcpy(&prototype, &arr->object + 1, sizeof(prototype));
    if (prototype != isolate->array_prototype_object) return false;
    *out = MAL_VALUE_UNDEFINED;
    return true;
}

static inline __attribute__((always_inline)) bool mal_vm_array_leaf_get_index(
    const MalArrayObject *arr, f64 index, MalValue *out
) {
    if (!(index >= 0 && index < (f64) UINT32_MAX)) return false;
    u32 integer = (u32) index;
    return (f64) integer == index && mal_vm_array_leaf_get_proven_index(arr, integer, out);
}

/**
 * `mal_vm_property_try_load_static` with its own-slot rows read inline. The remaining
 * rows are out-of-line calls that preserve the caller's registers, so a leaf entry
 * pays for a frame only on those rows.
 */
static inline __attribute__((always_inline)) bool mal_vm_property_leaf_try_load_static(
    MalVm *vm, MalValue receiver, MalInlineCache *ic, MalValue *out
) {
    const MalObject *object = mal_vm_as_object(receiver);
    if (object != nullptr && ic->mode == MAL_IC_MODE_SHAPE) {
        if (object->shape == ic->shape) {
            mal_perf_ic_load_mono_hit();
            *out = mal_object_leaf_field_load_shaped(object, ic->slot);
            return true;
        }
        if (ic->prim_kind == 0 &&
            mal_shape_slot_holds_data_key(object->shape, ic->slot, ic->key)) {
            MAL_PERF_COUNT(ic_load_slot_key_hits);
            *out = mal_object_leaf_field_load_shaped(object, ic->slot);
            return true;
        }
    }
    if (ic->mode == MAL_IC_MODE_INHERITED_VALUE &&
        mal_vm_inherited_value_try_load(vm, receiver, ic, out)) {
        return true;
    }
    MalStaticPropertyProbeResult result =
        mal_vm_property_try_load_static_remaining(vm, receiver, object, ic);
    if (!result.hit) return false;
    *out = result.value;
    return true;
}

/** A boxed Number key tests the int32 tag before any conversion through double. */
static inline __attribute__((always_inline)) bool mal_vm_array_leaf_get_value_index(
    const MalArrayObject *arr, MalValue key, MalValue *out
) {
    u32 index;
    if (mal_vm_int32_index(key, &index)) return mal_vm_array_leaf_get_proven_index(arr, index, out);
    return mal_ops_is_number(key) &&
        mal_vm_array_leaf_get_index(arr, mal_ops_number_as_f64(key), out);
}

static inline bool mal_vm_private_array_try_get_proven_index(
    const MalArrayObject *arr, u32 index, MalValue *out
) {
    if (mal_array_object_dense_get(arr, index, out)) {
        return true;
    }
    if (arr->dense_deopted) {
        return false;
    }
    *out = mal_value_new_undefined();
    return true;
}

static inline bool mal_vm_private_array_try_get_index(
    const MalArrayObject *arr, f64 index, MalValue *out
) {
    if (!(index >= 0 && index < (f64) UINT32_MAX)) {
        return false;
    }
    u32 integer = (u32) index;
    return (f64) integer == index &&
           mal_vm_private_array_try_get_proven_index(arr, integer, out);
}

/** Return 0/1 when dense storage and the indexed-prototype protector prove the
 * membership result; return -1 when the caller must preserve generic `in` semantics. */
static inline i32 mal_vm_array_try_has(const MalArrayObject *arr, f64 index) {
    if (arr == nullptr || !(index >= 0 && index < (f64) UINT32_MAX)) {
        return -1;
    }
    u32 i = (u32) index;
    if ((f64) i != index) {
        return -1;
    }
    if (mal_array_object_dense_has(arr, i)) {
        return 1;
    }
    if (!arr->dense_deopted && mal_array_elements_protector &&
        mal_array_prototype_object != nullptr &&
        mal_object_prototype(&arr->object) == mal_array_prototype_object) {
        return 0;
    }
    return -1;
}

/** Return presence and the dense value under the same indexed-prototype proof. */
static inline i32 mal_vm_array_try_get_present_proven_index(
    const MalArrayObject *arr, u32 index, MalValue *out
) {
    if (arr == nullptr) return -1;
    if (mal_array_object_dense_get(arr, index, out)) return 1;
    if (!arr->dense_deopted && mal_array_elements_protector &&
        mal_array_prototype_object != nullptr &&
        mal_object_prototype(&arr->object) == mal_array_prototype_object) {
        return 0;
    }
    return -1;
}

static inline i32 mal_vm_array_try_get_present_index(
    const MalArrayObject *arr, f64 index, MalValue *out
) {
    if (!(index >= 0 && index < (f64) UINT32_MAX)) return -1;
    u32 integer = (u32) index;
    return (f64) integer == index ? mal_vm_array_try_get_present_proven_index(arr, integer, out) : -1;
}

bool mal_vm_array_prototype_allows_index(
    const MalObject *prototype, u32 index, const MalObject *clean_prototype
);

/** A writable own element shadows every inherited descriptor. A fresh own index
 * requires permission from the receiver and its prototype chain. The caller has
 * proved an Array index below UINT32_MAX. A miss leaves [[Set]] to the caller. */
static inline __attribute__((always_inline)) bool mal_vm_array_try_store_proven_index(
    MalArrayObject *arr, u32 index, MalValue value
) {
    if (mal_array_object_dense_has(arr, index)) {
        return arr->dense_elements_writable &&
            mal_array_object_dense_store(arr, index, value) == MAL_ARRAY_DENSE_APPLIED;
    }
    if (arr->dense_deopted || !arr->object.extensible || arr->object.is_prototype ||
        (index >= arr->length && !arr->length_writable)) return false;
    const MalIsolateLocals *isolate = mal_isolate_locals();
    const MalObject *clean_prototype =
        isolate->array_elements_protector ? isolate->array_prototype_object : nullptr;
    const MalObject *prototype = mal_object_prototype(&arr->object);
    if (prototype != clean_prototype && prototype != nullptr &&
        !mal_vm_array_prototype_allows_index(prototype, index, clean_prototype)) return false;
    if (mal_array_object_dense_store(arr, index, value) != MAL_ARRAY_DENSE_APPLIED) return false;
    if (index >= arr->length) arr->length = index + 1;
    return true;
}

/** mal_vm_array_try_store_proven_index out of line. */
bool mal_vm_array_try_store_index_slow(MalArrayObject *arr, u32 index, MalValue value);

/**
 * mal_vm_array_try_store_proven_index with only the overwrite of a present element
 * inline. That overwrite is most stores into an existing array. Holes and fresh indices
 * need the receiver and prototype checks, which would make every store site large enough
 * for -O2 to keep the whole helper out of line.
 */
static inline __attribute__((always_inline)) bool mal_vm_array_try_store_index(
    MalArrayObject *arr, u32 index, MalValue value
) {
    if (mal_array_object_dense_has(arr, index)) {
        return arr->dense_elements_writable &&
            mal_array_object_dense_store(arr, index, value) == MAL_ARRAY_DENSE_APPLIED;
    }
    return mal_vm_array_try_store_index_slow(arr, index, value);
}

static inline __attribute__((always_inline)) bool mal_vm_array_try_store(
    MalArrayObject *arr, f64 index, MalValue value
) {
    if (index >= 0 && index < (f64) UINT32_MAX) {
        u32 k = (u32) index;
        return (f64) k == index && mal_vm_array_try_store_index(arr, k, value);
    }
    return false;
}

/**
 * mal_vm_array_try_store_value_index for a key that is not an int32. It stays out of
 * line so each store site inlines a single copy of the overwrite.
 */
bool mal_vm_array_try_store_number_key(MalArrayObject *arr, MalValue key, MalValue value);

static inline __attribute__((always_inline)) bool mal_vm_array_try_store_value_index(
    MalArrayObject *arr, MalValue key, MalValue value
) {
    u32 index;
    if (__builtin_expect(mal_vm_int32_index(key, &index), 1)) {
        return mal_vm_array_try_store_index(arr, index, value);
    }
    return mal_vm_array_try_store_number_key(arr, key, value);
}

/**
 * `receiver.push(...values)` where `callee` was loaded from the receiver: the builtin
 * appends in place when the dense vector has room for every value. With no indexed
 * property on Array.prototype or Object.prototype the appends' Sets find no setter.
 */
static inline __attribute__((always_inline)) bool mal_vm_array_push_try(
    MalVm *vm, MalValue callee, MalValue receiver, const MalValue *values, u32 count,
    MalValue *out
) {
#if MAL_PERF_STATS
    // The out-of-line push records element kinds for the perf report.
    if (mal_perf_stats_enabled) return false;
#endif
    MalArrayObject *arr = mal_vm_as_array(receiver);
    if (arr == nullptr || callee != vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE_PUSH] ||
        !mal_array_elements_protector || arr->dense_deopted || !arr->object.extensible ||
        !arr->length_writable || arr->elements == nullptr || arr->dense_count != arr->length ||
        count > arr->capacity - arr->length ||
        mal_object_prototype(&arr->object) != mal_array_prototype_object) {
        return false;
    }
    u32 start = arr->length;
    for (u32 i = 0; i < count; i++) {
        arr->elements[start + i] = values[i];
        mal_array_object_card(arr, start + i, values[i]);
    }
    arr->dense_count = start + count;
    arr->length = start + count;
    MAL_PERF_COUNT(array_push_direct_hits);
    *out = mal_ops_number_value((f64) arr->length);
    return true;
}

/**
 * Append to a contained Array (dense, extensible, with a writable length)
 * that has spare capacity; growth and the length boundary stay with the builtin.
 */
static inline __attribute__((always_inline)) bool mal_vm_array_contained_push_reserved(
    MalValue receiver, const MalValue *values, u32 count
) {
#if MAL_PERF_STATS
    // The out-of-line push records element kinds for the perf report.
    if (mal_perf_stats_enabled) return false;
#endif
    MalArrayObject *arr = mal_value_to_array_object(receiver);
    u32 index = arr->length;
    MalValue *restrict elements = arr->elements;
    if (elements == nullptr || (u64) index + count > arr->capacity) return false;
    for (u32 i = 0; i < count; i++) {
        MalValue value = values[i];
        elements[index + i] = value;
        mal_array_object_card(arr, index + i, value);
    }
    arr->dense_count = index + count;
    arr->length = index + count;
    MAL_PERF_COUNT(array_contained_pushes);
    return true;
}

/** Map defines present elements in increasing order on a private result with its final length. */
static inline __attribute__((always_inline)) bool mal_vm_array_private_define_index(
    MalValue receiver, u32 index, MalValue value
) {
    MalArrayObject *array = mal_value_to_array_object(receiver);
    if (array->dense_deopted) return false;
#if !MAL_PERF_STATS
    if (index < array->capacity) {
        assert(index < array->length);
        mal_array_object_define_reserved_tail(array, index, value);
        return true;
    }
#endif
    return mal_array_object_dense_store_general(array, index, value) == MAL_ARRAY_DENSE_APPLIED;
}

/** Growth may decline without changing the result, preserving the ordinary define fallback. */
static inline __attribute__((always_inline)) bool mal_vm_array_private_append(
    MalValue receiver, MalValue value
) {
    return mal_vm_array_contained_push_reserved(receiver, &value, 1) ||
        mal_array_object_fresh_dense_append(mal_value_to_array_object(receiver), value);
}

/**
 * CreateDataProperty of a default element through the dense vector, mirroring
 * mal_array_object_store's fast arm; false defers to the generic define.
 */
static inline bool mal_vm_array_try_define_index(MalArrayObject *arr, f64 index, MalValue value) {
    if (!(index >= 0 && index < (f64) UINT32_MAX)) return false;
    u32 k = (u32) index;
    if ((f64) k != index) return false;
    if (arr->dense_deopted || !arr->object.extensible || arr->object.is_prototype ||
        (k >= arr->length && !arr->length_writable) ||
        mal_array_object_dense_element_flags(arr) !=
            (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE) ||
        mal_array_object_dense_store(arr, k, value) != MAL_ARRAY_DENSE_APPLIED) {
        return false;
    }
    if (k >= arr->length) arr->length = k + 1;
    return true;
}

/** %Array% as constructor and new.target uses the running realm's Array prototype. */
static inline __attribute__((always_inline)) bool mal_vm_array_construct_count_try(
    MalVm *vm, MalValue new_target, u32 count, MalValue *out
) {
    if (new_target != vm->intrinsics[MAL_INTRINSIC_ARRAY_CONSTRUCTOR]) return false;
    *out = mal_value_from_array_object(mal_array_object_new_with_length(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), count));
    return true;
}

static inline __attribute__((always_inline)) bool mal_vm_array_construct_length_try(
    MalVm *vm, MalValue new_target, MalValue length, MalValue *out
) {
    u32 count;
    return mal_vm_int32_index(length, &count) && mal_vm_array_construct_count_try(vm, new_target, count, out);
}

static inline __attribute__((always_inline)) bool mal_vm_array_construct_number_length_try(
    MalVm *vm, MalValue new_target, f64 length, MalValue *out
) {
    if (!(length >= 0 && length <= UINT32_MAX)) return false;
    u32 count = (u32) length;
    return (f64) count == length && mal_vm_array_construct_count_try(vm, new_target, count, out);
}

/** Reserve the final capacity of a compiler-proven pristine indexed-fill Array. */
bool mal_vm_try_fresh_dense_indexed_fill_reserve(MalVm *vm, MalValue array_value, u32 needed);

/**
 * Numeric-index variants of the fast load/store, for an `obj[i]` site whose index
 * the native backend holds as a raw f64 (number-rep). They take the index UNBOXED
 * so a dense-array access does not box it into a MalValue only for the boxed fast
 * path to unbox it again — the boxing round-trip that dominates a tight
 * element-access loop. The dense test accepts any array index (integral, 0..2^32-1);
 * anything else (a non-array object, a fractional/out-of-range index, a dense miss)
 * boxes the index once and defers to the boxed fast path, which is observably
 * identical (`mal_ops_number_value` canonicalizes exactly as the interpreter's key
 * boxing, so `obj[0]`-on-a-plain-object still services the monomorphic object IC).
 */
static inline MalValue mal_vm_indexed_fast_load_index(MalVm *vm, MalValue object_value, f64 index,
                                                      MalInlineCache *ic) {
    MalArrayObject *array = mal_vm_as_array(object_value);
    MalValue out;
    if (array != nullptr && mal_vm_array_try_get_index(array, index, &out)) {
        return out;
    }
    if (mal_vm_typed_array_try_get_index(object_value, index, &out)) return out;
    return mal_vm_indexed_fast_load(vm, object_value, mal_ops_number_value(index), ic);
}

static inline void mal_vm_indexed_fast_store_index(MalVm *vm, MalValue object_value, f64 index, MalValue value,
                                                   bool strict, MalInlineCache *ic) {
    MalArrayObject *array = mal_vm_as_array(object_value);
    if (array != nullptr && mal_vm_array_try_store(array, index, value)) {
        return;
    }
    if (mal_vm_typed_array_try_set_index(object_value, index, value)) return;
    mal_vm_indexed_fast_store(vm, object_value, mal_ops_number_value(index), value, strict, ic);
}

/**
 * Non-calling dense Array-values step shared by native code and interpreter dispatch.
 * The actual iterator record proves the observed @@iterator and captured next method
 * are still the builtins. Length and dense storage are read fresh on every step; a
 * hole or non-array target misses so the generic path performs the prototype-aware Get.
 */
static inline bool mal_vm_iterator_try_dense_array_step(
    const MalIteratorRecord *record, MalValue *value_out, bool *done_out
) {
    if (mal_value_is_iterator_object(record->iterator) &&
        mal_value_is_native_function_object(record->next_method) &&
        mal_native_function_object_callback(mal_value_to_native_function_object(record->next_method)) ==
            mal_array_iterator_next_callback) {
        MalIteratorObject *iterator = mal_value_to_iterator_object(record->iterator);
        if (iterator->kind == MAL_ITERATOR_ARRAY_VALUES &&
            mal_value_is_heap_type(iterator->target, MAL_HEAP_ARRAY_OBJECT)) {
            if (iterator->done) {
                *value_out = mal_value_new_undefined();
                *done_out = true;
                return true;
            }
            MalArrayObject *array = (MalArrayObject *) mal_value_to_heap(iterator->target);
            u64 index = iterator->index;
            if (index >= array->length) {
                iterator->done = true;
                *value_out = mal_value_new_undefined();
                *done_out = true;
                return true;
            }
            MalValue element;
            if (mal_array_object_dense_get(array, (u32) index, &element)) {
                iterator->index = index + 1;
                *value_out = element;
                *done_out = false;
                mal_perf_collection_iteration_step(array);
                return true;
            }
            // Hole / beyond the dense region (still < length): fall back for the Get.
        }
    }
    return false;
}

/** Resolve the immutable portion of the dense Array-values iterator fast path.
 * The iterator record has already observed @@iterator and captured `next`, so a
 * successful result remains valid for that record's lifetime. The iterator and
 * next MalValues must remain rooted while the raw cursor is used. */
static inline MalIteratorObject *mal_vm_iterator_dense_array_cursor(
    const MalIteratorRecord *record
) {
    if (mal_value_is_iterator_object(record->iterator) &&
        mal_value_is_native_function_object(record->next_method) &&
        mal_native_function_object_callback(mal_value_to_native_function_object(record->next_method)) ==
            mal_array_iterator_next_callback) {
        MalIteratorObject *iterator = mal_value_to_iterator_object(record->iterator);
        if (iterator->kind == MAL_ITERATOR_ARRAY_VALUES &&
            mal_value_is_heap_type(iterator->target, MAL_HEAP_ARRAY_OBJECT)) {
            return iterator;
        }
    }
    return nullptr;
}

/**
 * Non-calling step after `mal_vm_iterator_dense_array_cursor` validated the
 * iterator record. Length and dense storage are still read fresh on every step;
 * a hole misses so the generic path performs the prototype-aware Get.
 */
static inline bool mal_vm_iterator_try_dense_array_cursor_step(
    MalIteratorObject *iterator, MalValue *value_out, bool *done_out
) {
    if (iterator->done) {
        *value_out = mal_value_new_undefined();
        *done_out = true;
        return true;
    }
    MalArrayObject *array = (MalArrayObject *) mal_value_to_heap(iterator->target);
    u64 index = iterator->index;
    if (index >= array->length) {
        iterator->done = true;
        *value_out = mal_value_new_undefined();
        *done_out = true;
        return true;
    }
    MalValue element;
    if (mal_array_object_dense_get(array, (u32) index, &element)) {
        iterator->index = index + 1;
        *value_out = element;
        *done_out = false;
        mal_perf_collection_iteration_step(array);
        return true;
    }
    // Hole / beyond the dense region (still < length): fall back for the Get.
    return false;
}

/** Done states and entry into the next flat rope leaf; like the inline path, never allocates. */
bool mal_vm_iterator_try_string_cursor_step_full(
    MalVm *vm, MalIteratorObject *iterator, MalValue *value_out, bool *done_out
);

// Caller validates the captured String protocol; misses cannot advance the frontier.
// Cached Latin-1 characters within the current leaf stay inline in generated loops.
static inline bool mal_vm_iterator_try_string_cursor_step(
    MalVm *vm, MalIteratorObject *iterator, MalValue *value_out, bool *done_out
) {
    if (!iterator->done) {
        const MalString *string = mal_value_to_string(iterator->target);
        const MalStringCursor *cursor = iterator->string_cursor;
        u64 index = iterator->index;
        const MalString *leaf = nullptr;
        usize offset = 0;
        if (cursor == nullptr) {
            if (index < string->length && string->storage < MAL_STRING_STORAGE_DEPENDENT) {
                leaf = string;
                offset = (usize) index;
            }
        } else if (cursor->iterator != nullptr &&
                   cursor->local < cursor->iterator->current.length) {
            leaf = cursor->iterator->current.string;
            offset = cursor->iterator->current.offset + cursor->local;
        }
        if (leaf != nullptr) {
            c16 unit = mal_string_flat_code_unit_at(leaf, offset);
            MalString *character = mal_utf16_is_lead_surrogate(unit) ? nullptr : mal_vm_cached_code_unit(vm, unit);
            if (character != nullptr) {
                iterator->index = index + 1;
                if (cursor != nullptr) {
                    iterator->string_cursor->local++;
                    iterator->string_cursor->position++;
                }
                *value_out = mal_value_from_string(character);
                *done_out = false;
                return true;
            }
        }
    }
    return mal_vm_iterator_try_string_cursor_step_full(vm, iterator, value_out, done_out);
}

static inline bool mal_vm_iterator_try_string_step(
    MalVm *vm, const MalIteratorRecord *record, MalValue *value_out, bool *done_out
) {
    // Generators and other non-builtin iterators skip the out-of-line cursor probe each step.
    if (!mal_value_is_iterator_object(record->iterator)) return false;
    MalIteratorObject *iterator = mal_vm_iterator_protocol_cursor(
        record, MAL_ITERATOR_CURSOR_STRING_VALUES);
    return iterator != nullptr &&
        mal_vm_iterator_try_string_cursor_step(vm, iterator, value_out, done_out);
}

/**
 * A Set value, Map key or value, or dense Array element step that allocates nothing
 * and is not the last; false leaves every other step to the protocol cursor, which
 * rereads the same position.
 */
static inline bool mal_vm_iterator_try_step_in_place(
    MalIteratorObject *iterator, MalValue *value_out, bool *done_out
) {
    if (iterator->done) return false;
    switch (iterator->kind) {
        case MAL_ITERATOR_SET_VALUES: {
            MalSetObject *set = mal_value_to_set_object(iterator->target);
            MalSetIter iter;
            mal_set_iter_init(&iter, set->entries);
            iter.index = (usize) iterator->index;
            if (!mal_set_iter_next(&iter, value_out)) return false;
            *value_out = mal_collection_member_value(*value_out);
            iterator->index = (u64) iter.index;
            mal_iterator_object_pin_collection(iterator);
            mal_perf_collection_iteration_step(set);
            *done_out = false;
            return true;
        }
        case MAL_ITERATOR_MAP_KEYS:
        case MAL_ITERATOR_MAP_VALUES: {
            MalMapObject *map = mal_value_to_map_object(iterator->target);
            MalMapIter iter;
            mal_map_iter_init(&iter, map->entries);
            iter.index = (usize) iterator->index;
            MalValue key;
            MalValue mapped;
            if (!mal_map_iter_next(&iter, &key, &mapped)) return false;
            iterator->index = (u64) iter.index;
            mal_iterator_object_pin_collection(iterator);
            mal_perf_collection_iteration_step(map);
            *value_out = iterator->kind == MAL_ITERATOR_MAP_KEYS
                ? mal_collection_member_value(key) : mapped;
            *done_out = false;
            return true;
        }
        case MAL_ITERATOR_ARRAY_VALUES: {
            if (!mal_value_is_array_object(iterator->target)) return false;
            MalArrayObject *array = mal_value_to_array_object(iterator->target);
            u64 index = iterator->index;
            if (index >= array->length ||
                !mal_array_object_dense_get(array, (u32) index, value_out)) {
                return false;
            }
            iterator->index++;
            mal_perf_collection_iteration_step(array);
            *done_out = false;
            return true;
        }
        default:
            return false;
    }
}

/** Step a compiler-retained cursor, falling back only for sparse/prototype Get. */
static inline bool mal_vm_iterator_step_dense_array_cursor(
    MalVm *vm, MalIteratorObject *cursor, const MalIteratorRecord *record,
    MalValue *value_out, bool *done_out
) {
    if (mal_vm_iterator_try_dense_array_cursor_step(cursor, value_out, done_out)) {
        return true;
    }
    return mal_vm_iterator_step(vm, record, value_out, done_out);
}

/** Step a retained Map or Set cursor using its captured next and live storage. */
static inline bool mal_vm_iterator_step_collection_cursor(
    MalVm *vm, MalIteratorObject *cursor, const MalIteratorRecord *record,
    MalValue *value_out, bool *done_out
) {
    if (mal_vm_iterator_try_step_in_place(cursor, value_out, done_out)) return true;
    return mal_vm_iterator_step_protocol_cursor(vm, cursor, record, value_out, done_out);
}

// Admission has checked the String iterator protector and excluded ropes. The
// cursor retains the original next method even if its prototype changes later.
static inline void mal_vm_deferred_string_code_point_step(
    MalValue source, MalDeferredValuesCursor *cursor, u32 *point, bool *done
) {
    const MalString *string = mal_value_to_string(source);
    usize index = (usize) cursor->index;
    usize length = string->length;
    if (cursor->done || index >= length) {
        cursor->done = true;
        *done = true;
        return;
    }
    usize offset = index;
    if (string->storage == MAL_STRING_STORAGE_DEPENDENT) {
        offset += string->slice_offset;
        string = string->parent;
    }
    c16 first = mal_string_flat_code_unit_at(string, offset);
    *point = first;
    usize width = 1;
    if (mal_utf16_is_lead_surrogate(first) && index + 1 < length) {
        c16 second = mal_string_flat_code_unit_at(string, offset + 1);
        if (mal_utf16_is_trail_surrogate(second)) {
            *point = mal_utf16_compose_pair(first, second);
            width = 2;
        }
    }
    cursor->index = index + width;
    *done = false;
    MAL_PERF_COUNT(string_code_point_steps);
}

/**
 * The common case of mal_vm_deferred_iterable_values_begin, which makes no call: an
 * Array that inherits from %Array.prototype% and has no own named property cannot hold
 * an own @@iterator, so the array iteration protector alone admits it. Declining
 * leaves `cursor` unset.
 */
static inline __attribute__((always_inline)) bool mal_vm_deferred_array_values_try_begin(
    MalVm *vm, MalValue source, MalDeferredValuesCursor *cursor
) {
    if (!mal_value_is_array_object(source)) return false;
    MalArrayObject *array = mal_value_to_array_object(source);
    const MalObject *object = &array->object;
    if (!mal_vm_array_iteration_intact(vm) || object->shape->inline_count != 0 ||
        mal_object_overflow(object) != nullptr ||
        mal_object_prototype(object) !=
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]))
        return false;
    *cursor = (MalDeferredValuesCursor) {.index = 0, .active = true};
    MAL_PERF_COUNT(iterator_deferred_array_begins);
    mal_perf_collection_iteration_start(array);
    return true;
}

/**
 * mal_vm_deferred_iterable_values_begin_slow, with the common Array case inline, so a
 * loop over a short array pays no call to start.
 */
static inline __attribute__((always_inline)) bool mal_vm_deferred_iterable_values_begin(
    MalVm *vm, MalValue source, MalDeferredValuesCursor *cursor
) {
    return mal_vm_deferred_array_values_try_begin(vm, source, cursor) ||
        mal_vm_deferred_iterable_values_begin_slow(vm, source, cursor);
}

/** A Map entry and the last step of a Set allocate or compact, so they take the full step. */
static inline __attribute__((noinline)) bool mal_vm_deferred_non_array_values_try_step(
    MalVm *vm, MalValue source, MalDeferredValuesCursor *cursor,
    MalValue *value_out, bool *done_out
) {
    u64 index = cursor->index;
    if (cursor->collection) {
        if (cursor->done || !mal_value_is_set_object(source)) return false;
        MalSetObject *set = mal_value_to_set_object(source);
        MalSetIter iter;
        mal_set_iter_init(&iter, set->entries);
        iter.index = (usize) index;
        if (!mal_set_iter_next(&iter, value_out)) return false;
        *value_out = mal_collection_member_value(*value_out);
        cursor->index = (u64) iter.index;
        // The body may delete members or clear the Set; renumbering must wait for done.
        if (!cursor->pinned) {
            mal_set_storage_pin(set->entries);
            cursor->pinned = true;
        }
        mal_perf_collection_iteration_step(set);
        *done_out = false;
        return true;
    }
    const MalString *string = mal_value_to_string(source);
    if (cursor->done || index >= string->length) {
        cursor->done = true;
        *value_out = mal_value_new_undefined();
        *done_out = true;
        return true;
    }
    usize offset = (usize) index;
    if (string->storage == MAL_STRING_STORAGE_DEPENDENT) {
        offset += string->slice_offset;
        string = string->parent;
    }
    c16 unit = mal_string_flat_code_unit_at(string, offset);
    MalString *character = mal_utf16_is_lead_surrogate(unit) ? nullptr : mal_vm_cached_code_unit(vm, unit);
    if (character == nullptr) return false;
    cursor->index = index + 1;
    *value_out = mal_value_from_string(character);
    *done_out = false;
    return true;
}

/**
 * Admission captured the intrinsic next method. The loop body can still change
 * Array length, storage and inherited indexed properties between steps.
 */
static inline __attribute__((always_inline)) bool mal_vm_deferred_values_try_step(
    MalVm *vm, MalValue source, MalDeferredValuesCursor *cursor,
    MalValue *value_out, bool *done_out
) {
    if (__builtin_expect(cursor->collection || cursor->string, 0)) {
        return mal_vm_deferred_non_array_values_try_step(vm, source, cursor, value_out, done_out);
    }
    MalArrayObject *array = (MalArrayObject *) mal_value_to_heap(source);
    u64 index = cursor->index;
    if (cursor->done || index >= array->length) {
        cursor->done = true;
        *value_out = mal_value_new_undefined();
        *done_out = true;
        return true;
    }
    if (!mal_vm_array_try_get_proven_index(array, (u32) index, value_out)) return false;
    cursor->index = index + 1;
    *done_out = false;
    mal_perf_collection_iteration_step(array);
    return true;
}

static inline bool mal_vm_deferred_values_step(
    MalVm *vm, MalValue source, MalDeferredValuesCursor *cursor,
    MalValue *value_out, bool *done_out
) {
    if (mal_vm_deferred_values_try_step(vm, source, cursor, value_out, done_out)) {
        return true;
    }
    if (cursor->collection) {
        return mal_vm_deferred_collection_values_step(vm, source, cursor, value_out, done_out);
    }
    if (cursor->string) {
        return mal_vm_deferred_string_values_step(vm, source, cursor, value_out, done_out);
    }
    u64 index = cursor->index++;
    *done_out = false;
    return mal_vm_deferred_array_values_get(vm, source, index, value_out);
}

/** IteratorComplete, then IteratorValue only for an unfinished result. */
bool mal_vm_iterator_read_result_general(
    MalVm *vm, MalValue result, MalValue *value_out, bool *done_out
);

/*
 * A result on the shared `{ value, done }` shape with a boolean `done` is read in place,
 * which runs no code and cannot collect. Inlined into a step, that read needs no frame.
 */
static inline __attribute__((always_inline)) bool mal_vm_iterator_read_result(
    MalVm *vm, MalValue result, MalValue *value_out, bool *done_out
) {
    if (mal_value_is_heap_type(result, MAL_HEAP_OBJECT)) {
        const MalObject *object = mal_value_to_object(result);
        if (object->shape == vm->iterator_result_shape &&
            object->storage_kind == MAL_OBJECT_COMPACT) {
            const MalValue *fields = mal_object_fields_nonempty(object);
            if (fields[1] == MAL_VALUE_FALSE) {
                MAL_PERF_COUNT(iterator_result_inline_reads);
                *value_out = fields[0];
                return true;
            }
            if (fields[1] == MAL_VALUE_TRUE) {
                MAL_PERF_COUNT(iterator_result_inline_reads);
                *done_out = true;
                return true;
            }
        }
    }
    return mal_vm_iterator_read_result_general(vm, result, value_out, done_out);
}

/**
 * IteratorStep through the `next` that mal_vm_prepare_builtin_callback resolved when
 * the loop began. The caller checks that its record still holds that callee. GetIterator
 * only returns objects, so neither a strict nor a sloppy `next` coerces the receiver.
 */
static inline __attribute__((always_inline)) bool mal_vm_iterator_step_exact(
    MalVm *vm, const MalExactScriptCall *next, MalValue iterator,
    MalValue *value_out, bool *done_out
) {
    *value_out = MAL_VALUE_UNDEFINED;
    *done_out = false;
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, next->callee));
#endif
    MalValue result = next->compiled_callback(
        vm, iterator, nullptr, 0, MAL_VALUE_UNDEFINED, next->env, next->callee, nullptr);
#if MAL_REALMS
    mal_vm_realm_switch_to(vm, saved_realm);
#endif
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    return mal_vm_iterator_read_result(vm, result, value_out, done_out);
}

/** Inline iterator step for native code, with the complete protocol as fallback. */
static inline bool mal_vm_iterator_step_fast(MalVm *vm, const MalIteratorRecord *record, MalValue *value_out, bool *done_out) {
    if (mal_vm_iterator_try_dense_array_step(record, value_out, done_out)) {
        return true;
    }
    return mal_vm_iterator_step(vm, record, value_out, done_out);
}

void mal_op_to_property_key(MalCallable *callable, const MalInstruction *instruction);

/**
 * Object-coercibility-check the base (nil throws first, per spec) then run
 * ToPropertyKey once, returning a re-keyable value (index/string/symbol) so a
 * read-modify-write member access converts a computed key a single time.
 * Signals a throw via vm->completion. See mal_vm_op_to_property_key in vm_ops.c.
 */
MalValue mal_vm_op_to_property_key(MalVm *vm, MalValue object_value, MalValue key_value);

/**
 * Value-returning object/array/closure construction, shared by the create ops
 * and the compiled backend. create_function captures `creation_env` (the
 * creating frame's environment) so the closure resolves captured bindings.
 */
MalValue mal_vm_op_create_object(MalVm *vm);
MalValue mal_vm_op_create_object_for_spread(MalVm *vm, MalValue source, u8 trailing_capacity);
/** Settled slack state for a new.target that is not an ordinary closure. */
extern MalConstructSlack mal_construct_slack_settled;

/** The slack state new.target owns. Never null, so the construct paths need no checks. */
static inline MalConstructSlack *mal_vm_construct_slack(MalValue new_target) {
    return mal_value_is_function_object(new_target)
        ? &mal_value_to_function_object(new_target)->construct_slack
        : &mal_construct_slack_settled;
}

static inline u8 mal_vm_construct_receiver_reserve(const MalConstructSlack *slack, u8 reserve) {
    return slack->slots > reserve ? slack->slots : reserve;
}

void mal_vm_construct_learn_receiver_slow(
    MalConstructSlack *slack, MalValue receiver, MalValue result);

/**
 * Learn from a completed construction. `receiver` is the base receiver [[Construct]]
 * allocated, or empty when a derived constructor's instance came from super().
 */
static inline void mal_vm_construct_learn_receiver(
    MalConstructSlack *slack, MalValue receiver, MalValue result
) {
    if (__builtin_expect(slack->window != 0, 0)) {
        mal_vm_construct_learn_receiver_slow(slack, receiver, result);
    }
}

MalValue mal_vm_create_base_construct_receiver_slow(
    MalVm *vm, MalValue new_target, u8 capacity);

/**
 * The receiver of a base-class construct with `capacity` slots for the fields its
 * constructor stores. Inlined like a shaped literal, so a site's constant capacity
 * selects the size class at compile time.
 */
static inline __attribute__((always_inline)) MalValue mal_vm_op_create_base_construct_receiver(
    MalVm *vm, MalValue new_target, u8 capacity
) {
    if (capacity == 0 || vm->heap.fail_next_cell_allocation) {
        return mal_vm_create_base_construct_receiver_slow(vm, new_target, capacity);
    }
    MalObject *prototype;
    if (!mal_vm_try_constructor_prototype_object(vm, new_target, &prototype) &&
        !mal_vm_get_prototype_from_constructor(
            vm, new_target, MAL_INTRINSIC_OBJECT_PROTOTYPE, &prototype)) {
        return MAL_VALUE_UNDEFINED;
    }
    MalHeapHeader *cell = mal_heap_cell_take(
        &vm->heap, sizeof(MalObject) + sizeof(void *) + sizeof(MalValue) * capacity,
        MAL_HEAP_OBJECT);
    if (__builtin_expect(cell == nullptr, 0)) {
        return mal_value_from_ordinary_object(
            mal_object_new_reserved(&vm->heap, prototype, capacity));
    }
    MalObject *object = (MalObject *) cell;
    mal_heap_copy_payload(object, &(MalObject) {
        .extensible = true,
        .storage_kind = MAL_OBJECT_COMPACT,
        .slot_capacity = capacity,
        .shape = mal_shape_root(&vm->heap),
    }, sizeof(MalObject));
    memcpy(object + 1, &prototype, sizeof(prototype));
    mal_object_mark_as_prototype(prototype);
    mal_object_slot_coallocations++;
    return mal_value_from_ordinary_object(object);
}

/**
 * Clone a compiler-emitted ordinary stack object into one managed cell before
 * it escapes through a return. On OOM, leaves an allocation-error completion.
 */
MalValue mal_vm_materialize_stack_object(MalVm *vm, const struct MalObject *source);

// Explicit fields may come from typed C storage; the helper roots them before allocation.
MalValue mal_vm_materialize_stack_object_fields(
    MalVm *vm, const struct MalObject *source, MalValue *values, u32 count);

/** Successful stack-object return materializations (benchmark telemetry). */
u64 mal_vm_stack_object_materialization_count(void);

/**
 * Create the object of a record kept in caller storage, once some use needs it, from
 * `values` in the order of `keys`. `producer` is the callee whose literal a record
 * entry returned there, or the prototype of a literal created there.
 */
MalValue mal_vm_materialize_record(
    MalVm *vm, MalValue producer, struct MalString **keys, MalValue *values, u32 count);

MalValue mal_vm_create_object_shaped_slow(
    MalVm *vm, struct MalShape *shape, const MalValue *values, u32 count);

MalShape *mal_vm_mixed_literal_shape(MalVm *vm, const i32 *key_indices, u32 count);
MalValue mal_vm_create_object_shaped_compact(
    MalVm *vm, struct MalShape **cache, const i32 *key_indices, const MalValue *values, u32 count);

/**
 * Create a plain object directly in `shape` (built from the literal's static keys)
 * with `count` inline slots filled from `values` in key order; both backends cache
 * the immutable shape per literal site. Inlined so a literal's constant count
 * selects its size class and copy at compile time. No safepoint runs between the
 * allocation and the fill, so the half-initialized object is never visible to the
 * collector and caller-local `values` remain live through the copy.
 */
static inline __attribute__((always_inline)) MalValue mal_vm_create_object_shaped(
    MalVm *vm, struct MalShape *shape, const MalValue *values, u32 count
) {
    MalHeapHeader *cell = vm->heap.fail_next_cell_allocation ? nullptr
        : mal_heap_cell_take_storage(
            &vm->heap, sizeof(MalObject) + sizeof(void *) + sizeof(MalValue) * count,
            MAL_HEAP_OBJECT, false);
    if (__builtin_expect(cell == nullptr, 0)) {
        return mal_vm_create_object_shaped_slow(vm, shape, values, count);
    }
    MAL_PERF_COUNT(object_shaped_creations);
    mal_object_init_shaped_cell(
        (MalObject *) cell, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]),
        shape, values, count);
    mal_object_slot_coallocations++;
    return mal_value_from_ordinary_object((MalObject *) cell);
}

MalValue mal_vm_op_create_array_sparse(MalVm *vm, i32 length);

static inline __attribute__((always_inline)) MalValue mal_vm_op_create_array(MalVm *vm, i32 length) {
    // A literal with a long elision needs only its logical length until the first store.
    if ((u32) length > MAL_ARRAY_INLINE_CAPACITY_MAX) return mal_vm_op_create_array_sparse(vm, length);
    return mal_value_from_array_object(mal_array_object_new_with_length(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), (u32) length));
}
MalValue mal_vm_instantiate_literal_template(MalVm *vm, i32 template_offset, i32 cache_slot);
#define MAL_STATIC_DATA_QUERY_POLL_INTERVAL 1024u
MalValue mal_vm_query_static_data(MalVm *vm, i32 template_offset, i32 query_kind, MalValue needle, MalValue from_index);

MalValue mal_vm_op_create_function(MalVm *vm, i32 function_index, MalEnv *creation_env);
/** Copy certified immutable captures from rooted activation slots into the closure cell. */
MalValue mal_vm_create_function_from_frame(MalVm *vm, i32 function_index, const MalValue *values);

/**
 * Whether the scope chain from `creation_env` starts with every capture owner of
 * `function_index`, innermost first, with only the outermost a tagged single
 * owner. A native caller can then enter the closure with `creation_env` itself,
 * which its owner initialization walks like an exact chain, so the function
 * object and its capture vector are never needed.
 */
bool mal_vm_closure_chain_has_owners(MalVm *vm, i32 function_index, MalEnv *creation_env);

/**
 * Define an own data property (the object-literal / define-semantics path),
 * shared by MAL_OP_DEFINE_PROPERTY and the compiled backend. Key coercion and
 * Proxy traps can run user code; rejected definitions leave a pending throw.
 */
void mal_vm_op_define_property(MalVm *vm, MalValue object_value, MalValue key_value,
                               MalValue value, bool enumerable, bool writable,
                               bool configurable);

/** Keep the dense fast path out of line at one-time initialization sites. */
void mal_vm_define_default_data_property(MalVm *vm, MalValue object, MalValue key, MalValue value);

/** Define with an already-interned runtime-image string key. */
void mal_vm_op_define_property_static(MalVm *vm, MalValue object_value,
                                      i32 string_index, MalValue value,
                                      bool enumerable, bool writable,
                                      bool configurable);

typedef struct MalDefinePropertyCache {
    MalShapeAppendPlan append;
    u64 heap_identity;
    u32 heap_epoch;
} MalDefinePropertyCache;

static inline bool mal_vm_try_define_property_static_cached(
    MalVm *vm, MalDefinePropertyCache *cache, MalValue object_value,
    MalValue value, bool enumerable, bool writable, bool configurable
) {
    if (!mal_value_is_heap_type(object_value, MAL_HEAP_OBJECT) ||
        !enumerable || !writable || !configurable ||
        cache->heap_identity != vm->heap.identity ||
        cache->heap_epoch != vm->heap.epoch) {
        return false;
    }
    MalObject *object = mal_value_to_object(object_value);
    // A class field definition on its fresh receiver appends one default data slot the
    // object already has room for, and nothing can watch the object yet. The general
    // append below rechecks the whole plan and handles prototypes and growth.
    const MalShapeAppendPlan *plan = &cache->append;
    if (plan->source != nullptr && object->shape == plan->source && plan->final != nullptr &&
        plan->final->inline_count == plan->source->inline_count + 1 &&
        plan->final->inline_count <= object->slot_capacity && object->extensible &&
        !object->is_prototype && !object->watched_method_proto &&
        !mal_object_has_public_overflow(object) &&
        (plan->source->inline_count > 0 || !object->slots_owned)) {
        u32 slot = plan->source->inline_count;
        ((MalValue *) mal_object_fields_nonempty(object))[slot] = value;
        // Large generated functions call these helpers out of line. A receiver this fresh
        // is nearly always young, and a young owner needs no card for either edge.
        if (__builtin_expect(mal_heap_mark_is_old(mal_heap_mark_load(&object->header)), 0)) {
            mal_gc_card(&object->header, value);
            mal_gc_card(&object->header, plan->final->props[slot].key);
        }
        object->shape = plan->final;
        MAL_PERF_COUNT(define_property_transition_hits);
        return true;
    }
    if (!mal_object_try_append_shaped_values(object, &cache->append, &value, 1)) {
        return false;
    }
    MAL_PERF_COUNT(define_property_transition_hits);
    return true;
}

/** A construct site's shape for the fields its class declares, valid for one heap. */
typedef struct MalReceiverFieldsCache {
    struct MalShape *shape;
    u64 heap_identity;
    u32 heap_epoch;
} MalReceiverFieldsCache;

/** Define `count` declared fields as `undefined` on a receiver nothing else holds yet. */
void mal_vm_receiver_fields_define(
    MalVm *vm, MalValue receiver, MalReceiverFieldsCache *cache, struct MalString **keys,
    u32 count);

/**
 * The receiver of a base-class construct with its declared fields defined as
 * `undefined`, in order, as the definitions that follow its creation would add them.
 * Nothing can observe the receiver in between, so the site's cached shape replaces
 * one transition per field.
 */
static inline __attribute__((always_inline)) MalValue mal_vm_op_create_base_construct_receiver_fields(
    MalVm *vm, MalValue new_target, u8 capacity, MalReceiverFieldsCache *cache,
    struct MalString **keys, u32 count
) {
    MalValue receiver = mal_vm_op_create_base_construct_receiver(vm, new_target, capacity);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return receiver;
    MalObject *object = mal_value_to_object(receiver);
    if (cache->shape != nullptr && cache->heap_identity == vm->heap.identity &&
        cache->heap_epoch == vm->heap.epoch && object->shape == mal_shape_root(&vm->heap) &&
        count <= object->slot_capacity) {
        MalValue *fields = mal_object_fields(object);
        for (u32 index = 0; index < count; index++) fields[index] = MAL_VALUE_UNDEFINED;
        object->shape = cache->shape;
        return receiver;
    }
    mal_vm_receiver_fields_define(vm, receiver, cache, keys, count);
    return receiver;
}

/** Define a static-name property through a VM-lifetime guarded shape transition. */
void mal_vm_op_define_property_static_cached(
    MalVm *vm, MalDefinePropertyCache *cache, MalValue object_value,
    i32 string_index, MalValue value, bool enumerable, bool writable,
    bool configurable);

/**
 * Throw "<name> is not defined" (ReferenceError), shared by MAL_OP_LOAD_UNDECLARED
 * and the compiled backend; sets vm->completion to THROW.
 */
void mal_vm_op_load_undeclared(MalVm *vm, i32 name_string_index);

/**
 * Throw "Cannot access '<name>' before initialization" (ReferenceError) when
 * `value` is the uninitialized (TDZ) sentinel; otherwise a no-op. Shared by
 * MAL_OP_THROW_IF_TDZ and the compiled backend; sets vm->completion to THROW.
 */
void mal_vm_op_throw_if_tdz(MalVm *vm, MalValue value, i32 name_string_index);

/**
 * Throw "Cannot destructure null or undefined" (TypeError) when `value` is null
 * or undefined (RequireObjectCoercible). Shared by MAL_OP_REQUIRE_COERCIBLE and
 * the compiled backend; sets vm->completion to THROW.
 */
void mal_vm_op_require_coercible(MalVm *vm, MalValue value);

/**
 * ClassDefinitionEvaluation heritage check: throw a TypeError unless `parent` is
 * null or a constructor whose `prototype` is an object or null.
 */
void mal_vm_op_check_super_class(MalVm *vm, MalValue parent);

/** `delete object[key]`; returns the boolean result, strict failure throws. */
MalValue mal_vm_op_delete_property(MalVm *vm, MalValue object_value, MalValue key_value, bool strict);

/** Define a getter/setter on an object literal or class (no user code run). */
void mal_vm_op_define_accessor(
    MalVm *vm, MalValue object_value, MalValue key_value, MalValue accessor, bool enumerable, bool is_setter
);

/** Object spread `{...source}` into target; a throwing getter sets completion. */
void mal_vm_op_merge_data_properties(MalVm *vm, MalValue target_value, MalValue source);
/**
 * Copy an ordinary source's own enumerable data properties onto an ordinary target with
 * CreateDataProperty semantics when its properties are all string-keyed data in its
 * shape. False, with nothing copied, for any other source.
 */
bool mal_vm_try_merge_data_properties(MalVm *vm, MalValue target_value, MalValue source);

/** Set [[Prototype]] for an object-literal `__proto__:` member or class heritage. */
void mal_vm_op_set_prototype(MalVm *vm, MalValue object_value, MalValue prototype_value, bool literal);

static inline MalGlobalEnvironment *mal_vm_global_environment(MalVm *vm) {
#if MAL_REALMS
    return &vm->current_realm->global_environment;
#else
    return &vm->global_environment;
#endif
}

/* Names such as `Math` resolve to the same global-object data entry on every load;
 * a matching key word proves the entry is still live with the same attributes. */
static inline bool mal_vm_global_data_property_cached(
    MalVm *vm, i32 name_string_index, MalValue *out
) {
    if (vm->global_property_cache == nullptr) return false;
    const MalGlobalPropertyCacheEntry *cache = &vm->global_property_cache[
        (u32) name_string_index & (MAL_GLOBAL_PROPERTY_CACHE_SIZE - 1u)];
    if (cache->string_index != name_string_index || cache->data_key == 0 ||
        cache->realm_intrinsics != vm->intrinsics ||
        cache->binding_generation != mal_vm_global_environment(vm)->generation) {
        return false;
    }
    MalValue global = vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS];
    if (!mal_value_is_heap_type(global, MAL_HEAP_OBJECT)) return false;
    const MalObject *global_object = (const MalObject *) mal_value_to_heap(global);
    const MalTable *table = mal_object_overflow(global_object);
    if (global_object != cache->global_object || table != cache->table) {
        return false;
    }
    const MalTableEntry *row = mal_table_proven_row(
        table, cache->entry, cache->table_handle_epoch, cache->data_key);
    if (row == nullptr) return false;
    *out = row->payload.value;
    return true;
}

/* Whether an earlier lookup's proof that the name resolves nowhere still holds; see
 * MalGlobalPropertyCacheEntry.absent_chain_epoch. Feature tests such as
 * `typeof window` repeat that lookup on every call. */
static inline bool mal_vm_global_name_absent_cached(MalVm *vm, i32 name_string_index) {
    if (vm->global_property_cache == nullptr) return false;
    const MalGlobalPropertyCacheEntry *cache = &vm->global_property_cache[
        (u32) name_string_index & (MAL_GLOBAL_PROPERTY_CACHE_SIZE - 1u)];
    if (cache->string_index != name_string_index || cache->absent_chain_epoch == 0 ||
        cache->absent_chain_epoch != vm->isolate->prototype_chain_epoch ||
        cache->realm_intrinsics != vm->intrinsics ||
        cache->binding_generation != mal_vm_global_environment(vm)->generation) {
        return false;
    }
    MalValue global = vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS];
    if (!mal_value_is_heap_type(global, MAL_HEAP_OBJECT)) return false;
    const MalObject *global_object = (const MalObject *) mal_value_to_heap(global);
    const MalTable *table = mal_object_overflow(global_object);
    return global_object == cache->global_object && global_object->shape == cache->absent_shape &&
        table == cache->table && table->handle_epoch == cache->table_handle_epoch &&
        table->entry_count == cache->absent_rows &&
        mal_object_prototype(global_object) == cache->absent_prototype;
}

/** Lexical bindings, the global object's own and inherited properties, and the cache fill. */
MalValue mal_vm_op_load_global_property_slow(MalVm *vm, i32 name_string_index);

/**
 * A numeric loop region's entry load of a global name. Only an initialized lexical
 * binding or an own data property of the global object answers, since reading either
 * runs no code; nothing in a region stores a global name, so every iteration would read
 * this value. Anything else answers empty, and the region declines.
 */
MalValue mal_vm_loop_invariant_global(MalVm *vm, i32 name_string_index);

/**
 * Sloppy-mode read of an unresolved name: return the global object's property
 * `name_string_index`, or throw ReferenceError if it is absent.
 */
static inline MalValue mal_vm_op_load_global_property(MalVm *vm, i32 name_string_index) {
    MalValue cached;
    if (mal_vm_global_data_property_cached(vm, name_string_index, &cached)) return cached;
    return mal_vm_op_load_global_property_slow(vm, name_string_index);
}
void mal_vm_op_declare_global_lexical(MalVm *vm, i32 name_string_index, i32 index, bool immutable, bool check_only);

/*
 * The global environment keyed by name rather than by a runtime image's string index,
 * for code compiled outside the image, which declares a script's bindings with these.
 */

#if MAL_REALMS
/** Declares a lexical binding whose cell belongs to `owner`, which the binding keeps alive. */
void mal_vm_declare_owned_global_lexical_cell(
    MalVm *vm, MalString *name, MalValue *cell, bool immutable, MalHeapHeader *owner);
#endif

/** The global lexical binding `name`, or null. */
MalGlobalBinding *mal_vm_global_lexical_binding(MalVm *vm, const MalString *name);

/** Where a global lexical binding's value lives; it is empty while uninitialized. */
static inline MalValue *mal_vm_global_binding_slot(MalVm *vm, const MalGlobalBinding *binding) {
    return binding->cell != nullptr ? binding->cell : &vm->globals[binding->global_index];
}

/*
 * A SyntaxError unless a script may declare the lexical binding `name`: no global
 * lexical binding and no non-configurable property of the global object, which a
 * script's var or function declaration creates, may have it.
 */
void mal_vm_check_global_lexical(MalVm *vm, MalString *name);

/** A SyntaxError when a global lexical binding has the var or function name `name`. */
void mal_vm_check_global_var_name(MalVm *vm, MalString *name);

/** Adds the global lexical binding `name`, whose value `cell` holds. */
void mal_vm_declare_global_lexical_cell(MalVm *vm, MalString *name, MalValue *cell, bool immutable);

typedef enum MalGlobalDeclaration {
    /* CanDeclareGlobalFunction, a TypeError when it fails. */
    MAL_GLOBAL_DECLARATION_FUNCTION_CHECK,
    /* CanDeclareGlobalVar, a TypeError when it fails. */
    MAL_GLOBAL_DECLARATION_VAR_CHECK,
    /* CreateGlobalVarBinding. */
    MAL_GLOBAL_DECLARATION_VAR,
    /* CreateGlobalFunctionBinding with the function object. */
    MAL_GLOBAL_DECLARATION_FUNCTION,
} MalGlobalDeclaration;

/*
 * One GlobalDeclarationInstantiation step for the var or function `name`: a
 * SyntaxError when a global lexical binding has the name. A script's bindings are
 * not `configurable`; an eval's are.
 */
void mal_vm_declare_global(
    MalVm *vm, MalGlobalDeclaration step, MalString *name, MalValue value, bool configurable);

/** Annex B's test for a block function's global var: no lexical binding, and CanDeclareGlobalVar. */
bool mal_vm_global_var_definable(MalVm *vm, MalString *name);
MalValue mal_vm_op_global_binding_query(MalVm *vm, i32 name_string_index, u8 query);
void mal_op_declare_global_lexical(MalCallable *callable, const MalInstruction *instruction);
void mal_op_global_binding_query(MalCallable *callable, const MalInstruction *instruction);

/** Write or declaration-initialize a global object property. */
void mal_vm_op_store_global_property(
    MalVm *vm, i32 name_string_index, MalValue value, bool strict,
    bool declaration, bool declaration_configurable
);

/** Declaration-initialize a batch of global `var` properties to undefined. */
void mal_vm_op_init_global_vars(
    MalVm *vm, i32 count, const i32 *name_string_indices, bool declaration_configurable
);

/** Read `object`'s internal [[Prototype]] slot (null if none); never throws. */
static inline MalValue mal_vm_op_load_prototype(MalValue object_value) {
    if (mal_value_is_object(object_value)) {
        MalObject *prototype = mal_object_prototype(mal_value_to_object(object_value));
        if (prototype != nullptr) return mal_value_from_object(prototype);
    }
    return mal_value_new_null();
}

/** SetFunctionName: install the "name" data property (prefix 0=none, 1=get, 2=set). */
void mal_vm_op_set_function_name(MalVm *vm, MalValue func, MalValue key, u8 prefix);

/** Build (or return the cached) tagged-template strings object for one site. */
void mal_vm_freeze_template_object(MalVm *vm, MalArrayObject *cooked, MalArrayObject *raw);
MalValue mal_vm_op_create_template_object(
    MalVm *vm, i32 cache_slot, i32 count, const i32 *cooked_indices, const i32 *raw_indices
);

/** Reuse a module namespace by cache slot; -1 creates an uncached deferred namespace. */
MalValue mal_vm_op_create_module_namespace(
    MalVm *vm, i32 cache_slot, i32 count, const i32 *name_indices, const i32 *slots
);

/**
 * Allocate a fresh copy. Mode 0 is object rest with exclusions and a coercible
 * source, 1 is initial spread with trailing capacity, and 2 is fresh Object.assign.
 * Getters and coercion can throw; callers publish live roots and check completion.
 */
MalValue mal_vm_op_copy_data_properties(
    MalVm *vm, MalValue source, const MalValue *excluded_keys, i32 excluded_count,
    u8 copy_mode, u8 trailing_capacity
);

/** Copy own enumerable properties to a fresh object, skipping nil spread sources. */
MalValue mal_vm_op_clone_object(MalVm *vm, MalValue source, u8 trailing_capacity);

/** A fresh unique private name (hidden private symbol); never throws. */
MalValue mal_vm_op_create_private_name(MalVm *vm);

/** Mint fresh private names directly into captured slots of the class evaluator. */
void mal_vm_op_create_private_names(
    MalVm *vm, MalEnv *env, i32 owner_function_index, i32 count, const i32 *captured_indices
);

/** AddPrivateName: install a private element on a new instance; dup install throws. */
void mal_vm_op_define_private(MalVm *vm, MalValue object_value, MalValue key_value, MalValue value);

static inline void mal_vm_reserve_private_elements(MalValue object_value, u32 count) {
    if (mal_value_is_object(object_value)) {
        (void) mal_object_reserve_private(mal_value_to_object(object_value), count);
    }
}

/** Install an ordered run of undefined-valued private instance fields. */
void mal_vm_op_init_private_fields(
    MalVm *vm, MalValue object_value, i32 count, const MalValue *keys
);

/** Reads the receiver's private field named by the getter's final internal slot. */
MalValue mal_vm_native_private_getter(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee);

/** PrivateGet; an unbranded receiver throws (sets vm->completion). */
MalValue mal_vm_op_load_private(MalVm *vm, MalValue object_value, MalValue key_value);

/**
 * The shape slot of private element `key` behind its name's 1-based hint, or -1.
 * Shape slots equal property indices, and the hint is validated against the
 * receiver's own shape, so one hint serves every class sharing the field's index.
 */
static inline i32 mal_vm_private_hint_slot(const MalObject *object, MalValue key) {
    const MalSymbol *symbol = mal_value_to_symbol(key);
    if (symbol->private_table_resident) return -1;
    u32 index = symbol->private_entry_hint - 1;
    const MalShape *shape = object->shape;
    return index < shape->inline_count && shape->props[index].key == key ? (i32) index : -1;
}

/**
 * Noncollecting hinted PrivateGet; a miss leaves the full lookup and its throw to the op.
 * Forced inline: generated loops call it per private read, and clang otherwise keeps
 * one out-of-line copy per program whose call costs more than the hint check.
 */
static inline __attribute__((always_inline)) bool mal_vm_private_try_load(
    MalValue object_value, MalValue key_value, MalValue *out
) {
    MAL_PERF_COUNT(private_load_attempts);
    if (!mal_value_is_object(object_value)) return false;
    const MalObject *object = mal_value_to_object(object_value);
    i32 slot = mal_vm_private_hint_slot(object, key_value);
    if (slot >= 0) {
        MAL_PERF_COUNT(private_load_hint_hits);
        *out = mal_object_field_load_shaped(object, (u32) slot);
        return true;
    }
    const MalTable *table = mal_object_overflow(object);
    bool hit = table != nullptr && mal_table_private_hint_read(
        table, key_value, mal_value_to_symbol(key_value)->private_entry_hint, out);
    if (hit) MAL_PERF_COUNT(private_load_hint_hits);
    return hit;
}

/** A leaf can read an existing shape index, but building one belongs to the framed path. */
static inline bool mal_vm_try_has_private(
    MalValue receiver, MalValue key, bool allow_index_build, MalValue *out
) {
    if (!mal_value_is_object(receiver)) return false;
    MalValue ignored;
    if (mal_vm_private_try_load(receiver, key, &ignored)) {
        *out = MAL_VALUE_TRUE;
    } else {
        const MalObject *object = mal_value_to_object(receiver);
        if (!allow_index_build && object->shape->inline_count >= MAL_SHAPE_FIND_INDEX_THRESHOLD &&
            object->shape->find_index == nullptr) return false;
        const MalKey name = {.kind = MAL_KEY_SYMBOL, .value = key};
        *out = mal_value_new_boolean(mal_object_get_own(object, name).present);
    }
    return true;
}

/** PrivateSet of an installed private data element through its name's hint. */
static inline bool mal_vm_private_try_store(
    MalValue object_value, MalValue key_value, MalValue value
) {
    if (!mal_value_is_object(object_value)) return false;
    MalObject *object = mal_value_to_object(object_value);
    i32 slot = mal_vm_private_hint_slot(object, key_value);
    if (slot >= 0) {
        mal_object_field_store_shaped(object, (u32) slot, value);
        return true;
    }
    MalTable *table = mal_object_overflow(object);
    MalValue *field = table == nullptr ? nullptr : mal_table_private_hint_slot(
        table, key_value, mal_value_to_symbol(key_value)->private_entry_hint);
    if (field == nullptr) return false;
    mal_gc_write_barrier(*field);
    *field = value;
    mal_gc_card(&object->header, value);
    return true;
}

static inline f64 mal_vm_read_service_epoch(MalVm *vm) {
    MAL_PERF_COUNT(accessor_prefix_admissions);
    return vm->service_epoch == 9007199254740991ULL ? NAN : (f64) vm->service_epoch;
}

static inline bool mal_vm_count_service_epoch_check(bool valid) {
    MAL_PERF_COUNT(accessor_prefix_checks);
    if (!valid) MAL_PERF_COUNT(accessor_prefix_invalidations);
    return valid;
}

static inline bool mal_vm_guard_service_epoch(MalVm *vm, f64 expected) {
    return mal_vm_count_service_epoch_check(
        vm->service_epoch < 9007199254740991ULL && expected == (f64) vm->service_epoch);
}

bool mal_vm_probe_named_read_miss(
    MalVm *vm, MalValue receiver, i32 string_index, MalInlineCache *ic, MalValue *out
);

// Probes never invoke getters, proxies, coercion, collection, or exception construction.
static inline __attribute__((always_inline)) bool mal_vm_probe_private_read(
    MalValue receiver, MalValue key, MalValue *out
) {
    *out = MAL_VALUE_UNDEFINED;
    MAL_PERF_COUNT(probe_read_attempts[0]);
    if (!mal_value_is_object(receiver) || !mal_value_is_symbol(key) ||
        !mal_value_to_symbol(key)->is_private) {
        MAL_PERF_COUNT(probe_read_unsupported[0]);
        return false;
    }
    if (mal_vm_private_try_load(receiver, key, out)) {
        MAL_PERF_COUNT(probe_read_private_hint_hits);
        MAL_PERF_COUNT(probe_read_hits[0]);
        return true;
    }
    MAL_PERF_COUNT(probe_read_private_searches);
    bool found = mal_object_get_private(
        mal_value_to_object(receiver), mal_value_to_symbol(key), out);
    if (found) MAL_PERF_COUNT(probe_read_hits[0]);
    return found;
}

/**
 * An in-bounds element of an unshared numeric TypedArray. Integer-indexed [[Get]]
 * never consults the prototype chain, and numeric elements box without allocating.
 */
static inline bool mal_vm_probe_typed_array_element(
    const MalTypedArrayObject *array, u32 index, MalValue *out
) {
    const MalArrayBufferObject *buffer = array->buffer;
    MalTypedArrayKind kind = array->kind;
    if (mal_typed_array_is_bigint(kind) || buffer == nullptr || buffer->detached ||
        buffer->shared_memory != nullptr) {
        return false;
    }
    u32 element_size = mal_typed_array_element_size(kind);
    u32 length;
    if (array->length_tracking) {
        if (array->byte_offset > buffer->byte_length) return false;
        length = (buffer->byte_length - array->byte_offset) / element_size;
    } else {
        if ((u64) array->byte_offset + (u64) array->length * element_size > buffer->byte_length) {
            return false;
        }
        length = array->length;
    }
    if (index >= length) return false;
    *out = mal_vm_numeric_typed_array_load_at(
        buffer->data + array->byte_offset, index, kind, false);
    return true;
}

static inline __attribute__((always_inline)) bool mal_vm_probe_indexed_element(
    MalValue receiver, u32 index, MalValue *out
) {
    *out = MAL_VALUE_UNDEFINED;
    MAL_PERF_COUNT(probe_read_attempts[2]);
    bool array = mal_value_is_heap_type(receiver, MAL_HEAP_ARRAY_OBJECT);
    if (index == UINT32_MAX || (!array && !mal_value_is_typed_array_object(receiver))) {
        MAL_PERF_COUNT(probe_read_unsupported[2]);
        return false;
    }
    bool found = array
        ? mal_array_object_dense_get(mal_value_to_array_object(receiver), index, out)
        : mal_vm_probe_typed_array_element(mal_value_to_typed_array_object(receiver), index, out);
    if (found) MAL_PERF_COUNT(probe_read_hits[2]);
    return found;
}

static inline __attribute__((always_inline)) bool mal_vm_probe_array_length(
    MalValue receiver, MalValue *out
) {
    if (!mal_value_is_heap_type(receiver, MAL_HEAP_ARRAY_OBJECT)) return false;
    *out = mal_value_from_u32(mal_value_to_array_object(receiver)->length);
    MAL_PERF_COUNT(probe_read_attempts[1]);
    MAL_PERF_COUNT(probe_read_hits[1]);
    return true;
}

static inline __attribute__((always_inline)) bool mal_vm_probe_indexed_read(
    MalValue receiver, MalValue key, MalValue *out
) {
    u32 index;
    if (!mal_vm_int32_index(key, &index)) {
        f64 number;
        index = mal_ops_try_number_as_f64(key, &number)
            ? mal_vm_typed_array_numeric_index(number) : UINT32_MAX;
    }
    return mal_vm_probe_indexed_element(receiver, index, out);
}

static inline __attribute__((always_inline)) bool mal_vm_probe_named_read(
    MalVm *vm, MalValue receiver, i32 string_index, MalInlineCache *ic, MalValue *out
) {
    *out = MAL_VALUE_UNDEFINED;
    MAL_PERF_COUNT(probe_read_attempts[1]);
    if (!mal_value_is_heap_type(receiver, MAL_HEAP_OBJECT)) {
        if (mal_value_is_heap_type(receiver, MAL_HEAP_ARRAY_OBJECT) &&
                vm->string_constant_atoms[string_index] == vm->heap.native_function_length_key) {
            // Array length is an own data property even with a custom prototype.
            *out = mal_value_from_u32(mal_value_to_array_object(receiver)->length);
            MAL_PERF_COUNT(probe_read_hits[1]);
            return true;
        }
        MAL_PERF_COUNT(probe_read_unsupported[1]);
        return false;
    }
    if (mal_value_to_object(receiver)->is_arguments) {
        MAL_PERF_COUNT(probe_read_unsupported[1]);
        return false;
    }
    if (mal_vm_property_try_load_static(vm, receiver, ic, out)) {
        MAL_PERF_COUNT(probe_read_named_cache_hits);
        MAL_PERF_COUNT(probe_read_hits[1]);
        return true;
    }
    MAL_PERF_COUNT(probe_read_named_searches);
    bool found = mal_vm_probe_named_read_miss(vm, receiver, string_index, ic, out);
    if (found) MAL_PERF_COUNT(probe_read_hits[1]);
    return found;
}

/*
 * Builtin receivers with no exotic string-named own properties: their named properties
 * live in MalObject storage, so the receiver's shape proves which names it owns.
 */
static inline bool mal_ic_builtin_storage_receiver(MalHeapType type) {
    switch (type) {
        case MAL_HEAP_MAP_OBJECT:
        case MAL_HEAP_SET_OBJECT:
        case MAL_HEAP_WEAK_MAP_OBJECT:
        case MAL_HEAP_WEAK_SET_OBJECT:
        case MAL_HEAP_WEAK_REF_OBJECT:
        case MAL_HEAP_FINALIZATION_REGISTRY_OBJECT:
        case MAL_HEAP_DATE_OBJECT:
        case MAL_HEAP_REGEXP_OBJECT:
        case MAL_HEAP_REGEXP_STRING_ITERATOR_OBJECT:
        case MAL_HEAP_PROMISE_OBJECT:
        case MAL_HEAP_ARRAY_BUFFER_OBJECT:
        case MAL_HEAP_DATA_VIEW_OBJECT:
        case MAL_HEAP_ITERATOR_OBJECT:
        case MAL_HEAP_ITERATOR_HELPER_OBJECT:
        case MAL_HEAP_DISPOSABLE_STACK_OBJECT:
        case MAL_HEAP_TEMPORAL_OBJECT:
        case MAL_HEAP_INTL_OBJECT:
        case MAL_HEAP_RESPONSE_OBJECT:
        case MAL_HEAP_REQUEST_OBJECT:
        case MAL_HEAP_HEADERS_OBJECT:
        case MAL_HEAP_HEADERS_ITERATOR_OBJECT:
        case MAL_HEAP_BLOB_OBJECT:
        case MAL_HEAP_FORM_DATA_OBJECT:
        case MAL_HEAP_FORM_DATA_ITERATOR_OBJECT:
        case MAL_HEAP_URL_PATTERN_OBJECT:
        case MAL_HEAP_URL_OBJECT:
        case MAL_HEAP_URL_SEARCH_PARAMS_OBJECT:
        case MAL_HEAP_URL_SEARCH_PARAMS_ITERATOR_OBJECT:
        case MAL_HEAP_EVENT_TARGET_OBJECT:
        case MAL_HEAP_READABLE_STREAM_OBJECT:
        case MAL_HEAP_NODE_ZLIB_OBJECT:
        case MAL_HEAP_NODE_STREAM_STATE_OBJECT:
        case MAL_HEAP_NODE_SQLITE_DATABASE_OBJECT:
        case MAL_HEAP_NODE_SQLITE_STATEMENT_OBJECT:
        case MAL_HEAP_NODE_SQLITE_ITERATOR_OBJECT:
        case MAL_HEAP_NODE_SQLITE_SESSION_OBJECT:
        case MAL_HEAP_NODE_SQLITE_TAG_STORE_OBJECT:
        case MAL_HEAP_NODE_FS_FILE_HANDLE_OBJECT:
            return true;
        default:
            return false;
    }
}

/**
 * Generators, C library handles and builtin-storage receivers keep their state in
 * internal fields, so their own properties resolve like an ordinary object's.
 */
static inline bool mal_ic_internal_state_receiver(MalHeapType type) {
    return type == MAL_HEAP_GENERATOR_OBJECT || type == MAL_HEAP_FFI_HANDLE_OBJECT ||
        mal_ic_builtin_storage_receiver(type);
}

/** Receivers whose own properties and prototype follow ordinary object semantics. */
static inline bool mal_vm_accessor_row_receiver(MalValue value) {
    if (!mal_value_is_object(value)) return false;
    MalHeapType type = mal_value_heap_type(value);
    return type == MAL_HEAP_OBJECT || mal_ic_internal_state_receiver(type);
}

/** An inherited accessor row's second receiver shape, kept where those rows store no
 * other pointer; its first prototype is `proto_object[2]`. */
static inline const struct MalShape *mal_ic_accessor_alternate_shape(const MalInlineCache *ic) {
    return (const struct MalShape *) ic->entry;
}

static_assert(sizeof(((MalInlineCache *) nullptr)->poly_data) >= sizeof(MalValue),
              "an accessor row keeps its alternate accessor in the payload bytes");

/**
 * The accessor an inherited accessor row's second receiver layout resolves. Rows with
 * registered dependencies leave the payload bytes unused, and this layout may reach a
 * different holder, such as a subclass that overrides the accessor.
 */
static inline MalValue mal_ic_accessor_alternate_value(const MalInlineCache *ic) {
    MalValue accessor;
    memcpy(&accessor, ic->poly_data, sizeof(accessor));
    return accessor;
}

static inline void mal_ic_set_accessor_alternate_value(MalInlineCache *ic, MalValue accessor) {
    memcpy(ic->poly_data, &accessor, sizeof(accessor));
}

/**
 * Whether an ordinary receiver still resolves `key` through the row's inherited
 * accessor, and which one. A row holds two receiver layouts (shape and first
 * prototype), such as instances of a class and of a subclass, each with the accessor its
 * own chain resolved, so a site that alternates between them keeps hitting even when the
 * subclass overrides the accessor.
 */
static inline bool mal_vm_inherited_accessor_row_holds(
    MalValue object_value, MalValue key_value, const MalInlineCache *ic, MalValue *accessor
) {
    // Admission already checked that this exact heap type uses ordinary property lookup.
    if (key_value != ic->key || !mal_value_is_object(object_value) ||
        mal_value_heap_type(object_value) != ic->receiver_type) {
        return false;
    }
    const MalObject *object = mal_value_to_object(object_value);
    if (mal_object_overflow_may_hold(object, key_value)) return false;
    const MalObject *prototype = mal_object_prototype(object);
    if (object->shape == ic->shape && prototype == ic->proto_object[0]) {
        *accessor = ic->value;
        return true;
    }
    if (ic->poly_count == 2 && object->shape == mal_ic_accessor_alternate_shape(ic) &&
        prototype == ic->proto_object[2]) {
        *accessor = mal_ic_accessor_alternate_value(ic);
        return true;
    }
    return false;
}

// An inherited private getter row retains its backing slot for the primary shape.
static inline bool mal_vm_compact_private_getter_try_load(
    const MalObject *object, const MalInlineCache *ic, MalValue *out
) {
    // Compact storage cannot have an own property in overflow that shadows the getter.
    if (object == nullptr || object->storage_kind != MAL_OBJECT_COMPACT ||
        object->shape != ic->shape || ic->slot == MAL_IC_VALUE_SLOT ||
        mal_object_prototype(object) != ic->proto_object[0]) {
        return false;
    }
    *out = mal_object_field_load_shaped(object, ic->slot);
    return true;
}

/** Call a cached accessor after the caller has published the receiver's roots. */
bool mal_vm_getter_row_try_load(
    MalVm *vm, MalValue object_value, MalValue key_value, const MalInlineCache *ic, MalValue *out
);

bool mal_vm_probe_accessor_read_miss(
    MalVm *vm, MalValue receiver, i32 string_index, MalInlineCache *ic, bool setter,
    MalValue *out
);

/** The getter or setter a static load or store of the name would call, without calling it. */
static inline __attribute__((always_inline)) bool mal_vm_probe_accessor_read(
    MalVm *vm, MalValue receiver, i32 string_index, MalInlineCache *ic, bool setter,
    MalValue *out
) {
    *out = MAL_VALUE_UNDEFINED;
    if (ic->mode == (setter ? MAL_IC_MODE_INHERITED_SETTER : MAL_IC_MODE_INHERITED_GETTER) &&
        mal_vm_inherited_accessor_row_holds(receiver, ic->key, ic, out)) {
        return true;
    }
    if (!setter && ic->mode == MAL_IC_MODE_SUPER_GETTER) {
        const MalObject *object = mal_value_is_object(receiver) ? mal_value_to_object(receiver) : nullptr;
        if (object != nullptr && object == ic->proto_object[0] && object->shape == ic->shape) {
            MAL_PERF_COUNT(ic_accessor_probe_exact_hits);
            *out = ic->value;
            return true;
        }
    }
    if (!setter && ic->mode == MAL_IC_MODE_OWN_GETTER) {
        const MalObject *object = mal_vm_as_object(receiver);
        MalValue getter;
        // The shape excludes a shadowing slot. The live table entry supplies this object's closure.
        if (object != nullptr && object->shape == ic->shape && mal_object_overflow(object) != nullptr &&
            mal_property_read_getter_hint(mal_object_overflow(object), ic->entry, ic->key, &getter) &&
            mal_value_is_callable(getter)) {
            *out = getter;
            return true;
        }
    }
    return ic->mode != MAL_IC_MODE_ACCESSOR_DECLINED &&
        mal_vm_probe_accessor_read_miss(vm, receiver, string_index, ic, setter, out);
}

bool mal_vm_probe_super_home_getter_miss(
    MalVm *vm, MalValue home, i32 string_index, MalInlineCache *ic, MalValue *out
);

/**
 * The getter probe of a `super` read, given the home object instead of its prototype.
 * Reading the base here lets a super getter row compare it unboxed. A hit then skips
 * the base's boxing, a dispatch over the row's mode and a receiver tag check, once per
 * level of a getter chain. Every other row probes the boxed base like the generic probe.
 */
static inline __attribute__((always_inline)) bool mal_vm_probe_super_home_getter(
    MalVm *vm, MalValue home, i32 string_index, MalInlineCache *ic, MalValue *out
) {
    if (ic->mode == MAL_IC_MODE_SUPER_GETTER && mal_value_is_object(home)) {
        const MalObject *base = mal_object_prototype(mal_value_to_object(home));
        if (base != nullptr && base == ic->proto_object[0] && base->shape == ic->shape) {
            MAL_PERF_COUNT(ic_accessor_probe_exact_hits);
            MAL_PERF_COUNT(ic_super_home_getter_hits);
            *out = ic->value;
            return true;
        }
    }
    return mal_vm_probe_super_home_getter_miss(vm, home, string_index, ic, out);
}

// An ordinary script function's own data method is the entire GetMethod result.
// A miss must leave the observable property access to InstanceofOperator.
static inline bool mal_vm_probe_has_instance(MalVm *vm, MalValue target, MalValue *out) {
    *out = MAL_VALUE_UNDEFINED;
    MalValue method;
    if (!mal_value_is_function_object(target) ||
        !mal_vm_own_has_instance_data(vm, mal_value_to_object(target), &method) ||
        !mal_value_is_function_object(method)) return false;
    *out = method;
    return true;
}

static inline bool mal_vm_probe_read(
    MalVm *vm, MalValue receiver, MalValue key, u8 kind, i32 string_index,
    MalInlineCache *ic, MalValue *out
) {
    switch (kind) {
        case 0: return mal_vm_probe_private_read(receiver, key, out);
        case 1: return mal_vm_probe_named_read(vm, receiver, string_index, ic, out);
        case 2: return mal_vm_probe_indexed_read(receiver, key, out);
        case 3: return mal_vm_probe_accessor_read(vm, receiver, string_index, ic, false, out);
        case 4: return mal_vm_probe_accessor_read(vm, receiver, string_index, ic, true, out);
        case 5: return mal_vm_probe_has_instance(vm, receiver, out);
        default:
            *out = MAL_VALUE_UNDEFINED;
            return false;
    }
}

/** PrivateSet; the name must already be installed on the receiver, else throws. */
void mal_vm_op_store_private(MalVm *vm, MalValue object_value, MalValue key_value, MalValue value);

/** Ergonomic brand check `#x in obj`; a non-object receiver throws. */
MalValue mal_vm_op_has_private(MalVm *vm, MalValue object_value, MalValue key_value);

/**
 * Spread call `f(...args)` for the native backend: marshal the array onto the
 * value stack (RangeError on overflow) and dispatch, returning the completion.
 */
MalCompletion mal_vm_op_call_spread(
    MalVm *vm, MalValue callee, MalValue this_value, MalValue arguments_array
);

/**
 * True when spreading `iterable` contributes no arguments and observes nothing: an
 * empty Array on this realm's intrinsic prototype without own properties iterates
 * through the intact ArrayIterator protocol, which finishes at once. Generated spread
 * calls then dispatch their prefix directly instead of marshalling a window.
 */
static inline bool mal_vm_spread_is_empty_intrinsic_array(const MalVm *vm, MalValue iterable) {
    if (!mal_value_is_array_object(iterable)) return false;
    const MalArrayObject *array = mal_value_to_array_object(iterable);
    // An empty own-property layout cannot hold an @@iterator override.
    return array->length == 0 && mal_vm_array_iteration_intact(vm) &&
        array->object.shape->inline_count == 0 && mal_object_overflow(&array->object) == nullptr &&
        mal_object_prototype(&array->object) ==
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]);
}

/** Prefix values precede iterable expansion; iterator access may re-enter JS before dispatch. */
MalCompletion mal_vm_op_call_spread_iterable(
    MalVm *vm, MalValue callee, MalValue this_value, MalValue iterable,
    const MalValue *prefix, i32 prefix_count
);

/** Spread construct `new C(...args)` for the native backend; see call_spread. */
MalCompletion mal_vm_op_construct_spread(MalVm *vm, MalValue callee, MalValue arguments_array);
MalCompletion mal_vm_op_construct_spread_iterable(
    MalVm *vm, MalValue callee, MalValue iterable,
    const MalValue *prefix, i32 prefix_count);

/** `super.p = v` / `super[k] = v`: write to `receiver` via the super base descriptor. */
void mal_vm_op_store_super_property(
    MalVm *vm, MalValue object_value, MalValue key_value, MalValue value, MalValue receiver, bool strict
);

MalValue mal_vm_load_super_property_miss(
    MalVm *vm, MalValue base, MalValue key, MalValue receiver, MalInlineCache *ic
);

/** A Super Reference starts at the current home prototype and invokes getters on its receiver. */
static inline MalValue mal_vm_op_load_super_property(
    MalVm *vm, MalValue start, MalValue key, MalValue receiver, MalInlineCache *ic, bool from_home
) {
    MalObject *base = mal_value_is_object(start) ? mal_value_to_object(start) : nullptr;
    if (from_home && base != nullptr) base = mal_object_prototype(base);
    if (ic != nullptr && base != nullptr && base == ic->proto_object[0] && key == ic->key) {
        switch (ic->mode) {
            case MAL_IC_MODE_SUPER_SLOT:
                if (from_home) MAL_PERF_COUNT(ic_super_home_value_hits);
                return mal_object_field_load(ic->proto_object[1], ic->slot);
            case MAL_IC_MODE_SUPER_TABLE: {
                const MalTable *table = mal_object_overflow(ic->proto_object[1]);
                MalValue value;
                u8 flags;
                if (table != nullptr &&
                    mal_table_identity_hint_read(table, ic->entry, ic->table_key_identity, &value, &flags)) {
                    if (from_home) MAL_PERF_COUNT(ic_super_home_value_hits);
                    return value;
                }
                break;
            }
            case MAL_IC_MODE_SUPER_GETTER: {
                if (mal_value_is_undefined(ic->value)) return MAL_VALUE_UNDEFINED;
                MalCompletion result = mal_vm_call_cached_checked(vm, ic->value, receiver, nullptr, 0);
                return result.kind == MAL_COMPLETION_NORMAL ? result.value : MAL_VALUE_UNDEFINED;
            }
        }
    }
    MalValue boxed = from_home ? (base == nullptr ? MAL_VALUE_NULL : mal_value_from_object(base)) : start;
    return mal_vm_load_super_property_miss(vm, boxed, key, receiver, ic);
}

/**
 * `super(a, b)`: construct `parent` with the derived new.target and BindThisValue
 * the result. `current_this` is the (EMPTY) binding; on success *this_out is the
 * bound `this`. Returns the completion (a throw on double-super / no new.target /
 * parent throw). `args` must stay valid and rooted for the whole construct.
 */
MalCompletion mal_vm_op_construct_super_arguments(
    MalVm *vm, MalValue parent, const MalValue *args, i32 arg_count, MalValue new_target,
    MalValue current_this, MalValue *this_out
);

/** `super(...args)`: mal_vm_op_construct_super_arguments over an argument array. */
MalCompletion mal_vm_op_construct_super(
    MalVm *vm, MalValue parent, MalValue arguments_array, MalValue new_target,
    MalValue current_this, MalValue *this_out
);

/** Construct before checking and binding the state shared by lexical super calls. */
MalCompletion mal_vm_op_construct_super_explicit(
    MalVm *vm, MalValue parent, MalValue arguments_array, MalValue new_target,
    MalValue state, MalValue state_key
);

void mal_vm_throw_this_before_super(MalVm *vm);

/**
 * GetThisBinding for a derived constructor: `this` is uninitialized (the EMPTY
 * sentinel) until super() binds it, and reading it before then is a ReferenceError.
 * Returns the binding, EMPTY on the throw path, which the caller ignores after
 * checking the completion. Inline, since every `this` read in a derived constructor
 * takes it.
 */
static inline MalValue mal_vm_op_get_this(MalVm *vm, MalValue this_value) {
    if (__builtin_expect(mal_value_is_empty(this_value), 0)) {
        mal_vm_throw_this_before_super(vm);
    }
    return this_value;
}

/**
 * The raw outcome of a derived constructor's return for the compiled [[Construct]]
 * seam: an explicit object or primitive stays distinguishable, while undefined becomes
 * the bound `this`, or EMPTY when super() never ran. The construct path raises the
 * errors either case calls for, so this never throws.
 */
static inline MalValue mal_vm_op_derived_construct_return(MalValue value, MalValue this_value) {
    return mal_value_is_undefined(value) ? this_value : value;
}

// The SSA compiler retains boxed with objects as lexical values and resolves
// each reference before performing GetBindingValue or SetMutableBinding.
MalValue mal_vm_with_object(MalVm *vm, MalValue value);
bool mal_vm_with_has_binding(MalVm *vm, MalValue object, MalValue name);
MalValue mal_vm_with_get_binding(MalVm *vm, MalValue object, MalValue name, bool strict);
void mal_vm_with_set_binding(MalVm *vm, MalValue object, MalValue name, MalValue value, bool strict);

/**
 * `with` statement support, shared by the interpreter op and the native backend.
 * Active objects are represented by per-activation object-environment nodes in
 * the ordinary environment chain, so the frame needs no parallel with-object
 * vector. `with_enter` validates the expression and returns the new environment.
 * `with_get`/`with_resolve_base` return the EMPTY sentinel on a miss so the caller
 * falls back to the static binding; `with_set` returns whether a binding was found.
 */
MalEnv *mal_vm_op_with_enter(MalVm *vm, MalEnv *parent, MalValue object,
    i32 function_index, i32 scope_index, i32 record_kind);
MalValue mal_vm_op_with_capture_object(MalEnv *env, i32 function_index, i32 scope_index, i32 record_kind);
MalValue mal_vm_op_with_get(MalVm *vm, MalEnv *env, i32 name_string_index, bool strict);
MalValue mal_vm_op_with_resolve_base(MalVm *vm, MalEnv *env, i32 name_string_index, MalValue *record_kind);
bool mal_vm_op_with_set(
    MalVm *vm, MalEnv *env, i32 name_string_index, MalValue value, bool strict);

/**
 * Resolve (creating if absent) a function's `.prototype` object — the parent of
 * instances built by [[Construct]]. Exposed for mal_vm_construct_value.
 */
MalValue mal_vm_function_prototype(MalVm *vm, MalValue function_value);

void mal_op_store_super_property(MalCallable *callable, const MalInstruction *instruction);

void mal_op_load_super_property(MalCallable *callable, const MalInstruction *instruction);

void mal_op_load_prototype(MalCallable *callable, const MalInstruction *instruction);

void mal_op_get_iterator(MalCallable *callable, const MalInstruction *instruction);

void mal_op_get_async_iterator(MalCallable *callable, const MalInstruction *instruction);

void mal_op_iterator_next(MalCallable *callable, const MalInstruction *instruction);

void mal_op_iterator_step(MalCallable *callable, const MalInstruction *instruction);

void mal_op_iterator_close(MalCallable *callable, const MalInstruction *instruction);

void mal_op_for_in_keys(MalCallable *callable, const MalInstruction *instruction);

// for-in enumeration key array for `source`; shared by the interpreter op and
// compiled code. On a proxy-trap exception sets vm->completion (caller checks).
MalValue mal_for_in_keys(MalVm *vm, MalValue source);

void mal_op_for_in_has(MalCallable *callable, const MalInstruction *instruction);

bool mal_for_in_has_slow(MalVm *vm, MalValue source, MalValue key);

/**
 * Whether `key` names an own property in a plain object's shape. Shape keys are
 * atoms, so a key that is not one answers false without a lookup; false is not a
 * miss, since overflow tables and the prototype chain are not consulted.
 */
static inline bool mal_vm_shape_has_own_key(const MalVm *vm, MalValue object, MalValue key) {
    if (!mal_value_is_heap_type(object, MAL_HEAP_OBJECT)) return false;
    const MalShape *shape = ((const MalObject *) mal_value_to_heap(object))->shape;
    if (shape->inline_count <= 8) {
        for (u32 i = 0; i < shape->inline_count; i++) {
            if (shape->props[i].key == key) return true;
        }
        return false;
    }
    if (vm->property_stub == nullptr) return false;
    const MalPropertyStubEntry *entry = &vm->property_stub[mal_stub_hash(shape, key)];
    return entry->shape == shape && entry->key == key;
}

static inline MalHasCacheRow *mal_vm_has_cache_row(MalVm *vm, const MalShape *shape, MalValue key) {
    uptr hash = ((uptr) shape >> 4) ^ ((uptr) key >> 3) * 0x9e3779b1u;
    return &vm->has_cache[(hash ^ hash >> 9) % MAL_HAS_CACHE_ROWS];
}

/** A cached `key in object` answer for a plain object: 1 or 0, or -1 when unknown. */
static inline i32 mal_vm_has_cached(MalVm *vm, MalValue object_value, MalValue key) {
    if (!mal_value_is_heap_type(object_value, MAL_HEAP_OBJECT)) return -1;
    const MalObject *object = (const MalObject *) mal_value_to_heap(object_value);
    const MalHasCacheRow *row = mal_vm_has_cache_row(vm, object->shape, key);
    if (row->shape != object->shape || row->key != key ||
        row->prototype != mal_object_prototype(object) ||
        row->epoch != vm->isolate->prototype_chain_epoch ||
        mal_object_overflow_may_hold(object, key)) {
        return -1;
    }
    MAL_PERF_COUNT(has_cache_hits);
    return row->present;
}

/** The `in` operator: a TypeError for a non-object right operand, else HasProperty. */
MalValue mal_vm_in_operator(MalVm *vm, MalValue key, MalValue object);

/**
 * `key in object` when the answer needs no user code or allocation: a present dense
 * Array element, a key in a plain object's shape, or a cached answer. Holes, other
 * receivers and keys that need conversion return false for `mal_vm_in_operator`.
 */
static inline bool mal_vm_try_binary_in_fast(
    MalVm *vm, MalValue key, MalValue object, MalValue *out
) {
    if (mal_value_is_int32(key) && mal_value_to_i32(key) >= 0 && mal_value_is_array_object(object) &&
        mal_array_object_dense_has(mal_value_to_array_object(object), (u32) mal_value_to_i32(key))) {
        *out = MAL_VALUE_TRUE;
        return true;
    }
    i32 present = mal_vm_shape_has_own_key(vm, object, key) ? 1 : mal_vm_has_cached(vm, object, key);
    if (present < 0) return false;
    *out = mal_value_new_boolean(present != 0);
    return true;
}

/** The leaf checks of a quickened BINARY operator; a constant `op` folds to its own. */
static inline bool mal_vm_try_binary_leaf(
    MalVm *vm, MalBinaryOp op, MalValue left, MalValue right, MalValue *out
) {
    if (op == MAL_BIN_IN) return mal_vm_try_binary_in_fast(vm, left, right, out);
    return mal_vm_try_binary_number_fast(op, left, right, out) ||
        mal_vm_try_binary_equality_fast(op, left, right, out);
}

// The shape owns this private array. Its identity proves all its keys still exist.
static inline bool mal_for_in_snapshot_holds(MalValue source, MalValue keys) {
    return mal_value_is_heap_type(source, MAL_HEAP_OBJECT) &&
        mal_value_to_object(source)->shape->for_in_keys == mal_value_to_array_object(keys);
}

/**
 * Whether a collected for-in key is still a property of `source` when its turn
 * comes; a key deleted earlier in the enumeration is skipped. A trap on a proxy
 * prototype can throw, which sets vm->completion (caller checks).
 */
static inline bool mal_for_in_has(MalVm *vm, MalValue source, MalValue key) {
    return mal_vm_shape_has_own_key(vm, source, key) || mal_for_in_has_slow(vm, source, key);
}

void mal_op_delete_property(MalCallable *callable, const MalInstruction *instruction);

void mal_op_define_accessor(MalCallable *callable, const MalInstruction *instruction);

void mal_op_define_property(MalCallable *callable, const MalInstruction *instruction);
void mal_op_set_function_name(MalCallable *callable, const MalInstruction *instruction);

void mal_op_create_private_name(MalCallable *callable, const MalInstruction *instruction);

void mal_op_create_private_names(MalCallable *callable, const MalInstruction *instruction);

void mal_op_define_private(MalCallable *callable, const MalInstruction *instruction);

void mal_op_init_private_fields(MalCallable *callable, const MalInstruction *instruction);

void mal_op_load_private(MalCallable *callable, const MalInstruction *instruction);

void mal_op_store_private(MalCallable *callable, const MalInstruction *instruction);

void mal_op_has_private(MalCallable *callable, const MalInstruction *instruction);

void mal_op_set_prototype(MalCallable *callable, const MalInstruction *instruction);

void mal_op_load_undeclared(MalCallable *callable, const MalInstruction *instruction);

void mal_op_load_global_property(MalCallable *callable, const MalInstruction *instruction);

void mal_op_store_global_property(MalCallable *callable, const MalInstruction *instruction);

void mal_op_init_global_vars(MalCallable *callable, const MalInstruction *instruction);

void mal_op_require_coercible(MalCallable *callable, const MalInstruction *instruction);
void mal_op_builtin_error(MalCallable *callable, const MalInstruction *instruction);
void mal_op_prepared_string_compare(MalCallable *callable, const MalInstruction *instruction);
void mal_op_precise_number_sum(MalCallable *callable, const MalInstruction *instruction);
void mal_op_string_concat_length(MalCallable *callable, const MalInstruction *instruction);
void mal_op_concat_strings(MalCallable *callable, const MalInstruction *instruction);
void mal_op_check_super_class(MalCallable *callable, const MalInstruction *instruction);

void mal_op_create_rest_arguments(MalCallable *callable, const MalInstruction *instruction);

// Rest-parameter array from `args[start..]`; shared by the interpreter op and
// compiled code.
MalValue mal_create_rest_arguments(MalVm *vm, const MalValue *args, i32 arg_count, i32 start);

void mal_op_array_rest(MalCallable *callable, const MalInstruction *instruction);

// Array-destructuring rest from `source[start..]`; shared by the interpreter op
// and compiled code. On null/undefined source or a throwing read sets
// vm->completion (caller checks).
MalValue mal_array_rest(MalVm *vm, MalValue source, u32 start);

void mal_op_create_array_from_iterable(
    MalCallable *callable, const MalInstruction *instruction);

void mal_op_copy_data_properties(MalCallable *callable, const MalInstruction *instruction);

void mal_op_merge_data_properties(MalCallable *callable, const MalInstruction *instruction);

// ---------------------------------------------------------------------------
// Compiled coroutines (native-backend generators & async). These have no
// interpreter counterpart: the interpreter drives GENERATOR_START/YIELD/AWAIT/
// RETURN inline in its dispatch loop, whereas a compiled coroutine is a single
// C function that suspends by returning and resumes by re-entry.
// ---------------------------------------------------------------------------

// Replacing suspended heap edges must retain the marker's previous snapshot.
void mal_coroutine_clear_snapshot(MalValue *registers, i32 slot_count, const u32 *trace_mask);

// GENERATOR_START: build the generator instance (prototype from callee.prototype,
// else the intrinsic generator/async-generator prototype) and allocate its snapshot.
// The caller publishes the live locals before returning the suspended generator.
MalGeneratorObject *mal_vm_op_generator_start_compiled(
    MalVm *vm, MalValue callee, i32 function_index, MalValue this_value, MalEnv *env,
    i32 register_count, const u32 *trace_mask, const MalValue *arguments, i32 argument_count,
    bool retain_arguments, i32 resume_ip, bool is_async_generator);

/** Resolve the instance prototype used when a generator activation starts. */
MalObject *mal_vm_generator_instance_prototype(
    MalVm *vm, MalValue callee, bool is_async_generator);

// YIELD (compiled): record the yielded value, resume registers, and resume IP on
// the coroutine, save the current env, mark SUSPENDED_YIELD, and (for an async
// generator) settle the front request, or for an async generator's `yield v`
// (await_operand) await v first. The compiled body then returns. A delegated
// result is a sync yield*'s inner result object, handed out unchanged.
void mal_vm_op_yield_compiled(
    MalVm *vm, MalGeneratorObject *generator, MalValue yielded, bool delegated_result,
    bool await_operand, i32 value_dst, i32 mode_dst, i32 resume_ip, i32 suspend_position_entry,
    MalEnv *env);

// TERMINAL_YIELD (compiled): preserve a final done:false result while completing
// the generator. The emitted caller unlinks its root frame, then releases storage.
void mal_vm_op_terminal_yield_compiled(
    MalVm *vm, MalGeneratorObject *generator, MalValue yielded);

// Coroutine RETURN (compiled): mark COMPLETED (before freeing, so the finalizer's
// suspended-only free avoids a double-free), free the register buffer, and route
// the value: an async generator settles its request, while a plain generator
// leaves it in a NORMAL completion for the .next() driver.
void mal_vm_op_coroutine_return_compiled(MalVm *vm, MalGeneratorObject *generator, MalValue value);

/** Create an async activation's result before executing its body. */
MalValue mal_vm_op_async_result_compiled(MalVm *vm);

/** Settle a compiled async activation, releasing its state if it suspended. */
void mal_vm_op_async_complete_compiled(
    MalVm *vm, MalAsyncFunctionState *state, MalValue promise, bool is_reject, MalValue value);

/** Materialize the activation only when its first await needs persistent storage. */
MalAsyncFunctionState *mal_vm_op_async_suspend_compiled(
    MalVm *vm, MalValue callee, i32 function_index, MalValue this_value, MalEnv *env,
    i32 register_count, const u32 *trace_mask, const MalValue *arguments, i32 argument_count,
    bool retain_arguments, MalValue promise);

// AWAIT (compiled): record the resume registers, resume point, and env on the
// async state, mark it suspended, then hook the settlement continuation on the
// awaited value (mal_async_function_await). Shared by async functions and async
// generators; the compiled body returns immediately after.
void mal_vm_op_await_compiled(
    MalVm *vm, MalHeapHeader *state, MalValue awaited, i32 value_dst, i32 mode_dst,
    i32 resume_ip, i32 suspend_position_entry, MalEnv *env);

// AWAIT (compiled) of a for-await request that mal_async_iterator_next_awaited
// bound to this state: suspend as mal_vm_op_await_compiled does; the request's
// settlement queues the resumption.
void mal_vm_op_await_bound_compiled(
    MalVm *vm, MalHeapHeader *state, i32 value_dst, i32 mode_dst, i32 resume_ip,
    i32 suspend_position_entry, MalEnv *env);

// A throw during parameter initialization propagates before a generator exists.
// A resumed generator releases its frame and an async generator rejects its request.
void mal_vm_op_coroutine_throw_compiled(MalVm *vm, MalGeneratorObject *generator);

typedef enum MalNumericSortComparison {
    MAL_NUMERIC_SORT_FALLBACK,
    MAL_NUMERIC_SORT_COMPLETE,
    MAL_NUMERIC_SORT_THROW,
} MalNumericSortComparison;

// The pair check admits mixed arrays without assuming their other elements are numeric.
static inline MalNumericSortComparison mal_vm_try_numeric_sort_comparison(
    MalVm *vm, MalValue compare, MalValue left, MalValue right, f64 *out
) {
    MalExactScriptCall *exact = vm->exact_script_call;
    if (exact == nullptr || exact->callee != compare ||
        exact->numeric_sort_comparator == nullptr ||
        !mal_ops_is_number(left) || !mal_ops_is_number(right)) return MAL_NUMERIC_SORT_FALLBACK;
#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, compare));
#endif
    MAL_PERF_COUNT(direct_entry_hits);
    MAL_PERF_COUNT(numeric_sort_callback_calls);
    f64 result = exact->numeric_sort_comparator(vm,
        mal_vm_callee_this(vm, &vm->runtime_image->functions[exact->function_index], MAL_VALUE_UNDEFINED),
        mal_ops_number_as_f64(left), mal_ops_number_as_f64(right), exact->env, compare);
#if MAL_REALMS
    mal_vm_realm_switch_to(vm, saved_realm);
#endif
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_NUMERIC_SORT_THROW;
    *out = isnan(result) ? 0 : result;
    return MAL_NUMERIC_SORT_COMPLETE;
}

MalCompletion mal_builtin_sort_numeric(
    MalVm *vm, bool copy, bool via_call, i32 function_index,
    MalNumericSortComparator comparator, MalNumericSortKernel kernel,
    MalRecordSortKernel record_kernel,
    MalString *const *field_keys, u32 field_count, MalValue callee,
    MalValue receiver, const MalValue *args, i32 arg_count);

/** Elements each sort block orders by insertion before the merges start. */
#define MAL_SORT_INSERTION_BLOCK 8u
#define MAL_SORT_LINEAR_INSERTION_BLOCK 16u
#define MAL_SORT_BINARY_INSERTION_MIN 128u

/**
 * Stable merge sort of predecoded keys under a comparator leaf, which cannot run
 * JavaScript, collect or throw. It makes the generic sort's decisions, which an
 * inconsistent comparator can observe: insertion within blocks, then bottom-up
 * merges that skip already ordered halves and stage only the left half. Generated
 * code instantiates it once per leaf so the comparison compiles into the loops.
 * `KEYS` holds 2 * count keys; merging decoded keys keeps value decoding off the
 * merge's serial chain.
 */
#define MAL_LEAF_MERGE_SORT_BODY(KEY_TYPE, COMPARE, KEYS) do { \
    bool binary_insertion = count >= MAL_SORT_BINARY_INSERTION_MIN; \
    u32 insertion_block = binary_insertion ? MAL_SORT_INSERTION_BLOCK : MAL_SORT_LINEAR_INSERTION_BLOCK; \
    bool descending_blocks = count > insertion_block; \
    for (u32 low = 0, high; low < count; low = high) { \
        high = count - low < insertion_block ? count : low + insertion_block; \
        u32 sorted = low + 1; \
        if (sorted == high) { descending_blocks = false; continue; } \
        MAL_PERF_COUNT(numeric_sort_callback_calls); \
        bool descending = COMPARE(KEYS[low], KEYS[sorted]) > 0; \
        for (sorted++; sorted < high; sorted++) { \
            MAL_PERF_COUNT(numeric_sort_callback_calls); \
            if ((COMPARE(KEYS[sorted - 1], KEYS[sorted]) > 0) != descending) break; \
        } \
        descending_blocks = descending_blocks && descending && sorted == high; \
        if (descending_blocks && low > 0) { \
            /* Reversal left the prior run's original last key at its first slot. */ \
            MAL_PERF_COUNT(numeric_sort_callback_calls); \
            descending_blocks = COMPARE(KEYS[low - insertion_block], KEYS[low]) > 0; \
        } \
        if (descending) { \
            for (u32 left = low, right = sorted - 1; left < right; left++, right--) { \
                MalValue value = values[left]; \
                values[left] = values[right]; \
                values[right] = value; \
                KEY_TYPE key = KEYS[left]; \
                KEYS[left] = KEYS[right]; \
                KEYS[right] = key; \
            } \
        } \
        for (u32 index = sorted; index < high; index++) { \
            MalValue value = values[index]; \
            KEY_TYPE key = KEYS[index]; \
            if (!binary_insertion) { \
                u32 hole = index; \
                while (hole > low) { \
                    MAL_PERF_COUNT(numeric_sort_callback_calls); \
                    if (!(COMPARE(KEYS[hole - 1], key) > 0)) break; \
                    values[hole] = values[hole - 1]; \
                    KEYS[hole] = KEYS[hole - 1]; \
                    hole--; \
                } \
                values[hole] = value; \
                KEYS[hole] = key; \
                continue; \
            } \
            MAL_PERF_COUNT(numeric_sort_callback_calls); \
            /* A NaN order is a tie, including at the insertion boundary. */ \
            if (!(COMPARE(KEYS[index - 1], key) > 0)) continue; \
            u32 lower = low, upper = index - 1; \
            while (lower < upper) { \
                u32 middle = lower + (upper - lower) / 2; \
                MAL_PERF_COUNT(numeric_sort_callback_calls); \
                if (COMPARE(KEYS[middle], key) > 0) upper = middle; \
                else lower = middle + 1; \
            } \
            for (u32 hole = index; hole > lower; hole--) { \
                values[hole] = values[hole - 1]; \
                KEYS[hole] = KEYS[hole - 1]; \
            } \
            values[lower] = value; \
            KEYS[lower] = key; \
        } \
    } \
    KEY_TYPE *left_keys = KEYS + count; \
    if (descending_blocks) { \
        u32 output = 0; \
        for (u32 end = count; end > 0;) { \
            u32 start = (end - 1) / insertion_block * insertion_block; \
            u32 length = end - start; \
            memcpy(scratch + output, values + start, sizeof(MalValue) * length); \
            memcpy(left_keys + output, KEYS + start, sizeof(KEY_TYPE) * length); \
            output += length; \
            end = start; \
        } \
        memcpy(values, scratch, sizeof(MalValue) * count); \
        memcpy(KEYS, left_keys, sizeof(KEY_TYPE) * count); \
    } \
    for (u32 width = insertion_block; !descending_blocks && width < count; width *= 2) { \
        for (u32 low = 0, high; count - low > width; low = high) { \
            u32 middle = low + width; \
            high = count - middle > width ? middle + width : count; \
            MAL_PERF_COUNT(numeric_sort_callback_calls); \
            if (!(COMPARE(KEYS[middle - 1], KEYS[middle]) > 0)) continue; \
            u32 length = middle - low; \
            memcpy(scratch, values + low, sizeof(MalValue) * length); \
            memcpy(left_keys, KEYS + low, sizeof(KEY_TYPE) * length); \
            u32 left = 0; \
            u32 right = middle; \
            u32 out = low; \
            while (left < length && right < high) { \
                MAL_PERF_COUNT(numeric_sort_callback_calls); \
                /* Merge decisions on unsorted input are unpredictable; select instead of branching. */ \
                bool take_right = COMPARE(left_keys[left], KEYS[right]) > 0; \
                values[out] = take_right ? values[right] : scratch[left]; \
                KEYS[out] = take_right ? KEYS[right] : left_keys[left]; \
                out++; \
                right += take_right; \
                left += !take_right; \
            } \
            memcpy(values + out, scratch + left, sizeof(MalValue) * (length - left)); \
            memcpy(KEYS + out, left_keys + left, sizeof(KEY_TYPE) * (length - left)); \
        } \
        if (width > count / 2) break; \
    } \
} while (0)

static inline __attribute__((always_inline)) void mal_numeric_leaf_merge_sort(
    MalValue *values, MalValue *scratch, f64 *keys, u32 count,
    f64 (*compare)(f64 left, f64 right)
) {
    for (u32 index = 0; index < count; index++) keys[index] = mal_ops_number_as_f64(values[index]);
    MAL_LEAF_MERGE_SORT_BODY(f64, compare, keys);
}

/** Below this many elements the merge beats the radix passes' fixed cost. */
#define MAL_NUMERIC_RADIX_SORT_MIN 128u

typedef struct {
    u32 field;
    bool descending;
} MalNumericSortKeyOrder;

/**
 * Stable lexicographic order over interleaved Number keys. Key priority follows
 * `key_order`; equal Numbers, including signed zeros, retain their input order.
 * Returns false without moving values for a NaN key or unavailable pass storage.
 */
bool mal_numeric_radix_sort(
    MalValue *values, MalValue *scratch, const f64 *keys, u32 count,
    u32 stride, const MalNumericSortKeyOrder *key_order, u32 key_count);

/**
 * Sort kernel for a leaf that returns `a - b` (or `b - a`) of its two Numbers. Without
 * NaN keys that comparator is a consistent total preorder in which only equal Numbers
 * tie, so the stable radix order is the order the merge would produce.
 */
static inline __attribute__((always_inline)) void mal_numeric_difference_sort(
    MalValue *values, MalValue *scratch, f64 *keys, u32 count, bool descending,
    f64 (*compare)(f64 left, f64 right)
) {
    for (u32 index = 0; index < count; index++) keys[index] = mal_ops_number_as_f64(values[index]);
    MalNumericSortKeyOrder key_order = {.field = 0, .descending = descending};
    if (count >= MAL_NUMERIC_RADIX_SORT_MIN &&
        mal_numeric_radix_sort(values, scratch, keys, count, 1, &key_order, 1)) {
        return;
    }
    MAL_LEAF_MERGE_SORT_BODY(f64, compare, keys);
}
