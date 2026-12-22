#include "builtin_iterator_helpers.h"
#include "builtin_members.h"

#include <assert.h>
#include <math.h>

#include "array_object.h"
#include "ascii.h"
#include "builtin_iterator.h"
#include "function_object.h"
#include "heap.h"
#include "intrinsics.h"
#include "object.h"
#include "object_ops.h"
#include "rooted_collection.h"
#include "text_buffer.h"
#include "value.h"
#include "value_ops.h"
#include "vm.h"
#include "vm_ops.h"

/** GetIteratorDirect(this): require an object and cache its `next`. */
static bool mal_ih_get_direct(MalVm *vm, MalValue this_value, MalIteratorRecord *record_out) {
    if (!mal_value_is_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator method called on non-object");
        return false;
    }
    MalValue next;
    if (!mal_vm_get_property(
            vm, this_value,
            mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_NEXT), &next)) {
        return false;
    }
    record_out->iterator = this_value;
    record_out->next_method = next;
    return true;
}

// Unlike GetIterator, an absent @@iterator treats the object itself as the iterator.
static bool mal_ih_get_flattenable(MalVm *vm, MalValue obj, MalIteratorRecord *record_out) {
    if (!mal_value_is_object(obj)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Value is not an object");
        return false;
    }
    MalValue roots[3] = {obj, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, 3);
    bool ok = false;
    if (!mal_vm_get_iterator_method(vm, obj, &roots[1])) {
        goto done;
    }
    if (mal_value_is_nil(roots[1])) {
        roots[2] = obj;
    } else if (mal_value_is_callable(roots[1])) {
        MalCompletion completion = mal_vm_call_value(vm, roots[1], obj, nullptr, 0);
        if (completion.kind != MAL_COMPLETION_NORMAL) goto done;
        if (!mal_value_is_object(completion.value)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator is not an object");
            goto done;
        }
        roots[2] = completion.value;
    } else {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "@@iterator is not a function");
        goto done;
    }
    MalValue next;
    if (!mal_vm_get_property(vm, roots[2], mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_NEXT), &next)) goto done;
    record_out->iterator = roots[2];
    record_out->next_method = next;
    ok = true;
done:
    mal_gc_unroot(&span);
    return ok;
}

/**
 * Eager-method preamble: require an Object receiver, validate the predicate is
 * callable, then GetIteratorDirect. The callable check happens BEFORE `next` is
 * read; on failure the underlying iterator is closed (only `return` is read)
 * and a TypeError is thrown. Returns false (throw pending) on any failure.
 */
static bool mal_ih_get_direct_with_callback(MalVm *vm, MalValue this_value, MalValue callback, const byte *message, MalIteratorRecord *record_out) {
    if (!mal_value_is_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator method called on non-object");
        return false;
    }
    if (!mal_value_is_callable(callback)) {
        MalIteratorRecord closing = {.iterator = this_value, .next_method = mal_value_new_undefined()};
        mal_vm_iterator_close(vm, &closing);
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message);
        return false;
    }
    return mal_ih_get_direct(vm, this_value, record_out);
}

static MalIteratorRecord mal_ih_underlying(const MalIteratorHelperObject *self) {
    return (MalIteratorRecord) {.iterator = self->iterator, .next_method = self->next_method};
}

static bool mal_ih_finish(
    MalIteratorHelperObject *self, MalValue *value_out, bool *done_out
) {
    self->done = true;
    *value_out = mal_value_new_undefined();
    *done_out = true;
    return true;
}

static bool mal_ih_yield(MalValue value, MalValue *value_out, bool *done_out) {
    *value_out = value;
    *done_out = false;
    return true;
}

static bool mal_ih_step_map(
    MalVm *vm, MalIteratorHelperObject *self,
    MalValue *value_out, bool *done_out
) {
    MalIteratorRecord record = mal_ih_underlying(self);
    MalValue value;
    bool done;
    if (!mal_vm_iterator_step(vm, &record, &value, &done)) {
        return false;
    }
    if (done) {
        return mal_ih_finish(self, value_out, done_out);
    }
    MalValue callback_args[2] = {value, mal_value_from_f64(self->counter++)};
    MalRootSpan callback_span;
    mal_gc_root(&callback_span, callback_args, 2);
    MalCompletion mapped = mal_vm_call_builtin_callback(vm, self->callback, mal_value_new_undefined(), callback_args, 2);
    mal_gc_unroot(&callback_span);
    if (mapped.kind == MAL_COMPLETION_THROW) {
        self->done = true;
        mal_vm_iterator_close(vm, &record);
        return false;
    }
    return mal_ih_yield(mapped.value, value_out, done_out);
}

static bool mal_ih_step_filter(
    MalVm *vm, MalIteratorHelperObject *self,
    MalValue *value_out, bool *done_out
) {
    MalIteratorRecord record = mal_ih_underlying(self);
    while (true) {
        MalValue value;
        bool done;
        if (!mal_vm_iterator_step(vm, &record, &value, &done)) {
            return false;
        }
        if (done) {
            return mal_ih_finish(self, value_out, done_out);
        }
        MalValue callback_args[2] = {value, mal_value_from_f64(self->counter++)};
        MalRootSpan callback_span;
        mal_gc_root(&callback_span, callback_args, 2);
        MalCompletion kept = mal_vm_call_builtin_callback(vm, self->callback, mal_value_new_undefined(), callback_args, 2);
        mal_gc_unroot(&callback_span);
        if (kept.kind == MAL_COMPLETION_THROW) {
            self->done = true;
            mal_vm_iterator_close(vm, &record);
            return false;
        }
        if (mal_value_is_truthy(kept.value)) {
            return mal_ih_yield(value, value_out, done_out);
        }
    }
}

static bool mal_ih_step_take(
    MalVm *vm, MalIteratorHelperObject *self,
    MalValue *value_out, bool *done_out
) {
    MalIteratorRecord record = mal_ih_underlying(self);
    if (self->counter <= 0.0) {
        // Normal-completion close: a throwing return() must surface here.
        self->done = true;
        if (!mal_vm_iterator_close_normal(vm, &record)) {
            return false;
        }
        *value_out = mal_value_new_undefined();
        *done_out = true;
        return true;
    }
    self->counter -= 1.0;
    MalValue value;
    bool done;
    if (!mal_vm_iterator_step(vm, &record, &value, &done)) {
        return false;
    }
    if (done) {
        return mal_ih_finish(self, value_out, done_out);
    }
    return mal_ih_yield(value, value_out, done_out);
}

static bool mal_ih_step_drop(
    MalVm *vm, MalIteratorHelperObject *self,
    MalValue *value_out, bool *done_out
) {
    MalIteratorRecord record = mal_ih_underlying(self);
    while (self->counter > 0.0) {
        bool done;
        if (!mal_vm_iterator_skip(vm, &record, &done)) {
            return false;
        }
        if (done) {
            return mal_ih_finish(self, value_out, done_out);
        }
        self->counter -= 1.0;
    }
    MalValue value;
    bool done;
    if (!mal_vm_iterator_step(vm, &record, &value, &done)) {
        return false;
    }
    if (done) {
        return mal_ih_finish(self, value_out, done_out);
    }
    return mal_ih_yield(value, value_out, done_out);
}

static void mal_ih_set_inner(MalIteratorHelperObject *self, MalValue iterator, MalValue next) {
    mal_gc_write_barrier(self->inner_iterator);
    mal_gc_write_barrier(self->inner_next);
    self->inner_iterator = iterator;
    self->inner_next = next;
    // Resumed helpers may be old while the newly opened iterator is young.
    mal_gc_card(&self->object.header, iterator);
    mal_gc_card(&self->object.header, next);
}

static bool mal_ih_step_flatmap(
    MalVm *vm, MalIteratorHelperObject *self,
    MalValue *value_out, bool *done_out
) {
    MalIteratorRecord outer = mal_ih_underlying(self);
    while (true) {
        if (!mal_value_is_undefined(self->inner_iterator)) {
            MalIteratorRecord inner = {.iterator = self->inner_iterator, .next_method = self->inner_next};
            MalValue value;
            bool done;
            if (!mal_vm_iterator_step(vm, &inner, &value, &done)) {
                // IfAbruptCloseIterator(innerNext, iterated): an abrupt inner
                // step closes the OUTER iterator, keeping the original throw.
                self->done = true;
                mal_vm_iterator_close(vm, &outer);
                return false;
            }
            if (!done) {
                return mal_ih_yield(value, value_out, done_out);
            }
            mal_ih_set_inner(self, mal_value_new_undefined(), mal_value_new_undefined());
        }

        MalValue value;
        bool done;
        if (!mal_vm_iterator_step(vm, &outer, &value, &done)) {
            return false;
        }
        if (done) {
            return mal_ih_finish(self, value_out, done_out);
        }
        MalValue callback_args[2] = {value, mal_value_from_f64(self->counter++)};
        MalRootSpan callback_span;
        mal_gc_root(&callback_span, callback_args, 2);
        MalCompletion mapped = mal_vm_call_builtin_callback(vm, self->callback, mal_value_new_undefined(), callback_args, 2);
        mal_gc_unroot(&callback_span);
        if (mapped.kind == MAL_COMPLETION_THROW) {
            self->done = true;
            mal_vm_iterator_close(vm, &outer);
            return false;
        }
        MalIteratorRecord inner;
        if (!mal_ih_get_flattenable(vm, mapped.value, &inner)) {
            self->done = true;
            mal_vm_iterator_close(vm, &outer);
            return false;
        }
        mal_ih_set_inner(self, inner.iterator, inner.next_method);
    }
}

static MalValue mal_ih_zip_get(MalVm *vm, MalValue array, i32 index);

