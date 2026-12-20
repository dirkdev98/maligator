#pragma once

#include "./defaults.h"
#include "intrinsics.h"
#include "perf_stats.h"
#include "value_ops.h"
#include "vm.h"

#include <math.h>

/** Builtin Array.prototype.values callback used by guarded iterator fast paths. */

/**
 * Create the Array constructor and install the Array builtins on the
 * constructor and %Array.prototype%.
 */
void mal_builtin_array_install(MalVm *vm);

/** Numeric SameValueZero search using the runtime's vectorized word scan. */
bool mal_builtin_array_dense_numeric_includes(
    const MalArrayObject *array, MalValue search, u32 start);

/**
 * An exact loaded includes method can search an ordinary dense Array without a
 * native call frame. Numeric fromIndex cannot reenter; all coercing inputs and
 * indexed prototype changes retain the generic algorithm.
 */
static inline bool mal_builtin_array_includes_try(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue search,
    MalValue from_index, bool *out
) {
    if (callee != vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE_INCLUDES] ||
        !mal_value_is_array_object(receiver) ||
        vm->semantic_epochs.array_elements != MAL_SEMANTIC_EPOCH_INITIAL) {
        MAL_PERF_COUNT(array_includes_direct_fallbacks);
        return false;
    }
    const MalArrayObject *array = mal_value_to_array_object(receiver);
    if (array->dense_deopted || mal_object_prototype(&array->object) !=
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE])) {
        MAL_PERF_COUNT(array_includes_direct_fallbacks);
        return false;
    }
    u32 length = array->length;
    // Includes returns before coercing fromIndex when the snapped length is zero.
    if (length == 0) {
        *out = false;
        MAL_PERF_COUNT(array_includes_direct_hits);
        return true;
    }
    f64 relative = 0;
    if (!mal_value_is_undefined(from_index)) {
        if (!mal_ops_is_number(from_index)) {
            MAL_PERF_COUNT(array_includes_direct_fallbacks);
            return false;
        }
        relative = trunc(mal_ops_number_as_f64(from_index));
    }
    MAL_PERF_COUNT(array_includes_direct_hits);
    if (relative >= (f64) length) {
        *out = false;
        return true;
    }
    if (relative < 0) relative += (f64) length;
    u32 start = relative > 0 ? (u32) relative : 0;
    if (mal_ops_is_number(search) && array->dense_count >= 8) {
        *out = mal_builtin_array_dense_numeric_includes(array, search, start);
        return true;
    }
    u32 end = array->dense_count < length ? array->dense_count : length;
    for (u32 index = start; index < end; index++) {
        MalValue element = array->elements[index];
        if (mal_value_is_array_hole(element)) element = MAL_VALUE_UNDEFINED;
        if (mal_ops_strict_equal_bool(element, search) ||
            (mal_value_is_nan(element) && mal_value_is_nan(search))) {
            *out = true;
            return true;
        }
    }
    *out = end < length && mal_value_is_undefined(search);
    return true;
}

/** Strict numeric search using the runtime's vectorized word scan; -1 when absent. */
MalValue mal_builtin_array_dense_numeric_index_of(
    const MalArrayObject *array, MalValue search, u32 start);

/**
 * An exact loaded indexOf method can search an ordinary dense Array without a native
 * call frame, as includes does. Holes are absent while the prototype chain holds no
 * elements, so they are skipped; a coercing fromIndex keeps the generic algorithm.
 */
static inline bool mal_builtin_array_index_of_try(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue search,
    MalValue from_index, MalValue *out
) {
    if (callee != vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE_INDEX_OF] ||
        !mal_value_is_array_object(receiver) ||
        vm->semantic_epochs.array_elements != MAL_SEMANTIC_EPOCH_INITIAL) {
        MAL_PERF_COUNT(array_index_of_direct_fallbacks);
        return false;
    }
    const MalArrayObject *array = mal_value_to_array_object(receiver);
    if (array->dense_deopted || mal_object_prototype(&array->object) !=
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE])) {
        MAL_PERF_COUNT(array_index_of_direct_fallbacks);
        return false;
    }
    u32 length = array->length;
    // indexOf returns before coercing fromIndex when the snapped length is zero.
    if (length == 0) {
        *out = mal_value_from_i32(-1);
        MAL_PERF_COUNT(array_index_of_direct_hits);
        return true;
    }
    f64 relative = 0;
    if (!mal_value_is_undefined(from_index)) {
        if (!mal_ops_is_number(from_index)) {
            MAL_PERF_COUNT(array_index_of_direct_fallbacks);
            return false;
        }
        f64 number = mal_ops_number_as_f64(from_index);
        relative = number != number ? 0 : trunc(number);
    }
    MAL_PERF_COUNT(array_index_of_direct_hits);
    if (relative >= (f64) length) {
        *out = mal_value_from_i32(-1);
        return true;
    }
    if (relative < 0) relative += (f64) length;
    u32 start = relative > 0 ? (u32) relative : 0;
    if (mal_ops_is_number(search) && array->dense_count >= 8) {
        *out = mal_builtin_array_dense_numeric_index_of(array, search, start);
        return true;
    }
    u32 end = array->dense_count < length ? array->dense_count : length;
    for (u32 index = start; index < end; index++) {
        MalValue element = array->elements[index];
        if (!mal_value_is_array_hole(element) && mal_ops_strict_equal_bool(element, search)) {
            *out = mal_value_from_u32(index);
            return true;
        }
    }
    *out = mal_value_from_i32(-1);
    return true;
}

