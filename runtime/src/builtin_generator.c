#include "./builtin_generator.h"

#include "builtin_eval.h"
#include "builtin_iterator.h"
#include "generator_object.h"
#include "intrinsics.h"
#include "object.h"
#include "value.h"
#include "vm.h"

static MalGeneratorObject *mal_generator_this(MalVm *vm, MalValue this_value, const byte *message) {
    if (!mal_value_is_generator_object(this_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message);
        return nullptr;
    }

    return (MalGeneratorObject *) mal_value_to_object(this_value);
}

/* Yield* can leave the actual result of a delegate, whose properties are the caller's to read. */
static inline void mal_generator_take_resume_result(
    MalVm *vm, MalGeneratorObject *generator, MalValue *value_out, bool *done_out, bool *result_out
) {
    *result_out = false;
    if (generator->activation.state == MAL_GENERATOR_SUSPENDED_YIELD) {
        *value_out = generator->activation.yielded_value;
        *done_out = false;
        *result_out = generator->activation.yielded_result;
        generator->activation.yielded_result = false;
        mal_gc_write_barrier(*value_out);
        generator->activation.yielded_value = mal_value_new_undefined();
        return;
    }

    *value_out = vm->completion.value;
    *done_out = true;
}

int mal_generator_finish_iterator_resume(
    MalVm *vm, MalGeneratorObject *generator, MalValue *value_out, bool *done_out
) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        // A rejected entry stack check can exit before the body releases its snapshot.
        if (generator->activation.state == MAL_GENERATOR_EXECUTING) {
            generator->activation.state = MAL_GENERATOR_COMPLETED;
            mal_generator_release_frame(vm, generator);
            mal_generator_note_released_storage(generator);
        }
        return -1;
    }
    bool result;
    mal_generator_take_resume_result(vm, generator, value_out, done_out, &result);
    return result ? 2 : 1;
}

static bool mal_generator_resume_pair(
    MalVm *vm, MalGeneratorObject *generator, MalValue value, i32 mode,
    MalValue *value_out, bool *done_out, bool *result_out
) {
#if !MAL_REALMS
    // The frame of a suspended generator is no root yet, and only marking has to see it
    // become one. No synchronous generator is what the awaiters of a stack trace hang from.
    const MalFunction *function = mal_vm_function(vm, generator->activation.frame.function_index);
    if (function->compiled != nullptr && !vm->isolate->gc_marking_active) {
        MalCoroutineActivation *activation = &generator->activation;
        activation->frame.function = function;
        MalValue yielded = mal_vm_call_compiled_coroutine(
            vm, &generator->object.header, activation, function, value, mode);
        if (function->takes_register_arguments &&
            mal_generator_take_direct_yield(vm, activation, yielded)) {
            *value_out = yielded;
            *done_out = false;
            *result_out = false;
            return true;
        }
        int result = mal_generator_finish_iterator_resume(vm, generator, value_out, done_out);
        *result_out = result == 2;
        return result > 0;
    }
#endif
    mal_vm_resume_coroutine(vm, &generator->object.header, value, mode);

    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    mal_generator_take_resume_result(vm, generator, value_out, done_out, result_out);
    return true;
}

static bool mal_generator_drive_pair(
    MalVm *vm, MalGeneratorObject *generator, MalValue sent, i32 mode,
    MalValue *value_out, bool *done_out, bool *result_out
) {
    *result_out = false;
    if (generator->activation.state == MAL_GENERATOR_EXECUTING) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Generator is already running");
        return false;
    }
    // Abrupt resumes at suspended-start run no body or cleanup.
    if (mode != MAL_GENERATOR_RESUME_NEXT &&
        generator->activation.state == MAL_GENERATOR_SUSPENDED_START) {
        mal_generator_release_frame(vm, generator);
        generator->activation.state = MAL_GENERATOR_COMPLETED;
    }
    if (generator->activation.state == MAL_GENERATOR_COMPLETED) {
        if (mode == MAL_GENERATOR_RESUME_THROW) {
            vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = sent};
            return false;
        }
        *value_out = mode == MAL_GENERATOR_RESUME_RETURN ? sent : mal_value_new_undefined();
        *done_out = true;
        return true;
    }

    return mal_generator_resume_pair(vm, generator, sent, mode, value_out, done_out, result_out);
}

