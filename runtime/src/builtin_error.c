#include "builtin_error.h"

#include <limits.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "array_object.h"
#include "builtin_iterator.h"
#include "checked_size.h"
#include "error_text.h"
#include "heap_string.h"
#include "heap_symbol.h"
#include "object_ops.h"
#include "property_store.h"
#include "text_buffer.h"
#include "utf8.h"
#include "value_ops.h"
#include "vm.h"
#include "vm_ops.h"

static bool mal_builtin_error_throw_string_length(MalVm *vm) {
    mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
    return false;
}

static inline void mal_error_dense_append(
    MalArrayObject *array, u32 index, MalValue value
) {
    if (!mal_array_object_fresh_dense_append(array, value)) {
        mal_array_object_store(array, mal_key_index(index), value);
    }
}

static MalKey mal_error_stack_key(MalVm *vm) {
    return (MalKey) {.kind = MAL_KEY_SYMBOL, .value = vm->error_stack_marker};
}

static i32 mal_error_capture_id(MalValue value) {
    return mal_value_is_int32(value) ? mal_value_to_i32(value) : -1;
}

void mal_builtin_error_finalize_object(MalVm *vm, MalObject *object) {
    const MalShape *shape = mal_object_shape(object);
    i32 id;
    if (shape == vm->error_shapes.stack || shape == vm->error_shapes.stack_message) {
        id = mal_error_capture_id(mal_object_field_load(object, 0));
    } else {
        MalPropertyLookup lookup = mal_object_get_own(object, mal_error_stack_key(vm));
        id = lookup.present ? mal_error_capture_id(lookup.desc.value) : -1;
    }
    if (id >= 0) mal_vm_release_stack_trace(vm, id);
    object->has_captured_stack = false;
}

static void mal_error_mark_error_data(MalObject *error) {
    error->has_error_data = true;
}

static bool mal_error_has_error_data(MalObject *object) {
    return object->has_error_data;
}

bool mal_builtin_value_has_error_data(MalVm *vm, MalValue value) {
    (void) vm;
    return mal_value_is_object(value) && mal_error_has_error_data(mal_value_to_object(value));
}

i32 mal_builtin_error_stack_trace_limit(MalVm *vm) {
    const MalObject *constructor = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ERROR_CONSTRUCTOR]);
    MalValue value = MAL_VALUE_UNDEFINED;
    if (vm->error_shapes.locked_limit) {
        value = vm->intrinsics[MAL_INTRINSIC_ERROR_STACK_TRACE_LIMIT_VALUE];
    } else if (mal_object_shape(constructor) == vm->error_shapes.limit) {
        value = mal_object_field_load(constructor, vm->error_shapes.limit_slot);
    } else {
        // V8 uses the own data descriptor and ignores accessors, including inherited ones.
        MalPropertyLookup limit = mal_object_get_own_static(vm, constructor, "stackTraceLimit");
        if (limit.present && !(limit.desc.flags & MAL_PROPERTY_ACCESSOR)) value = limit.desc.value;
    }
    if (mal_value_is_int32(value)) {
        i32 number = mal_value_to_i32(value);
        return number > 0 ? number : 0;
    }
    if (!mal_ops_is_number(value)) return -1;
    f64 number = mal_ops_number_as_f64(value);
    if (isnan(number) || number <= 0) return 0;
    return number >= INT_MAX ? INT_MAX : (i32) trunc(number);
}

/*
 * The private stack key's value for a capture made now: a stored trace's id, or
 * undefined when a negative `limit` disables the capture, which V8 reports as an
 * undefined `stack`. False on a pending throw.
 */
static bool mal_error_capture_value(MalVm *vm, i32 limit, i32 skip_until, MalValue *out) {
    if (limit < 0) {
        *out = MAL_VALUE_UNDEFINED;
        return true;
    }
    MalStackTrace *trace = mal_vm_capture_error_stack(vm, limit, skip_until);
    if (trace == nullptr) return false;
    if (vm->dynamic_function_count > 0) {
        for (const MalStackTrace *segment = trace; segment != nullptr; segment = segment->async_parent) {
            for (i32 i = 0; i < segment->frame_count; i++) {
                if (!mal_vm_is_dynamic_function(segment->frames[i].function_index)) continue;
                // The private stack value traces dynamic rows without rooting dead Errors.
                MalDynamicStack *stack = (MalDynamicStack *) mal_heap_alloc(
                    &vm->heap, sizeof(*stack), MAL_HEAP_DYNAMIC_STACK);
                stack->trace = trace;
                mal_gc_remember_if_old(&stack->header);
                *out = mal_value_from_heap(&stack->header);
                return true;
            }
        }
    }
    i32 id = mal_vm_store_stack_trace(vm, trace);
    if (id < 0) {
        mal_vm_free_stack_trace(trace);
        return false;
    }
    *out = mal_value_from_i32(id);
    return true;
}

static void mal_error_own_stack_value(MalObject *object, MalValue value) {
    if (mal_error_capture_id(value) >= 0) {
        object->has_captured_stack = true;
        mal_heap_cell_needs_finalizer(&object->header);
    }
}

/* Record a capture value under the private stack key; a rejected definition releases it. */
static bool mal_error_define_stack_value(MalVm *vm, MalObject *object, MalValue value) {
    i32 id = mal_error_capture_id(value);
    MalPropertyDesc desc = mal_intrinsic_data_desc(value, MAL_PROPERTY_CONFIGURABLE);
    if (mal_object_define_own(object, mal_error_stack_key(vm), &desc) == MAL_DEFINE_OWN_REJECTED) {
        if (id >= 0) mal_vm_release_stack_trace(vm, id);
        return false;
    }
    mal_error_own_stack_value(object, value);
    return true;
}

/*
 * Stack capture needs the intrinsic marker to attach a trace. A stripped image
 * can skip the walk unless runtime-compiled functions provide source metadata.
 */
static bool mal_error_captures_stacks(const MalVm *vm) {
    return !mal_value_is_undefined(vm->error_stack_marker) && (vm->runtime_image->file_count > 0 || vm->dynamic_function_count > 0);
}

/* The stack is the first private field. A message, when present, is the last field. */
static __attribute__((noinline)) MalObject *mal_error_new(
    MalVm *vm, MalObject *prototype, MalValue message, bool has_message
) {
    const i32 limit = mal_error_captures_stacks(vm) ? mal_builtin_error_stack_trace_limit(vm) : 0;
    MalValue roots[3] = {prototype == nullptr ? MAL_VALUE_NULL : mal_value_from_object(prototype),
                         MAL_VALUE_UNDEFINED, message};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *error = nullptr;
    if (limit != 0) {
        if (mal_error_capture_value(vm, limit, -1, &roots[1])) {
            error = has_message
                ? mal_object_new_shaped(&vm->heap, prototype, vm->error_shapes.stack_message, roots + 1, 2)
                : mal_object_new_shaped(&vm->heap, prototype, vm->error_shapes.stack, roots + 1, 1);
            mal_error_own_stack_value(error, roots[1]);
        }
    } else {
        error = has_message
            ? mal_object_new_shaped(&vm->heap, prototype, vm->error_shapes.message, roots + 2, 1)
            : mal_object_new(&vm->heap, prototype);
    }
    if (error != nullptr) mal_error_mark_error_data(error);
    mal_gc_unroot(&root);
    return error;
}

static __attribute__((noinline)) bool mal_error_convert_message(MalVm *vm, MalObject *error, MalValue message) {
    if (mal_value_is_undefined(message)) return true;
    MalString *string;
    if (!mal_vm_to_string(vm, message, &string)) return false;
    mal_object_field_store(error, mal_shape_last_slot(mal_object_shape(error)), mal_value_from_string(string));
    return true;
}

