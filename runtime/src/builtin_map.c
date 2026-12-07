#include "builtin_members.h"
#include "builtin_map.h"

#include "array_object.h"
#include "builtin_iterator.h"
#include "builtin_set.h"
#include "heap_string.h"
#include "heap_symbol.h"
#include "map_object.h"
#include "weak_collection.h"
#include "set_object.h"
#include "perf_stats.h"
#include "value_ops.h"
#include "vm.h"
#include "vm_ops.h"

static MalMapObject *mal_builtin_map_this(MalVm *vm, MalValue this_value, const byte *message) {
    if (!mal_value_is_map_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message);
        return nullptr;
    }

    return mal_value_to_map_object(this_value);
}

static MalWeakMapObject *mal_builtin_weak_map_this(MalVm *vm, MalValue value) {
    if (!mal_value_is_weak_map_object(value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Receiver is not a WeakMap");
        return nullptr;
    }
    return mal_value_to_weak_map_object(value);
}

static MalValue mal_builtin_weak_map_prototype_set(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count,
    MalValue new_target, MalValue callee);

/**
 * Populates a fresh Map, or a WeakMap when `weak_map` is non-null, from an Array of
 * two-element entry Arrays whose iteration nothing can observe, as the constructor's
 * loop would with the intrinsic adder. Every entry must hold its key and value as own
 * elements, and a WeakMap key must be holdable; any other entry declines before the
 * first insertion, leaving the collection empty for the ordinary path to report it.
 */
static bool mal_builtin_map_add_dense_pairs(
    MalVm *vm, MalMapObject *map, MalWeakMapObject *weak_map, MalValue source
) {
    if (!mal_value_is_array_object(source)) return false;
    const MalArrayObject *entries = mal_value_to_array_object(source);
    if (entries->dense_deopted || entries->length > entries->dense_count) return false;
    MalDeferredValuesCursor cursor;
    if (!mal_vm_deferred_array_values_begin(vm, source, &cursor)) return false;
    MalValue key, value;
    for (u32 index = 0; index < entries->length; index++) {
        MalValue entry = entries->elements[index];
        if (!mal_value_is_array_object(entry) ||
            !mal_array_object_dense_pair(mal_value_to_array_object(entry), &key, &value) ||
            (weak_map != nullptr && !mal_weak_key_can_be_held(key))) {
            return false;
        }
    }
    if (weak_map != nullptr) (void) mal_weak_map_object_reserve(weak_map, entries->length);
    else (void) mal_map_object_reserve(map, entries->length);
    for (u32 index = 0; index < entries->length; index++) {
        mal_array_object_dense_pair(
            mal_value_to_array_object(entries->elements[index]), &key, &value);
        if (weak_map != nullptr) mal_weak_map_object_set(weak_map, key, value);
        else mal_map_object_set_canonical(map, mal_collection_canonical_value(key), value);
    }
    return true;
}

static MalValue mal_builtin_map_construct(
    MalVm *vm,
    MalValue new_target,
    const MalValue *args,
    i32 arg_count,
    MalIntrinsic prototype_slot,
    bool weak,
    const byte *require_new_message
) {
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, require_new_message);
        return mal_value_new_undefined();
    }

    MalObject *prototype;
    MalIntrinsic constructor_slot =
        weak ? MAL_INTRINSIC_WEAK_MAP_CONSTRUCTOR : MAL_INTRINSIC_MAP_CONSTRUCTOR;
    // An intrinsic constructor's own `prototype` is non-writable and non-configurable.
    if (new_target == vm->intrinsics[constructor_slot]) {
        prototype = mal_value_to_object(vm->intrinsics[prototype_slot]);
    } else if (!mal_vm_get_prototype_from_constructor(vm, new_target, prototype_slot, &prototype)) {
        return mal_value_new_undefined();
    }

    MalValue map_value = weak
        ? mal_value_from_weak_map_object(mal_weak_map_object_new(&vm->heap, prototype))
        : mal_value_from_map_object(mal_map_object_new_with_hint(&vm->heap, prototype,
            arg_count > 0 && mal_value_is_array_object(args[0])
                ? mal_array_object_length(mal_value_to_array_object(args[0])) : 0));
    MalMapObject *map = weak ? nullptr : mal_value_to_map_object(map_value);
    MalWeakMapObject *weak_map = weak ? mal_value_to_weak_map_object(map_value) : nullptr;

    if (arg_count < 1 || mal_value_is_nil(args[0])) {
        return map_value;
    }

    MalValue roots[5] = {
        map_value,
        mal_value_new_undefined(),
        mal_value_new_undefined(),
        mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalIteratorRecord record = {
        .iterator = mal_value_new_undefined(),
        .next_method = mal_value_new_undefined(),
    };
    MalRootSpan rec_span, span;
    mal_gc_root(&rec_span, &record.iterator, 2);
    mal_gc_root(&span, roots, countof(roots));
    mal_gc_native_rooted_begin(vm);
    MalValue ret = mal_value_new_undefined();
    MalExactScriptCall runtime_callback;
    bool nominated = false;

    // Adder and iterator getters can explicitly collect before population starts.
    if (!mal_vm_try_capture_exact_collection_method(vm, roots[0], prototype_slot,
            weak ? MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_SET : MAL_INTRINSIC_MAP_PROTOTYPE_SET,
            &roots[1]) &&
        !mal_vm_get_property(vm, roots[0], mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_PROXY_SET), &roots[1])) {
        goto done;
    }
    if (!mal_value_is_callable(roots[1])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Map adder is not callable");
        goto done;
    }
    bool direct_map_adder = !weak &&
        roots[1] == vm->intrinsics[MAL_INTRINSIC_MAP_PROTOTYPE_SET];
    bool direct_weak_adder = weak &&
        mal_value_is_native_function_object(roots[1]) &&
        mal_native_function_object_callback(
            mal_value_to_native_function_object(roots[1])) ==
            mal_builtin_weak_map_prototype_set;
#if MAL_REALMS
    // Invalid weak keys must throw in the captured adder's realm.
    direct_weak_adder = direct_weak_adder &&
        mal_vm_callee_realm(vm, roots[1]) == vm->current_realm;
