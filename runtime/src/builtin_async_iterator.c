#include "builtin_async_iterator.h"

#include "builtin_generator.h"
#include "generator_object.h"
#include "builtin_promise.h"
#include "error_text.h"
#include "function_object.h"
#include "gc.h"
#include "intrinsics.h"
#include "microtask.h"
#include "object.h"
#include "value.h"
#include "vm.h"
#include "vm_ops.h"

// AsyncFromSyncIterator is implemented without a wrapper object: the record's
// next is a native closure over the sync iterator that does the
// AsyncFromSyncIteratorContinuation dance (await the value, repackage).
enum {
    MAL_AFS_NEXT_SLOT_SYNC_ITERATOR = 0,
    MAL_AFS_NEXT_SLOT_SYNC_NEXT = 1,
};
static MalCompletion mal_afs_normal(void) {
    return (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
}

typedef struct {
    MalValue promise;
    MalValue resolve;
    MalValue reject;
    MalRootSpan roots;
} MalAfsCapability;

static bool mal_afs_capability(MalVm *vm, MalAfsCapability *capability) {
    mal_promise_new_direct_capability(
        vm,
        &capability->promise,
        &capability->resolve,
        &capability->reject);
    mal_gc_root(&capability->roots, &capability->promise, 3);
    return true;
}

static MalValue mal_afs_finish(MalAfsCapability *capability, MalValue result) {
    mal_gc_unroot(&capability->roots);
    return result;
}

/** Reject a fresh capability with the pending throw and return its promise. */
static MalValue mal_afs_reject_pending(MalVm *vm, MalValue cap_promise, MalValue cap_reject) {
    MalValue error = vm->completion.value;
    vm->completion = mal_afs_normal();
    mal_promise_settle_direct(vm, cap_promise, cap_reject, true, error);
    vm->completion = mal_afs_normal();
    return cap_promise;
}

static MalValue mal_afs_await_value(
    MalVm *vm,
    MalValue value,
    bool done,
    MalValue sync_iterator,
    bool close_on_rejection,
    MalValue cap_promise,
    MalValue cap_reject
) {
    MalValue roots[3] = {
        value,
        sync_iterator,
        mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 3);

    // PromiseResolve(%Promise%, primitive) produces an inaccessible fulfilled
    // Promise here. Queue the typed continuation directly while preserving the
    // required asynchronous turn and iterator-close policy.
    if (!mal_value_is_object(roots[0])) {
        mal_vm_enqueue_async_from_sync_job(
            vm,
            roots[1],
            cap_promise,
            cap_reject,
            done,
            close_on_rejection,
            false,
            roots[0]);
        mal_gc_unroot(&span);
        return cap_promise;
    }

    if (!mal_promise_resolve_value(vm, roots[0], &roots[2])) {
        if (!done && close_on_rejection) {
            MalIteratorRecord record = {.iterator = roots[1], .next_method = mal_value_new_undefined()};
            mal_gc_native_rooted_begin(vm);
            mal_vm_iterator_close(vm, &record);
            mal_gc_native_rooted_end(vm);
        }
        MalValue rejected = mal_afs_reject_pending(vm, cap_promise, cap_reject);
        mal_gc_unroot(&span);
        return rejected;
    }

    mal_promise_perform_async_from_sync(
        vm,
        roots[2],
        roots[1],
        done,
        close_on_rejection,
        cap_promise,
        cap_reject);
    mal_gc_unroot(&span);
    return cap_promise;
}

static MalValue mal_async_from_sync_continuation(
    MalVm *vm,
    MalValue result,
    MalValue sync_iterator,
    bool close_on_rejection,
    MalValue cap_promise,
    MalValue cap_reject
) {
    if (!mal_value_is_object(result)) {
        mal_error_throw_iterator_result(vm, result);
        return mal_afs_reject_pending(vm, cap_promise, cap_reject);
    }
    MalValue roots[2] = {result, sync_iterator};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    MalValue done_value, value;
    bool ok = mal_vm_get_property(vm, roots[0], mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_DONE), &done_value);
    bool done = ok && mal_value_is_truthy(done_value);
    if (ok) ok = mal_vm_get_property(vm, roots[0], mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_VALUE), &value);
    MalValue continued = ok
        ? mal_afs_await_value(vm, value, done, roots[1], close_on_rejection, cap_promise, cap_reject)
        : mal_afs_reject_pending(vm, cap_promise, cap_reject);
    mal_gc_unroot(&span);
    return continued;
}