/** Strict reverse numeric search through the runtime's vectorized word scan. */
MalValue mal_builtin_array_dense_numeric_last_index_of(
    const MalArrayObject *array, MalValue search, u32 start);

/**
 * The captured intrinsic can search an ordinary Array without a native frame.
 * Presence of fromIndex matters: omission starts at the end, undefined at zero.
 */
static inline bool mal_builtin_array_last_index_of_try(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue search,
    MalValue from_index, bool has_from_index, MalValue *out
) {
    if (callee != vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE_LAST_INDEX_OF] ||
        !mal_value_is_array_object(receiver) ||
        vm->semantic_epochs.array_elements != MAL_SEMANTIC_EPOCH_INITIAL) {
        MAL_PERF_COUNT(array_last_index_of_direct_fallbacks);
        return false;
    }
    const MalArrayObject *array = mal_value_to_array_object(receiver);
    if (array->dense_deopted || mal_object_prototype(&array->object) !=
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE])) {
        MAL_PERF_COUNT(array_last_index_of_direct_fallbacks);
        return false;
    }
    u32 length = array->length;
    if (length == 0) {
        *out = mal_value_from_i32(-1);
        MAL_PERF_COUNT(array_last_index_of_direct_hits);
        return true;
    }
    f64 relative = (f64) length - 1;
    if (has_from_index) {
        if (mal_value_is_undefined(from_index)) relative = 0;
        else {
            if (!mal_ops_is_number(from_index)) {
                MAL_PERF_COUNT(array_last_index_of_direct_fallbacks);
                return false;
            }
            f64 number = mal_ops_number_as_f64(from_index);
            relative = number != number ? 0 : trunc(number);
        }
    }
    MAL_PERF_COUNT(array_last_index_of_direct_hits);
    if (relative < 0) relative += (f64) length;
    if (relative < 0 || array->dense_count == 0) {
        *out = mal_value_from_i32(-1);
        return true;
    }
    u32 start = relative < (f64) length ? (u32) relative : length - 1;
    if (mal_ops_is_number(search) && array->dense_count >= 8) {
        *out = mal_builtin_array_dense_numeric_last_index_of(array, search, start);
        return true;
    }
    u32 end = array->dense_count < length ? array->dense_count : length;
    u32 index = start < end ? start : end - 1;
    for (;;) {
        MalValue element = array->elements[index];
        if (!mal_value_is_array_hole(element) && mal_ops_strict_equal_bool(element, search)) {
            *out = mal_value_from_u32(index);
            return true;
        }
        if (index == 0) break;
        index--;
    }
    *out = mal_value_from_i32(-1);
    return true;
}

/**
 * Spec-flavored HasProperty + Get for an element, walking the prototype chain
 * and invoking accessor getters. Strings expose their code units; other
 * primitives have no elements. Returns false for holes and for getters that
 * threw; the latter leaves the throw completion on the vm.
 */
bool mal_builtin_array_try_get(MalVm *vm, MalValue this_value, u32 index, MalValue *out);

/**
 * Spec-shaped length read for generic array iteration: any receiver except
 * null and undefined is accepted, and the length is read through a
 * u32-clamped ToLength. Strings answer their code unit count, other
 * primitives carry no elements. Returns false after throwing.
 */
bool mal_builtin_array_this_length(MalVm *vm, MalValue this_value, u32 *length_out);

/** Array literal spread semantics with a packed ordinary-Array fast path. */
MalValue mal_builtin_array_from_iterable(MalVm *vm, MalValue source);