static bool mal_ih_step_concat(
    MalVm *vm, MalIteratorHelperObject *self,
    MalValue *value_out, bool *done_out
) {
    // sources/source_methods are intrinsic arrays this helper owns.
    i32 length = (i32) mal_array_object_length(mal_value_to_array_object(self->sources));

    while (true) {
        if (!mal_value_is_undefined(self->inner_iterator)) {
            MalIteratorRecord inner = {.iterator = self->inner_iterator, .next_method = self->inner_next};
            MalValue value;
            bool done;
            if (!mal_vm_iterator_step(vm, &inner, &value, &done)) {
                return false;
            }
            if (!done) {
                return mal_ih_yield(value, value_out, done_out);
            }
            mal_ih_set_inner(self, mal_value_new_undefined(), mal_value_new_undefined());
        }

        if (self->state.index >= length) {
            return mal_ih_finish(self, value_out, done_out);
        }

        // Open the next source: call its captured @@iterator method.
        MalValue iterable;
        MalValue method;
        iterable = mal_ih_zip_get(vm, self->sources, self->state.index);
        method = mal_ih_zip_get(vm, self->source_methods, self->state.index);
        self->state.index++;

        MalCompletion opened = mal_vm_call_value(vm, method, iterable, nullptr, 0);
        if (opened.kind != MAL_COMPLETION_NORMAL) {
            self->done = true;
            return false;
        }
        if (!mal_value_is_object(opened.value)) {
            self->done = true;
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator is not an object");
            return false;
        }
        MalRootSpan opened_span;
        mal_gc_root(&opened_span, &opened.value, 1);
        MalValue inner_next;
        bool got_next = mal_vm_get_property(
            vm, opened.value, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_NEXT), &inner_next);
        if (got_next) mal_ih_set_inner(self, opened.value, inner_next);
        mal_gc_unroot(&opened_span);
        if (!got_next) {
            self->done = true;
            return false;
        }
    }
}

// --- Iterator.zip / Iterator.zipKeyed ---------------------------------------

static i32 mal_ih_zip_count(MalIteratorHelperObject *self) {
    return (i32) mal_array_object_length(mal_value_to_array_object(self->sources));
}

static MalValue mal_ih_zip_get(MalVm *vm, MalValue array, i32 index) {
    MalValue out;
    if (mal_array_object_dense_get(
            mal_value_to_array_object(array), (u32) index, &out)) {
        return out;
    }
    mal_vm_get_property(vm, array, mal_key_index(index), &out);
    return out;
}

static void mal_ih_zip_set(MalVm *vm, MalValue array, i32 index, MalValue value) {
    (void) vm;
    mal_array_object_store(mal_value_to_array_object(array), mal_key_index(index), value);
}

/**
 * IteratorClose every still-open source (a null entry is already exhausted),
 * except index `skip`. mal_vm_iterator_close keeps any already-pending throw, so
 * call this after setting the abrupt completion to propagate it.
 */
static void mal_ih_zip_close_all(MalVm *vm, MalIteratorHelperObject *self, i32 skip) {
    i32 count = mal_ih_zip_count(self);
    // IfAbruptCloseIterators / CloseAllIterators close in reverse List order.
    for (i32 i = count - 1; i >= 0; i--) {
        if (i == skip) {
            continue;
        }
        MalValue iter = mal_ih_zip_get(vm, self->sources, i);
        if (mal_value_is_null(iter) || !mal_value_is_object(iter)) {
            continue;
        }
        MalValue next_method = mal_ih_zip_get(vm, self->source_methods, i);
        MalIteratorRecord record = {.iterator = iter, .next_method = next_method};
        // With a throw already pending, preserve it (swallow secondary close
        // errors); otherwise a throwing return() is the result and propagates.
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            mal_vm_iterator_close(vm, &record);
        } else {
            mal_vm_iterator_close_normal(vm, &record);
        }
    }
}