/**
 * InstallErrorCause(O, options): when `options` is an object with an own-or-
 * inherited "cause", copy it to a non-enumerable own "cause" data property.
 * Returns false on a pending throw (Get is observable).
 */
static bool mal_error_install_cause(MalVm *vm, MalObject *error, MalValue options) {
    if (!mal_value_is_object(options)) {
        return true;
    }

    MalKey cause_key = mal_intrinsic_string_key(vm, "cause");
    if (!mal_vm_has_property(vm, options, cause_key)) {
        // HasProperty itself does not throw here, but a pending throw from a
        // proxy/getter trap would surface via vm->completion.
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            return false;
        }
        return true;
    }

    MalValue cause;
    if (!mal_vm_get_property(vm, options, cause_key, &cause)) {
        return false;
    }

    mal_intrinsic_define_data(vm, error, "cause", cause, MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    return true;
}

/*
 * The prototype of an error under construction, read before any argument converts.
 * A plain call and the intrinsic itself have the read-only intrinsic prototype.
 */
static bool mal_error_prototype_from_constructor(
    MalVm *vm, MalIntrinsic prototype_slot, MalValue new_target, MalValue callee,
    MalObject **prototype
) {
    if (mal_value_is_undefined(new_target) || new_target == callee) {
        *prototype = mal_value_to_object(vm->intrinsics[prototype_slot]);
        return true;
    }
    return mal_vm_get_prototype_from_constructor(vm, new_target, prototype_slot, prototype);
}

/**
 * Allocate an error object backed by the given prototype slot, with the
 * message (when defined) stored as an own non-enumerable property and the
 * cause (when present in options) installed.
 */
static MalValue mal_builtin_error_make(
    MalVm *vm, MalIntrinsic prototype_slot, const MalValue *args, i32 arg_count,
    MalValue new_target, MalValue callee
) {
    MalObject *prototype;
    if (!mal_error_prototype_from_constructor(vm, prototype_slot, new_target, callee, &prototype)) {
        return mal_value_new_undefined();
    }
    // Message coercion and cause access can reenter JavaScript and collect.
    MalValue roots[3] = {
        mal_value_new_undefined(),
        arg_count >= 1 ? args[0] : mal_value_new_undefined(),
        arg_count >= 2 ? args[1] : mal_value_new_undefined(),
    };
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalObject *error = mal_error_new(vm, prototype, MAL_VALUE_UNDEFINED, !mal_value_is_undefined(roots[1]));
    if (error == nullptr) goto done;
    roots[0] = mal_value_from_object(error);
    if (!mal_error_convert_message(vm, error, roots[1])) goto done;

    if (!mal_error_install_cause(vm, error, roots[2])) {
        goto done;
    }

    result = roots[0];
done:
    mal_gc_unroot(&root_span);
    return result;
}

// Error constructors behave identically when called and when constructed, so
// plain native callbacks cover both paths.
static MalValue mal_builtin_error_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    return mal_builtin_error_make(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, args, arg_count, new_target, callee);
}

static MalValue mal_builtin_type_error_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    return mal_builtin_error_make(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, args, arg_count, new_target, callee);
}

static MalValue mal_builtin_range_error_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    return mal_builtin_error_make(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, args, arg_count, new_target, callee);
}

static MalValue mal_builtin_reference_error_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    return mal_builtin_error_make(vm, MAL_INTRINSIC_REFERENCE_ERROR_PROTOTYPE, args, arg_count, new_target, callee);
}

static MalValue mal_builtin_syntax_error_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    return mal_builtin_error_make(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, args, arg_count, new_target, callee);
}

static MalValue mal_builtin_uri_error_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    return mal_builtin_error_make(vm, MAL_INTRINSIC_URI_ERROR_PROTOTYPE, args, arg_count, new_target, callee);
}

static MalValue mal_builtin_eval_error_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    return mal_builtin_error_make(vm, MAL_INTRINSIC_EVAL_ERROR_PROTOTYPE, args, arg_count, new_target, callee);
}

/**
 * AggregateError differs from the other errors: its first argument is an
 * iterable of errors (collected into the own `errors` array property), the
 * second argument is the message, and the third is the options bag. The spec
 * order is: ToString(message) -> InstallErrorCause(options) -> IterableToList.
 */
static MalValue mal_builtin_aggregate_error_make(
    MalVm *vm, MalValue errors_value, MalValue message_value, MalValue options_value,
    MalValue new_target, MalValue callee
) {
    MalObject *prototype;
    if (!mal_error_prototype_from_constructor(
            vm, MAL_INTRINSIC_AGGREGATE_ERROR_PROTOTYPE, new_target, callee, &prototype)) {
        return mal_value_new_undefined();
    }
    MalValue roots[6] = {
        mal_value_new_undefined(), errors_value, message_value, options_value,
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, countof(roots));
    MalRootSpan record_span;
    bool record_rooted = false;
    MalValue result = mal_value_new_undefined();
    MalObject *error = mal_error_new(vm, prototype, MAL_VALUE_UNDEFINED, !mal_value_is_undefined(roots[2]));
    if (error == nullptr) goto done;
    roots[0] = mal_value_from_object(error);
    if (!mal_error_convert_message(vm, error, roots[2])) goto done;

    if (!mal_error_install_cause(vm, error, roots[3])) {
        goto done;
    }

    MalArrayObject *list = mal_intrinsic_new_array(vm, 0);
    roots[4] = mal_value_from_array_object(list);
    MalIteratorRecord record;
    if (!mal_vm_get_iterator(vm, roots[1], &record)) {
        goto done;
    }
    // Iterator callbacks can collect both the iterator and the accumulated list.
    mal_gc_root(&record_span, &record.iterator, 2);
    record_rooted = true;
    usize size_hint;
    if (mal_vm_builtin_iterator_size_hint(&record, &size_hint) &&
        size_hint <= UINT32_MAX) {
        (void) mal_array_object_fresh_dense_reserve_exact(list, (u32) size_hint);
    }
    u32 index = 0;
    while (true) {
        bool done;
        if (!mal_vm_iterator_step_fast(vm, &record, &roots[5], &done)) {
            goto done;
        }
        if (done) {
            break;
        }
        mal_error_dense_append(list, index++, roots[5]);
    }

    mal_intrinsic_define_data(vm, error, "errors", roots[4], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    result = roots[0];
done:
    if (record_rooted) {
        mal_gc_unroot(&record_span);
    }
    mal_gc_unroot(&root_span);
    return result;
}

static MalValue mal_builtin_aggregate_error_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    return mal_builtin_aggregate_error_make(
        vm,
        arg_count >= 1 ? args[0] : mal_value_new_undefined(),
        arg_count >= 2 ? args[1] : mal_value_new_undefined(),
        arg_count >= 3 ? args[2] : mal_value_new_undefined(),
        new_target, callee
    );
}

/**
 * SuppressedError(error, suppressed, message) creates an Error instance whose
 * message is installed before the two resource-management payload properties.
 * That property order is observable through Object.getOwnPropertyNames.
 */
static MalValue mal_builtin_suppressed_error_constructor(
    MalVm *vm,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count,
    MalValue new_target,
    MalValue callee
) {
    (void) this_value;
    MalObject *prototype;
    if (!mal_error_prototype_from_constructor(
            vm, MAL_INTRINSIC_SUPPRESSED_ERROR_PROTOTYPE, new_target, callee, &prototype)) {
        return mal_value_new_undefined();
    }

    MalValue roots[4] = {
        mal_value_new_undefined(),
        arg_count >= 1 ? args[0] : mal_value_new_undefined(),
        arg_count >= 2 ? args[1] : mal_value_new_undefined(),
        arg_count >= 3 ? args[2] : mal_value_new_undefined(),
    };
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalObject *error = mal_error_new(vm, prototype, MAL_VALUE_UNDEFINED, !mal_value_is_undefined(roots[3]));
    if (error == nullptr) goto done;
    roots[0] = mal_value_from_object(error);
    if (!mal_error_convert_message(vm, error, roots[3])) goto done;

    mal_intrinsic_define_data(
        vm,
        error,
        "error",
        roots[1],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE
    );
    mal_intrinsic_define_data(
        vm,
        error,
        "suppressed",
        roots[2],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE
    );
    result = roots[0];
done:
    mal_gc_unroot(&root_span);
    return result;
}

