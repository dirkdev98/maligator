#include "vm.h"

#include <stdlib.h>

#include "ascii.h"
#include "builtin_promise.h"
#include "builtin_object.h"
#include "builtin_eval.h"
#include "regexp_engine.h"
#include "function_object.h"
#include "heap_string.h"
#include "intrinsics.h"
#include "module_namespace_object.h"
#include "microtask.h"
#include "promise_object.h"
#include "value.h"
#include "vm_ops.h"

#if MAL_REALMS
i32 mal_eval_compiler_stress_interval(void) {
    const char *configured = getenv("MAL_EVAL_GC_STRESS_INTERVAL");
    if (configured == nullptr || configured[0] == '\0') {
        return 0;
    }
    long interval = strtol(configured, nullptr, 10);
    return interval > 1 && interval <= INT32_MAX ? (i32) interval : 0;
}

#endif

bool mal_eval_try_regexp_literal(MalVm *vm, MalValue source, MalValue *result) {
#if !MAL_REALMS
    return false;
#else
    if (vm->runtime_source == nullptr || (vm->engine_policy & MAL_ENGINE_POLICY_NO_REGEXP) != 0 ||
        !mal_value_is_object(vm->intrinsics[MAL_INTRINSIC_REGEXP_PROTOTYPE]) ||
        !mal_value_is_string(source)) {
        return false;
    }
    MalString *text = mal_value_to_string(source);
    usize length = mal_string_length(text);
    if (length < 3 || mal_string_code_unit_at(text, 0) != '/' ||
        mal_string_code_unit_at(text, length - 1) != '/') {
        return false;
    }
    c16 first = mal_string_code_unit_at(text, 1);
    if (first == '/' || first == '*') return false;

    // The Script lexer determines the delimiters. RegExpCreate then validates
    // the pattern's own grammar and allocates an object in the current realm.
    bool escaped = false;
    bool in_class = false;
    for (usize index = 1; index < length - 1; index++) {
        c16 unit = mal_string_code_unit_at(text, index);
        if (unit == '\n' || unit == '\r' || unit == 0x2028 || unit == 0x2029) return false;
        if (escaped) {
            escaped = false;
            continue;
        }
        switch (unit) {
        case '\\': escaped = true; break;
        case '[': in_class = true; break;
        case ']': in_class = false; break;
        case '/': if (!in_class) return false; break;
        }
    }
    if (escaped || in_class) return false;

    MalValue roots[] = {source, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root_span;
    mal_gc_root(&root_span, roots, countof(roots));
    roots[1] = mal_value_from_string(mal_string_new_slice(&vm->heap, text, 1, length - 2));
    roots[2] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) ""));
    *result = mal_regexp_require_engine()->create(
        vm, mal_value_to_string(roots[1]), mal_value_to_string(roots[2]));
    mal_gc_unroot(&root_span);
    return true;
#endif
}

MalValue mal_vm_throw_eval_unavailable(MalVm *vm) {
    const char *message = (vm->engine_policy & MAL_ENGINE_POLICY_NO_EVAL) != 0
        ? "eval is disabled in this build (engine.eval is false)"
        : "eval: this executable does not link the eval compiler";
    mal_vm_throw_error(vm, MAL_INTRINSIC_EVAL_ERROR_PROTOTYPE, message);
    return mal_value_new_undefined();
}

static MalValue eval_source(MalVm *vm, MalValue source) {
#if MAL_REALMS
    if (vm->runtime_source != nullptr) return vm->runtime_source->eval(vm, source);
#endif
    return mal_vm_throw_eval_unavailable(vm);
}

#if MAL_REALMS
MalCompletion mal_realm_eval_script(MalVm *vm, MalRealm *realm, MalValue source) {
    if (vm->runtime_source != nullptr)
        return vm->runtime_source->script(vm, realm, source, MAL_SCRIPT_LOADER_CALLER);
    MalRealm *caller = vm->current_realm;
    mal_vm_realm_switch_to(vm, realm);
    mal_vm_throw_eval_unavailable(vm);
    MalCompletion failure = vm->completion;
    mal_vm_realm_switch_to(vm, caller);
    vm->completion = failure;
    return failure;
}