/** finishResults: a fresh array for zip, a fresh object keyed by zip_keys for zipKeyed. */
static MalValue mal_ih_zip_finish_results(MalVm *vm, MalIteratorHelperObject *self, MalValue results, i32 count) {
    if (mal_value_is_undefined(self->zip_keys)) {
        return results;
    }
    // zipKeyed builds a null-prototype object.
    MalObject *object = mal_object_new(&vm->heap, nullptr);
    for (i32 i = 0; i < count; i++) {
        MalValue key_value = mal_ih_zip_get(vm, self->zip_keys, i);
        MalValue value = mal_ih_zip_get(vm, results, i);
        MalKey key;
        mal_vm_value_to_property_key(vm, key_value, &key);
        MalPropertyDesc desc = mal_intrinsic_data_desc(
            value, MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
        mal_object_define_own(object, key, &desc);
    }
    return mal_value_from_object(object);
}

static bool mal_ih_step_zip(
    MalVm *vm, MalIteratorHelperObject *self,
    MalValue *value_out, bool *done_out
) {
    i32 count = mal_ih_zip_count(self);
    if (count == 0) {
        return mal_ih_finish(self, value_out, done_out);
    }

    MalValue results = mal_value_from_array_object(
        mal_intrinsic_new_dense_array(vm, (u32) count));
    i32 open = 0;

    for (i32 i = 0; i < count; i++) {
        MalValue iter = mal_ih_zip_get(vm, self->sources, i);
        MalValue result;

        if (mal_value_is_null(iter)) {
            result = mal_ih_zip_get(vm, self->zip_padding, i);
        } else {
            open++;
            MalValue next_method = mal_ih_zip_get(vm, self->source_methods, i);
            MalIteratorRecord record = {.iterator = iter, .next_method = next_method};
            MalValue value;
            bool done;
            if (!mal_vm_iterator_step(vm, &record, &value, &done)) {
                // Abrupt step: close the rest, propagate the pending throw.
                self->done = true;
                mal_ih_zip_close_all(vm, self, i);
                return false;
            }

            if (!done) {
                result = value;
            } else if (self->zip_mode == MAL_ITERATOR_ZIP_SHORTEST) {
                // Any input finishing ends iteration; close the others.
                self->done = true;
                mal_ih_zip_set(vm, self->sources, i, mal_value_new_null());
                mal_ih_zip_close_all(vm, self, -1);
                if (vm->completion.kind == MAL_COMPLETION_THROW) {
                    return false;
                }
                return mal_ih_finish(self, value_out, done_out);
            } else if (self->zip_mode == MAL_ITERATOR_ZIP_LONGEST) {
                mal_ih_zip_set(vm, self->sources, i, mal_value_new_null());
                open--;
                result = mal_ih_zip_get(vm, self->zip_padding, i);
            } else {
                // strict: all inputs must have the same length.
                self->done = true;
                mal_ih_zip_set(vm, self->sources, i, mal_value_new_null());
                if (i == 0) {
                    // The first input ended; every other input must also be done.
                    for (i32 k = 1; k < count; k++) {
                        MalValue k_iter = mal_ih_zip_get(vm, self->sources, k);
                        MalValue k_next = mal_ih_zip_get(vm, self->source_methods, k);
                        MalIteratorRecord k_record = {.iterator = k_iter, .next_method = k_next};
                        bool k_done;
                        if (!mal_vm_iterator_skip(vm, &k_record, &k_done)) {
                            mal_ih_zip_set(vm, self->sources, k, mal_value_new_null());
                            mal_ih_zip_close_all(vm, self, -1);
                            return false;
                        }
                        if (!k_done) {
                            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator.zip strict mode: iterators have different lengths");
                            mal_ih_zip_close_all(vm, self, -1);
                            return false;
                        }
                        mal_ih_zip_set(vm, self->sources, k, mal_value_new_null());
                    }
                    return mal_ih_finish(self, value_out, done_out);
                }
                // A later input ended while earlier ones produced values.
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator.zip strict mode: iterators have different lengths");
                mal_ih_zip_close_all(vm, self, -1);
                return false;
            }
        }

        mal_ih_zip_set(vm, results, i, result);
    }

    // longest: a round with no real value means every input is exhausted.
    if (self->zip_mode == MAL_ITERATOR_ZIP_LONGEST && open == 0) {
        return mal_ih_finish(self, value_out, done_out);
    }

    return mal_ih_yield(
        mal_ih_zip_finish_results(vm, self, results, count), value_out, done_out);
}

static void mal_ih_chunk_append(MalArrayObject *array, u32 index, MalValue value) {
    if (mal_array_object_fresh_dense_append(array, value)) {
        return;
    }
    mal_array_object_store(array, mal_key_index(index), value);
}

static bool mal_ih_step_chunks(
    MalVm *vm, MalIteratorHelperObject *self,
    MalValue *value_out, bool *done_out
) {
    MalIteratorRecord record = mal_ih_underlying(self);
    MalArrayObject *chunk = mal_intrinsic_new_array(vm, 0);
    u32 length = 0;
    while ((f64) length < self->counter) {
        MalValue value;
        bool done;
        if (!mal_vm_iterator_step(vm, &record, &value, &done)) {
            self->done = true;
            return false;
        }
        if (done) {
            if (length == 0) {
                return mal_ih_finish(self, value_out, done_out);
            }
            self->done = true;
            return mal_ih_yield(
                mal_value_from_array_object(chunk), value_out, done_out);
        }
        mal_ih_chunk_append(chunk, length++, value);
    }
    return mal_ih_yield(
        mal_value_from_array_object(chunk), value_out, done_out);
}

static MalValue mal_ih_window_snapshot(MalVm *vm, MalArrayObject *buffer) {
    u32 length = buffer->length;
    MalValue result = mal_value_from_array_object(
        mal_intrinsic_new_dense_array(vm, length));
    for (u32 index = 0; index < length; index++) {
        MalValue value;
        bool present = mal_array_object_dense_get(buffer, index, &value);
        assert(present);
        mal_array_object_store(
            mal_value_to_array_object(result), mal_key_index(index), value);
    }
    return result;
}

static bool mal_ih_step_windows(
    MalVm *vm, MalIteratorHelperObject *self,
    MalValue *value_out, bool *done_out
) {
    MalIteratorRecord record = mal_ih_underlying(self);
    MalArrayObject *buffer = mal_value_to_array_object(self->sources);
    while (true) {
        MalValue value;
        bool done;
        if (!mal_vm_iterator_step(vm, &record, &value, &done)) {
            self->done = true;
            return false;
        }
        if (done) {
            if (self->state.index != 0 && buffer->length != 0 &&
                (f64) buffer->length < self->counter) {
                self->done = true;
                return mal_ih_yield(
                    mal_ih_window_snapshot(vm, buffer), value_out, done_out);
            }
            return mal_ih_finish(self, value_out, done_out);
        }
        if ((f64) buffer->length == self->counter) {
            mal_array_object_dense_shift(buffer);
        }
        mal_ih_chunk_append(buffer, buffer->length, value);
        if ((f64) buffer->length == self->counter) {
            return mal_ih_yield(
                mal_ih_window_snapshot(vm, buffer), value_out, done_out);
        }
    }
}

static bool mal_ih_has_callback(MalIteratorHelperKind kind) {
    return kind == MAL_ITERATOR_HELPER_MAP || kind == MAL_ITERATOR_HELPER_FILTER ||
        kind == MAL_ITERATOR_HELPER_FLATMAP;
}

static bool mal_ih_advance(
    MalVm *vm, MalIteratorHelperObject *self,
    MalValue *value_out, bool *done_out
) {
    bool has_callback = mal_ih_has_callback(self->kind);
    MalValue live_helper = mal_value_from_iterator_helper_object(self);
    MalRootSpan helper_span;
    if (has_callback) mal_gc_root(&helper_span, &live_helper, 1);
    MalExactScriptCall callback;
    bool resumed = false;
    if (has_callback && self->state.callback_function_index >= 0 &&
        self->state.callback_function_index < vm->runtime_image->function_count &&
        (vm->exact_script_call == nullptr || vm->exact_script_call->callee != self->callback)
#if MAL_REALMS
        && mal_vm_owns_realm(vm, mal_value_to_function_object(self->callback)->realm)
#endif
    ) {
        i32 index = self->state.callback_function_index;
        // Only the stable ID survives suspension; eval may relocate the function table.
        MalCompiledFunction compiled = vm->runtime_image->functions[index].compiled;
        if (compiled != nullptr) {
            callback = (MalExactScriptCall) {
                .previous = vm->exact_script_call,
                .callee = self->callback,
                .function_index = index,
                .compiled_callback = compiled,
                .numeric_sort_comparator = nullptr,
                .numeric_sort_kernel = nullptr,
                .env = mal_value_to_function_object(self->callback)->creation_env,
                .numeric_reduce_callback = nullptr,
            };
            vm->exact_script_call = &callback;
            resumed = true;
            MAL_PERF_COUNT(iterator_lazy_callback_resumes);
        }
    }
    bool ok;
    switch (self->kind) {
        case MAL_ITERATOR_HELPER_MAP:
            ok = mal_ih_step_map(vm, self, value_out, done_out);
            break;
        case MAL_ITERATOR_HELPER_FILTER:
            ok = mal_ih_step_filter(vm, self, value_out, done_out);
            break;
        case MAL_ITERATOR_HELPER_TAKE:
            ok = mal_ih_step_take(vm, self, value_out, done_out);
            break;
        case MAL_ITERATOR_HELPER_DROP:
            ok = mal_ih_step_drop(vm, self, value_out, done_out);
            break;
        case MAL_ITERATOR_HELPER_FLATMAP:
            ok = mal_ih_step_flatmap(vm, self, value_out, done_out);
            break;
        case MAL_ITERATOR_HELPER_CONCAT:
            ok = mal_ih_step_concat(vm, self, value_out, done_out);
            break;
        case MAL_ITERATOR_HELPER_ZIP:
            ok = mal_ih_step_zip(vm, self, value_out, done_out);
            break;
        case MAL_ITERATOR_HELPER_CHUNKS:
            ok = mal_ih_step_chunks(vm, self, value_out, done_out);
            break;
        case MAL_ITERATOR_HELPER_WINDOWS:
            ok = mal_ih_step_windows(vm, self, value_out, done_out);
            break;
        default:
            ok = mal_ih_finish(self, value_out, done_out);
            break;
    }
    if (resumed) vm->exact_script_call = callback.previous;
    // The helper's closure is a generator body: any abrupt completion, including
    // one from the underlying iterator, completes it.
    if (!ok) self->done = true;
    if (has_callback) mal_gc_unroot(&helper_span);
    return ok;
}

/** The receiver of %IteratorHelperPrototype%'s methods, or null with a pending TypeError. */
static MalIteratorHelperObject *mal_ih_receiver(MalVm *vm, MalValue this_value) {
    if (mal_value_is_iterator_helper_object(this_value)) {
        MalIteratorHelperObject *self = mal_value_to_iterator_helper_object(this_value);
        if (self->kind != MAL_ITERATOR_HELPER_WRAP) return self;
    }
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Receiver is not an Iterator Helper");
    return nullptr;
}

/** RequireInternalSlot(this, [[Iterated]]), or null with a pending TypeError. */
static MalIteratorHelperObject *mal_ih_wrapper_receiver(MalVm *vm, MalValue this_value) {
    if (mal_value_is_iterator_helper_object(this_value)) {
        MalIteratorHelperObject *self = mal_value_to_iterator_helper_object(this_value);
        if (self->kind == MAL_ITERATOR_HELPER_WRAP) return self;
    }
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Receiver is not a wrapped iterator");
    return nullptr;
}

/*
 * The methods of %WrapForValidIteratorPrototype% only forward. A wrapper has no state of
 * its own, so it can be re-entered and still steps its iterator after a throw or an end.
 */
static MalValue mal_ih_wrapper_next(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;
    MalIteratorHelperObject *self = mal_ih_wrapper_receiver(vm, this_value);
    if (self == nullptr) return mal_value_new_undefined();
    MalCompletion result = mal_vm_call_value(vm, self->next_method, self->iterator, nullptr, 0);
    return result.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : result.value;
}

static MalValue mal_ih_wrapper_return(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;
    MalIteratorHelperObject *self = mal_ih_wrapper_receiver(vm, this_value);
    if (self == nullptr) return mal_value_new_undefined();
    MalValue return_method;
    if (!mal_vm_get_property(vm, self->iterator, mal_intrinsic_string_key(vm, "return"), &return_method)) {
        return mal_value_new_undefined();
    }
    if (mal_value_is_nil(return_method)) {
        return mal_vm_create_iter_result(vm, mal_value_new_undefined(), true);
    }
    MalCompletion result = mal_vm_call_value(vm, return_method, self->iterator, nullptr, 0);
    return result.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : result.value;
}

static MalValue mal_ih_proto_next(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;
    MalIteratorHelperObject *self = mal_ih_receiver(vm, this_value);
    if (self == nullptr) return mal_value_new_undefined();
    // GeneratorValidate: a re-entrant next() (the body is already on the stack)
    // is a TypeError, not a recursive resume.
    if (self->running) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator Helper is already running");
        return mal_value_new_undefined();
    }
    if (self->done) {
        return mal_vm_create_iter_result(vm, mal_value_new_undefined(), true);
    }
    if (self->kind == MAL_ITERATOR_HELPER_ZIP) {
        self->state.index = 1;
    }
    self->running = true;
    MalValue value;
    bool done;
    MalValue result = mal_ih_advance(vm, self, &value, &done)
        ? mal_vm_create_iter_result(vm, value, done)
        : mal_value_new_undefined();
    self->running = false;
    return result;
}

static int mal_ih_try_step(
    MalVm *vm, const MalIteratorRecord *record,
    MalValue *value_out, bool *done_out, bool skip
) {
    if (!mal_value_is_native_function_object(record->next_method)) return 0;
    MalNativeFunctionCallback next = mal_native_function_object_callback(
        mal_value_to_native_function_object(record->next_method));
    MalIteratorHelperObject *self =
        mal_value_to_iterator_helper_object(record->iterator);
    if (self->kind == MAL_ITERATOR_HELPER_WRAP) {
        if (next != mal_ih_wrapper_next) return 0;
        MalIteratorRecord wrapped = mal_ih_underlying(self);
        vm->gc_native_frames++;
        bool stepped = skip ? mal_vm_iterator_skip(vm, &wrapped, done_out)
                            : mal_vm_iterator_step(vm, &wrapped, value_out, done_out);
        vm->gc_native_frames--;
        return stepped ? 1 : -1;
    }
    if (next != mal_ih_proto_next) return 0;
    if (self->running) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Iterator Helper is already running");
        return -1;
    }
    if (self->done) {
        *value_out = mal_value_new_undefined();
        *done_out = true;
        return 1;
    }

    // This is the allocation-free equivalent of calling the exact native
    // helper next method and immediately unwrapping its {value, done} result.
    // Recreate that native frame's GC suppression while helper state and callback
    // scratch live in C locals.
    if (self->kind == MAL_ITERATOR_HELPER_ZIP) {
        self->state.index = 1;
    }
    self->running = true;
    vm->gc_native_frames++;
    bool ok = mal_ih_advance(vm, self, value_out, done_out);
    vm->gc_native_frames--;
    self->running = false;
    return ok ? 1 : -1;
}