MalValue mal_builtin_new_suppressed_error(
    MalVm *vm, MalValue error, MalValue suppressed
) {
    MalValue args[3] = {error, suppressed, mal_value_new_undefined()};
    return mal_builtin_suppressed_error_constructor(
        vm,
        mal_value_new_undefined(),
        args,
        3,
        mal_value_new_undefined(),
        vm->intrinsics[MAL_INTRINSIC_SUPPRESSED_ERROR_CONSTRUCTOR]
    );
}

MalValue mal_builtin_new_aggregate_error(MalVm *vm, MalValue errors) {
    MalValue roots[2] = {errors, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalObject *error = mal_error_new(
        vm, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_AGGREGATE_ERROR_PROTOTYPE]),
        MAL_VALUE_UNDEFINED, false);
    MalValue result = MAL_VALUE_UNDEFINED;
    if (error != nullptr) {
        roots[1] = mal_value_from_object(error);
        mal_intrinsic_define_data(
            vm, error, "errors", roots[0], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
        result = roots[1];
    }
    mal_gc_unroot(&span);
    return result;
}

/**
 * Error.isError(arg): true iff arg is an object carrying the [[ErrorData]]
 * marker (i.e. produced by one of the Error constructors above). A plain object
 * that merely inherits from Error.prototype is not an error.
 */
static MalValue mal_builtin_error_is_error(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    MalValue arg = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_object(arg)) {
        return mal_value_new_boolean(false);
    }
    return mal_value_new_boolean(mal_error_has_error_data(mal_value_to_object(arg)));
}

/**
 * Get(O, name) walking the prototype chain, then ToString the non-undefined
 * result (which can throw on a Symbol). Returns false on a pending throw, and
 * sets *out to NULL when the property is undefined/absent.
 */
static bool mal_builtin_error_get_string(
    MalVm *vm, MalValue error, const byte *name, MalValue *out
) {
    MalValue value;
    if (!mal_vm_get_property(vm, error, mal_intrinsic_string_key(vm, name), &value)) {
        return false;
    }
    if (mal_value_is_undefined(value)) {
        *out = mal_value_new_undefined();
        return true;
    }
    MalString *string;
    if (!mal_vm_to_string(vm, value, &string)) {
        return false;
    }
    *out = mal_value_from_string(string);
    return true;
}

static bool mal_builtin_error_exact_string_parts(
    MalVm *vm, MalValue value, MalValue *name_out, MalValue *message_out
) {
    if (!mal_vm_watched_methods_intact(vm) || !mal_value_is_object(value)) {
        return false;
    }
    MalObject *error = mal_value_to_object(value);
    if (!mal_error_has_error_data(error)) {
        return false;
    }

    const byte *name = nullptr;
    MalObject *prototype = mal_object_get_prototype(error);
    if (prototype == mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ERROR_PROTOTYPE])) {
        name = "Error";
    } else if (prototype == mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_EVAL_ERROR_PROTOTYPE])) {
        name = "EvalError";
    } else if (prototype == mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE])) {
        name = "RangeError";
    } else if (prototype == mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_REFERENCE_ERROR_PROTOTYPE])) {
        name = "ReferenceError";
    } else if (prototype == mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE])) {
        name = "SyntaxError";
    } else if (prototype == mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE])) {
        name = "TypeError";
    } else if (prototype == mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_URI_ERROR_PROTOTYPE])) {
        name = "URIError";
    } else if (prototype == mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_AGGREGATE_ERROR_PROTOTYPE])) {
        name = "AggregateError";
    } else if (prototype == mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_SUPPRESSED_ERROR_PROTOTYPE])) {
        name = "SuppressedError";
    } else {
        return false;
    }

    if (mal_object_get_own(error, mal_intrinsic_string_key(vm, "name")).present) {
        return false;
    }
    MalPropertyLookup message = mal_object_get_own(
        error, mal_intrinsic_string_key(vm, "message"));
    if (message.present &&
        ((message.desc.flags & MAL_PROPERTY_ACCESSOR) != 0 ||
         (!mal_value_is_string(message.desc.value) &&
          !mal_value_is_undefined(message.desc.value)))) {
        return false;
    }

    *name_out = mal_value_from_string(mal_intrinsic_ascii(vm, name));
    *message_out = message.present
        ? message.desc.value
        : mal_value_new_undefined();
    return true;
}

static MalValue mal_builtin_error_prototype_to_string(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;

    // 1-2. If Type(this) is not Object, throw a TypeError.
    if (!mal_value_is_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Error.prototype.toString called on non-object");
        return mal_value_new_undefined();
    }

    MalValue roots[3] = {
        this_value,
        mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, countof(roots));

    if (!mal_builtin_error_exact_string_parts(
            vm, roots[0], &roots[1], &roots[2])) {
        // 3-4. name: Get(O, "name"); if undefined use "Error", else ToString(name).
        if (!mal_builtin_error_get_string(vm, roots[0], "name", &roots[1])) {
            mal_gc_unroot(&root_span);
            return mal_value_new_undefined();
        }
        if (mal_value_is_undefined(roots[1])) {
            roots[1] = mal_value_from_string(mal_intrinsic_ascii(vm, "Error"));
        }

        // 5-6. message: Get(O, "message"); if undefined use "", else ToString(msg).
        if (!mal_builtin_error_get_string(vm, roots[0], "message", &roots[2])) {
            mal_gc_unroot(&root_span);
            return mal_value_new_undefined();
        }
    }

    MalString *name = mal_value_to_string(roots[1]);
    MalString *message = mal_value_is_undefined(roots[2])
        ? nullptr
        : mal_value_to_string(roots[2]);
    if (message == nullptr || mal_string_length(message) == 0) {
        MalValue result = roots[1];
        mal_gc_unroot(&root_span);
        return result;
    }
    if (mal_string_length(name) == 0) {
        MalValue result = roots[2];
        mal_gc_unroot(&root_span);
        return result;
    }

    usize name_length = mal_string_length(name);
    usize message_length = mal_string_length(message);
    usize total_length;
    usize bytes;
    if (!mal_checked_size_add(name_length, 2, MAL_STRING_MAX_CODE_UNITS, &total_length) ||
        !mal_checked_size_add(
            total_length, message_length, MAL_STRING_MAX_CODE_UNITS, &total_length) ||
        !mal_checked_size_multiply(sizeof(c16), total_length, SIZE_MAX, &bytes)) {
        mal_builtin_error_throw_string_length(vm);
        mal_gc_unroot(&root_span);
        return mal_value_new_undefined();
    }
    c16 inline_code_units[MAL_STRING_INLINE_CODE_UNITS];
    bool inline_result = total_length <= MAL_STRING_INLINE_CODE_UNITS;
    c16 *code_units = inline_result
        ? inline_code_units
        : mal_heap_alloc_raw_profiled(
            &vm->heap, bytes, MAL_PROFILE_ALLOCATION_FAMILY_STRING);

    name = mal_value_to_string(roots[1]);
    message = mal_value_to_string(roots[2]);
    mal_string_copy_range_to(name, 0, name_length, code_units);
    code_units[name_length] = ':';
    code_units[name_length + 1] = ' ';
    mal_string_copy_range_to(message, 0, message_length, code_units + name_length + 2);

    MalString *result = inline_result
        ? mal_string_new_copy(&vm->heap, code_units, total_length)
        : mal_string_new_owned(&vm->heap, code_units, total_length);
    MalValue result_value = mal_value_from_string(result);
    mal_gc_unroot(&root_span);
    return result_value;
}