static MalValue mal_generator_drive_native(
    MalVm *vm, MalGeneratorObject *generator, MalValue sent, i32 mode
) {
    MalValue value;
    bool done, result;
    // Native dispatch roots the receiver and arguments until the call returns.
    mal_gc_native_rooted_begin(vm);
    bool ok = mal_generator_drive_pair(vm, generator, sent, mode, &value, &done, &result);
    mal_gc_native_rooted_end(vm);
    if (!ok) return mal_value_new_undefined();
    return result ? value : mal_vm_create_iter_result(vm, value, done);
}

static MalValue mal_builtin_generator_next(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;

    MalGeneratorObject *generator = mal_generator_this(vm, this_value, "Generator.prototype.next called on incompatible receiver");
    if (generator == nullptr) {
        return mal_value_new_undefined();
    }

    MalValue sent = arg_count > 0 ? args[0] : mal_value_new_undefined();

    return mal_generator_drive_native(vm, generator, sent, MAL_GENERATOR_RESUME_NEXT);
}

static MalValue mal_builtin_generator_throw(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;

    MalGeneratorObject *generator = mal_generator_this(vm, this_value, "Generator.prototype.throw called on incompatible receiver");
    if (generator == nullptr) {
        return mal_value_new_undefined();
    }

    MalValue exception = arg_count > 0 ? args[0] : mal_value_new_undefined();

    return mal_generator_drive_native(vm, generator, exception, MAL_GENERATOR_RESUME_THROW);
}

static MalValue mal_builtin_generator_return(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) new_target;

    MalGeneratorObject *generator = mal_generator_this(vm, this_value, "Generator.prototype.return called on incompatible receiver");
    if (generator == nullptr) {
        return mal_value_new_undefined();
    }

    MalValue value = arg_count > 0 ? args[0] : mal_value_new_undefined();

    return mal_generator_drive_native(vm, generator, value, MAL_GENERATOR_RESUME_RETURN);
}

int mal_generator_try_iterator_resume(
    MalVm *vm, MalValue iterator, MalValue method, MalValue sent, i32 mode,
    MalValue *value_out, bool *done_out
) {
    if (vm->completion.kind == MAL_COMPLETION_THROW ||
        !mal_value_is_heap_type(iterator, MAL_HEAP_GENERATOR_OBJECT) ||
        !mal_value_is_native_function_object(method)) {
        return vm->completion.kind == MAL_COMPLETION_THROW ? -1 : 0;
    }

    MalGeneratorObject *generator = (MalGeneratorObject *) mal_value_to_object(iterator);
    MalNativeFunctionObject *native = mal_value_to_native_function_object(method);
    MalNativeFunctionCallback expected = mode == MAL_GENERATOR_RESUME_NEXT
        ? mal_builtin_generator_next : mode == MAL_GENERATOR_RESUME_RETURN
        ? mal_builtin_generator_return : mal_builtin_generator_throw;
    if (generator->activation.is_async_generator ||
        mal_native_function_object_callback(native) != expected) {
        return 0;
    }
#if MAL_REALMS
    if (mal_vm_callee_realm(vm, method) != vm->current_realm) {
        return 0;
    }
#endif

    return mal_generator_resume_intrinsic(vm, iterator, sent, mode, value_out, done_out);
}