static MalValue mal_ih_proto_return(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;
    MalIteratorHelperObject *self = mal_ih_receiver(vm, this_value);
    if (self == nullptr) return mal_value_new_undefined();
    if (self->running) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator Helper is already running");
        return mal_value_new_undefined();
    }

    // Already completed (exhausted or previously returned): do not forward.
    // %IteratorHelperPrototype%.return ignores its argument; the result value
    // is always undefined.
    if (self->done) {
        return mal_vm_create_iter_result(vm, mal_value_new_undefined(), true);
    }
    self->done = true;

    // A suspended-start generator becomes completed before closing its inputs,
    // so close hooks may observe completed rather than executing state.
    self->running = self->kind != MAL_ITERATOR_HELPER_ZIP || self->state.index != 0;

    // zip closes every still-open input iterator.
    if (self->kind == MAL_ITERATOR_HELPER_ZIP) {
        mal_ih_zip_close_all(vm, self, -1);
        self->running = false;
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            return mal_value_new_undefined();
        }
        return mal_vm_create_iter_result(vm, mal_value_new_undefined(), true);
    }

    // Normal-completion close: a throwing return() on the underlying iterator
    // must surface to the caller of %IteratorHelper%.return. concat has no
    // single underlying iterator; only its currently-open inner one is closed.
    if (!mal_value_is_undefined(self->inner_iterator)) {
        MalIteratorRecord inner = {.iterator = self->inner_iterator, .next_method = self->inner_next};
        if (!mal_vm_iterator_close_normal(vm, &inner)) {
            self->running = false;
            return mal_value_new_undefined();
        }
    }
    if (mal_value_is_object(self->iterator)) {
        MalIteratorRecord record = mal_ih_underlying(self);
        if (!mal_vm_iterator_close_normal(vm, &record)) {
            self->running = false;
            return mal_value_new_undefined();
        }
    }
    self->running = false;
    return mal_vm_create_iter_result(vm, mal_value_new_undefined(), true);
}

static MalValue mal_ih_new(MalVm *vm, MalIteratorHelperKind kind, const MalIteratorRecord *record, MalValue callback, f64 counter) {
    // Every image that can create a helper installs its next protocol.
    assert(vm->iterator_helper_step != nullptr);
    MalIteratorHelperObject *helper = mal_heap_alloc(&vm->heap, sizeof(MalIteratorHelperObject), MAL_HEAP_ITERATOR_HELPER_OBJECT);
    MalIntrinsic prototype = kind == MAL_ITERATOR_HELPER_WRAP
        ? MAL_INTRINSIC_WRAP_FOR_VALID_ITERATOR_PROTOTYPE
        : MAL_INTRINSIC_ITERATOR_HELPER_PROTOTYPE;
    mal_object_init_deferred(&vm->heap, &helper->object, mal_value_to_object(vm->intrinsics[prototype]));
    helper->kind = kind;
    helper->iterator = record->iterator;
    helper->next_method = record->next_method;
    helper->callback = callback;
    helper->counter = counter;
    helper->done = false;
    helper->running = false;
    helper->state.index = 0;
    if (mal_ih_has_callback(kind)) {
        MalExactScriptCall candidate;
        bool nominated = mal_vm_prepare_builtin_callback(vm, callback, &candidate);
        helper->state.callback_function_index = nominated ? candidate.function_index : -1;
        if (nominated) MAL_PERF_COUNT(iterator_lazy_callback_nominations);
    }
    helper->inner_iterator = mal_value_new_undefined();
    helper->inner_next = mal_value_new_undefined();
    helper->sources = mal_value_new_undefined();
    helper->source_methods = mal_value_new_undefined();
    helper->zip_padding = mal_value_new_undefined();
    helper->zip_keys = mal_value_new_undefined();
    helper->zip_mode = MAL_ITERATOR_ZIP_SHORTEST;
    return mal_value_from_iterator_helper_object(helper);
}

/** take/drop ToIntegerOrInfinity-with-RangeError, atop a full vm ToNumber. */
static bool mal_ih_limit(MalVm *vm, MalValue value, f64 *out) {
    f64 number;
    if (!mal_vm_to_number(vm, value, &number)) {
        return false; // TypeError on BigInt/Symbol/bad @@toPrimitive
    }
    if (isnan(number)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Iterator limit must not be NaN");
        return false;
    }
    if (isfinite(number) && number > MAL_NUMBER_MAX_SAFE_INTEGER) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Iterator limit exceeds the maximum safe integer");
        return false;
    }
    f64 integer = isinf(number) ? number : trunc(number);
    if (integer < 0.0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Iterator limit must be non-negative");
        return false;
    }
    *out = integer;
    return true;
}

/**
 * Close `this` on a failed argument validation. The spec performs an
 * IteratorClose here even though GetIteratorDirect has not run, so only the
 * `return` method is read (never `next`). Any error from the validation that
 * is already pending must win over a secondary close error, so this swallows.
 */
static void mal_ih_close_on_validation_failure(MalVm *vm, MalValue this_value) {
    MalIteratorRecord record = {.iterator = this_value, .next_method = mal_value_new_undefined()};
    mal_vm_iterator_close(vm, &record);
}

static MalValue mal_ih_lazy(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalIteratorHelperKind kind, bool wants_callback) {
    // Step 2: O must be an Object. (Done before any argument coercion/close.)
    if (!mal_value_is_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator method called on non-object");
        return mal_value_new_undefined();
    }

    MalValue callback = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    f64 counter = 0.0;

    // Steps 3-6: validate the argument BEFORE GetIteratorDirect (so `next` is
    // not read), closing the underlying iterator if validation is abrupt.
    if (wants_callback) {
        if (!mal_value_is_callable(callback)) {
            mal_ih_close_on_validation_failure(vm, this_value);
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator helper callback is not a function");
            return mal_value_new_undefined();
        }
    } else {
        if (!mal_ih_limit(vm, callback, &counter)) {
            mal_ih_close_on_validation_failure(vm, this_value);
            return mal_value_new_undefined();
        }
    }

    // Step 7: GetIteratorDirect(O) now reads `next`.
    MalIteratorRecord record;
    if (!mal_ih_get_direct(vm, this_value, &record)) {
        return mal_value_new_undefined();
    }
    return mal_ih_new(vm, kind, &record, callback, counter);
}

static MalValue mal_ih_method_map(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    return mal_ih_lazy(vm, this_value, args, arg_count, MAL_ITERATOR_HELPER_MAP, true);
}
static MalValue mal_ih_method_filter(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    return mal_ih_lazy(vm, this_value, args, arg_count, MAL_ITERATOR_HELPER_FILTER, true);
}
static MalValue mal_ih_method_flatmap(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    return mal_ih_lazy(vm, this_value, args, arg_count, MAL_ITERATOR_HELPER_FLATMAP, true);
}
static MalValue mal_ih_method_take(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    return mal_ih_lazy(vm, this_value, args, arg_count, MAL_ITERATOR_HELPER_TAKE, false);
}
static MalValue mal_ih_method_drop(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    return mal_ih_lazy(vm, this_value, args, arg_count, MAL_ITERATOR_HELPER_DROP, false);
}

static bool mal_ih_group_size(
    MalVm *vm, MalValue value, const byte *name, f64 *out
) {
    if (!mal_ops_is_number(value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, name);
        return false;
    }
    f64 number = mal_ops_number_as_f64(value);
    if (!isfinite(number) || trunc(number) != number) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, name);
        return false;
    }
    if (number < 1.0 || number > (f64) UINT32_MAX) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, name);
        return false;
    }
    *out = number;
    return true;
}

static MalValue mal_ih_chunking(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count,
    MalIteratorHelperKind kind
) {
    if (!mal_value_is_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator method called on non-object");
        return mal_value_new_undefined();
    }
    f64 size;
    MalValue size_value = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    if (!mal_ih_group_size(vm, size_value, "Iterator chunk size must be an integral Number in range", &size)) {
        mal_ih_close_on_validation_failure(vm, this_value);
        return mal_value_new_undefined();
    }
    bool allow_partial = false;
    if (kind == MAL_ITERATOR_HELPER_WINDOWS && arg_count >= 2 &&
        !mal_value_is_undefined(args[1])) {
        if (!mal_value_is_string(args[1])) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid Iterator windows undersized mode");
            mal_ih_close_on_validation_failure(vm, this_value);
            return mal_value_new_undefined();
        }
        MalString *mode = mal_value_to_string(args[1]);
        if (mal_string_equals_ascii(mode, "allow-partial")) {
            allow_partial = true;
        } else if (!mal_string_equals_ascii(mode, "only-full")) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid Iterator windows undersized mode");
            mal_ih_close_on_validation_failure(vm, this_value);
            return mal_value_new_undefined();
        }
    }
    MalIteratorRecord record;
    if (!mal_ih_get_direct(vm, this_value, &record)) {
        return mal_value_new_undefined();
    }
    MalValue helper_value = mal_ih_new(
        vm, kind, &record, mal_value_new_undefined(), size);
    MalIteratorHelperObject *helper =
        mal_value_to_iterator_helper_object(helper_value);
    if (kind == MAL_ITERATOR_HELPER_WINDOWS) {
        helper->sources = mal_value_from_array_object(
            mal_intrinsic_new_array(vm, 0));
        helper->state.index = allow_partial ? 1 : 0;
    }
    return helper_value;
}

static MalValue mal_ih_method_chunks(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    return mal_ih_chunking(vm, this_value, args, arg_count, MAL_ITERATOR_HELPER_CHUNKS);
}

static MalValue mal_ih_method_windows(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    return mal_ih_chunking(vm, this_value, args, arg_count, MAL_ITERATOR_HELPER_WINDOWS);
}

// --- Eager helper methods ----------------------------------------------------

static bool mal_ih_same_value_zero(MalValue left, MalValue right) {
    return mal_ops_strict_equal_bool(left, right) ||
        (mal_value_is_nan(left) && mal_value_is_nan(right));
}