#endif
    bool direct_adder = direct_map_adder || direct_weak_adder;
    if (direct_adder && mal_builtin_map_add_dense_pairs(vm, map, weak_map, args[0])) {
        ret = roots[0];
        goto done;
    }
    if (!mal_vm_get_iterator(vm, args[0], &record)) {
        goto done;
    }
    nominated = !direct_adder &&
        (vm->exact_script_call == nullptr || vm->exact_script_call->callee != roots[1]) &&
        mal_vm_prepare_builtin_callback(vm, roots[1], &runtime_callback);
    if (nominated) {
        vm->exact_script_call = &runtime_callback;
        if (weak) MAL_PERF_COUNT(collection_constructor_weak_map_nominations);
        else MAL_PERF_COUNT(collection_constructor_map_nominations);
    }

    MalIteratorObject *dense_array_cursor = direct_map_adder
        ? mal_vm_iterator_dense_array_cursor(&record)
        : nullptr;

    usize size_hint;
    if (direct_adder &&
        mal_vm_builtin_iterator_size_hint(&record, &size_hint)) {
        if (weak) (void) mal_weak_map_object_reserve(weak_map, size_hint);
        else (void) mal_map_object_reserve(map, size_hint);
    }

    while (true) {
        bool done;
        bool borrowed = mal_vm_iterator_step_collection_entry_pair(
            vm, &record, &roots[3], &roots[4], &done);
        // A borrowed Array entry can advance and then throw from its element Get.
        if (!borrowed && vm->completion.kind != MAL_COMPLETION_NORMAL) goto done;
        if (borrowed) {
            if (!done) MAL_PERF_COUNT(collection_constructor_borrowed_pairs);
        } else {
            bool stepped = dense_array_cursor != nullptr
                ? mal_vm_iterator_step_dense_array_cursor(
                    vm, dense_array_cursor, &record, &roots[2], &done)
                : mal_vm_iterator_step(vm, &record, &roots[2], &done);
            if (!stepped) goto done;
            if (!done) {
                if (!mal_value_is_object(roots[2])) {
                    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator entry is not an object");
                    mal_vm_iterator_close(vm, &record);
                    goto done;
                }
                bool dense_pair = mal_value_is_array_object(roots[2]) &&
                    mal_array_object_dense_pair(
                        mal_value_to_array_object(roots[2]), &roots[3], &roots[4]);
                if (!dense_pair &&
                    (!mal_vm_get_property(vm, roots[2], mal_key_index(0), &roots[3]) ||
                     !mal_vm_get_property(vm, roots[2], mal_key_index(1), &roots[4]))) {
                    mal_vm_iterator_close(vm, &record);
                    goto done;
                }
            }
        }
        if (done) {
            ret = roots[0];
            goto done;
        }

        if (direct_adder) {
            if (direct_weak_adder &&
                !mal_weak_key_can_be_held(roots[3])) {
                mal_vm_throw_error(
                    vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                    "Invalid value used as weak map key");
                mal_vm_iterator_close(vm, &record);
                goto done;
            }
            if (direct_weak_adder) mal_weak_map_object_set(weak_map, roots[3], roots[4]);
            else mal_map_object_set_canonical(
                map, mal_collection_canonical_value(roots[3]), roots[4]);
            continue;
        }

        MalValue entry_args[2] = {roots[3], roots[4]};
        MalCompletion completion = mal_vm_call_builtin_callback(
            vm, roots[1], roots[0], entry_args, 2);
        if (completion.kind != MAL_COMPLETION_NORMAL) {
            mal_vm_iterator_close(vm, &record);
            goto done;
        }
    }

done:
    if (nominated) vm->exact_script_call = runtime_callback.previous;
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&span);
    mal_gc_unroot(&rec_span);
    return ret;
}

static MalValue mal_builtin_map_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    return mal_builtin_map_construct(vm, new_target, args, arg_count, MAL_INTRINSIC_MAP_PROTOTYPE, false, "Constructor Map requires 'new'");
}

static MalValue mal_builtin_map_group_by(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;

    if (arg_count < 2 || !mal_value_is_callable(args[1])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Callback is not a function");
        return mal_value_new_undefined();
    }

    // An Array whose iteration nothing can observe skips its %ArrayIterator%; the
    // record's iterator slot then roots the Array the cursor reads.
    MalDeferredValuesCursor cursor;
    MalIteratorRecord record;
    if (mal_vm_deferred_array_values_begin(vm, args[0], &cursor)) {
        record = (MalIteratorRecord) {.iterator = args[0], .next_method = mal_value_new_undefined()};
    } else if (!mal_vm_get_iterator(vm, args[0], &record)) {
        return mal_value_new_undefined();
    }

    MalValue roots[5] = {
        mal_value_from_map_object(mal_map_object_new(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_MAP_PROTOTYPE]))),
        args[1],
        mal_value_new_undefined(), // current element
        mal_value_new_undefined(), // callback result / canonical key
        mal_value_new_undefined(), // current group
    };
    MalRootSpan record_span, roots_span;
    mal_gc_root(&record_span, &record.iterator, 2);
    mal_gc_root(&roots_span, roots, countof(roots));
    mal_gc_native_rooted_begin(vm);
    MalExactScriptCall runtime_callback;
    bool nominated = (vm->exact_script_call == nullptr ||
        vm->exact_script_call->callee != roots[1]) &&
        mal_vm_prepare_builtin_callback(vm, roots[1], &runtime_callback);
    if (nominated) {
        vm->exact_script_call = &runtime_callback;
        MAL_PERF_COUNT(map_group_by_runtime_callback_nominations);
    }
    MalValue ret = mal_value_new_undefined();
    f64 index = 0.0;
    while (true) {
        if (index >= MAL_NUMBER_MAX_SAFE_INTEGER) {
            mal_vm_throw_error(
                vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "Map.groupBy exceeded the maximum safe index");
            if (cursor.active) mal_vm_deferred_values_close(vm, record.iterator, &cursor, false);
            else mal_vm_iterator_close(vm, &record);
            goto done;
        }

        bool done;
        if (!(cursor.active
                ? mal_vm_deferred_values_step(vm, record.iterator, &cursor, &roots[2], &done)
                : mal_vm_iterator_step(vm, &record, &roots[2], &done))) {
            goto done;
        }

        if (done) {
            ret = roots[0];
            goto done;
        }

        MalValue callback_args[] = {roots[2], mal_ops_number_value(index)};
        MalCompletion completion = mal_vm_call_builtin_callback(
            vm, roots[1], mal_value_new_undefined(), callback_args, 2);
        if (completion.kind != MAL_COMPLETION_NORMAL) {
            vm->completion = completion;
            if (cursor.active) mal_vm_deferred_values_close(vm, record.iterator, &cursor, false);
            else mal_vm_iterator_close(vm, &record);
            goto done;
        }
        MalMapObject *result = mal_value_to_map_object(roots[0]);
        MalValue key = mal_collection_canonical_value(completion.value);
        roots[3] = key;

        u32 entry = mal_map_object_find_canonical(result, key);
        if (entry != 0) {
            roots[4] = mal_map_storage_value(result->entries, entry);
        } else {
            roots[4] = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
            mal_map_object_set_canonical(result, key, roots[4]);
        }

        MalArrayObject *group_array = mal_value_to_array_object(roots[4]);
        if (!mal_array_object_fresh_dense_append(group_array, roots[2])) {
            mal_array_object_store(
                group_array,
                mal_key_index(mal_array_object_length(group_array)),
                roots[2]);
        }
        index += 1.0;
    }

