#pragma once

#include "./defaults.h"
#include "intrinsics.h"
#include "value_ops.h"

/**
 * Create the Object constructor and install the Object builtins on the
 * constructor and %Object.prototype%.
 */
void mal_builtin_object_install(MalVm *vm);

bool mal_builtin_object_create_matches(MalVm *vm, MalValue callee);

/** Object.assign with an unobservable fresh ordinary target and one source. */
MalValue mal_builtin_object_assign_fresh(MalVm *vm, MalValue source);
/**
 * How the names of a literal got onto a target that had none of them. While no prototype changes, they
 * do the same to the next target of this kind, shape and prototype. Zero before the first time.
 */
typedef struct MalAssignedNames {
    const MalShape *before;
    MalShape *after;
    const MalObject *prototype;
    u64 epoch;
    MalHeapType target_type;
    u8 attempts;
} MalAssignedNames;
/**
 * Assigns normal sources before the final source's pre-evaluated keys and values, each `stride` apart. With
 * `learned`, the keys are the same every time and next to each other, and so are the values.
 */
MalValue mal_builtin_object_assign_literal(
    MalVm *vm, const MalValue *args, i32 prefix,
    const MalValue *keys, const MalValue *values, i32 count, i32 stride, MalAssignedNames *learned);

/** Pure SameValue comparison after the locked Object.is property seam. */

extern const MalNativeFunctionCallback mal_builtin_object_is_callback;

/** Exact Object.keys invocation after the locked namespace/property seam. */
MalValue mal_builtin_object_keys_known(
    MalVm *vm, const MalValue *args, i32 arg_count
);

MalValue mal_builtin_object_has_own_property_known(MalVm *vm, MalValue receiver, MalValue key);

/** EnumerableOwnProperties(target, key+value) as an array of [key, value] arrays. */
MalValue mal_builtin_object_enumerable_entries(MalVm *vm, MalValue target);

typedef enum MalObjectEnumerationKind {
    MAL_OBJECT_ENUMERATION_KEYS,
    MAL_OBJECT_ENUMERATION_VALUES,
    MAL_OBJECT_ENUMERATION_ENTRIES,
    MAL_OBJECT_ENUMERATION_NAMES,
    MAL_OBJECT_ENUMERATION_SYMBOLS,
    MAL_OBJECT_ENUMERATION_OWN_KEYS,
} MalObjectEnumerationKind;

// Counts without allocation or user code; a decline leaves the original call untouched.
/**
 * What the call `callee(target)` gives when that is `Object.keys` of an object whose shape
 * has the answer: a list that others have too, for iterating at once and nothing else.
 */
MalArrayObject *mal_builtin_object_keys_shared(MalVm *vm, MalValue callee, MalValue target);
bool mal_builtin_object_keys_array(MalVm *vm, MalValue callee, MalValue target, MalValue *out);

bool mal_builtin_object_enumeration_count(MalValue callee, MalValue target, bool locked, MalObjectEnumerationKind kind, u32 *count_out);

// Caller-owned roots retain eager values; true may carry a pending getter throw, false has no effects.
bool mal_builtin_object_enumeration_snapshot(MalVm *vm, MalValue callee, MalValue target, bool locked, MalObjectEnumerationKind kind, MalValue *elements, u32 capacity, u32 *count_out);

/**
 * Object.prototype.toString: the "[object Tag]" fallback, also used by
 * builtins that delegate to it for non-array receivers.
 */
MalValue mal_builtin_object_prototype_to_string(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee);

/**
 * FromPropertyDescriptor: build the { value/get/set, writable, enumerable,
 * configurable } plain object for a resolved descriptor. Shared by
 * Object.getOwnPropertyDescriptor(s) and Reflect.getOwnPropertyDescriptor.
 */
MalValue mal_builtin_object_descriptor_object(MalVm *vm, MalPropertyDesc desc);

/** Parsed ToPropertyDescriptor result, including field presence. */
typedef struct MalPropertyDescriptorParse {
    bool has_value, has_writable, has_get, has_set, has_enumerable, has_configurable;
    MalPropertyDesc desc;
} MalPropertyDescriptorParse;

/**
 * Spec ToPropertyDescriptor over any object, using proxy-aware HasProperty/Get
 * in field order. Returns false with an abrupt completion left on the VM.
 */
bool mal_builtin_object_to_property_descriptor(
    MalVm *vm, MalValue descriptor, MalPropertyDescriptorParse *out);

/** Create a plain descriptor object containing exactly the parsed fields. */
MalValue mal_builtin_object_parsed_descriptor_object(
    MalVm *vm, const MalPropertyDescriptorParse *parsed);

/**
 * The spec [[DefineOwnProperty]] path shared by Object.defineProperty and
 * Reflect.defineProperty: ToPropertyDescriptor(descriptor_value) (which may
 * throw, leaving a pending completion + returning REJECTED) then define on the
 * target, returning APPLIED / REJECTED. Reflect maps the result to a boolean;
 * Object.defineProperty turns a plain REJECTED into a thrown TypeError.
 */
MalDefineOwnStatus mal_builtin_object_try_define(MalVm *vm, MalObject *target, MalKey key, MalValue descriptor_value);

/** Defines from a private descriptor literal encoded in argument order. */
MalValue mal_builtin_object_define_property_fields(MalVm *vm, const MalValue *args, i32 count, u32 recipe);
bool mal_builtin_object_define_property_matches(MalVm *vm, MalValue callee);
MalValue mal_builtin_object_materialize_descriptor(MalVm *vm, u32 recipe, const MalValue *values, i32 count);

/** Apply an already converted internal property descriptor to a non-Proxy target. */
MalDefineOwnStatus mal_builtin_object_try_define_parsed(
    MalVm *vm, MalObject *target, MalKey key,
    const MalPropertyDescriptorParse *parsed);

/** Dispatch [[DefineOwnProperty]] with an already converted descriptor. */
bool mal_builtin_object_define_own_property_parsed(
    MalVm *vm, MalValue target, MalKey key,
    const MalPropertyDescriptorParse *parsed);

/**
 * ToObject for a primitive: wrap a string/number/boolean/symbol/bigint in its
 * matching wrapper object (undefined/null/object return undefined). Used by the
 * sloppy-mode this-binding (OrdinaryCallBindThis) and Object.prototype methods.
 */
MalValue mal_builtin_object_box_primitive(MalVm *vm, MalValue value);

/** Shared SetIntegrityLevel implementation used by Object.freeze/seal and Realm init. */
bool mal_builtin_object_set_integrity(
    MalVm *vm, MalValue target, bool clear_writable);