static MalValue mal_ih_method_includes(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    if (!mal_value_is_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator method called on non-object");
        return mal_value_new_undefined();
    }
    MalValue search = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    f64 to_skip = 0.0;
    if (arg_count >= 2 && !mal_value_is_undefined(args[1])) {
        if (!mal_ops_is_number(args[1])) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator skippedElements must be an integral Number");
            mal_ih_close_on_validation_failure(vm, this_value);
            return mal_value_new_undefined();
        }
        to_skip = mal_ops_number_as_f64(args[1]);
        if (isnan(to_skip) || (isfinite(to_skip) && trunc(to_skip) != to_skip)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator skippedElements must be an integral Number");
            mal_ih_close_on_validation_failure(vm, this_value);
            return mal_value_new_undefined();
        }
        if (to_skip < 0.0 ||
            (isfinite(to_skip) && to_skip > MAL_NUMBER_MAX_SAFE_INTEGER)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Iterator skippedElements is out of range");
            mal_ih_close_on_validation_failure(vm, this_value);
            return mal_value_new_undefined();
        }
    }
    MalIteratorRecord record;
    if (!mal_ih_get_direct(vm, this_value, &record)) {
        return mal_value_new_undefined();
    }
    MalValue root = search;
    MalRootSpan record_span, root_span;
    mal_gc_root(&record_span, &record.iterator, 2);
    mal_gc_root(&root_span, &root, 1);
    mal_gc_native_rooted_begin(vm);
    MalValue result = mal_value_new_boolean(false);
    f64 skipped = 0.0;
    while (true) {
        MalValue value;
        bool done;
        if (!mal_vm_iterator_step(vm, &record, &value, &done)) {
            result = mal_value_new_undefined();
            break;
        }
        if (done) {
            break;
        }
        if (skipped < to_skip) {
            skipped += 1.0;
            continue;
        }
        if (mal_ih_same_value_zero(value, root)) {
            result = mal_vm_iterator_close_normal(vm, &record)
                ? mal_value_new_boolean(true)
                : mal_value_new_undefined();
            break;
        }
    }
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&root_span);
    mal_gc_unroot(&record_span);
    return result;
}

static bool mal_ih_join_append(MalVm *vm, MalTextBuffer *buffer, MalString *string) {
    if (mal_text_buffer_append_string(buffer, string) == MAL_TEXT_BUFFER_OK) {
        return true;
    }
    mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
    return false;
}

static MalValue mal_ih_method_join(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    if (!mal_value_is_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator method called on non-object");
        return mal_value_new_undefined();
    }
    MalString *separator;
    if (arg_count < 1 || mal_value_is_undefined(args[0])) {
        separator = mal_intrinsic_ascii(vm, ",");
    } else if (!mal_vm_to_string(vm, args[0], &separator)) {
        mal_ih_close_on_validation_failure(vm, this_value);
        return mal_value_new_undefined();
    }
    MalIteratorRecord record;
    if (!mal_ih_get_direct(vm, this_value, &record)) {
        return mal_value_new_undefined();
    }
    MalValue separator_root = mal_value_from_string(separator);
    MalRootSpan record_span, separator_span;
    mal_gc_root(&record_span, &record.iterator, 2);
    mal_gc_root(&separator_span, &separator_root, 1);
    mal_gc_native_rooted_begin(vm);
    MalTextBuffer buffer = {.heap = &vm->heap};
    bool first = true;
    MalValue result = mal_value_new_undefined();
    while (true) {
        MalValue value;
        bool done;
        if (!mal_vm_iterator_step(vm, &record, &value, &done)) {
            goto done;
        }
        if (done) {
            result = buffer.length == 0
                ? mal_value_from_string(mal_intrinsic_ascii(vm, ""))
                : mal_value_from_string(mal_text_buffer_finish(&vm->heap, &buffer));
            goto done;
        }
        if (!first && !mal_ih_join_append(
                vm, &buffer, mal_value_to_string(separator_root))) {
            mal_vm_iterator_close(vm, &record);
            goto done;
        }
        first = false;
        if (mal_value_is_nil(value)) {
            continue;
        }
        MalString *part;
        if (!mal_vm_to_string(vm, value, &part)) {
            mal_vm_iterator_close(vm, &record);
            goto done;
        }
        if (!mal_ih_join_append(vm, &buffer, part)) {
            mal_vm_iterator_close(vm, &record);
            goto done;
        }
    }

done:
    mal_text_buffer_dispose(&buffer);
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&separator_span);
    mal_gc_unroot(&record_span);
    return result;
}

static MalValue mal_ih_method_to_array(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;
    MalIteratorRecord record;
    if (!mal_ih_get_direct(vm, this_value, &record)) {
        return mal_value_new_undefined();
    }
    MalArrayObject *array = mal_intrinsic_new_array(vm, 0);
    usize size_hint;
    if (mal_vm_builtin_iterator_size_hint(&record, &size_hint) &&
        size_hint <= UINT32_MAX) {
        mal_array_object_fresh_dense_reserve_exact(array, (u32) size_hint);
    }
    // Each step re-enters JS (iterator.next) and can collect; root the record's
    // iterator/next_method (two contiguous MalValues) + the result array + the
    // in-flight value, and lift GC suppression for the loop.
    MalValue roots[2] = {mal_value_from_array_object(array), mal_value_new_undefined()};
    MalRootSpan rec_span, span;
    mal_gc_root(&rec_span, &record.iterator, 2);
    mal_gc_root(&span, roots, 2);
    mal_gc_native_rooted_begin(vm);
    MalValue ret = mal_value_new_undefined();
    i32 index = 0;
    while (true) {
        MalValue value;
        bool done;
        if (!mal_vm_iterator_step(vm, &record, &value, &done)) {
            break;
        }
        if (done) {
            ret = mal_value_from_array_object(array);
            break;
        }
        roots[1] = value;
        if (!mal_array_object_fresh_dense_append(array, value)) {
            mal_array_object_store(array, mal_key_index(index), value);
        }
        index++;
    }
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&span);
    mal_gc_unroot(&rec_span);
    return ret;
}

static MalValue mal_ih_method_for_each(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalValue callback = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    MalIteratorRecord record;
    if (!mal_ih_get_direct_with_callback(vm, this_value, callback, "Iterator.prototype.forEach callback is not a function", &record)) {
        return mal_value_new_undefined();
    }
    // Each step and the callback re-enter JS and can collect; root the record +
    // the in-flight value (which is callback_args[0]) and lift GC suppression.
    MalValue roots[1] = {mal_value_new_undefined()};
    MalRootSpan rec_span, span;
    mal_gc_root(&rec_span, &record.iterator, 2);
    mal_gc_root(&span, roots, 1);
    mal_gc_native_rooted_begin(vm);
    MalExactScriptCall runtime_callback;
    bool nominated = (vm->exact_script_call == nullptr ||
        vm->exact_script_call->callee != callback) &&
        mal_vm_prepare_builtin_callback(vm, callback, &runtime_callback);
    if (nominated) {
        vm->exact_script_call = &runtime_callback;
        MAL_PERF_COUNT(iterator_for_each_runtime_callback_nominations);
    }
    f64 index = 0;
    while (true) {
        MalValue value;
        bool done;
        if (!mal_vm_iterator_step(vm, &record, &value, &done)) {
            break;
        }
        if (done) {
            break;
        }
        roots[0] = value;
        MalValue callback_args[2] = {value, mal_value_from_f64(index++)};
        MalCompletion result = mal_vm_call_builtin_callback(vm, callback, mal_value_new_undefined(), callback_args, 2);
        if (result.kind == MAL_COMPLETION_THROW) {
            mal_vm_iterator_close(vm, &record);
            break;
        }
    }
    if (nominated) vm->exact_script_call = runtime_callback.previous;
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&span);
    mal_gc_unroot(&rec_span);
    return mal_value_new_undefined();
}

static MalValue mal_ih_method_reduce(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalValue callback = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    MalIteratorRecord record;
    if (!mal_ih_get_direct_with_callback(vm, this_value, callback, "Iterator.prototype.reduce callback is not a function", &record)) {
        return mal_value_new_undefined();
    }

    // The accumulator is carried across every callback, the in-flight value is
    // callback_args[1], and each step + callback can collect; root the record +
    // {accumulator, value} and lift GC suppression.
    MalValue roots[2] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan rec_span, span;
    mal_gc_root(&rec_span, &record.iterator, 2);
    mal_gc_root(&span, roots, 2);
    mal_gc_native_rooted_begin(vm);
    MalExactScriptCall runtime_callback;
    bool nominated = (vm->exact_script_call == nullptr ||
        vm->exact_script_call->callee != callback) &&
        mal_vm_prepare_builtin_callback(vm, callback, &runtime_callback);
    if (nominated) {
        vm->exact_script_call = &runtime_callback;
        MAL_PERF_COUNT(iterator_reduce_runtime_callback_nominations);
    }
    MalValue ret = mal_value_new_undefined();

    MalValue accumulator;
    f64 index = 0;
    if (arg_count >= 2) {
        accumulator = args[1];
    } else {
        bool done;
        if (!mal_vm_iterator_step(vm, &record, &accumulator, &done)) {
            goto done;
        }
        if (done) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Reduce of empty iterator with no initial value");
            goto done;
        }
        index = 1;
    }
    roots[0] = accumulator;

    while (true) {
        MalValue value;
        bool done;
        if (!mal_vm_iterator_step(vm, &record, &value, &done)) {
            goto done;
        }
        if (done) {
            ret = accumulator;
            goto done;
        }
        roots[1] = value;
        MalValue callback_args[3] = {accumulator, value, mal_value_from_f64(index++)};
        MalCompletion result = mal_vm_call_builtin_callback(vm, callback, mal_value_new_undefined(), callback_args, 3);
        if (result.kind == MAL_COMPLETION_THROW) {
            mal_vm_iterator_close(vm, &record);
            goto done;
        }
        accumulator = result.value;
        roots[0] = accumulator;
    }

