#pragma once

#include "./defaults.h"
#include "function_object.h"
#include "object.h"

/**
 * A compact cell: the prototype word, then the `length` and `name` fields, then the
 * bound state and the bound arguments. Property growth moves the fields out of the
 * cell, as for any compact object whose inline payload is full.
 */
typedef struct MalBoundFunctionObject {
    MalObject object;
    MalObject *prototype;
    MalValue metadata[2];
    /** At the same offset as that of a `MalFunctionObject`. */
    uptr negated_call_entry;
    MalValue target;
    MalValue bound_this;
    i32 bound_count;
} MalBoundFunctionObject;

static_assert(sizeof(MalBoundFunctionObject) <= 72,
              "bound function outgrew its packed layout");

/** [[BoundArguments]], coallocated after the cell. */
static inline MalValue *mal_bound_function_object_args(const MalBoundFunctionObject *bound) {
    return (MalValue *) (bound + 1);
}

#define MAL_BOUND_INLINE_ARGS 16

/**
 * Result of unwrapping a (possibly nested) bound function chain into a direct
 * callee, this value and argument list.
 */
typedef struct MalBoundResolution {
    MalValue callee;
    MalValue this_value;
    const MalValue *args;
    i32 arg_count;

    /**
     * Owned merged-argument storage when bound arguments were prepended, to be
     * freed by the caller after the call. Null for input aliases and inline merges.
     */
    MalValue *owned_args;
    /** Whether `args` contains a merged bound-argument list. */
    bool args_merged;
} MalBoundResolution;

/** Allocate a bound function with its arguments and any metadata already read. */
static inline __attribute__((always_inline)) MalBoundFunctionObject *mal_bound_function_object_allocate(
    MalHeap *heap,
    MalObject *prototype,
    MalValue target,
    MalValue bound_this,
    const MalValue *bound_args,
    i32 bound_count,
    MalShape *metadata_shape,
    MalValue length,
    MalValue name
) {
    assert(metadata_shape == nullptr || metadata_shape->inline_count == 2);
    MalBoundFunctionObject *bound = mal_heap_alloc_uninitialized(
        heap,
        sizeof(MalBoundFunctionObject) + (usize) bound_count * sizeof(MalValue),
        MAL_HEAP_BOUND_FUNCTION_OBJECT);
    mal_heap_copy_payload(&bound->object, &(MalObject) {
        .extensible = true,
        .storage_kind = MAL_OBJECT_COMPACT,
        // The metadata fields follow; bound state after them must never be grown into.
        .inline_payload_eights = 2,
        .slot_capacity = metadata_shape != nullptr ? 2 : 0,
        .shape_word = mal_object_shape_word(
            metadata_shape != nullptr ? metadata_shape : mal_shape_root(heap), MAL_OBJECT_COMPACT),
    }, sizeof(MalObject));
    bound->prototype = prototype;
    mal_object_mark_as_prototype(prototype);
    bound->metadata[0] = length;
    bound->metadata[1] = name;
    bound->negated_call_entry = mal_shared_call_entries.bound;
    bound->target = target;
    bound->bound_this = bound_this;
    bound->bound_count = bound_count;
    MalValue *args = mal_bound_function_object_args(bound);
    for (i32 i = 0; i < bound_count; i++) {
        args[i] = bound_args[i];
    }
    return bound;
}

/** Allocate a bound function whose metadata can be installed after reading the target. */
static inline __attribute__((always_inline)) MalBoundFunctionObject *mal_bound_function_object_new(
    MalHeap *heap,
    MalObject *prototype,
    MalValue target,
    MalValue bound_this,
    const MalValue *bound_args,
    i32 bound_count
) {
    // Concurrent helpers may read spare slots, which must not hold stale heap bytes.
    return mal_bound_function_object_allocate(heap, prototype, target, bound_this, bound_args, bound_count,
        nullptr, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED);
}

/**
 * Install the bound function's `length`, then `name`, in its inline fields. `shape` is
 * the heap's shared function metadata shape: both configurable, neither writable nor
 * enumerable.
 */
static inline __attribute__((always_inline)) void mal_bound_function_object_init_metadata(
    MalBoundFunctionObject *bound,
    MalShape *shape,
    MalValue length,
    MalValue name
) {
    MalObject *object = &bound->object;
    assert(mal_object_shape(object)->inline_count == 0 && object->slot_capacity == 0);
    assert(shape->inline_count == 2);
    object->slot_capacity = 2;
    mal_object_set_shape(object, shape);
    bound->metadata[0] = length;
    bound->metadata[1] = name;
    // Reading the target's metadata can run user code and collect after the bound
    // cell was allocated, so it may already be old when these slots are installed.
    mal_gc_card(&object->header, length);
    mal_gc_card(&object->header, name);
}

/**
 * Unwrap a bound function chain, prepending each level's bound arguments.
 *
 * When use_bound_this is false (construct semantics) the bound this values
 * are ignored and the input this value is kept.
 */
MalBoundResolution mal_bound_function_object_resolve(
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count,
    bool use_bound_this,
    MalValue *inline_args,
    i32 inline_capacity
);

/**
 * The new.target that a bound chain's [[Construct]] forwards to its final target:
 * each level whose bound function equals new.target replaces it with that level's target.
 */
MalValue mal_bound_function_object_new_target(MalValue callee, MalValue new_target);