enum {
    MAL_CALLSITE_FILE,
    MAL_CALLSITE_LINE,
    MAL_CALLSITE_COLUMN,
    MAL_CALLSITE_FUNCTION,
    MAL_CALLSITE_CONSTRUCTOR,
    MAL_CALLSITE_COMMONJS_WRAPPER,
    MAL_CALLSITE_SLOT_COUNT,
};

enum {
    MAL_CALLSITE_METHOD_GET_FILE = MAL_CALLSITE_FILE,
    MAL_CALLSITE_METHOD_GET_LINE = MAL_CALLSITE_LINE,
    MAL_CALLSITE_METHOD_GET_COLUMN = MAL_CALLSITE_COLUMN,
    MAL_CALLSITE_METHOD_GET_FUNCTION = MAL_CALLSITE_FUNCTION,
    MAL_CALLSITE_METHOD_IS_CONSTRUCTOR = MAL_CALLSITE_CONSTRUCTOR,
    MAL_CALLSITE_METHOD_IS_EVAL = MAL_CALLSITE_SLOT_COUNT,
    MAL_CALLSITE_METHOD_IS_NATIVE,
    MAL_CALLSITE_METHOD_GET_THIS,
    MAL_CALLSITE_METHOD_TO_STRING,
};

static MalValue mal_error_callsite_method(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    i32 method = mal_value_to_i32(mal_native_function_object_get_slot(function, 0));
    MalPropertyLookup record = {0};
    if (mal_value_is_object(this_value)) {
        record = mal_object_get_own(mal_value_to_object(this_value),
            mal_key_from_value(vm->error_callsite_marker));
    }
    if (!record.present || !mal_value_is_array_object(record.desc.value)
        || mal_array_object_length(mal_value_to_array_object(record.desc.value)) != MAL_CALLSITE_SLOT_COUNT) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "CallSite method called on an incompatible receiver");
        return mal_value_new_undefined();
    }
    MalValue slots[MAL_CALLSITE_SLOT_COUNT];
    for (u32 i = 0; i < MAL_CALLSITE_SLOT_COUNT; i++) {
        (void) mal_array_object_dense_get(mal_value_to_array_object(record.desc.value), i, &slots[i]);
    }
    if (method >= MAL_CALLSITE_FILE && method <= MAL_CALLSITE_CONSTRUCTOR) {
        return slots[method];
    }
    if (method == MAL_CALLSITE_METHOD_IS_EVAL || method == MAL_CALLSITE_METHOD_IS_NATIVE) {
        return mal_value_new_boolean(false);
    }
    if (method == MAL_CALLSITE_METHOD_GET_THIS) {
        return mal_value_new_undefined();
    }

    MalValue name = slots[MAL_CALLSITE_FUNCTION];
    MalValue file = slots[MAL_CALLSITE_FILE];
    MalValue line = slots[MAL_CALLSITE_LINE];
    MalValue column = slots[MAL_CALLSITE_COLUMN];
    MalValue result = mal_value_is_null(name)
        ? mal_value_from_string(mal_intrinsic_ascii(vm, slots[MAL_CALLSITE_COMMONJS_WRAPPER] == MAL_VALUE_TRUE
            ? "Object.<anonymous>" : "<anonymous>"))
        : name;
    MalTextBuffer buffer = {0};
    MalTextBufferStatus status = MAL_TEXT_BUFFER_OK;
    if (slots[MAL_CALLSITE_CONSTRUCTOR] == MAL_VALUE_TRUE)
        status = mal_text_buffer_append_ascii(&buffer, "new ");
    if (status == MAL_TEXT_BUFFER_OK)
        status = mal_text_buffer_append_string(&buffer, mal_value_to_string(result));
    if (!mal_value_is_null(file) && status == MAL_TEXT_BUFFER_OK)
        status = mal_text_buffer_append_ascii(&buffer, " (");
    if (!mal_value_is_null(file) && status == MAL_TEXT_BUFFER_OK)
        status = mal_text_buffer_append_string(&buffer, mal_value_to_string(file));
    if (!mal_value_is_null(file) && !mal_value_is_null(line)) {
        if (status == MAL_TEXT_BUFFER_OK) {
            status = mal_text_buffer_push(&buffer, ':');
        }
        if (status == MAL_TEXT_BUFFER_OK) {
            status = mal_text_buffer_append_i32(&buffer, mal_value_to_i32(line));
        }
        if (status == MAL_TEXT_BUFFER_OK) {
            status = mal_text_buffer_push(&buffer, ':');
        }
        if (status == MAL_TEXT_BUFFER_OK) {
            status = mal_text_buffer_append_i32(&buffer, mal_value_to_i32(column));
        }
    }
    if (!mal_value_is_null(file) && status == MAL_TEXT_BUFFER_OK) {
        status = mal_text_buffer_push(&buffer, ')');
    }
    if (status != MAL_TEXT_BUFFER_OK) {
        mal_text_buffer_dispose(&buffer);
        if (status == MAL_TEXT_BUFFER_LENGTH_OVERFLOW) {
            mal_builtin_error_throw_string_length(vm);
        } else {
            mal_vm_throw_allocation_error(vm);
        }
        return mal_value_new_undefined();
    }
    return mal_value_from_string(mal_text_buffer_finish(&vm->heap, &buffer));
}

static void mal_error_callsite_define_method(
    MalVm *vm,
    MalObject *site,
    const byte *name,
    i32 method
) {
    MalValue selector = mal_value_from_i32(method);
    MalNativeFunctionObject *function = mal_native_function_object_new_with_slots(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, name),
        mal_error_callsite_method,
        &selector,
        1
    );
    mal_intrinsic_define_data(
        vm,
        site,
        name,
        mal_value_from_native_function_object(function),
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE
    );
}

static void mal_error_install_callsite_prototype(MalVm *vm) {
    MalObject *prototype = mal_intrinsic_new_object(vm);
    vm->intrinsics[MAL_INTRINSIC_ERROR_CALLSITE_PROTOTYPE] = mal_value_from_object(prototype);
    static const struct { const byte *name; i32 method; } methods[] = {
        {"getFileName", MAL_CALLSITE_METHOD_GET_FILE},
        {"getScriptNameOrSourceURL", MAL_CALLSITE_METHOD_GET_FILE},
        {"getLineNumber", MAL_CALLSITE_METHOD_GET_LINE},
        {"getColumnNumber", MAL_CALLSITE_METHOD_GET_COLUMN},
        {"isEval", MAL_CALLSITE_METHOD_IS_EVAL},
        {"isNative", MAL_CALLSITE_METHOD_IS_NATIVE},
        {"isConstructor", MAL_CALLSITE_METHOD_IS_CONSTRUCTOR},
        {"getFunctionName", MAL_CALLSITE_METHOD_GET_FUNCTION},
        {"getThis", MAL_CALLSITE_METHOD_GET_THIS},
        {"toString", MAL_CALLSITE_METHOD_TO_STRING},
    };
    for (usize i = 0; i < countof(methods); i++) {
        mal_error_callsite_define_method(vm, prototype, methods[i].name, methods[i].method);
    }
}