done:
    if (nominated) vm->exact_script_call = runtime_callback.previous;
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&span);
    mal_gc_unroot(&rec_span);
    return ret;
}

enum { MAL_IH_SOME, MAL_IH_EVERY, MAL_IH_FIND };

static MalValue mal_ih_predicate(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, i32 kind) {
    MalValue callback = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    MalIteratorRecord record;
    if (!mal_ih_get_direct_with_callback(vm, this_value, callback, "Iterator helper predicate is not a function", &record)) {
        return mal_value_new_undefined();
    }
    // Each step, the callback, and IteratorClose's return() all re-enter JS and
    // can collect; root the record + the in-flight value (held across the callback
    // and, for find, across the closing return()) and lift GC suppression.
    MalValue roots[1] = {mal_value_new_undefined()};
    MalRootSpan rec_span, span;
    mal_gc_root(&rec_span, &record.iterator, 2);
    mal_gc_root(&span, roots, 1);
    mal_gc_native_rooted_begin(vm);
    MalExactScriptCall runtime_callback;
    bool nominated = (vm->exact_script_call == nullptr ||
        vm->exact_script_call->callee != callback) &&
        mal_vm_prepare_builtin_callback(vm, callback, &runtime_callback);
    if (nominated) {
        vm->exact_script_call = &runtime_callback;
        MAL_PERF_COUNT(iterator_predicate_runtime_callback_nominations);
    }
    MalValue ret = mal_value_new_undefined();
    f64 index = 0;
    while (true) {
        MalValue value;
        bool done;
        if (!mal_vm_iterator_step(vm, &record, &value, &done)) {
            goto done;
        }
        if (done) {
            ret = kind == MAL_IH_EVERY ? mal_value_new_boolean(true)
                : kind == MAL_IH_SOME  ? mal_value_new_boolean(false)
                                       : mal_value_new_undefined();
            goto done;
        }
        roots[0] = value;
        MalValue callback_args[2] = {value, mal_value_from_f64(index++)};
        MalCompletion result = mal_vm_call_builtin_callback(vm, callback, mal_value_new_undefined(), callback_args, 2);
        if (result.kind == MAL_COMPLETION_THROW) {
            mal_vm_iterator_close(vm, &record);
            goto done;
        }
        // Early exit is a NORMAL completion: IteratorClose runs and a throwing
        // return() must surface to the caller (not be swallowed).
        bool truthy = mal_value_is_truthy(result.value);
        if (kind == MAL_IH_SOME && truthy) {
            ret = mal_vm_iterator_close_normal(vm, &record) ? mal_value_new_boolean(true) : mal_value_new_undefined();
            goto done;
        }
        if (kind == MAL_IH_EVERY && !truthy) {
            ret = mal_vm_iterator_close_normal(vm, &record) ? mal_value_new_boolean(false) : mal_value_new_undefined();
            goto done;
        }
        if (kind == MAL_IH_FIND && truthy) {
            ret = mal_vm_iterator_close_normal(vm, &record) ? value : mal_value_new_undefined();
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

static MalValue mal_ih_method_some(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    return mal_ih_predicate(vm, this_value, args, arg_count, MAL_IH_SOME);
}
static MalValue mal_ih_method_every(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    return mal_ih_predicate(vm, this_value, args, arg_count, MAL_IH_EVERY);
}
static MalValue mal_ih_method_find(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    return mal_ih_predicate(vm, this_value, args, arg_count, MAL_IH_FIND);
}

// --- Iterator constructor + Iterator.from + accessors ------------------------

static MalValue mal_iterator_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) args;
    (void) arg_count;
    (void) callee;
    if (mal_value_is_undefined(new_target) || new_target == vm->intrinsics[MAL_INTRINSIC_ITERATOR_CONSTRUCTOR]) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Abstract class Iterator not directly constructable");
        return mal_value_new_undefined();
    }
    MalObject *prototype;
    if (!mal_vm_get_prototype_from_constructor(
            vm, new_target, MAL_INTRINSIC_ITERATOR_PROTOTYPE, &prototype)) {
        return mal_value_new_undefined();
    }
    return mal_value_from_object(mal_object_new(&vm->heap, prototype));
}

// OrdinaryHasInstance(%Iterator%, value): a proxy observes the prototype walk,
// and a throwing getPrototypeOf trap leaves its completion on the vm.
static bool mal_ih_is_iterator_instance(MalVm *vm, MalValue value) {
    return mal_vm_ordinary_has_instance(vm, vm->intrinsics[MAL_INTRINSIC_ITERATOR_CONSTRUCTOR], value);
}

static bool mal_ih_is_default_builtin_iterator(MalVm *vm, MalValue value) {
    if (!mal_vm_iterator_lookups_intact(vm) ||
        (!mal_value_is_iterator_object(value) &&
         !mal_value_is_iterator_helper_object(value))) {
        return false;
    }
    MalObject *object = mal_value_to_object(value);
    MalObject *prototype = mal_object_prototype(object);
    bool default_prototype =
        prototype == mal_value_to_object(
            vm->intrinsics[MAL_INTRINSIC_ARRAY_ITERATOR_PROTOTYPE]) ||
        prototype == mal_value_to_object(
            vm->intrinsics[MAL_INTRINSIC_MAP_ITERATOR_PROTOTYPE]) ||
        prototype == mal_value_to_object(
            vm->intrinsics[MAL_INTRINSIC_SET_ITERATOR_PROTOTYPE]) ||
        prototype == mal_value_to_object(
            vm->intrinsics[MAL_INTRINSIC_STRING_ITERATOR_PROTOTYPE]) ||
        prototype == mal_value_to_object(
            vm->intrinsics[MAL_INTRINSIC_ITERATOR_HELPER_PROTOTYPE]);
    if (!default_prototype) {
        return false;
    }
    return !mal_object_get_own(
                object,
                mal_intrinsic_symbol_key(
                    vm, MAL_INTRINSIC_SYMBOL_ITERATOR)).present &&
        !mal_object_get_own(
                object,
                mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_NEXT)).present;
}

static MalValue mal_iterator_from(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    MalValue source = arg_count >= 1 ? args[0] : mal_value_new_undefined();

    // A primitive string has no own overrides. While the String and String
    // iterator prototypes remain watched, the observable lookup/call sequence
    // can only produce the standard String iterator.
    if (mal_vm_string_iteration_intact(vm) && mal_value_is_string(source)) {
        return mal_vm_new_builtin_iterator(
            vm, MAL_ITERATOR_STRING_VALUES, source);
    }

    // The exact built-in iterator already inherits the identity @@iterator and
    // its native next method. Watched prototypes plus absent own overrides make
    // the otherwise observable Get/Call/Get sequence side-effect free.
    if (mal_ih_is_default_builtin_iterator(vm, source)) {
        return source;
    }

    MalIteratorRecord record;
    if (mal_value_is_string(source)) {
        // Step 1: a String is ToObject'd; its @@iterator (on %String.prototype%)
        // is callable, so GetIteratorFlattenable opens the string iterator.
        MalValue method;
        if (!mal_vm_get_iterator_method(vm, source, &method) ||
            !mal_value_is_callable(method)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "String is not iterable");
            return mal_value_new_undefined();
        }
        MalCompletion completion = mal_vm_call_value(vm, method, source, nullptr, 0);
        if (completion.kind != MAL_COMPLETION_NORMAL || !mal_value_is_object(completion.value)) {
            if (completion.kind == MAL_COMPLETION_NORMAL) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator is not an object");
            }
            return mal_value_new_undefined();
        }
        MalValue next;
        if (!mal_vm_get_property(
                vm, completion.value,
                mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_NEXT), &next)) {
            return mal_value_new_undefined();
        }
        record.iterator = completion.value;
        record.next_method = next;
    } else if (!mal_ih_get_flattenable(vm, source, &record)) {
        // Step 2: any other non-object throws (no respecting iterability of
        // primitives); objects fall back to GetIteratorDirect when @@iterator
        // is absent.
        return mal_value_new_undefined();
    }

    // Already an Iterator instance (has the helpers): hand it back as-is.
    bool instance = mal_ih_is_iterator_instance(vm, record.iterator);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    if (instance) {
        return record.iterator;
    }
    // Otherwise wrap so the result has %IteratorPrototype% in its chain.
    return mal_ih_new(vm, MAL_ITERATOR_HELPER_WRAP, &record, mal_value_new_undefined(), 0.0);
}

static MalValue mal_iterator_tag_get(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;
    return mal_value_from_string(mal_intrinsic_ascii(vm, "Iterator"));
}

static MalValue mal_iterator_ctor_get(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;
    return vm->intrinsics[MAL_INTRINSIC_ITERATOR_CONSTRUCTOR];
}

/**
 * Spec SetterThatIgnoresPrototypeProperties(home, p, v): throw if `this` is not
 * an Object or is `home` itself (%Iterator.prototype%); otherwise create the
 * own data property if absent, else Set it through the receiver.
 */