MalCompletion mal_shadow_realm_eval_script(MalVm *vm, MalRealm *caller_realm,
                                          MalRealm *target_realm, MalValue source,
                                          MalShadowRealmEvalFailure *failure_out) {
    if (vm->runtime_source != nullptr)
        return vm->runtime_source->shadow(vm, caller_realm, target_realm, source, failure_out);
    mal_vm_realm_switch_to(vm, caller_realm);
    mal_vm_throw_eval_unavailable(vm);
    *failure_out = MAL_SHADOW_REALM_EVAL_FAILURE_CALLER_POLICY;
    return vm->completion;
}
#endif

MalValue mal_vm_construct_function(MalVm *vm, const MalValue *args, i32 arg_count,
                                   MalDynamicFunctionKind kind, MalValue new_target,
                                   MalValue constructor) {
#if MAL_REALMS
    if (vm->runtime_source != nullptr)
        return vm->runtime_source->function(
            vm, args, arg_count, kind, new_target, constructor, MAL_SCRIPT_LOADER_CALLER);
#endif
    // CreateDynamicFunction coerces its inputs before rejecting compilation.
    for (i32 index = 0; index < arg_count; index++) {
        MalString *part;
        if (!mal_vm_to_string(vm, args[index], &part)) return mal_value_new_undefined();
    }
    return mal_vm_throw_eval_unavailable(vm);
}

static MalValue mal_builtin_eval(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count,
                                 MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    MalValue arg = arg_count >= 1 ? args[0] : mal_value_new_undefined();
    // Indirect eval: a non-string argument is returned unchanged (no coercion).
    if (!mal_value_is_string(arg)) {
        return arg;
    }
    MalRootSpan root_span;
    mal_gc_root(&root_span, &arg, 1);
    mal_gc_native_rooted_begin(vm);
    MalValue result = eval_source(vm, arg);
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&root_span);
    return result;
}

static MalValue mal_builtin_direct_eval(MalVm *vm, MalValue this_value, const MalValue *args,
    i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value; (void) new_target; (void) callee;
    MalValue source = arg_count > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_string(source)) return source;
    MalRootSpan span;
    mal_gc_root(&span, &source, 1);
    mal_gc_native_rooted_begin(vm);
    MalValue result;
    if (!mal_eval_try_regexp_literal(vm, source, &result))
        result = mal_vm_throw_eval_unavailable(vm);
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&span);
    return result;
}

static MalValue mal_dynamic_import_promise(MalVm *vm) {
    MalPromiseObject *promise = mal_promise_object_new(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE]));
    return mal_value_from_promise_object(promise);
}

static MalValue mal_dynamic_import_fulfill_module(MalVm *vm, MalValue this_value, const MalValue *args,
    i32 arg_count, MalValue new_target, MalValue callee) {
    (void) vm; (void) this_value; (void) args; (void) arg_count; (void) new_target;
    return mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
}

static MalValue mal_dynamic_import_evaluate(MalVm *vm, MalValue receiver,
    const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    MalValue roots[7] = {mal_native_function_object_get_slot(function, 0),
        mal_native_function_object_get_slot(function, 2), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
        mal_native_function_object_get_slot(function, 1)};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    i32 cells[4];
    for (i32 i = 0; i < 4; i++) cells[i] = mal_value_to_i32(mal_native_function_object_get_slot(function, i + 3));
    mal_gc_native_rooted_begin(vm);
    if (cells[0] < 0) {
        mal_promise_settle_direct(vm, roots[0], vm->intrinsics[MAL_INTRINSIC_PROMISE_CONSTRUCTOR],
            false, roots[1]);
    } else {
        roots[2] = mal_module_evaluate(vm, roots[6], cells[0], cells[1], cells[2], cells[3], -1);
        if (vm->completion.kind == MAL_COMPLETION_NORMAL) {
            mal_promise_create_resolving(vm, roots[0], &roots[3], &roots[4]);
            roots[5] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
                &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                mal_intrinsic_ascii(vm, ""), mal_dynamic_import_fulfill_module, &roots[1], 1));
            mal_promise_perform_then(vm, roots[2], roots[5], mal_value_new_undefined(), roots[3], roots[4]);
        }
    }
    if (vm->completion.kind != MAL_COMPLETION_NORMAL) {
        roots[1] = vm->completion.value;
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        mal_promise_reject(vm, mal_value_to_promise_object(roots[0]), roots[1]);
    }
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&span);
    return mal_value_new_undefined();
}