static MalString *mal_error_file_string(MalVm *vm, i32 file_index) {
    MalString *cached = vm->file_string_atoms[file_index];
    if (cached == nullptr) {
        const char *file = mal_vm_stack_filename(vm->runtime_image, file_index);
        MalString *decoded = mal_string_from_utf8(&vm->heap, (const byte *) file, strlen(file));
        cached = mal_atom_store_intern(&vm->atoms, decoded);
        vm->file_string_atoms[file_index] = cached;
    }
    return cached;
}

typedef enum MalCallSiteFormat {
    MAL_CALL_SITE_ERROR,
    MAL_CALL_SITE_RECORD,
} MalCallSiteFormat;

static MalObject *mal_error_new_callsite(MalVm *vm, i32 function_index, i32 pos_id,
    bool constructor, const char *initializer, MalCallSiteFormat format) {
    const MalFunction *function = mal_vm_function(vm, function_index);
    MalSourcePos position;
    const MalRuntimeImage *image = mal_vm_function_image(vm, function_index);
    bool dynamic = mal_vm_is_dynamic_function(function_index);
    bool have_pos = mal_image_source_position(image, pos_id, &position);
    const MalSourcePos *pos = have_pos ? &position : nullptr;
    bool have_file = function->file_index >= 0 && function->file_index < image->file_count;
    MalValue function_name = mal_value_new_null();
    MalString *name = dynamic ? mal_vm_dynamic_function_name(vm, function_index)
        : function->name_string_index >= 0 && function->name_string_index < image->string_constant_count
        ? mal_vm_string_constant(vm, function->name_string_index) : nullptr;
    if (initializer != nullptr) {
        function_name = mal_value_from_string(mal_intrinsic_ascii(vm, initializer));
    } else if (!function->commonjs_wrapper && name != nullptr && mal_string_length(name) > 0) {
        function_name = mal_value_from_string(name);
    }
    MalValue slots[MAL_CALLSITE_SLOT_COUNT + 2] = {
        have_file
            ? mal_value_from_string(
                dynamic ? mal_intrinsic_ascii(vm, image->files[function->file_index])
                    : mal_error_file_string(vm, function->file_index))
            : mal_value_new_null(),
        have_pos ? mal_value_from_i32(pos->line) : mal_value_new_null(),
        have_pos ? mal_value_from_i32(pos->column + 1) : mal_value_new_null(),
        function_name,
        mal_value_new_boolean(constructor),
        mal_value_new_boolean(initializer == nullptr && function->commonjs_wrapper),
        mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, slots, countof(slots));
    MalObject *site = mal_object_new(&vm->heap, format == MAL_CALL_SITE_RECORD ? nullptr
        : mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ERROR_CALLSITE_PROTOTYPE]));
    slots[MAL_CALLSITE_SLOT_COUNT] = mal_value_from_object(site);
    if (format == MAL_CALL_SITE_RECORD) {
        char script_id[24];
        u64 id = dynamic ? mal_vm_dynamic_code(vm, function_index)->script_id
            : have_file ? (u64) function->file_index + 1 : 0;
        usize id_length = (usize) snprintf(script_id, sizeof script_id, "%llu", (unsigned long long) id);
        MalPropertyFlags flags = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
        MalValue empty = mal_value_from_string(mal_intrinsic_ascii(vm, ""));
        slots[MAL_CALLSITE_SLOT_COUNT + 1] = empty;
        mal_intrinsic_define_data(vm, site, "functionName",
            mal_value_is_null(slots[MAL_CALLSITE_FUNCTION]) ? empty : slots[MAL_CALLSITE_FUNCTION], flags);
        mal_intrinsic_define_data(vm, site, "scriptId",
            mal_value_from_string(mal_string_new_ascii(&vm->heap, (const byte *) script_id, id_length)), flags);
        mal_intrinsic_define_data(vm, site, "scriptName",
            mal_value_is_null(slots[MAL_CALLSITE_FILE]) ? empty : slots[MAL_CALLSITE_FILE], flags);
        MalValue column = mal_value_from_i32(have_pos ? pos->column + 1 : 0);
        mal_intrinsic_define_data(vm, site, "lineNumber", mal_value_from_i32(have_pos ? pos->line : 0), flags);
        mal_intrinsic_define_data(vm, site, "columnNumber", column, flags);
        mal_intrinsic_define_data(vm, site, "column", column, flags);
        mal_gc_unroot(&root);
        return site;
    }
    MalArrayObject *record = mal_intrinsic_new_dense_array(vm, MAL_CALLSITE_SLOT_COUNT);
    slots[MAL_CALLSITE_SLOT_COUNT + 1] = mal_value_from_array_object(record);
    for (u32 i = 0; i < MAL_CALLSITE_SLOT_COUNT; i++) {
        mal_array_object_store(record, mal_key_index(i), slots[i]);
    }
    MalPropertyDesc data = {
        .value = slots[MAL_CALLSITE_SLOT_COUNT + 1], .flags = MAL_PROPERTY_NONE,
    };
    mal_object_define_own(site, mal_key_from_value(vm->error_callsite_marker), &data);
    mal_gc_unroot(&root);
    return site;
}

static MalArrayObject *mal_error_callsite_array(
    MalVm *vm, const MalStackTrace *trace, MalCallSiteFormat format) {
    MalArrayObject *array = mal_intrinsic_new_array(vm, 0);
    MalValue rooted = mal_value_from_array_object(array);
    MalRootSpan root;
    mal_gc_root(&root, &rooted, 1);
    i32 logical_index = 0;
    i32 emitted = 0;
    for (const MalStackTrace *segment = trace; segment != nullptr; segment = segment->async_parent) {
        for (i32 i = 0; i < segment->frame_count; i++) {
            const MalStackFrameRecord *record = &segment->frames[i];
            i32 pos_id = record->pos_id;
            i32 guard = 0;
            while (guard++ < 100000) {
                MalSourcePos position;
                const MalRuntimeImage *image = mal_vm_function_image(vm, record->function_index);
                bool have_pos = mal_image_source_position(image, pos_id, &position);
                const MalSourcePos *pos = have_pos ? &position : nullptr;
                bool inlined = pos != nullptr && mal_vm_position_inlined(image, pos);
                i32 function_index = inlined ? pos->inlined_function_index : record->function_index;
                const MalFunction *function = mal_vm_function(vm, function_index);
                if (!mal_vm_stack_frame_visible(image, function, have_pos)) break;
                const char *initializer = pos == nullptr ? nullptr
                    : mal_vm_stack_initializer_name(pos->initializer);
                if (initializer != nullptr && logical_index++ >= trace->frame_skip) {
                    if (emitted >= trace->frame_limit) goto done;
                    mal_error_dense_append(array, (u32) emitted++,
                        mal_value_from_object(mal_error_new_callsite(vm, function_index, pos_id, false, initializer, format)));
                }
                if (logical_index++ >= trace->frame_skip) {
                    if (emitted >= trace->frame_limit) goto done;
                    mal_error_dense_append(array, (u32) emitted++,
                        mal_value_from_object(mal_error_new_callsite(vm, function_index, pos_id,
                            inlined ? pos->constructs : record->constructor, nullptr, format)));
                }
                if (!inlined) {
                    break;
                }
                pos_id = pos->caller_pos_id;
            }
        }
    }
done:
    mal_gc_unroot(&root);
    return array;
}

MalValue mal_builtin_error_capture_call_sites(MalVm *vm, i32 limit) {
    MalStackTrace *trace = mal_vm_capture_current_stack(vm, limit);
    if (trace == nullptr) return MAL_VALUE_UNDEFINED;
    MalValue sites = mal_value_from_array_object(mal_error_callsite_array(vm, trace, MAL_CALL_SITE_RECORD));
    mal_vm_free_stack_trace(trace);
    return sites;
}