done:
    if (nominated) vm->exact_script_call = runtime_callback.previous;
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&roots_span);
    mal_gc_unroot(&record_span);
    return ret;
}

static MalValue mal_builtin_weak_map_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    return mal_builtin_map_construct(vm, new_target, args, arg_count, MAL_INTRINSIC_WEAK_MAP_PROTOTYPE, true, "Constructor WeakMap requires 'new'");
}

static MalValue mal_builtin_map_get_value(
    MalVm *vm, MalValue this_value, MalMapObject *map, MalValue key_value
) {
    (void) vm;
    (void) this_value;
    return mal_map_object_get_hinted(map, key_value);
}

static bool mal_builtin_map_has_value(
    MalVm *vm, MalValue this_value, MalMapObject *map, MalValue key_value
) {
    (void) vm;
    (void) this_value;
    return mal_map_object_find_hinted(map, key_value) != 0;
}

static MalValue mal_builtin_map_set_value(
    MalVm *vm, MalValue this_value, MalMapObject *map, MalValue key, MalValue value
) {
    (void) vm;
    mal_map_object_set_hinted(map, key, value);
    return this_value;
}

static MalValue mal_builtin_map_prototype_get(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    MalMapObject *map = mal_builtin_map_this(vm, this_value, "Receiver is not a Map");
    if (map == nullptr) {
        return mal_value_new_undefined();
    }

    return mal_builtin_map_get_value(
        vm, this_value, map,
        arg_count >= 1 ? args[0] : mal_value_new_undefined());
}

MalValue mal_builtin_map_get_key(MalVm *vm, MalValue this_value, MalValue key) {
    return mal_builtin_map_get_value(vm, this_value, mal_value_to_map_object(this_value), key);
}

MalValue mal_builtin_map_get_entry(MalVm *vm, MalValue receiver, MalValue key, u32 *entry_out) {
    (void) vm;
    return mal_map_object_get_borrowed(mal_value_to_map_object(receiver), mal_collection_canonical_value(key), entry_out);
}

MalValue mal_builtin_map_set_entry(MalVm *vm, MalValue receiver, MalValue key, MalValue value, u32 entry) {
    (void) vm;
    mal_map_object_set_borrowed(mal_value_to_map_object(receiver), mal_collection_canonical_value(key), value, entry);
    return receiver;
}

MalValue mal_builtin_map_get_known(
    MalVm *vm,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
) {
    return mal_builtin_map_get_key(vm, this_value, arg_count >= 1 ? args[0] : MAL_VALUE_UNDEFINED);
}

static MalValue mal_builtin_map_prototype_set(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    MalMapObject *map = mal_builtin_map_this(vm, this_value, "Receiver is not a Map");
    if (map == nullptr) {
        return mal_value_new_undefined();
    }

    return mal_builtin_map_set_value(
        vm, this_value, map,
        arg_count >= 1 ? args[0] : mal_value_new_undefined(),
        arg_count >= 2 ? args[1] : mal_value_new_undefined());
}

MalValue mal_builtin_map_set_key_value(MalVm *vm, MalValue this_value, MalValue key, MalValue value) {
    return mal_builtin_map_set_value(vm, this_value, mal_value_to_map_object(this_value), key, value);
}

MalValue mal_builtin_map_set_known(
    MalVm *vm,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
) {
    return mal_builtin_map_set_key_value(vm, this_value, arg_count >= 1 ? args[0] : MAL_VALUE_UNDEFINED, arg_count >= 2 ? args[1] : MAL_VALUE_UNDEFINED);
}