/**
 * An Array literal up to and including its first spread: the already evaluated
 * `prefix` elements, then every value `source` iterates. `reserve` is the count of
 * elements the literal appends after the spread, so they land in reserved capacity.
 */
MalValue mal_builtin_array_from_spread_literal(
    MalVm *vm, MalValue source, MalValue *prefix, u32 prefix_count, u32 reserve);

/**
 * Whether `callee.call(receiver, ...)` is the realm's own `Array.from` on its own
 * Array constructor, so that the result is a fresh Array holding only what the
 * mapper returned.
 */
bool mal_builtin_array_from_is_realm_own(const MalVm *vm, MalValue callee, MalValue receiver);

/** Side-effect-free exact Array.prototype.map + default species guard. */
bool mal_builtin_array_exact_map_guard(
    MalVm *vm, MalValue callee, MalValue receiver);
bool mal_builtin_array_default_map_guard(MalVm *vm, MalValue receiver);

/**
 * Guarded native-backend dispatch for a direct `.push(...)` site. A fully intact
 * intrinsic method on an eligible ordinary dense Array appends directly; every
 * guard miss uses the ordinary per-site cached call path unchanged.
 */
MalCompletion mal_builtin_array_push_direct(
    MalVm *vm,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count,
    bool *exact_hit_out
);

/**
 * Guarded dispatch for a direct `.pop()`, `.shift()` or `.unshift(...)` site.
 * The intrinsic method on an ordinary dense Array whose prototype chain holds no
 * indexed properties applies its dense fast path; any other case returns false
 * without mutating, and the `_direct` entry then makes the ordinary cached call.
 */
bool mal_builtin_array_deque_try_direct(
    MalVm *vm,
    MalGuardedBuiltinCallOp operation,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count,
    MalValue *result_out
);

MalCompletion mal_builtin_array_deque_direct(
    MalVm *vm,
    MalGuardedBuiltinCallOp operation,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
);

MalValue mal_builtin_array_pop(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 count, MalValue new_target, MalValue callee
);

static inline __attribute__((always_inline)) bool mal_builtin_array_pop_dense(
    MalArrayObject *array, MalValue *out
) {
    // An own data tail shadows every inherited index. A shifted buffer can
    // require compaction when its last element is removed.
    if (array->length_writable && array->dense_elements_configurable &&
        !array->object.is_prototype && !array->dense_has_head &&
        array->length != 0 && array->dense_count == array->length) {
        u32 index = array->length - 1;
        MalValue value = array->elements[index];
        if (!mal_value_is_array_hole(value)) {
            mal_array_object_remove_dense_tail(array, index, value);
            MAL_PERF_COUNT(array_deque_direct_hits);
            *out = value;
            return true;
        }
    }
    return false;
}

static inline __attribute__((always_inline)) MalCompletion mal_builtin_array_pop_direct(
    MalVm *vm, MalValue callee, MalValue receiver,
    const MalValue *args, i32 count
) {
    MalValue out;
    if (mal_value_is_array_object(receiver) &&
        mal_value_is_native_function_object(callee) &&
        mal_native_function_object_callback(mal_value_to_native_function_object(callee)) == mal_builtin_array_pop &&
        mal_builtin_array_pop_dense(mal_value_to_array_object(receiver), &out)) {
        return (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = out};
    }
    return mal_builtin_array_deque_direct(vm, MAL_GUARDED_BUILTIN_ARRAY_POP, callee, receiver, args, count);
}

/**
 * The `__arrayIterationEligible` guard over its four arguments: the loaded
 * method, the receiver, the method id and a callable. Side-effect free.
 */
bool mal_builtin_array_iteration_eligible_values(MalVm *vm, const MalValue *args);

#define MAL_BUILTIN_ARRAY_ITERATION_METHOD_COUNT 12
/** The builtin each `__arrayIterationEligible` method id stands for. */
extern MalNativeFunctionCallback const
    mal_builtin_array_iteration_callbacks[MAL_BUILTIN_ARRAY_ITERATION_METHOD_COUNT];
/** Whether ArraySpeciesCreate on an exact Array receiver builds a plain Array. */
bool mal_builtin_array_default_species(MalVm *vm, MalValue receiver);

/**
 * mal_builtin_array_iteration_eligible_values over separate operands, for generated
 * code: a constant method id folds to one callback comparison.
 */