static MalStackTrace *mal_error_stored_trace(MalVm *vm, MalObject *error) {
    MalPropertyLookup lookup = mal_object_get_own(error, mal_error_stack_key(vm));
    if (!lookup.present) return nullptr;
    MalValue value = lookup.desc.value;
    if (mal_value_is_heap(value) && mal_value_to_heap(value)->type == MAL_HEAP_DYNAMIC_STACK)
        return ((MalDynamicStack *) mal_value_to_heap(value))->trace;
    return mal_vm_stored_stack_trace(vm, mal_error_capture_id(value));
}

/* A capture that a non-number Error.stackTraceLimit disabled leaves `stack` undefined. */
static bool mal_error_stack_disabled(MalVm *vm, MalObject *error) {
    MalPropertyLookup lookup = mal_object_get_own(error, mal_error_stack_key(vm));
    return lookup.present && mal_value_is_undefined(lookup.desc.value);
}

void mal_builtin_error_recapture_stack(MalVm *vm, MalValue error, MalValue constructor) {
    if (!mal_value_is_function_object(constructor) || !mal_value_is_object(error) ||
        !mal_error_captures_stacks(vm)) {
        return;
    }
    MalObject *object = mal_value_to_object(error);
    MalPropertyLookup previous = mal_object_get_own(object, mal_error_stack_key(vm));
    MalValue value;
    i32 skip_until = mal_function_object_function_index(mal_value_to_function_object(constructor));
    if (!mal_error_capture_value(vm, mal_builtin_error_stack_trace_limit(vm), skip_until, &value) ||
        !mal_error_define_stack_value(vm, object, value)) {
        return;
    }
    i32 previous_id = previous.present ? mal_error_capture_id(previous.desc.value) : -1;
    if (previous_id >= 0) mal_vm_release_stack_trace(vm, previous_id);
}

MalValue mal_builtin_error_format_captured_stack(
    MalVm *vm, MalValue this_value, MalNativeFunctionCallback format_header) {
    if (!mal_value_is_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Error stack getter called on non-object");
        return mal_value_new_undefined();
    }
    MalObject *error = mal_value_to_object(this_value);
    if (mal_error_stack_disabled(vm, error)) {
        return mal_value_new_undefined();
    }

    MalValue prepare;
    if (!mal_vm_get_property(
            vm,
            vm->intrinsics[MAL_INTRINSIC_ERROR_CONSTRUCTOR],
            mal_intrinsic_string_key(vm, "prepareStackTrace"),
            &prepare)) {
        return mal_value_new_undefined();
    }
    // Reading prepareStackTrace or the error fields may recapture and release the old trace.
    MalStackTrace *trace = mal_error_stored_trace(vm, error);
    if (mal_value_is_callable(prepare)) {
        MalValue roots[3] = {prepare, this_value, mal_value_new_undefined()};
        MalRootSpan root_span;
        mal_gc_root(&root_span, roots, countof(roots));
        roots[2] = mal_value_from_array_object(trace != nullptr
            ? mal_error_callsite_array(vm, trace, MAL_CALL_SITE_ERROR)
            : mal_intrinsic_new_array(vm, 0));
        mal_gc_native_rooted_begin(vm);
        MalCompletion completion = mal_vm_call_value(vm, roots[0], mal_value_new_undefined(), &roots[1], 2);
        mal_gc_native_rooted_end(vm);
        mal_gc_unroot(&root_span);
        return completion.kind == MAL_COMPLETION_NORMAL
            ? completion.value
            : mal_value_new_undefined();
    }

    MalValue header = format_header(
        vm, this_value, nullptr, 0, mal_value_new_undefined(), mal_value_new_undefined()
    );
    if (vm->completion.kind == MAL_COMPLETION_THROW || trace == nullptr) {
        return header;
    }
    trace = mal_error_stored_trace(vm, error);
    if (trace == nullptr) return header;
    MalRootSpan root;
    mal_gc_root(&root, &header, 1);
    MalString *frames = mal_vm_format_stack_frames(vm, trace);
    MalValue result = mal_vm_add(vm, header, mal_value_from_string(frames));
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : result;
}

static MalValue mal_builtin_error_captured_stack_getter(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    return mal_builtin_error_format_captured_stack(vm, this_value, mal_builtin_error_prototype_to_string);
}

static MalValue mal_builtin_error_captured_stack_setter(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    if (!mal_value_is_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Error stack setter called on non-object");
        return mal_value_new_undefined();
    }
    MalPropertyDesc desc = mal_intrinsic_data_desc(
        arg_count >= 1 ? args[0] : mal_value_new_undefined(),
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE
    );
    mal_object_define_own(mal_value_to_object(this_value), mal_intrinsic_string_key(vm, "stack"), &desc);
    return mal_value_new_undefined();
}

static bool mal_error_can_define_configurable_own(MalObject *target, MalKey key) {
    MalPropertyLookup existing = mal_object_get_own(target, key);
    return existing.present
        ? (existing.desc.flags & MAL_PROPERTY_CONFIGURABLE) != 0
        : mal_object_is_extensible(target);
}

static MalValue mal_builtin_error_capture_stack_trace(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    MalValue target = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_object(target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Error.captureStackTrace target must be an object");
        return mal_value_new_undefined();
    }

    MalObject *target_object = mal_value_to_object(target);
    MalKey stack_key = mal_intrinsic_string_key(vm, "stack");
    MalKey trace_key = mal_error_stack_key(vm);
    if (!mal_error_can_define_configurable_own(target_object, stack_key) ||
        !mal_error_can_define_configurable_own(target_object, trace_key)) {
        mal_error_throw_refused(vm, target, stack_key, MAL_REFUSED_DEFINE);
        return mal_value_new_undefined();
    }

    i32 skip_until = arg_count >= 2 && mal_value_is_function_object(args[1])
        ? mal_function_object_function_index(mal_value_to_function_object(args[1]))
        : -1;
    MalValue trace_value;
    if (!mal_error_capture_value(vm, mal_builtin_error_stack_trace_limit(vm), skip_until, &trace_value)) {
        return mal_value_new_undefined();
    }

    MalRootSpan trace_root;
    mal_gc_root(&trace_root, &trace_value, 1);
    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalPropertyDesc stack_desc = {
        .flags = MAL_PROPERTY_ACCESSOR | MAL_PROPERTY_CONFIGURABLE,
        .value = mal_value_new_undefined(),
        .getter = mal_value_from_native_function_object(mal_native_function_object_new_arity(
            &vm->heap, function_prototype, mal_intrinsic_ascii(vm, "get stack"), 0,
            mal_builtin_error_captured_stack_getter
        )),
        .setter = mal_value_from_native_function_object(mal_native_function_object_new_arity(
            &vm->heap, function_prototype, mal_intrinsic_ascii(vm, "set stack"), 1,
            mal_builtin_error_captured_stack_setter
        )),
    };
    mal_gc_unroot(&trace_root);
    MalPropertyLookup previous_trace = mal_object_get_own(target_object, trace_key);
    if (!mal_error_define_stack_value(vm, target_object, trace_value)) {
        mal_error_throw_refused(vm, target, stack_key, MAL_REFUSED_DEFINE);
        return mal_value_new_undefined();
    }
    if (mal_object_define_own(target_object, stack_key, &stack_desc) == MAL_DEFINE_OWN_REJECTED) {
        if (previous_trace.present) {
            mal_object_define_own(target_object, trace_key, &previous_trace.desc);
        } else {
            mal_object_delete_own(target_object, trace_key);
            target_object->has_captured_stack = false;
        }
        i32 id = mal_error_capture_id(trace_value);
        if (id >= 0) mal_vm_release_stack_trace(vm, id);
        mal_error_throw_refused(vm, target, stack_key, MAL_REFUSED_DEFINE);
        return mal_value_new_undefined();
    }

    i32 previous_id = previous_trace.present ? mal_error_capture_id(previous_trace.desc.value) : -1;
    if (previous_id >= 0) mal_vm_release_stack_trace(vm, previous_id);
    return mal_value_new_undefined();
}