/* EvaluateImportCall steps 7-9: options may carry only string-valued, supported
 * attributes; every failure rejects the import's promise. */
static bool mal_dynamic_import_options(MalVm *vm, MalValue options, MalValue *type) {
    if (mal_value_is_undefined(options)) return true;
    if (!mal_value_is_object(options)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The options of import() must be an object");
        return false;
    }
    MalValue roots[5] = {options, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, 5);
    bool valid = false;
    if (!mal_vm_get_property(vm, roots[0], mal_intrinsic_string_key(vm, (const byte *) "with"),
            &roots[1]))
        goto done;
    if (mal_value_is_undefined(roots[1])) {
        valid = true;
        goto done;
    }
    if (!mal_value_is_object(roots[1])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The 'with' option of import() must be an object");
        goto done;
    }
    roots[2] = mal_builtin_object_enumerable_entries(vm, roots[1]);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    u32 count = mal_array_object_length(mal_value_to_array_object(roots[2]));
    bool supported = true;
    for (u32 index = 0; index < count; index++) {
        if (!mal_vm_get_property(vm, roots[2], mal_key_index(index), &roots[3]) ||
            !mal_vm_get_property(vm, roots[3], mal_key_index(0), &roots[4]) ||
            !mal_vm_get_property(vm, roots[3], mal_key_index(1), &roots[3]))
            goto done;
        if (!mal_value_is_string(roots[3])) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                "Import attribute values must be strings");
            goto done;
        }
        if (mal_string_equals_ascii(mal_value_to_string(roots[4]), "type")) {
            *type = roots[3];
        } else {
            supported = false;
        }
    }
    if (!supported) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE,
            "Unsupported import attribute");
        goto done;
    }
    valid = true;
done:
    mal_gc_unroot(&span);
    return valid;
}

static MalValue mal_builtin_dynamic_import(MalVm *vm, MalValue this_value, const MalValue *args,
    i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value; (void) new_target; (void) callee;
    MalValue roots[3] = {mal_dynamic_import_promise(vm), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalString *specifier_string = nullptr;
    if (!mal_vm_to_string(vm, arg_count > 0 ? args[0] : mal_value_new_undefined(), &specifier_string))
        goto reject_completion;
    roots[1] = mal_value_from_string(specifier_string);
    if (!mal_dynamic_import_options(
            vm, arg_count > 1 ? args[1] : mal_value_new_undefined(), &roots[2]))
        goto reject_completion;
    /* After the specifier and options, each target has init, namespace, status, error,
     * record and evaluation-context cells. */
    i32 target = 2;
    for (i32 index = 8; index + 6 < arg_count; index += 7) {
        if (mal_value_is_string(args[index]) &&
            mal_string_equals(specifier_string, mal_value_to_string(args[index]))) {
            target = index + 1;
            break;
        }
    }
    if (target + 5 >= arg_count) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Invalid dynamic import target");
        goto reject_completion;
    }
    MalValue init_fn = args[target];
    roots[1] = args[target + 1];
    if (!mal_value_is_callable(init_fn) && mal_value_is_undefined(roots[1])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Cannot resolve dynamic import in the compiled module graph");
        goto reject_completion;
    }
    i32 cells[4];
    for (i32 index = 0; index < 4; index++)
        cells[index] = mal_value_is_int32(args[target + 2 + index])
            ? mal_value_to_i32(args[target + 2 + index]) : -1;
    MalValue captured[7] = {roots[0], init_fn, roots[1], mal_value_from_i32(cells[0]),
        mal_value_from_i32(cells[1]), mal_value_from_i32(cells[2]), mal_value_from_i32(cells[3])};
    roots[2] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, ""), mal_dynamic_import_evaluate, captured, 7));
    /* Evaluation starts after the current module's DFS and synchronous body have completed. */
    mal_vm_enqueue_reaction_job(vm, roots[2], false, mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined());
    goto done;