int mal_generator_resume_intrinsic(
    MalVm *vm, MalValue iterator, MalValue sent, i32 mode, MalValue *value_out, bool *done_out
) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) return -1;
    MalGeneratorObject *generator = (MalGeneratorObject *) mal_value_to_object(iterator);
    // The intrinsic method is no longer read, and the sent value can reach the body.
    MalValue roots[] = {iterator, sent};
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, 2);
    bool result = false;
    bool ok = mal_generator_drive_pair(
        vm, generator, sent, mode, value_out, done_out, &result);
    mal_gc_unroot(&root_span);
    if (!ok) return -1;
    return result ? 2 : 1;
}

/**
 * The GeneratorFunction constructor: assembles `(function* anonymous(...){...})`
 * from its arguments and compiles it through the dynamic-function path, which
 * produces a generator function with the proper %GeneratorFunction.prototype%
 * wiring. `GeneratorFunction(...)` and `new GeneratorFunction(...)` behave alike.
 */
static MalValue mal_builtin_generator_function_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    MalRootSpan args_span;
    mal_gc_root(&args_span, (MalValue *) args, arg_count);
    mal_gc_native_rooted_begin(vm);
    MalValue result = mal_vm_construct_function(
        vm, args, arg_count, MAL_DYNAMIC_FUNCTION_GENERATOR, new_target, callee);
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&args_span);
    return result;
}

static void mal_generator_define_string_tag(MalVm *vm, MalObject *object, const byte *tag) {
    MalPropertyDesc desc = mal_intrinsic_data_desc(
        mal_value_from_string(mal_intrinsic_ascii(vm, tag)),
        MAL_PROPERTY_CONFIGURABLE
    );
    mal_object_define_own(object, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG), &desc);
}

MAL_RARELY_RUN void mal_builtin_generator_install(MalVm *vm) {
    // %GeneratorPrototype%: the instance prototype, inheriting %IteratorPrototype%.
    MalObject *prototype = mal_object_new(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ITERATOR_PROTOTYPE])
    );
    vm->intrinsics[MAL_INTRINSIC_GENERATOR_PROTOTYPE] = mal_value_from_object(prototype);

    vm->intrinsics[MAL_INTRINSIC_GENERATOR_PROTOTYPE_NEXT] =
        mal_intrinsic_define_method_n(vm, prototype, "next", 1, mal_builtin_generator_next);
    mal_intrinsic_define_method_n(vm, prototype, "throw", 1, mal_builtin_generator_throw);
    mal_intrinsic_define_method_n(vm, prototype, "return", 1, mal_builtin_generator_return);
    mal_generator_define_string_tag(vm, prototype, "Generator");

    // %Generator% (%GeneratorFunction.prototype%): the [[Prototype]] of generator
    // function objects, inheriting %Function.prototype%.
    MalObject *generator = mal_object_new(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE])
    );
    vm->intrinsics[MAL_INTRINSIC_GENERATOR_FUNCTION_PROTOTYPE] = mal_value_from_object(generator);
    mal_generator_define_string_tag(vm, generator, "GeneratorFunction");
    mal_intrinsic_define_data(vm, generator, "prototype", mal_value_from_object(prototype), MAL_PROPERTY_CONFIGURABLE);
    // %GeneratorPrototype%.constructor === %Generator%.
    mal_intrinsic_define_data(vm, prototype, "constructor", mal_value_from_object(generator), MAL_PROPERTY_CONFIGURABLE);

    // GeneratorFunction constructor: inherits %Function%, length 1. Its
    // `prototype` (%GeneratorFunction.prototype%) is non-configurable per spec.
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_CONSTRUCTOR]),
        mal_intrinsic_ascii(vm, "GeneratorFunction"),
        1,
        mal_builtin_generator_function_constructor
    );
    vm->intrinsics[MAL_INTRINSIC_GENERATOR_FUNCTION_CONSTRUCTOR] = mal_value_from_object((MalObject *) constructor);
    mal_intrinsic_define_data(vm, (MalObject *) constructor, "prototype", mal_value_from_object(generator), MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, generator, "constructor", mal_value_from_object((MalObject *) constructor), MAL_PROPERTY_CONFIGURABLE);
}