static inline __attribute__((always_inline)) bool mal_builtin_array_iteration_eligible_known(
    MalVm *vm, MalValue method, MalValue receiver, MalValue method_id, MalValue callback
) {
    f64 id = mal_ops_number_as_f64(method_id);
    if (!mal_value_is_array_object(receiver) || !mal_value_is_native_function_object(method) ||
        !mal_value_is_callable(callback) ||
        !(id >= 0 && id < MAL_BUILTIN_ARRAY_ITERATION_METHOD_COUNT)) {
        return false;
    }
    u32 index = (u32) id;
    MalValue prototype = vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE];
    const MalObject *array = &mal_value_to_array_object(receiver)->object;
    if (!mal_value_is_object(prototype) || mal_object_prototype(array) != mal_value_to_object(prototype) ||
        mal_native_function_object_callback(mal_value_to_native_function_object(method)) !=
            mal_builtin_array_iteration_callbacks[index]) {
        return false;
    }
#if MAL_REALMS
    if (mal_vm_callee_realm(vm, method) != vm->current_realm) return false;
#endif
    // map, filter and flatMap build their result with ArraySpeciesCreate.
    if (index != 5 && index != 6 && index != 11) return true;
#if MAL_PRIMORDIALS_LOCKED
    // The locked graph keeps %Array.prototype%.constructor; only an own one could redirect.
    if (array->shape != nullptr && array->shape->inline_count == 0 &&
        !mal_object_has_public_overflow(array)) {
        return true;
    }
#endif
    return mal_builtin_array_default_species(vm, receiver);
}

/** 0 falls back; 1 admits a scalar; 2 admits a non-reentrant Array snapshot. */
u32 mal_builtin_array_flat_iteration_guard(MalVm *vm, MalValue element, u32 method);

/** Shares the internal guard intrinsic without adding observable primordial objects. */
static inline __attribute__((always_inline)) MalValue mal_builtin_array_iteration_guard_known(
    MalVm *vm, MalValue method, MalValue receiver, MalValue method_id, MalValue callback
) {
    f64 id = mal_ops_number_as_f64(method_id);
    if (id >= 16 && id <= 20) {
        return mal_ops_number_value((f64) mal_builtin_array_flat_iteration_guard(vm, receiver, (u32) id - 16));
    }
    return mal_value_new_boolean(mal_builtin_array_iteration_eligible_known(vm, method, receiver, method_id, callback));
}

MalValue mal_builtin_array_at(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 arg_count,
    MalValue new_target, MalValue callee
);

/** Only the loaded intrinsic with a numeric index can bypass argument coercion. */
static inline bool mal_builtin_array_at_try(
    MalValue callee, MalValue receiver, f64 index, MalValue *out
) {
    if (!mal_value_is_array_object(receiver) || !mal_value_is_native_function_object(callee) ||
        mal_native_function_object_callback(mal_value_to_native_function_object(callee)) != mal_builtin_array_at)
        return false;
    const MalArrayObject *array = mal_value_to_array_object(receiver);
    f64 relative = mal_ops_number_to_integer_or_infinity(index);
    if (relative < 0) relative += (f64) array->length;
    if (relative < 0 || relative >= (f64) array->length) {
        *out = MAL_VALUE_UNDEFINED;
        return true;
    }
    return mal_array_object_own_data_get(array, (u32) relative, out);
}

