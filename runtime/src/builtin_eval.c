#include "vm.h"

#include <stdlib.h>

#include "ascii.h"
#include "builtin_eval.h"
#include "regexp_engine.h"
#include "function_object.h"
#include "heap_string.h"
#include "intrinsics.h"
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

void mal_intrinsics_init_eval(MalVm *vm, MalObject *global_this) {
    vm->intrinsics[MAL_INTRINSIC_EVAL] =
        mal_intrinsic_define_method_n(vm, global_this, "eval", 1, mal_builtin_eval);
}

#include "generated/known_native_builtin_eval_c.inc"