static MalCompletion mal_afs_call_sync(
    MalVm *vm, MalValue method, MalValue iterator, const MalValue *args, i32 arg_count
) {
    // The adapter's slots retain the iterator and its promise capability has a root span.
    // A method obtained from a getter may be reachable only from this call.
    MalRootSpan method_span;
    mal_gc_root(&method_span, &method, 1);
    mal_gc_native_rooted_begin(vm);
    MalCompletion result = mal_vm_call_value(vm, method, iterator, args, arg_count);
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&method_span);
    return result;
}

/** AsyncFromSyncIterator next: run the sync step, await its value, repackage. */
static MalValue mal_async_from_sync_next(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;

    MalNativeFunctionObject *self = mal_value_to_native_function_object(callee);
    MalValue sync_iterator = mal_native_function_object_get_slot(self, MAL_AFS_NEXT_SLOT_SYNC_ITERATOR);
    MalValue sync_next = mal_native_function_object_get_slot(self, MAL_AFS_NEXT_SLOT_SYNC_NEXT);

    MalAfsCapability capability;
    if (!mal_afs_capability(vm, &capability)) {
        return mal_value_new_undefined();
    }

    // Intrinsic next ignores the sent value and creates a fresh own-data result.
    // The adapter alone reads it, so it can await the cursor's value directly.
    MalIteratorRecord record = {.iterator = sync_iterator, .next_method = sync_next};
    MalIteratorObject *cursor = mal_vm_iterator_exact_cursor(&record);
    if (cursor != nullptr) {
        MalValue value;
        bool done;
        bool ok = mal_vm_iterator_try_step_in_place(cursor, &value, &done) ||
            mal_vm_iterator_step_protocol_cursor(vm, cursor, &record, &value, &done);
        MalValue result = ok
            ? mal_afs_await_value(vm, value, done, sync_iterator, true, capability.promise, capability.reject)
            : mal_afs_reject_pending(vm, capability.promise, capability.reject);
        return mal_afs_finish(&capability, result);
    }

    // for await calls next() without a value. An intrinsic generator then resumes in
    // place, and its yielded or returned value needs no result object to be read back.
    if (arg_count == 0) {
        MalValue value;
        bool done;
        mal_gc_native_rooted_begin(vm);
        int generator_step = mal_generator_try_iterator_resume(
            vm, sync_iterator, sync_next, MAL_VALUE_UNDEFINED, MAL_GENERATOR_RESUME_NEXT, &value, &done);
        mal_gc_native_rooted_end(vm);
        if (generator_step != 0) {
            MalValue result = generator_step == 1
                ? mal_afs_await_value(vm, value, done, sync_iterator, true, capability.promise, capability.reject)
                : generator_step == 2
                ? mal_async_from_sync_continuation(vm, value, sync_iterator, true, capability.promise, capability.reject)
                : mal_afs_reject_pending(vm, capability.promise, capability.reject);
            return mal_afs_finish(&capability, result);
        }
        mal_gc_native_rooted_begin(vm);
        int script_step = mal_vm_try_script_iterator_next(vm, &record, &value, &done);
        mal_gc_native_rooted_end(vm);
        if (script_step != 0) {
            MalValue result = script_step > 0
                ? mal_afs_await_value(vm, value, done, sync_iterator, true, capability.promise, capability.reject)
                : mal_afs_reject_pending(vm, capability.promise, capability.reject);
            return mal_afs_finish(&capability, result);
        }
    }

    MalCompletion step = mal_afs_call_sync(
        vm, sync_next, sync_iterator, args, arg_count >= 1 ? 1 : 0);
    if (step.kind == MAL_COMPLETION_THROW) {
        MalValue rejected = mal_afs_reject_pending(
            vm, capability.promise, capability.reject);
        return mal_afs_finish(&capability, rejected);
    }
    MalValue result = mal_async_from_sync_continuation(
        vm,
        step.value,
        sync_iterator,
        true,
        capability.promise,
        capability.reject);
    return mal_afs_finish(&capability, result);
}