// Families share callback argument contracts, never receiver or result semantics.
typedef enum MalBuiltinArrayIterationOp {
    MAL_BUILTIN_ARRAY_ITERATION_FOR_EACH,
    MAL_BUILTIN_ARRAY_ITERATION_SOME,
    MAL_BUILTIN_ARRAY_ITERATION_EVERY,
    MAL_BUILTIN_ARRAY_ITERATION_FIND,
    MAL_BUILTIN_ARRAY_ITERATION_FIND_INDEX,
    MAL_BUILTIN_ARRAY_ITERATION_MAP,
    MAL_BUILTIN_ARRAY_ITERATION_FILTER,
    MAL_BUILTIN_ARRAY_ITERATION_REDUCE,
    MAL_BUILTIN_ARRAY_ITERATION_REDUCE_RIGHT,
    MAL_BUILTIN_ARRAY_ITERATION_FIND_LAST,
    MAL_BUILTIN_ARRAY_ITERATION_FIND_LAST_INDEX,
    MAL_BUILTIN_ARRAY_ITERATION_FLAT_MAP,
    MAL_BUILTIN_TYPED_ARRAY_FOR_EACH,
    MAL_BUILTIN_TYPED_ARRAY_SOME,
    MAL_BUILTIN_TYPED_ARRAY_EVERY,
    MAL_BUILTIN_TYPED_ARRAY_FIND,
    MAL_BUILTIN_TYPED_ARRAY_FIND_INDEX,
    MAL_BUILTIN_TYPED_ARRAY_MAP,
    MAL_BUILTIN_TYPED_ARRAY_FILTER,
    MAL_BUILTIN_TYPED_ARRAY_FIND_LAST,
    MAL_BUILTIN_TYPED_ARRAY_FIND_LAST_INDEX,
    MAL_BUILTIN_COLLECTION_FOR_EACH,
    MAL_BUILTIN_ARRAY_OR_TYPED_ARRAY_SOME,
    MAL_BUILTIN_ARRAY_OR_TYPED_ARRAY_EVERY,
    MAL_BUILTIN_ARRAY_OR_TYPED_ARRAY_FIND,
    MAL_BUILTIN_ARRAY_OR_TYPED_ARRAY_FIND_INDEX,
    MAL_BUILTIN_ARRAY_OR_TYPED_ARRAY_MAP,
    MAL_BUILTIN_ARRAY_OR_TYPED_ARRAY_FILTER,
    MAL_BUILTIN_ARRAY_OR_TYPED_ARRAY_FIND_LAST,
    MAL_BUILTIN_ARRAY_OR_TYPED_ARRAY_FIND_LAST_INDEX,
    MAL_BUILTIN_TYPED_ARRAY_REDUCE,
    MAL_BUILTIN_TYPED_ARRAY_REDUCE_RIGHT,
    MAL_BUILTIN_ARRAY_OR_TYPED_ARRAY_REDUCE,
    MAL_BUILTIN_ARRAY_OR_TYPED_ARRAY_REDUCE_RIGHT,
    MAL_BUILTIN_MAP_FOR_EACH,
    MAL_BUILTIN_SET_FOR_EACH,
} MalBuiltinArrayIterationOp;

/**
 * Call a statically identified collection callback builtin after validating the
 * ordinary loaded callee once. A shadowed or cross-Realm method retains the
 * original cached call and all of its observable behavior.
 */
MalCompletion mal_builtin_array_iteration_direct(
    MalVm *vm,
    MalBuiltinArrayIterationOp operation,
    i32 callback_function_index,
    MalCompiledFunction compiled_callback,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
);

MalCompletion mal_builtin_array_numeric_reduce_direct(
    MalVm *vm,
    MalBuiltinArrayIterationOp operation,
    i32 callback_function_index,
    MalCompiledFunction compiled_callback,
    MalNumericReduceCallback numeric_reduce_callback,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
);

/** Exact %Array.prototype.push% invocation after locked property resolution was
 * erased by the compiler. Dense ordinary Arrays append without callback/identity
 * guards; every representation or semantic miss executes the builtin algorithm. */
MalValue mal_builtin_array_push_known(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count
);

/** Exact dense operations after Core proves an initially dense fresh Array remains private
 * and is used only by push/pop and length reads for its whole lifetime. */
MalValue mal_builtin_array_push_contained(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count
);
static inline __attribute__((always_inline)) MalValue mal_builtin_array_pop_contained(MalVm *vm, MalValue this_value) {
    (void) vm;
    MalArrayObject *array = mal_value_to_array_object(this_value);
    if (array->length == 0) {
        MAL_PERF_COUNT(array_contained_empty_pops);
        return MAL_VALUE_UNDEFINED;
    }
    u32 index = array->length - 1;
    MalValue result = array->elements[index];
    mal_array_object_remove_dense_tail(array, index, result);
    MAL_PERF_COUNT(array_contained_pops);
    return result;
}

/**
 * Whether an ordinary Array can execute the intrinsic push algorithm without
 * observing prototype mutation. Direct builtin dispatch rechecks this at the
 * call boundary and falls back to the ordinary algorithm on rejection.
 */
bool mal_builtin_array_push_virtual_guard(MalVm *vm);

/** Try a non-reentrant dense append; false leaves JS-visible Array state unchanged. */
bool mal_builtin_array_push_try_direct(
    MalVm *vm,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count,
    MalValue *result_out
);

/** Side-effect-free proof for iterating a fresh current-realm Array. */
bool mal_builtin_array_iterator_protocol_guard(MalVm *vm);

bool mal_builtin_array_pair_destructure_try(
    MalVm *vm, MalValue source,
    MalValue *first_out, bool *first_done_out,
    MalValue *second_out, bool *second_done_out
);

MalValue mal_builtin_array_sort(MalVm *vm, MalValue receiver,
    const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee);
MalValue mal_builtin_array_to_sorted(MalVm *vm, MalValue receiver,
    const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee);