MalCompletion mal_builtin_collection_direct(
    MalVm *vm,
    MalGuardedBuiltinCallOp operation,
    MalBuiltinCollectionReceiverFact receiver_fact,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
) {
    // Same-named script methods, such as an HTTP response's `set`, skip the intrinsic matching.
    // Every direct body needs a proven brand or a collection receiver, so a same-named
    // method of another builtin, such as `TypedArray.prototype.set`, skips the matching.
    if (!mal_value_is_native_function_object(callee) ||
        (receiver_fact == MAL_BUILTIN_COLLECTION_RECEIVER_UNKNOWN &&
         !mal_value_is_map_object(this_value) && !mal_value_is_set_object(this_value) &&
         !mal_value_is_weak_map_object(this_value) &&
         !mal_value_is_weak_set_object(this_value))) {
        MAL_PERF_COUNT(collection_direct_fallbacks);
        return mal_vm_call_cached_checked(vm, callee, this_value, args, arg_count);
    }
    MalIntrinsic expected;
    switch (operation) {
        case MAL_GUARDED_BUILTIN_MAP_GET:
            expected = MAL_INTRINSIC_MAP_PROTOTYPE_GET;
            break;
        case MAL_GUARDED_BUILTIN_MAP_SET:
            expected = MAL_INTRINSIC_MAP_PROTOTYPE_SET;
            break;
        case MAL_GUARDED_BUILTIN_MAP_HAS:
            expected = MAL_INTRINSIC_MAP_PROTOTYPE_HAS;
            break;
        case MAL_GUARDED_BUILTIN_MAP_DELETE:
            expected = MAL_INTRINSIC_MAP_PROTOTYPE_DELETE;
            break;
        case MAL_GUARDED_BUILTIN_SET_ADD:
            expected = MAL_INTRINSIC_SET_PROTOTYPE_ADD;
            break;
        case MAL_GUARDED_BUILTIN_SET_HAS:
            expected = MAL_INTRINSIC_SET_PROTOTYPE_HAS;
            break;
        case MAL_GUARDED_BUILTIN_SET_DELETE:
            expected = MAL_INTRINSIC_SET_PROTOTYPE_DELETE;
            break;
        case MAL_GUARDED_BUILTIN_WEAK_MAP_GET:
            expected = MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_GET;
            break;
        case MAL_GUARDED_BUILTIN_WEAK_MAP_SET:
            expected = MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_SET;
            break;
        case MAL_GUARDED_BUILTIN_WEAK_MAP_HAS:
            expected = MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_HAS;
            break;
        case MAL_GUARDED_BUILTIN_WEAK_MAP_DELETE:
            expected = MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_DELETE;
            break;
        case MAL_GUARDED_BUILTIN_WEAK_SET_HAS:
            expected = MAL_INTRINSIC_WEAK_SET_PROTOTYPE_HAS;
            break;
        case MAL_GUARDED_BUILTIN_WEAK_SET_ADD:
            expected = MAL_INTRINSIC_WEAK_SET_PROTOTYPE_ADD;
            break;
        case MAL_GUARDED_BUILTIN_WEAK_SET_DELETE:
            expected = MAL_INTRINSIC_WEAK_SET_PROTOTYPE_DELETE;
            break;
        default:
            abort();
    }

    const bool get_operation =
        operation == MAL_GUARDED_BUILTIN_MAP_GET ||
        operation == MAL_GUARDED_BUILTIN_WEAK_MAP_GET;
    const bool set_operation =
        operation == MAL_GUARDED_BUILTIN_MAP_SET ||
        operation == MAL_GUARDED_BUILTIN_WEAK_MAP_SET;
    const bool add_operation =
        operation == MAL_GUARDED_BUILTIN_SET_ADD ||
        operation == MAL_GUARDED_BUILTIN_WEAK_SET_ADD;
    const bool has_operation =
        operation == MAL_GUARDED_BUILTIN_MAP_HAS ||
        operation == MAL_GUARDED_BUILTIN_SET_HAS ||
        operation == MAL_GUARDED_BUILTIN_WEAK_MAP_HAS ||
        operation == MAL_GUARDED_BUILTIN_WEAK_SET_HAS;
    const bool delete_operation =
        operation == MAL_GUARDED_BUILTIN_MAP_DELETE ||
        operation == MAL_GUARDED_BUILTIN_SET_DELETE ||
        operation == MAL_GUARDED_BUILTIN_WEAK_MAP_DELETE ||
        operation == MAL_GUARDED_BUILTIN_WEAK_SET_DELETE;
    const bool exact_map =
        receiver_fact == MAL_BUILTIN_COLLECTION_RECEIVER_EXACT_MAP;
    const bool exact_set =
        receiver_fact == MAL_BUILTIN_COLLECTION_RECEIVER_EXACT_SET;
    const bool exact_weak_map =
        receiver_fact == MAL_BUILTIN_COLLECTION_RECEIVER_EXACT_WEAK_MAP;
    const bool exact_weak_set =
        receiver_fact == MAL_BUILTIN_COLLECTION_RECEIVER_EXACT_WEAK_SET;
    const bool unknown_receiver =
        receiver_fact == MAL_BUILTIN_COLLECTION_RECEIVER_UNKNOWN;
    const bool callee_matches =
        callee == vm->intrinsics[expected] ||
        (set_operation &&
         (callee == vm->intrinsics[MAL_INTRINSIC_MAP_PROTOTYPE_SET] ||
          callee == vm->intrinsics[MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_SET])) ||
        (add_operation &&
         (callee == vm->intrinsics[MAL_INTRINSIC_SET_PROTOTYPE_ADD] ||
          callee == vm->intrinsics[MAL_INTRINSIC_WEAK_SET_PROTOTYPE_ADD])) ||
        (get_operation &&
         (callee == vm->intrinsics[MAL_INTRINSIC_MAP_PROTOTYPE_GET] ||
          callee == vm->intrinsics[MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_GET])) ||
        (has_operation &&
         (callee == vm->intrinsics[MAL_INTRINSIC_MAP_PROTOTYPE_HAS] ||
          callee == vm->intrinsics[MAL_INTRINSIC_SET_PROTOTYPE_HAS] ||
          callee == vm->intrinsics[MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_HAS] ||
          callee == vm->intrinsics[MAL_INTRINSIC_WEAK_SET_PROTOTYPE_HAS])) ||
        (delete_operation &&
         (callee == vm->intrinsics[MAL_INTRINSIC_MAP_PROTOTYPE_DELETE] ||
          callee == vm->intrinsics[MAL_INTRINSIC_SET_PROTOTYPE_DELETE] ||
          callee == vm->intrinsics[MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_DELETE] ||
          callee == vm->intrinsics[MAL_INTRINSIC_WEAK_SET_PROTOTYPE_DELETE]));

    if (arg_count >= 0 && callee_matches &&
        mal_value_is_native_function_object(callee)) {
        if ((set_operation && callee == vm->intrinsics[MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_SET] &&
             (exact_weak_map || (unknown_receiver && mal_value_is_weak_map_object(this_value)))) ||
            (add_operation && callee == vm->intrinsics[MAL_INTRINSIC_WEAK_SET_PROTOTYPE_ADD] &&
             (exact_weak_set || (unknown_receiver && mal_value_is_weak_set_object(this_value))))) {
            MalValue key = arg_count >= 1 ? args[0] : MAL_VALUE_UNDEFINED;
            MalValue result;
            if (set_operation) {
                if (exact_weak_map) MAL_PERF_COUNT(collection_exact_receiver_hits);
                MAL_PERF_COUNT(collection_direct_weak_map_set_hits);
                result = mal_builtin_weak_map_set_key_value(
                    vm, this_value, key, arg_count >= 2 ? args[1] : MAL_VALUE_UNDEFINED);
            } else {
                if (exact_weak_set) MAL_PERF_COUNT(collection_exact_receiver_hits);
                MAL_PERF_COUNT(collection_direct_weak_set_add_hits);
                result = mal_builtin_weak_set_add_key(vm, this_value, key);
            }
            if (vm->completion.kind == MAL_COMPLETION_THROW) return vm->completion;
            return (MalCompletion) { .kind = MAL_COMPLETION_NORMAL, .value = result };
        }
        if (get_operation &&
            callee == vm->intrinsics[MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_GET] &&
            (exact_weak_map ||
             (unknown_receiver && mal_value_is_weak_map_object(this_value)))) {
            if (exact_weak_map) MAL_PERF_COUNT(collection_exact_receiver_hits);
            MAL_PERF_COUNT(collection_direct_weak_map_get_hits);
            MalValue key = arg_count >= 1 ? args[0] : MAL_VALUE_UNDEFINED;
            return (MalCompletion) {
                .kind = MAL_COMPLETION_NORMAL,
                .value = mal_builtin_weak_map_get_key(this_value, key),
            };
        } else if (has_operation &&
                   callee == vm->intrinsics[MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_HAS] &&
                   (exact_weak_map ||
                    (unknown_receiver && mal_value_is_weak_map_object(this_value)))) {
            if (exact_weak_map) MAL_PERF_COUNT(collection_exact_receiver_hits);
            MAL_PERF_COUNT(collection_direct_weak_map_has_hits);
            MalValue key = arg_count >= 1 ? args[0] : MAL_VALUE_UNDEFINED;
            return (MalCompletion) {
                .kind = MAL_COMPLETION_NORMAL,
                .value = mal_value_new_boolean(mal_builtin_weak_map_has_key(this_value, key)),
            };
        } else if (delete_operation &&
                   callee == vm->intrinsics[MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_DELETE] &&
                   (exact_weak_map ||
                    (unknown_receiver && mal_value_is_weak_map_object(this_value)))) {
            if (exact_weak_map) MAL_PERF_COUNT(collection_exact_receiver_hits);
            MAL_PERF_COUNT(collection_direct_weak_map_delete_hits);
            MalValue key = arg_count >= 1 ? args[0] : MAL_VALUE_UNDEFINED;
            return (MalCompletion) {
                .kind = MAL_COMPLETION_NORMAL,
                .value = mal_value_new_boolean(mal_builtin_weak_map_delete_key(this_value, key)),
            };
        } else if (has_operation &&
                   callee == vm->intrinsics[MAL_INTRINSIC_WEAK_SET_PROTOTYPE_HAS] &&
                   (exact_weak_set ||
                    (unknown_receiver && mal_value_is_weak_set_object(this_value)))) {
            if (exact_weak_set) MAL_PERF_COUNT(collection_exact_receiver_hits);
            MAL_PERF_COUNT(collection_direct_weak_set_has_hits);
            MalValue key = arg_count >= 1 ? args[0] : MAL_VALUE_UNDEFINED;
            return (MalCompletion) {
                .kind = MAL_COMPLETION_NORMAL,
                .value = mal_value_new_boolean(mal_builtin_weak_set_has_key(this_value, key)),
            };
        } else if (delete_operation &&
                   callee == vm->intrinsics[MAL_INTRINSIC_WEAK_SET_PROTOTYPE_DELETE] &&
                   (exact_weak_set ||
                    (unknown_receiver && mal_value_is_weak_set_object(this_value)))) {
            if (exact_weak_set) MAL_PERF_COUNT(collection_exact_receiver_hits);
            MAL_PERF_COUNT(collection_direct_weak_set_delete_hits);
            MalValue key = arg_count >= 1 ? args[0] : MAL_VALUE_UNDEFINED;
            return (MalCompletion) {
                .kind = MAL_COMPLETION_NORMAL,
                .value = mal_value_new_boolean(mal_builtin_weak_set_delete_key(this_value, key)),
            };
        } else if (get_operation &&
                   callee == vm->intrinsics[MAL_INTRINSIC_MAP_PROTOTYPE_GET] &&
                   (exact_map || (unknown_receiver && mal_value_is_map_object(this_value)))) {
            MalMapObject *map = mal_value_to_map_object(this_value);
            if (exact_map) MAL_PERF_COUNT(collection_exact_receiver_hits);
            MAL_PERF_COUNT(collection_direct_map_get_hits);
            return (MalCompletion) {
                .kind = MAL_COMPLETION_NORMAL,
                .value = mal_builtin_map_get_value(
                    vm, this_value, map,
                    arg_count >= 1 ? args[0] : mal_value_new_undefined()),
            };
        } else if (set_operation && callee == vm->intrinsics[MAL_INTRINSIC_MAP_PROTOTYPE_SET] &&
                   (exact_map ||
                    (unknown_receiver && mal_value_is_map_object(this_value)))) {
            MalMapObject *map = mal_value_to_map_object(this_value);
            if (exact_map) MAL_PERF_COUNT(collection_exact_receiver_hits);
            MAL_PERF_COUNT(collection_direct_map_set_hits);
            return (MalCompletion) {
                .kind = MAL_COMPLETION_NORMAL,
                .value = mal_builtin_map_set_value(
                    vm, this_value, map,
                    arg_count >= 1 ? args[0] : mal_value_new_undefined(),
                    arg_count >= 2 ? args[1] : mal_value_new_undefined()),
            };
        } else if (has_operation &&
                   callee == vm->intrinsics[MAL_INTRINSIC_MAP_PROTOTYPE_HAS] &&
                   (exact_map ||
                    (unknown_receiver && mal_value_is_map_object(this_value)))) {
            MalMapObject *map = mal_value_to_map_object(this_value);
            if (exact_map) MAL_PERF_COUNT(collection_exact_receiver_hits);
            MAL_PERF_COUNT(collection_direct_map_has_hits);
            return (MalCompletion) {
                .kind = MAL_COMPLETION_NORMAL,
                .value = mal_value_new_boolean(mal_builtin_map_has_value(
                    vm, this_value, map,
                    arg_count >= 1 ? args[0] : mal_value_new_undefined())),
            };
        } else if (delete_operation &&
                   callee == vm->intrinsics[MAL_INTRINSIC_MAP_PROTOTYPE_DELETE] &&
                   (exact_map ||
                    (unknown_receiver && mal_value_is_map_object(this_value)))) {
            MalMapObject *map = mal_value_to_map_object(this_value);
            if (exact_map) MAL_PERF_COUNT(collection_exact_receiver_hits);
            MAL_PERF_COUNT(collection_direct_map_delete_hits);
            return (MalCompletion) {
                .kind = MAL_COMPLETION_NORMAL,
                .value = mal_value_new_boolean(mal_map_object_delete(
                    map, arg_count >= 1 ? args[0] : mal_value_new_undefined())),
            };
        } else if (add_operation && callee == vm->intrinsics[MAL_INTRINSIC_SET_PROTOTYPE_ADD] &&
                   (exact_set ||
                    (unknown_receiver && mal_value_is_set_object(this_value)))) {
            MalSetObject *set = mal_value_to_set_object(this_value);
            if (exact_set) MAL_PERF_COUNT(collection_exact_receiver_hits);
            MalValue value =
                arg_count >= 1 ? args[0] : mal_value_new_undefined();
            mal_set_object_add(set, value);
            MAL_PERF_COUNT(collection_direct_set_add_hits);
            return (MalCompletion) {
                .kind = MAL_COMPLETION_NORMAL,
                .value = this_value,
            };
        } else if (has_operation &&
                   callee == vm->intrinsics[MAL_INTRINSIC_SET_PROTOTYPE_HAS] &&
                   (exact_set ||
                    (unknown_receiver && mal_value_is_set_object(this_value)))) {
            MalSetObject *set = mal_value_to_set_object(this_value);
            if (exact_set) MAL_PERF_COUNT(collection_exact_receiver_hits);
            MAL_PERF_COUNT(collection_direct_set_has_hits);
            return (MalCompletion) {
                .kind = MAL_COMPLETION_NORMAL,
                .value = mal_value_new_boolean(mal_set_object_has(
                    set, arg_count >= 1 ? args[0] : mal_value_new_undefined())),
            };
        } else if (delete_operation &&
                   callee == vm->intrinsics[MAL_INTRINSIC_SET_PROTOTYPE_DELETE] &&
                   (exact_set ||
                    (unknown_receiver && mal_value_is_set_object(this_value)))) {
            MalSetObject *set = mal_value_to_set_object(this_value);
            if (exact_set) MAL_PERF_COUNT(collection_exact_receiver_hits);
            MAL_PERF_COUNT(collection_direct_set_delete_hits);
            return (MalCompletion) {
                .kind = MAL_COMPLETION_NORMAL,
                .value = mal_value_new_boolean(mal_set_object_delete(
                    set, arg_count >= 1 ? args[0] : mal_value_new_undefined())),
            };
        }
    }

    MAL_PERF_COUNT(collection_direct_fallbacks);
    return mal_vm_call_cached_checked(
        vm, callee, this_value, args, arg_count);
}