static MalValue mal_async_from_sync_return(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    MalAfsCapability capability;
    if (!mal_afs_capability(vm, &capability)) return mal_value_new_undefined();

    MalNativeFunctionObject *self = mal_value_to_native_function_object(callee);
    MalValue iterator = mal_native_function_object_get_slot(self, MAL_AFS_NEXT_SLOT_SYNC_ITERATOR);
    MalValue return_method;
    if (!mal_vm_get_property(vm, iterator, mal_intrinsic_string_key(vm, "return"), &return_method)) {
        MalValue rejected = mal_afs_reject_pending(
            vm, capability.promise, capability.reject);
        return mal_afs_finish(&capability, rejected);
    }
    if (mal_value_is_nil(return_method)) {
        // Unlike a result the method returned, this one is not awaited, so the promise
        // settles without another job.
        MalValue value = arg_count >= 1 ? args[0] : mal_value_new_undefined();
        MalValue result = mal_vm_create_iter_result(vm, value, true);
        mal_promise_settle_direct(vm, capability.promise, capability.reject, false, result);
        return mal_afs_finish(&capability, capability.promise);
    }
    if (!mal_value_is_callable(return_method)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator return is not a function");
        MalValue rejected = mal_afs_reject_pending(
            vm, capability.promise, capability.reject);
        return mal_afs_finish(&capability, rejected);
    }
    MalCompletion completion = mal_afs_call_sync(
        vm, return_method, iterator, args, arg_count >= 1 ? 1 : 0);
    if (completion.kind != MAL_COMPLETION_NORMAL) {
        MalValue rejected = mal_afs_reject_pending(
            vm, capability.promise, capability.reject);
        return mal_afs_finish(&capability, rejected);
    }
    MalValue continued = mal_async_from_sync_continuation(
        vm,
        completion.value,
        iterator,
        false,
        capability.promise,
        capability.reject);
    return mal_afs_finish(&capability, continued);
}

static MalValue mal_async_from_sync_throw(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    MalAfsCapability capability;
    if (!mal_afs_capability(vm, &capability)) return mal_value_new_undefined();

    MalNativeFunctionObject *self = mal_value_to_native_function_object(callee);
    MalValue iterator = mal_native_function_object_get_slot(self, MAL_AFS_NEXT_SLOT_SYNC_ITERATOR);
    MalValue throw_method;
    if (!mal_vm_get_property(vm, iterator, mal_intrinsic_string_key(vm, "throw"), &throw_method)) {
        MalValue rejected = mal_afs_reject_pending(
            vm, capability.promise, capability.reject);
        return mal_afs_finish(&capability, rejected);
    }
    if (mal_value_is_nil(throw_method)) {
        MalIteratorRecord record = {.iterator = iterator, .next_method = mal_value_new_undefined()};
        mal_gc_native_rooted_begin(vm);
        bool closed = mal_vm_iterator_close_normal(vm, &record);
        mal_gc_native_rooted_end(vm);
        if (!closed) {
            MalValue rejected = mal_afs_reject_pending(
                vm, capability.promise, capability.reject);
            return mal_afs_finish(&capability, rejected);
        }
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "The iterator does not provide a 'throw' method");
        MalValue rejected = mal_afs_reject_pending(
            vm, capability.promise, capability.reject);
        return mal_afs_finish(&capability, rejected);
    }
    if (!mal_value_is_callable(throw_method)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator throw is not a function");
        MalValue rejected = mal_afs_reject_pending(
            vm, capability.promise, capability.reject);
        return mal_afs_finish(&capability, rejected);
    }
    MalCompletion completion = mal_afs_call_sync(
        vm, throw_method, iterator, args, arg_count >= 1 ? 1 : 0);
    if (completion.kind != MAL_COMPLETION_NORMAL) {
        MalValue rejected = mal_afs_reject_pending(
            vm, capability.promise, capability.reject);
        return mal_afs_finish(&capability, rejected);
    }
    MalValue continued = mal_async_from_sync_continuation(
        vm,
        completion.value,
        iterator,
        true,
        capability.promise,
        capability.reject);
    return mal_afs_finish(&capability, continued);
}