static MalValue mal_iterator_proto_setter(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalKey key) {
    MalValue value = arg_count >= 1 ? args[0] : mal_value_new_undefined();

    if (!mal_value_is_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator.prototype setter called on non-object");
        return mal_value_new_undefined();
    }
    if (this_value == vm->intrinsics[MAL_INTRINSIC_ITERATOR_PROTOTYPE]) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot assign to read-only property of %Iterator.prototype%");
        return mal_value_new_undefined();
    }

    MalObject *object = mal_value_to_object(this_value);
    MalPropertyLookup own = mal_object_get_own(object, key);
    if (own.present) {
        // Set(this, p, v, true): a non-writable own property throws here.
        mal_vm_set_property(vm, this_value, key, value, this_value);
    } else {
        MalPropertyDesc desc = mal_intrinsic_data_desc(
            value,
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE
        );
        mal_object_define_own(object, key, &desc);
    }
    return mal_value_new_undefined();
}
static MalValue mal_iterator_tag_set(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    return mal_iterator_proto_setter(vm, this_value, args, arg_count, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG));
}
static MalValue mal_iterator_ctor_set(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    return mal_iterator_proto_setter(vm, this_value, args, arg_count, mal_intrinsic_string_key(vm, "constructor"));
}

// --- Iterator.concat ---------------------------------------------------------

static MalValue mal_iterator_concat(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;

    MalArrayObject *iterables = mal_intrinsic_new_array(vm, 0);
    MalArrayObject *methods = mal_intrinsic_new_array(vm, 0);
    if (arg_count > 0) {
        mal_array_object_fresh_dense_reserve_exact(iterables, (u32) arg_count);
        mal_array_object_fresh_dense_reserve_exact(methods, (u32) arg_count);
    }

    // Validate every argument in order: each must be an Object exposing a
    // callable @@iterator (GetMethod). The methods are captured but not yet
    // called — they open lazily as iteration reaches each source.
    for (i32 i = 0; i < arg_count; i++) {
        MalValue item = args[i];
        if (!mal_value_is_object(item)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator.concat argument is not an object");
            return mal_value_new_undefined();
        }
        MalValue method;
        if (!mal_vm_get_iterator_method(vm, item, &method)) {
            return mal_value_new_undefined();
        }
        // GetMethod: undefined/null means "no method", which concat rejects.
        if (mal_value_is_nil(method) || !mal_value_is_callable(method)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator.concat argument is not iterable");
            return mal_value_new_undefined();
        }
        mal_array_object_store(iterables, mal_key_index(i), item);
        mal_array_object_store(methods, mal_key_index(i), method);
    }

    // No underlying record: concat draws solely from its source list.
    MalIteratorRecord empty = {.iterator = mal_value_new_undefined(), .next_method = mal_value_new_undefined()};
    MalValue helper_value = mal_ih_new(vm, MAL_ITERATOR_HELPER_CONCAT, &empty, mal_value_new_undefined(), 0.0);
    MalIteratorHelperObject *helper = mal_value_to_iterator_helper_object(helper_value);
    helper->sources = mal_value_from_array_object(iterables);
    helper->source_methods = mal_value_from_array_object(methods);
    return helper_value;
}

/** Close every iterator collected so far (during input/padding setup). */
static void mal_ih_zip_close_collected(MalVm *vm, MalValue sources, MalValue methods, i32 count) {
    for (i32 i = count - 1; i >= 0; i--) {
        MalValue iter = mal_ih_zip_get(vm, sources, i);
        if (!mal_value_is_object(iter)) {
            continue;
        }
        MalIteratorRecord record = {.iterator = iter, .next_method = mal_ih_zip_get(vm, methods, i)};
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            mal_vm_iterator_close(vm, &record);
        } else {
            mal_vm_iterator_close_normal(vm, &record);
        }
    }
}

/** GetOptionsObject + read "mode" and (for longest) "padding". */
static bool mal_ih_zip_read_options(MalVm *vm, MalValue options_arg, MalIteratorZipMode *mode_out, MalValue *padding_out) {
    MalValue options;
    if (mal_value_is_undefined(options_arg)) {
        options = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    } else if (mal_value_is_object(options_arg)) {
        options = options_arg;
    } else {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator.zip options is not an object");
        return false;
    }

    MalValue mode_value;
    if (!mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, "mode"), &mode_value)) {
        return false;
    }
    MalIteratorZipMode mode = MAL_ITERATOR_ZIP_SHORTEST;
    if (mal_value_is_undefined(mode_value)) {
        mode = MAL_ITERATOR_ZIP_SHORTEST;
    } else if (mal_value_is_string(mode_value)) {
        MalString *string = mal_value_to_string(mode_value);
        if (mal_string_equals(string, mal_intrinsic_ascii(vm, "shortest"))) {
            mode = MAL_ITERATOR_ZIP_SHORTEST;
        } else if (mal_string_equals(string, mal_intrinsic_ascii(vm, "longest"))) {
            mode = MAL_ITERATOR_ZIP_LONGEST;
        } else if (mal_string_equals(string, mal_intrinsic_ascii(vm, "strict"))) {
            mode = MAL_ITERATOR_ZIP_STRICT;
        } else {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator.zip mode must be 'shortest', 'longest', or 'strict'");
            return false;
        }
    } else {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator.zip mode must be a string");
        return false;
    }

    MalValue padding = mal_value_new_undefined();
    if (mode == MAL_ITERATOR_ZIP_LONGEST) {
        if (!mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, "padding"), &padding)) {
            return false;
        }
        if (!mal_value_is_undefined(padding) && !mal_value_is_object(padding)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator.zip padding is not an object");
            return false;
        }
    }

    *mode_out = mode;
    *padding_out = padding;
    return true;
}

/**
 * Build the helper from collected input iterators (`sources`/`methods`, length
 * `count`) and the padding configuration. `padding_values` (length `count`, or
 * undefined) is the already-resolved padding for zipKeyed; for plain zip pass
 * undefined and the padding iterable is drained here. `keys` is undefined for
 * zip or the key array for zipKeyed. Closes the collected iterators on abrupt.
 */
static MalValue mal_ih_zip_assemble(MalVm *vm, MalValue sources, MalValue methods, i32 count, MalIteratorZipMode mode, MalValue padding_option, MalValue padding_values, MalValue keys) {
    MalValue padding = mal_value_new_undefined();
    if (mode == MAL_ITERATOR_ZIP_LONGEST) {
        MalArrayObject *padding_array =
            mal_intrinsic_new_dense_array(vm, (u32) count);
        padding = mal_value_from_array_object(padding_array);
        if (!mal_value_is_undefined(padding_values)) {
            // zipKeyed: padding already resolved per key.
            for (i32 i = 0; i < count; i++) {
                mal_array_object_store(padding_array, mal_key_index(i), mal_ih_zip_get(vm, padding_values, i));
            }
        } else if (mal_value_is_undefined(padding_option)) {
            for (i32 i = 0; i < count; i++) {
                mal_array_object_store(padding_array, mal_key_index(i), mal_value_new_undefined());
            }
        } else {
            MalIteratorRecord pad_iter;
            if (!mal_vm_get_iterator(vm, padding_option, &pad_iter)) {
                mal_ih_zip_close_collected(vm, sources, methods, count);
                return mal_value_new_undefined();
            }
            i32 i = 0;
            bool exhausted = false;
            while (i < count) {
                MalValue value;
                bool done;
                if (!mal_vm_iterator_step(vm, &pad_iter, &value, &done)) {
                    mal_ih_zip_close_collected(vm, sources, methods, count);
                    return mal_value_new_undefined();
                }
                if (done) {
                    exhausted = true;
                    break;
                }
                mal_array_object_store(padding_array, mal_key_index(i++), value);
            }
            for (; i < count; i++) {
                mal_array_object_store(padding_array, mal_key_index(i), mal_value_new_undefined());
            }
            if (!exhausted) {
                if (!mal_vm_iterator_close_normal(vm, &pad_iter)) {
                    mal_ih_zip_close_collected(vm, sources, methods, count);
                    return mal_value_new_undefined();
                }
            }
        }
    }

    MalIteratorRecord empty = {.iterator = mal_value_new_undefined(), .next_method = mal_value_new_undefined()};
    MalValue helper_value = mal_ih_new(vm, MAL_ITERATOR_HELPER_ZIP, &empty, mal_value_new_undefined(), 0.0);
    MalIteratorHelperObject *helper = mal_value_to_iterator_helper_object(helper_value);
    helper->sources = sources;
    helper->source_methods = methods;
    helper->zip_padding = padding;
    helper->zip_keys = keys;
    helper->zip_mode = mode;
    return helper_value;
}

static MalValue mal_iterator_zip(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;

    MalValue iterables = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_object(iterables)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator.zip called on a non-object");
        return mal_value_new_undefined();
    }

    MalIteratorZipMode mode;
    MalValue padding_option;
    if (!mal_ih_zip_read_options(vm, arg_count >= 2 ? args[1] : mal_value_new_undefined(), &mode, &padding_option)) {
        return mal_value_new_undefined();
    }

    MalIteratorRecord input_iter;
    if (!mal_vm_get_iterator(vm, iterables, &input_iter)) {
        return mal_value_new_undefined();
    }

    MalValue sources = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
    MalValue methods = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
    usize input_hint;
    if (mal_vm_builtin_iterator_size_hint(&input_iter, &input_hint) &&
        input_hint <= UINT32_MAX) {
        mal_array_object_fresh_dense_reserve_exact(
            mal_value_to_array_object(sources), (u32) input_hint);
        mal_array_object_fresh_dense_reserve_exact(
            mal_value_to_array_object(methods), (u32) input_hint);
    }
    i32 count = 0;
    while (true) {
        MalValue value;
        bool done;
        if (!mal_vm_iterator_step(vm, &input_iter, &value, &done)) {
            mal_ih_zip_close_collected(vm, sources, methods, count);
            return mal_value_new_undefined();
        }
        if (done) {
            break;
        }
        MalIteratorRecord record;
        if (!mal_ih_get_flattenable(vm, value, &record)) {
            mal_ih_zip_close_collected(vm, sources, methods, count);
            mal_vm_iterator_close(vm, &input_iter);
            return mal_value_new_undefined();
        }
        mal_ih_zip_set(vm, sources, count, record.iterator);
        mal_ih_zip_set(vm, methods, count, record.next_method);
        count++;
    }

    return mal_ih_zip_assemble(vm, sources, methods, count, mode, padding_option, mal_value_new_undefined(), mal_value_new_undefined());
}