static MalValue mal_builtin_map_prototype_has(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    MalMapObject *map = mal_builtin_map_this(vm, this_value, "Receiver is not a Map");
    if (map == nullptr) {
        return mal_value_new_undefined();
    }

    return mal_value_new_boolean(mal_builtin_map_has_value(
        vm, this_value, map,
        arg_count >= 1 ? args[0] : mal_value_new_undefined()));
}

static MalValue mal_builtin_map_prototype_delete(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    MalMapObject *map = mal_builtin_map_this(vm, this_value, "Receiver is not a Map");
    if (map == nullptr) {
        return mal_value_new_undefined();
    }

    return mal_value_new_boolean(mal_map_object_delete(map, arg_count >= 1 ? args[0] : mal_value_new_undefined()));
}

bool mal_builtin_map_has_key(MalVm *vm, MalValue this_value, MalValue key) {
    return mal_builtin_map_has_value(vm, this_value, mal_value_to_map_object(this_value), key);
}

MalValue mal_builtin_map_has_known(
    MalVm *vm,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
) {
    return mal_value_new_boolean(mal_builtin_map_has_key(vm, this_value, arg_count >= 1 ? args[0] : MAL_VALUE_UNDEFINED));
}

bool mal_builtin_map_delete_key(MalVm *vm, MalValue this_value, MalValue key) {
    (void) vm;
    return mal_map_object_delete(mal_value_to_map_object(this_value), key);
}