// Wrap an already-acquired sync iterator record with promise-returning
// next/return/throw methods. The closures retain the underlying sync record.
static void mal_async_from_sync_wrap(MalVm *vm, const MalIteratorRecord *sync_record, MalIteratorRecord *record_out) {
    MalValue roots[6] = {
        sync_record->iterator,
        sync_record->next_method,
        mal_value_new_undefined(),
        mal_value_new_undefined(),
        mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, 6);
    roots[2] = mal_value_from_object(mal_object_new(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE])));
    MalValue slots[2] = {roots[0], roots[1]};
    roots[3] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        nullptr,
        mal_async_from_sync_next,
        slots,
        2
    ));
    roots[4] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        nullptr, mal_async_from_sync_return, slots, 2));
    roots[5] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        nullptr, mal_async_from_sync_throw, slots, 2));
    MalObject *wrapper = mal_value_to_object(roots[2]);
    mal_object_set(wrapper, mal_intrinsic_string_key(vm, "next"), roots[3]);
    mal_object_set(wrapper, mal_intrinsic_string_key(vm, "return"), roots[4]);
    mal_object_set(wrapper, mal_intrinsic_string_key(vm, "throw"), roots[5]);
    record_out->iterator = roots[2];
    record_out->next_method = roots[3];
    mal_gc_unroot(&span);
}

bool mal_vm_async_iterator_from_method(
    MalVm *vm,
    MalValue value,
    MalValue method,
    bool method_is_async,
    MalIteratorRecord *record_out
) {
    MalCompletion completion = mal_vm_call_value(vm, method, value, nullptr, 0);
    if (completion.kind != MAL_COMPLETION_NORMAL) {
        return false;
    }
    if (!mal_value_is_object(completion.value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            method_is_async ? "Result of the Symbol.asyncIterator method is not an object"
                : "Result of the Symbol.iterator method is not an object");
        return false;
    }
    MalIteratorRecord record = {
        .iterator = completion.value,
        .next_method = mal_value_new_undefined(),
    };
    MalRootSpan record_span;
    mal_gc_root(&record_span, &record.iterator, 2);
    bool ok = mal_vm_get_property(
        vm, record.iterator, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_NEXT),
        &record.next_method);
    if (ok) {
        if (method_is_async) *record_out = record;
        else mal_async_from_sync_wrap(vm, &record, record_out);
    }
    mal_gc_unroot(&record_span);
    return ok;
}

bool mal_vm_get_async_iterator_with_error(
    MalVm *vm, MalValue value, MalIteratorRecord *record_out,
    MalIteratorTypeError report, MalValue context
) {
    MAL_OPERATION_CONVERT(vm, value);
    MalValue method;
    if (!mal_vm_get_property(vm, value, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_ASYNC_ITERATOR), &method)) {
        return false;
    }

    if (mal_value_is_callable(method)) {
        return mal_vm_async_iterator_from_method(vm, value, method, true, record_out);
    }

    // GetMethod: a @@asyncIterator that is present but not callable is a TypeError
    // — do NOT fall back to @@iterator (the sync method is never even looked up).
    if (!mal_value_is_nil(method)) {
        if (report != nullptr) report(vm, value, context);
        else mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Symbol.asyncIterator is not a function");
        return false;
    }

    // Undefined/null @@asyncIterator: wrap the sync iterator (async-from-sync).
    MalIteratorRecord sync_record;
    if (!mal_vm_get_iterator_with_error(vm, value, &sync_record, report, context)) {
        return false;
    }
    mal_async_from_sync_wrap(vm, &sync_record, record_out);
    return true;
}

bool mal_vm_get_async_iterator(MalVm *vm, MalValue value, MalIteratorRecord *record_out) {
    return mal_vm_get_async_iterator_with_error(vm, value, record_out, nullptr, MAL_VALUE_UNDEFINED);
}