/**
 * get Error.prototype.stack (error-stack-accessor proposal):
 *   1. If this is not an Object, throw a TypeError.
 *   2. If this has no [[ErrorData]] slot, return undefined.
 *   3. Otherwise return an implementation-defined stack string.
 */
static MalValue mal_builtin_error_stack_getter(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;
    if (!mal_value_is_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Error.prototype.stack getter called on non-object");
        return mal_value_new_undefined();
    }
    MalObject *error = mal_value_to_object(this_value);
    if (!mal_error_has_error_data(error)) {
        return mal_value_new_undefined();
    }

    return mal_builtin_error_format_captured_stack(vm, this_value, mal_builtin_error_prototype_to_string);
}

/** set Error.prototype.stack(value), via SetterThatIgnoresPrototypeProperties. */
static MalValue mal_builtin_error_stack_setter(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    if (!mal_value_is_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Error.prototype.stack setter called on non-object");
        return mal_value_new_undefined();
    }
    MalValue value = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_string(value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Error.prototype.stack setter requires a string");
        return mal_value_new_undefined();
    }
    if (this_value == vm->intrinsics[MAL_INTRINSIC_ERROR_PROTOTYPE]) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot set Error.prototype.stack on its home object");
        return mal_value_new_undefined();
    }

    MalKey key = mal_intrinsic_string_key(vm, "stack");
    bool present;
    MalPropertyDesc desc;
    if (!mal_vm_get_own_property(vm, this_value, key, &present, &desc)) {
        return mal_value_new_undefined();
    }
    if (!present) {
        mal_vm_op_define_property(vm, this_value, key.value, value, true, true, true);
        return mal_value_new_undefined();
    }
    if (!mal_vm_set_property(vm, this_value, key, value, this_value) &&
        vm->completion.kind != MAL_COMPLETION_THROW) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot set Error.prototype.stack");
    }
    return mal_value_new_undefined();
}

static void mal_builtin_error_define_stack_accessor(MalVm *vm, MalObject *prototype) {
    mal_intrinsic_define_accessor_n(
        vm, prototype, mal_intrinsic_string_key(vm, "stack"),
        "get stack", 0, mal_builtin_error_stack_getter,
        "set stack", 1, mal_builtin_error_stack_setter,
        MAL_PROPERTY_CONFIGURABLE);
}

void mal_host_install_node_error_hooks(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    (void) vm;
    (void) slots;
    (void) count;
    (void) launch;
}

bool mal_runtime_image_selects_node_error_hooks(const MalRuntimeImage *image) {
    for (i32 i = 0; image != nullptr && i < image->host_install_count; i++) {
        if (image->host_installs[i].installer == mal_host_install_node_error_hooks) return true;
    }
    return false;
}

#if MAL_PRIMORDIALS_LOCKED
static MalValue mal_builtin_error_node_hook_set(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count,
    MalIntrinsic slot, const byte *name
) {
    if (!mal_value_is_object(this_value)) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Node Error stack hook setter called on non-object");
        return mal_value_new_undefined();
    }

    MalValue value = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    if (this_value == vm->intrinsics[MAL_INTRINSIC_ERROR_CONSTRUCTOR]) {
        mal_gc_write_barrier(vm->intrinsics[slot]);
        vm->intrinsics[slot] = value;
        return mal_value_new_undefined();
    }

    // Preserve ordinary inherited-assignment behavior for a distinct receiver:
    // the host setter is special only on its home Error constructor.
    MalKey key = mal_intrinsic_string_key(vm, name);
    bool present;
    MalPropertyDesc desc;
    if (!mal_vm_get_own_property(vm, this_value, key, &present, &desc)) {
        return mal_value_new_undefined();
    }
    if (!present) {
        mal_vm_op_define_property(
            vm, this_value, key.value, value, true, true, true);
        return mal_value_new_undefined();
    }
    if (!mal_vm_set_property(vm, this_value, key, value, this_value) &&
        vm->completion.kind != MAL_COMPLETION_THROW) {
        mal_vm_throw_error(
            vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Cannot set Node Error stack hook");
    }
    return mal_value_new_undefined();
}

static MalValue mal_builtin_error_prepare_stack_trace_getter(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count,
    MalValue new_target, MalValue callee
) {
    (void) this_value;
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;
    return vm->intrinsics[MAL_INTRINSIC_ERROR_PREPARE_STACK_TRACE_VALUE];
}

static MalValue mal_builtin_error_prepare_stack_trace_setter(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count,
    MalValue new_target, MalValue callee
) {
    (void) new_target;
    (void) callee;
    return mal_builtin_error_node_hook_set(
        vm, this_value, args, arg_count,
        MAL_INTRINSIC_ERROR_PREPARE_STACK_TRACE_VALUE, "prepareStackTrace");
}

static MalValue mal_builtin_error_stack_trace_limit_getter(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count,
    MalValue new_target, MalValue callee
) {
    (void) this_value;
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;
    return vm->intrinsics[MAL_INTRINSIC_ERROR_STACK_TRACE_LIMIT_VALUE];
}

static MalValue mal_builtin_error_stack_trace_limit_setter(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count,
    MalValue new_target, MalValue callee
) {
    (void) new_target;
    (void) callee;
    return mal_builtin_error_node_hook_set(
        vm, this_value, args, arg_count,
        MAL_INTRINSIC_ERROR_STACK_TRACE_LIMIT_VALUE, "stackTraceLimit");
}
#endif

void mal_vm_throw_error_of(MalVm *vm, MalIntrinsic prototype_slot, const byte *message) {
    mal_vm_throw_error_value(vm, prototype_slot, mal_value_from_string(mal_intrinsic_ascii(vm, message)));
}

void mal_vm_throw_type_error(MalVm *vm, const byte *message) {
    mal_vm_throw_error_of(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message);
}

void mal_vm_throw_error_value(MalVm *vm, MalIntrinsic prototype_slot, MalValue message) {
    MalValue error = mal_builtin_new_error(vm, mal_value_to_object(vm->intrinsics[prototype_slot]), message);
    if (!mal_value_is_undefined(error)) {
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = error};
    }
}

MalValue mal_builtin_new_error(MalVm *vm, MalObject *prototype, MalValue message) {
    MalObject *error = mal_error_new(vm, prototype, message, !mal_value_is_undefined(message));
    return error == nullptr ? MAL_VALUE_UNDEFINED : mal_value_from_object(error);
}

void mal_vm_throw_allocation_error(MalVm *vm) {
    vm->completion = (MalCompletion) {
        .kind = MAL_COMPLETION_THROW,
        .value = vm->allocation_error,
    };
}

MalValue mal_vm_create_allocation_error(MalVm *vm) {
    MalObject *error = mal_object_new(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ERROR_PROTOTYPE]));
    mal_error_mark_error_data(error);
    mal_intrinsic_define_data(
        vm, error, "message", mal_value_from_string(mal_intrinsic_ascii(vm, "Out of memory")),
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    error->extensible = false;
    return mal_value_from_object(error);
}