MalValue mal_builtin_map_delete_known(
    MalVm *vm,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
) {
    return mal_value_new_boolean(mal_builtin_map_delete_key(vm, this_value, arg_count >= 1 ? args[0] : MAL_VALUE_UNDEFINED));
}

static MalValue mal_builtin_map_prototype_clear(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;

    MalMapObject *map = mal_builtin_map_this(vm, this_value, "Receiver is not a Map");
    if (map == nullptr) {
        return mal_value_new_undefined();
    }

    mal_map_object_clear(map);

    return mal_value_new_undefined();
}

static MalValue mal_builtin_map_prototype_size_getter(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;

    MalMapObject *map = mal_builtin_map_this(vm, this_value, "Receiver is not a Map");
    if (map == nullptr) {
        return mal_value_new_undefined();
    }

    return mal_value_from_i32((i32) mal_map_object_size(map));
}

static MalValue mal_builtin_map_get_or_insert(MalVm *vm, MalMapObject *map, MalValue key, MalValue value) {
    (void) vm;
    MalValue canonical_key = mal_collection_canonical_value(key);
    bool inserted;
    u32 entry = mal_map_object_upsert_canonical(map, canonical_key, &inserted);
    if (!inserted) {
        return mal_map_storage_value(map->entries, entry);
    }

    mal_map_object_update_entry(map, entry, canonical_key, value);
    return value;
}

/**
 * Shared body for getOrInsertComputed: when key is absent, call callbackfn
 * with the canonicalized key, then upsert the computed value (overwriting any
 * entry the callback itself inserted) and return it.
 */
static MalValue mal_builtin_map_get_or_insert_computed(MalVm *vm, MalMapObject *map, MalValue key, MalValue callback) {
    if (!mal_value_is_callable(callback)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Callback is not a function");
        return mal_value_new_undefined();
    }

    MalValue canonical_key = mal_collection_canonical_value(key);
    u32 found = mal_map_object_find_canonical(map, canonical_key);
    if (found != 0) {
        return mal_map_storage_value(map->entries, found);
    }

    MalValue callback_key = canonical_key;
    // Receiver/key/callback are held by the outer call seam. Lift this native
    // frame so an allocating callback can collect, then re-search for the upsert:
    // the callback is allowed to mutate this same Map before its result wins.
    mal_gc_native_rooted_begin(vm);
    MalCompletion completion = mal_vm_call_value(
        vm, callback, mal_value_new_undefined(), &callback_key, 1);
    mal_gc_native_rooted_end(vm);
    if (completion.kind != MAL_COMPLETION_NORMAL) {
        return mal_value_new_undefined();
    }

    mal_map_object_set_canonical(map, canonical_key, completion.value);
    return completion.value;
}

static MalValue mal_builtin_map_prototype_get_or_insert(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    MalMapObject *map = mal_builtin_map_this(vm, this_value, "Receiver is not a Map");
    if (map == nullptr) {
        return mal_value_new_undefined();
    }

    return mal_builtin_map_get_or_insert(
        vm,
        map,
        arg_count >= 1 ? args[0] : mal_value_new_undefined(),
        arg_count >= 2 ? args[1] : mal_value_new_undefined()
    );
}

static MalValue mal_builtin_map_prototype_get_or_insert_computed(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    MalMapObject *map = mal_builtin_map_this(vm, this_value, "Receiver is not a Map");
    if (map == nullptr) {
        return mal_value_new_undefined();
    }

    return mal_builtin_map_get_or_insert_computed(
        vm,
        map,
        arg_count >= 1 ? args[0] : mal_value_new_undefined(),
        arg_count >= 2 ? args[1] : mal_value_new_undefined()
    );
}