static MalValue mal_iterator_zip_keyed(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;

    MalValue iterables = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_object(iterables)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Iterator.zipKeyed called on a non-object");
        return mal_value_new_undefined();
    }

    MalIteratorZipMode mode;
    MalValue padding_option;
    if (!mal_ih_zip_read_options(vm, arg_count >= 2 ? args[1] : mal_value_new_undefined(), &mode, &padding_option)) {
        return mal_value_new_undefined();
    }

    MalRootedKeySnapshot own_keys;
    mal_rooted_key_snapshot_init(&own_keys);
    if (!mal_rooted_key_snapshot_own_keys(vm, iterables, &own_keys)) {
        mal_rooted_key_snapshot_dispose(&own_keys);
        return mal_value_new_undefined();
    }

    MalValue sources = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
    MalValue methods = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
    MalValue keys = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
    MalValue padding_values = mode == MAL_ITERATOR_ZIP_LONGEST
        ? mal_value_from_array_object(mal_intrinsic_new_array(vm, 0))
        : mal_value_new_undefined();
    i32 stored = 0;
    for (usize i = 0; i < own_keys.count; i++) {
        MalKey key = own_keys.keys[i];
        bool present;
        MalPropertyDesc desc;
        if (!mal_vm_get_own_property(vm, iterables, key, &present, &desc)) {
            mal_ih_zip_close_collected(vm, sources, methods, stored);
            mal_rooted_key_snapshot_dispose(&own_keys);
            return mal_value_new_undefined();
        }
        if (!present || !(desc.flags & MAL_PROPERTY_ENUMERABLE)) {
            continue;
        }
        MalValue value;
        if (!mal_vm_get_property(vm, iterables, key, &value)) {
            mal_ih_zip_close_collected(vm, sources, methods, stored);
            mal_rooted_key_snapshot_dispose(&own_keys);
            return mal_value_new_undefined();
        }
        // A key whose value is undefined is omitted from the result entirely.
        if (mal_value_is_undefined(value)) {
            continue;
        }
        MalIteratorRecord record;
        if (!mal_ih_get_flattenable(vm, value, &record)) {
            mal_ih_zip_close_collected(vm, sources, methods, stored);
            mal_rooted_key_snapshot_dispose(&own_keys);
            return mal_value_new_undefined();
        }
        mal_ih_zip_set(vm, sources, stored, record.iterator);
        mal_ih_zip_set(vm, methods, stored, record.next_method);
        MalValue key_value = key.kind == MAL_KEY_INDEX
            ? mal_value_from_string(mal_ops_to_string(&vm->heap, key.value))
            : key.value;
        mal_ih_zip_set(vm, keys, stored, key_value);

        stored++;
    }

    if (mode == MAL_ITERATOR_ZIP_LONGEST) {
        for (i32 i = 0; i < stored; i++) {
            MalValue pad = mal_value_new_undefined();
            if (mal_value_is_object(padding_option)) {
                MalValue key_value = mal_ih_zip_get(vm, keys, i);
                MalKey key;
                if (!mal_vm_value_to_property_key(vm, key_value, &key) ||
                    !mal_vm_get_property(vm, padding_option, key, &pad)) {
                    mal_ih_zip_close_collected(vm, sources, methods, stored);
                    mal_rooted_key_snapshot_dispose(&own_keys);
                    return mal_value_new_undefined();
                }
            }
            mal_ih_zip_set(vm, padding_values, i, pad);
        }
    }

    mal_rooted_key_snapshot_dispose(&own_keys);

    return mal_ih_zip_assemble(vm, sources, methods, stored, mode, padding_option, padding_values, keys);
}

static void mal_iterator_define_accessor(MalVm *vm, MalObject *object, MalKey key, MalNativeFunctionCallback getter, MalNativeFunctionCallback setter, const byte *get_name, const byte *set_name) {
    mal_intrinsic_define_accessor_n(
        vm, object, key, get_name, 0, getter, set_name, 1, setter,
        MAL_PROPERTY_CONFIGURABLE);
}

#define MAL_ITERATOR_METHODS(X) \
    X(iterator_methods_map, "map", 1, mal_ih_method_map) \
    X(iterator_methods_filter, "filter", 1, mal_ih_method_filter) \
    X(iterator_methods_take, "take", 1, mal_ih_method_take) \
    X(iterator_methods_drop, "drop", 1, mal_ih_method_drop) \
    X(iterator_methods_flatMap, "flatMap", 1, mal_ih_method_flatmap) \
    X(iterator_methods_reduce, "reduce", 1, mal_ih_method_reduce) \
    X(iterator_methods_toArray, "toArray", 0, mal_ih_method_to_array) \
    X(iterator_methods_forEach, "forEach", 1, mal_ih_method_for_each) \
    X(iterator_methods_some, "some", 1, mal_ih_method_some) \
    X(iterator_methods_every, "every", 1, mal_ih_method_every) \
    X(iterator_methods_find, "find", 1, mal_ih_method_find) \
    X(iterator_methods_includes, "includes", 1, mal_ih_method_includes) \
    X(iterator_methods_join, "join", 1, mal_ih_method_join) \
    X(iterator_methods_chunks, "chunks", 1, mal_ih_method_chunks) \
    X(iterator_methods_windows, "windows", 1, mal_ih_method_windows)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(iterator_methods, MAL_ITERATOR_METHODS)

#define MAL_ITERATOR_CONSTRUCTOR(X) \
    X(iterator_constructor_from, "from", 1, mal_iterator_from) \
    X(iterator_constructor_concat, "concat", 0, mal_iterator_concat) \
    X(iterator_constructor_zip, "zip", 1, mal_iterator_zip) \
    X(iterator_constructor_zipKeyed, "zipKeyed", 1, mal_iterator_zip_keyed)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(iterator_constructor, MAL_ITERATOR_CONSTRUCTOR)

static void mal_iterator_helper_define_next(
    MalVm *vm, MalObject *object, const byte *name, i32 length, MalNativeFunctionCallback next) {
    mal_intrinsic_define_method_n(vm, object, name, length, next);
    vm->iterator_helper_step = mal_ih_try_step;
}

#define MAL_ITERATOR_HELPER_PROTOCOL(X) \
    X(iterator_helper_protocol_next, "next", mal_iterator_helper_define_next, 0, mal_ih_proto_next) \
    X(iterator_helper_protocol_return, "return", mal_intrinsic_define_method_n, 0, mal_ih_proto_return)
MAL_DEFINE_CUSTOM_MEMBER_GROUP(iterator_helper_protocol, MAL_ITERATOR_HELPER_PROTOCOL)

#define MAL_ITERATOR_WRAPPER_PROTOCOL(X) \
    X(iterator_wrapper_protocol_next, "next", 0, mal_ih_wrapper_next) \
    X(iterator_wrapper_protocol_return, "return", 0, mal_ih_wrapper_return)
MAL_DEFINE_BUILTIN_MEMBER_GROUP(iterator_wrapper_protocol, MAL_ITERATOR_WRAPPER_PROTOCOL)

void mal_builtin_iterator_helpers_install(MalVm *vm) {
    MalObject *iterator_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ITERATOR_PROTOTYPE]);

    mal_builtin_members_define(vm, iterator_prototype, MAL_BUILTIN_MEMBER_iterator_methods);

    mal_iterator_define_accessor(vm, iterator_prototype, mal_intrinsic_string_key(vm, "constructor"), mal_iterator_ctor_get, mal_iterator_ctor_set, "get constructor", "set constructor");
    mal_iterator_define_accessor(vm, iterator_prototype, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG), mal_iterator_tag_get, mal_iterator_tag_set, "get [Symbol.toStringTag]", "set [Symbol.toStringTag]");

    // %IteratorHelperPrototype%: shared next/return, inherits %IteratorPrototype%.
    MalObject *helper_prototype = mal_object_new(&vm->heap, iterator_prototype);
    vm->intrinsics[MAL_INTRINSIC_ITERATOR_HELPER_PROTOTYPE] = mal_value_from_object(helper_prototype);
    mal_builtin_members_define(vm, helper_prototype, MAL_BUILTIN_MEMBER_iterator_helper_protocol);
    MalPropertyDesc tag_desc = mal_intrinsic_data_desc(
        mal_value_from_string(mal_intrinsic_ascii(vm, "Iterator Helper")),
        MAL_PROPERTY_CONFIGURABLE
    );
    mal_object_define_own(helper_prototype, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG), &tag_desc);

    MalObject *wrapper_prototype = mal_object_new(&vm->heap, iterator_prototype);
    vm->intrinsics[MAL_INTRINSIC_WRAP_FOR_VALID_ITERATOR_PROTOTYPE] = mal_value_from_object(wrapper_prototype);
    mal_builtin_members_define(vm, wrapper_prototype, MAL_BUILTIN_MEMBER_iterator_wrapper_protocol);

    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, "Iterator"),
        0,
        mal_iterator_constructor
    );
    mal_native_function_object_set_handles_new_target_prototype(constructor);
    vm->intrinsics[MAL_INTRINSIC_ITERATOR_CONSTRUCTOR] = mal_value_from_native_function_object(constructor);
    mal_intrinsic_define_data(vm, (MalObject *) constructor, "prototype", vm->intrinsics[MAL_INTRINSIC_ITERATOR_PROTOTYPE], MAL_PROPERTY_NONE);
    mal_builtin_members_define(vm, (MalObject *) constructor, MAL_BUILTIN_MEMBER_iterator_constructor);
}

#include "generated/known_native_builtin_iterator_helpers_c.inc"