static MalObject *mal_builtin_error_install_kind(
    MalVm *vm,
    const byte *name,
    MalIntrinsic constructor_slot,
    MalIntrinsic prototype_slot,
    MalObject *parent_prototype,
    MalObject *constructor_prototype,
    i32 constructor_length,
    MalNativeFunctionCallback constructor_callback
) {
    MalObject *prototype = mal_object_new(&vm->heap, parent_prototype);
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap,
        constructor_prototype,
        mal_intrinsic_ascii(vm, name),
        constructor_length,
        constructor_callback
    );
    mal_native_function_object_set_handles_new_target_prototype(constructor);

    vm->intrinsics[constructor_slot] = mal_value_from_native_function_object(constructor);
    vm->intrinsics[prototype_slot] = mal_value_from_object(prototype);

    // Error.prototype: { [[Writable]]: false, [[Enumerable]]: false, [[Configurable]]: false }.
    mal_intrinsic_define_data(vm, (MalObject *) constructor, "prototype", vm->intrinsics[prototype_slot], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, "constructor", vm->intrinsics[constructor_slot], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_data(vm, prototype, "name", mal_value_from_string(mal_intrinsic_ascii(vm, name)), MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_data(vm, prototype, "message", mal_value_from_string(mal_intrinsic_ascii(vm, "")), MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);

    return prototype;
}

/*
 * Define Node's Error.prepareStackTrace and Error.stackTraceLimit when the image
 * lists mal_host_install_node_error_hooks. Error is frozen before any installer
 * runs, so the hooks are locked accessors whose setters stay callable. A mutable
 * flavour keeps Error.stackTraceLimit an ordinary data property instead.
 */
static bool mal_builtin_error_define_node_hooks(MalVm *vm, MalObject *error_constructor) {
#if MAL_PRIMORDIALS_LOCKED
    if (!mal_runtime_image_selects_node_error_hooks(vm->runtime_image)) return false;
    vm->intrinsics[MAL_INTRINSIC_ERROR_PREPARE_STACK_TRACE_VALUE] =
        mal_value_new_undefined();
    vm->intrinsics[MAL_INTRINSIC_ERROR_STACK_TRACE_LIMIT_VALUE] =
        mal_value_from_i32(10);
    mal_intrinsic_define_accessor_n(
        vm, error_constructor,
        mal_intrinsic_string_key(vm, "prepareStackTrace"),
        "get prepareStackTrace", 0,
        mal_builtin_error_prepare_stack_trace_getter,
        "set prepareStackTrace", 1,
        mal_builtin_error_prepare_stack_trace_setter,
        MAL_PROPERTY_CONFIGURABLE | MAL_PROPERTY_LOCKED_SETTER);
    mal_intrinsic_define_accessor_n(
        vm, error_constructor,
        mal_intrinsic_string_key(vm, "stackTraceLimit"),
        "get stackTraceLimit", 0,
        mal_builtin_error_stack_trace_limit_getter,
        "set stackTraceLimit", 1,
        mal_builtin_error_stack_trace_limit_setter,
        MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE |
            MAL_PROPERTY_LOCKED_SETTER);
    return true;
#else
    (void) vm;
    (void) error_constructor;
    return false;
#endif
}

MAL_RARELY_RUN void mal_builtin_error_install(MalVm *vm) {
    if (mal_value_is_undefined(vm->error_stack_marker)) {
        vm->error_stack_marker = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
        MalShape *root = mal_shape_root(&vm->heap);
        MalKey message = mal_intrinsic_string_key(vm, "message");
        u8 attrs = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE;
        vm->error_shapes.message = mal_shape_add_property(root, message, attrs);
        vm->error_shapes.stack = mal_shape_add_property(root, mal_error_stack_key(vm), MAL_PROPERTY_CONFIGURABLE);
        vm->error_shapes.stack_message = mal_shape_add_property(vm->error_shapes.stack, message, attrs);
    }
    if (mal_value_is_undefined(vm->error_callsite_marker)) {
        vm->error_callsite_marker = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
    }
    mal_error_install_callsite_prototype(vm);

    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);

    MalObject *error_prototype = mal_builtin_error_install_kind(
        vm,
        "Error",
        MAL_INTRINSIC_ERROR_CONSTRUCTOR,
        MAL_INTRINSIC_ERROR_PROTOTYPE,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]),
        function_prototype,
        1,
        mal_builtin_error_constructor
    );
    mal_intrinsic_define_method_n(vm, error_prototype, "toString", 0, mal_builtin_error_prototype_to_string);
    mal_builtin_error_define_stack_accessor(vm, error_prototype);

    // Error.isError: { [[Writable]]: true, [[Enumerable]]: false, [[Configurable]]: true }.
    mal_intrinsic_define_method_n(vm, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ERROR_CONSTRUCTOR]), "isError", 1, mal_builtin_error_is_error);
    mal_intrinsic_define_method_n(
        vm,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ERROR_CONSTRUCTOR]),
        "captureStackTrace",
        2,
        mal_builtin_error_capture_stack_trace
    );
    MalObject *error_constructor =
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ERROR_CONSTRUCTOR]);
    vm->error_shapes.locked_limit = mal_builtin_error_define_node_hooks(vm, error_constructor);
    if (!vm->error_shapes.locked_limit) {
        mal_intrinsic_define_data(
            vm, error_constructor, "stackTraceLimit", mal_value_from_i32(10),
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE |
                MAL_PROPERTY_CONFIGURABLE);
        const MalShape *shape = mal_object_shape(error_constructor);
        i32 field = mal_shape_find(shape, mal_intrinsic_string_key(vm, "stackTraceLimit"), MAL_SHAPE_FIND_GET_OWN);
        if (field >= 0) {
            vm->error_shapes.limit = shape;
            vm->error_shapes.limit_slot = (u8) shape->props[field].slot;
        }
    }

    // NativeError / AggregateError constructors have [[Prototype]] === %Error%
    // (the Error constructor), not %Function.prototype%.
    mal_builtin_error_install_kind(vm, "TypeError", MAL_INTRINSIC_TYPE_ERROR_CONSTRUCTOR, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, error_prototype, error_constructor, 1, mal_builtin_type_error_constructor);
    mal_builtin_error_install_kind(vm, "RangeError", MAL_INTRINSIC_RANGE_ERROR_CONSTRUCTOR, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, error_prototype, error_constructor, 1, mal_builtin_range_error_constructor);
    mal_builtin_error_install_kind(vm, "ReferenceError", MAL_INTRINSIC_REFERENCE_ERROR_CONSTRUCTOR, MAL_INTRINSIC_REFERENCE_ERROR_PROTOTYPE, error_prototype, error_constructor, 1, mal_builtin_reference_error_constructor);
    mal_builtin_error_install_kind(vm, "SyntaxError", MAL_INTRINSIC_SYNTAX_ERROR_CONSTRUCTOR, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, error_prototype, error_constructor, 1, mal_builtin_syntax_error_constructor);
    mal_builtin_error_install_kind(vm, "URIError", MAL_INTRINSIC_URI_ERROR_CONSTRUCTOR, MAL_INTRINSIC_URI_ERROR_PROTOTYPE, error_prototype, error_constructor, 1, mal_builtin_uri_error_constructor);
    mal_builtin_error_install_kind(vm, "EvalError", MAL_INTRINSIC_EVAL_ERROR_CONSTRUCTOR, MAL_INTRINSIC_EVAL_ERROR_PROTOTYPE, error_prototype, error_constructor, 1, mal_builtin_eval_error_constructor);
    mal_builtin_error_install_kind(vm, "AggregateError", MAL_INTRINSIC_AGGREGATE_ERROR_CONSTRUCTOR, MAL_INTRINSIC_AGGREGATE_ERROR_PROTOTYPE, error_prototype, error_constructor, 2, mal_builtin_aggregate_error_constructor);
    mal_builtin_error_install_kind(vm, "SuppressedError", MAL_INTRINSIC_SUPPRESSED_ERROR_CONSTRUCTOR, MAL_INTRINSIC_SUPPRESSED_ERROR_PROTOTYPE, error_prototype, error_constructor, 3, mal_builtin_suppressed_error_constructor);
}