MalValue mal_builtin_map_prototype_for_each(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    MalMapObject *map = mal_builtin_map_this(vm, this_value, "Receiver is not a Map");
    if (map == nullptr) {
        return mal_value_new_undefined();
    }

    if (arg_count < 1 || !mal_value_is_callable(args[0])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Map.prototype.forEach callback is not a function");
        return mal_value_new_undefined();
    }

    MalValue this_arg = arg_count >= 2 ? args[1] : mal_value_new_undefined();

    MalMapStorage *storage = map->entries;
    mal_map_storage_pin(storage);
    MalMapIter iter;
    mal_map_iter_init(&iter, storage);
    // A callable Proxy's apply getter can remove the entry before arguments are copied.
    MalValue callback_args[3] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, this_value};
    MalRootSpan callback_span;
    mal_gc_root(&callback_span, callback_args, countof(callback_args));
    mal_gc_native_rooted_begin(vm);
    while (mal_map_iter_next(&iter, &callback_args[1], &callback_args[0])) {
        callback_args[1] = mal_collection_member_value(callback_args[1]);
        MalExactScriptCall *exact = vm->exact_script_call;
        MalCompletion completion = exact != nullptr && exact->callee == args[0]
            ? mal_vm_call_builtin_callback(vm, args[0], this_arg, callback_args, 3)
            : mal_vm_call_cached_checked(vm, args[0], this_arg, callback_args, 3);
        if (completion.kind != MAL_COMPLETION_NORMAL) break;
    }
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&callback_span);
    mal_map_storage_unpin(storage);
    mal_map_object_compact(map);

    return mal_value_new_undefined();
}

static MalValue mal_builtin_map_prototype_iterator(MalVm *vm, MalValue this_value, MalIteratorKind kind) {
    if (mal_builtin_map_this(vm, this_value, "Receiver is not a Map") == nullptr) {
        return mal_value_new_undefined();
    }

    return mal_vm_new_builtin_iterator(vm, kind, this_value);
}

static MalValue mal_builtin_map_prototype_entries(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    return mal_builtin_map_prototype_iterator(vm, this_value, MAL_ITERATOR_MAP_ENTRIES);
}

static MalValue mal_builtin_map_prototype_keys(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    return mal_builtin_map_prototype_iterator(vm, this_value, MAL_ITERATOR_MAP_KEYS);
}

static MalValue mal_builtin_map_prototype_values(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    return mal_builtin_map_prototype_iterator(vm, this_value, MAL_ITERATOR_MAP_VALUES);
}

MalValue mal_builtin_weak_map_get_key(MalValue receiver, MalValue key) {
    return mal_weak_map_object_get(mal_value_to_weak_map_object(receiver), key);
}

bool mal_builtin_weak_map_has_key(MalValue receiver, MalValue key) {
    return mal_weak_map_object_has(mal_value_to_weak_map_object(receiver), key);
}

bool mal_builtin_weak_map_delete_key(MalValue receiver, MalValue key) {
    return mal_weak_map_object_delete(mal_value_to_weak_map_object(receiver), key);
}

MalValue mal_builtin_weak_map_set_holdable_key_value(MalValue receiver, MalValue key, MalValue value) {
    mal_weak_map_object_set(mal_value_to_weak_map_object(receiver), key, value);
    return receiver;
}

MalValue mal_builtin_weak_map_set_key_value(MalVm *vm, MalValue receiver, MalValue key, MalValue value) {
    if (!mal_weak_key_can_be_held(key)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid value used as weak map key");
        return mal_value_new_undefined();
    }
    return mal_builtin_weak_map_set_holdable_key_value(receiver, key, value);
}

static MalValue mal_builtin_weak_map_prototype_get(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    MalWeakMapObject *map = mal_builtin_weak_map_this(vm, this_value);
    if (map == nullptr) {
        return mal_value_new_undefined();
    }

    return mal_weak_map_object_get(map, arg_count >= 1 ? args[0] : mal_value_new_undefined());
}

static MalValue mal_builtin_weak_map_prototype_set(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    MalWeakMapObject *map = mal_builtin_weak_map_this(vm, this_value);
    if (map == nullptr) {
        return mal_value_new_undefined();
    }

    return mal_builtin_weak_map_set_key_value(
        vm, this_value, arg_count >= 1 ? args[0] : MAL_VALUE_UNDEFINED,
        arg_count >= 2 ? args[1] : MAL_VALUE_UNDEFINED);
}

static MalValue mal_builtin_weak_map_prototype_has(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    MalWeakMapObject *map = mal_builtin_weak_map_this(vm, this_value);
    if (map == nullptr) {
        return mal_value_new_undefined();
    }

    return mal_value_new_boolean(mal_weak_map_object_has(map, arg_count >= 1 ? args[0] : mal_value_new_undefined()));
}

static MalValue mal_builtin_weak_map_prototype_delete(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    MalWeakMapObject *map = mal_builtin_weak_map_this(vm, this_value);
    if (map == nullptr) {
        return mal_value_new_undefined();
    }

    return mal_value_new_boolean(mal_weak_map_object_delete(map, arg_count >= 1 ? args[0] : mal_value_new_undefined()));
}

static MalValue mal_builtin_weak_map_prototype_get_or_insert(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    MalWeakMapObject *map = mal_builtin_weak_map_this(vm, this_value);
    if (map == nullptr) {
        return mal_value_new_undefined();
    }

    MalValue key = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    if (!mal_weak_key_can_be_held(key)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid value used as weak map key");
        return mal_value_new_undefined();
    }

    return mal_weak_map_object_get_or_insert(map, key, arg_count >= 2 ? args[1] : mal_value_new_undefined());
}

static MalValue mal_builtin_weak_map_get_or_insert_computed(
    MalVm *vm, MalWeakMapObject *map, MalValue key, MalValue callback
) {
    MalValue existing;
    if (mal_weak_map_object_lookup(map, key, &existing)) return existing;
    MalValue roots[] = {mal_value_from_weak_map_object(map), key, callback, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    mal_gc_native_rooted_begin(vm);
    MalCompletion completion = mal_vm_call_value(vm, roots[2], MAL_VALUE_UNDEFINED, &roots[1], 1);
    mal_gc_native_rooted_end(vm);
    if (completion.kind == MAL_COMPLETION_NORMAL) {
        roots[3] = completion.value;
        // The callback may delete, insert, or rehash this owner before its result wins.
        mal_weak_map_object_set(map, roots[1], roots[3]);
    }
    MalValue result = roots[3];
    mal_gc_unroot(&span);
    return result;
}

static MalValue mal_builtin_weak_map_prototype_get_or_insert_computed(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    MalWeakMapObject *map = mal_builtin_weak_map_this(vm, this_value);
    if (map == nullptr) {
        return mal_value_new_undefined();
    }

    MalValue key = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    if (!mal_weak_key_can_be_held(key)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid value used as weak map key");
        return mal_value_new_undefined();
    }

    MalValue callback = arg_count >= 2 ? args[1] : mal_value_new_undefined();
    if (!mal_value_is_callable(callback)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Callback is not a function");
        return mal_value_new_undefined();
    }

    return mal_builtin_weak_map_get_or_insert_computed(vm, map, key, callback);
}

/**
 * Define the shared constructor/prototype scaffolding for one collection.
 */
static MalObject *mal_builtin_map_scaffold(
    MalVm *vm,
    const byte *name,
    MalNativeFunctionCallback constructor_callback,
    MalIntrinsic constructor_slot,
    MalIntrinsic prototype_slot,
    const byte *tag
) {
    MalObject *prototype = mal_object_new(&vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, name),
        0,
        constructor_callback
    );
    mal_native_function_object_set_handles_new_target_prototype(constructor);

    vm->intrinsics[constructor_slot] = mal_value_from_native_function_object(constructor);
    vm->intrinsics[prototype_slot] = mal_value_from_object(prototype);

    mal_intrinsic_define_data(vm, (MalObject *) constructor, "prototype", vm->intrinsics[prototype_slot], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, "constructor", vm->intrinsics[constructor_slot], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);

    MalPropertyDesc tag_desc = mal_intrinsic_data_desc(
        mal_value_from_string(mal_intrinsic_ascii(vm, tag)),
        MAL_PROPERTY_CONFIGURABLE
    );
    mal_object_define_own(prototype, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG), &tag_desc);

    return prototype;
}