reject_completion:
    roots[1] = vm->completion.value;
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    mal_promise_reject(vm, mal_value_to_promise_object(roots[0]), roots[1]);
done:
    mal_gc_unroot(&span);
    return roots[0];
}

static MalValue mal_builtin_configure_deferred_namespace(
    MalVm *vm,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count,
    MalValue new_target,
    MalValue callee
) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    if (arg_count < 6 ||
        !mal_value_is_module_namespace_object(args[0]) ||
        (!mal_value_is_callable(args[1]) && !mal_value_is_undefined(args[1])) ||
        !mal_value_is_int32(args[2]) ||
        !mal_value_is_int32(args[3]) || !mal_value_is_int32(args[4]) ||
        !mal_value_is_int32(args[5])) {
        mal_vm_throw_error(
            vm,
            MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Invalid deferred module namespace configuration"
        );
        return mal_value_new_undefined();
    }
    mal_module_namespace_configure_deferred(
        mal_value_to_module_namespace_object(args[0]),
        args[1],
        mal_value_to_i32(args[2]),
        mal_value_to_i32(args[3]), mal_value_to_i32(args[4]), mal_value_to_i32(args[5])
    );
    return args[0];
}

static MalValue mal_builtin_evaluate_module_sync(
    MalVm *vm,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count,
    MalValue new_target,
    MalValue callee
) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    if (arg_count == 6) {
        for (i32 index = 1; index < 6; index++) {
            if (!mal_value_is_int32(args[index])) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                    "Invalid asynchronous module evaluation request");
                return mal_value_new_undefined();
            }
        }
        MalValue init = args[0];
        MalRootSpan span;
        mal_gc_root(&span, &init, 1);
        // Module initialization can run an arbitrarily long allocating body before returning.
        mal_gc_native_rooted_begin(vm);
        MalValue result = mal_module_evaluate(vm, init, mal_value_to_i32(args[1]),
            mal_value_to_i32(args[2]), mal_value_to_i32(args[3]),
            mal_value_to_i32(args[4]), mal_value_to_i32(args[5]));
        mal_gc_native_rooted_end(vm);
        mal_gc_unroot(&span);
        return result;
    }
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "Invalid module evaluation request");
    return mal_value_new_undefined();
}

void mal_intrinsics_init_eval(MalVm *vm, MalObject *global_this) {
    vm->intrinsics[MAL_INTRINSIC_EVAL] =
        mal_intrinsic_define_method_n(vm, global_this, "eval", 1, mal_builtin_eval);

    vm->intrinsics[MAL_INTRINSIC_DIRECT_EVAL] = mal_value_from_native_function_object(
        mal_native_function_object_new_arity(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, "eval"), 1, mal_builtin_direct_eval));

    vm->intrinsics[MAL_INTRINSIC_DYNAMIC_IMPORT] = mal_value_from_native_function_object(
        mal_native_function_object_new_arity(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, "import"), 1, mal_builtin_dynamic_import));
    vm->intrinsics[MAL_INTRINSIC_CONFIGURE_DEFERRED_NAMESPACE] =
        mal_value_from_native_function_object(
            mal_native_function_object_new_arity(
                &vm->heap,
                mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                mal_intrinsic_ascii(vm, ""),
                4,
                mal_builtin_configure_deferred_namespace));
    vm->intrinsics[MAL_INTRINSIC_EVALUATE_MODULE_SYNC] =
        mal_value_from_native_function_object(
            mal_native_function_object_new_arity(
                &vm->heap,
                mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                mal_intrinsic_ascii(vm, ""),
                4,
                mal_builtin_evaluate_module_sync));
}

#include "generated/known_native_builtin_eval_c.inc"