static void mal_builtin_map_define_size(MalVm *vm, MalObject *prototype, MalNativeFunctionCallback getter) {
    mal_intrinsic_define_getter(
        vm, prototype, "size", "get size", getter, MAL_PROPERTY_CONFIGURABLE);
}

#define MAL_MAP_MEMBERS_1(X) \
    X(map_members_1_groupBy, "groupBy", 2, mal_builtin_map_group_by)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(map_members_1, MAL_MAP_MEMBERS_1)
#undef MAL_MAP_MEMBERS_1

#define MAL_MAP_MEMBERS_2(X) \
    X(map_members_2_getOrInsert, "getOrInsert", 2, mal_builtin_map_prototype_get_or_insert) \
    X(map_members_2_getOrInsertComputed, "getOrInsertComputed", 2, mal_builtin_map_prototype_get_or_insert_computed)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(map_members_2, MAL_MAP_MEMBERS_2)
#undef MAL_MAP_MEMBERS_2

#define MAL_MAP_MEMBERS_3(X) \
    X(map_members_3_clear, "clear", 0, mal_builtin_map_prototype_clear) \
    X(map_members_3_forEach, "forEach", 1, mal_builtin_map_prototype_for_each) \
    X(map_members_3_keys, "keys", 0, mal_builtin_map_prototype_keys) \
    X(map_members_3_values, "values", 0, mal_builtin_map_prototype_values)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(map_members_3, MAL_MAP_MEMBERS_3)
#undef MAL_MAP_MEMBERS_3

#define MAL_MAP_MEMBERS_4(X) \
    X(map_members_4_getOrInsert, "getOrInsert", 2, mal_builtin_weak_map_prototype_get_or_insert) \
    X(map_members_4_getOrInsertComputed, "getOrInsertComputed", 2, mal_builtin_weak_map_prototype_get_or_insert_computed)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(map_members_4, MAL_MAP_MEMBERS_4)
#undef MAL_MAP_MEMBERS_4

void mal_builtin_map_install(MalVm *vm) {
    MalObject *prototype = mal_builtin_map_scaffold(
        vm,
        "Map",
        mal_builtin_map_constructor,
        MAL_INTRINSIC_MAP_CONSTRUCTOR,
        MAL_INTRINSIC_MAP_PROTOTYPE,
        "Map"
    );

    mal_builtin_members_define(vm, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_MAP_CONSTRUCTOR]), MAL_BUILTIN_MEMBER_map_members_1);

    vm->intrinsics[MAL_INTRINSIC_MAP_PROTOTYPE_GET] =
        mal_intrinsic_define_method_n(vm, prototype, "get", 1, mal_builtin_map_prototype_get);
    mal_builtin_members_define(vm, prototype, MAL_BUILTIN_MEMBER_map_members_2);
    vm->intrinsics[MAL_INTRINSIC_MAP_PROTOTYPE_SET] =
        mal_intrinsic_define_method_n(vm, prototype, "set", 2, mal_builtin_map_prototype_set);
    vm->intrinsics[MAL_INTRINSIC_MAP_PROTOTYPE_HAS] =
        mal_intrinsic_define_method_n(vm, prototype, "has", 1, mal_builtin_map_prototype_has);
    vm->intrinsics[MAL_INTRINSIC_MAP_PROTOTYPE_DELETE] =
        mal_intrinsic_define_method_n(vm, prototype, "delete", 1, mal_builtin_map_prototype_delete);
    mal_builtin_members_define(vm, prototype, MAL_BUILTIN_MEMBER_map_members_3);
    MalValue entries = mal_intrinsic_define_method_n(vm, prototype, "entries", 0, mal_builtin_map_prototype_entries);

    // Map.prototype[Symbol.iterator] === Map.prototype.entries
    MalPropertyDesc iterator_desc = mal_intrinsic_data_desc(entries, MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(prototype, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ITERATOR), &iterator_desc);

    mal_builtin_map_define_size(vm, prototype, mal_builtin_map_prototype_size_getter);
    mal_intrinsic_define_species(vm, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_MAP_CONSTRUCTOR]));

    MalObject *weak_prototype = mal_builtin_map_scaffold(
        vm,
        "WeakMap",
        mal_builtin_weak_map_constructor,
        MAL_INTRINSIC_WEAK_MAP_CONSTRUCTOR,
        MAL_INTRINSIC_WEAK_MAP_PROTOTYPE,
        "WeakMap"
    );

    vm->intrinsics[MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_GET] =
        mal_intrinsic_define_method_n(vm, weak_prototype, "get", 1, mal_builtin_weak_map_prototype_get);
    mal_builtin_members_define(vm, weak_prototype, MAL_BUILTIN_MEMBER_map_members_4);
    vm->intrinsics[MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_SET] =
        mal_intrinsic_define_method_n(vm, weak_prototype, "set", 2, mal_builtin_weak_map_prototype_set);
    vm->intrinsics[MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_HAS] =
        mal_intrinsic_define_method_n(vm, weak_prototype, "has", 1, mal_builtin_weak_map_prototype_has);
    vm->intrinsics[MAL_INTRINSIC_WEAK_MAP_PROTOTYPE_DELETE] =
        mal_intrinsic_define_method_n(vm, weak_prototype, "delete", 1, mal_builtin_weak_map_prototype_delete);
}

#include "generated/known_native_builtin_map_c.inc"
