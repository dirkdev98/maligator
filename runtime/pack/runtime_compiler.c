#include "pack_installers.h"
#include "pack_state.h"
#include "portable_executor.h"
#include "portable_ops.h"
#include "runtime_compiler.h"
#include "runtime_compiler_component.h"

#include "array_object.h"
#include "ascii.h"
#include "builtin_eval.h"
#include "checked_size.h"
#include "gc.h"
#include "intrinsics.h"
#include "object_ops.h"
#include "typed_array_object.h"
#include "vm_ops.h"

#include <stdlib.h>
#include <string.h>

/*
 * The runtime compiler component of an eval-enabled executable: the compiler's own
 * frontend as native code, which each isolate adds on its first eval and runs in a
 * private realm of its own. Compiling there keeps the application's replaced globals and
 * primordials out of the compiler; the code it emits is registered in the caller's realm,
 * so it resolves the application's globals when it runs. Nothing else of the executable
 * references this unit, so a link without the `eval` installer row carries none of it.
 */

/*
 * The component's names; the driver's component.ts gives its objects these instead of a
 * program's. The launcher's row reaches every other family.
 */
#if defined(__APPLE__)
extern byte component_rows_start[] __asm("section$start$__DATA$__mal_evl_defs");
extern byte component_rows_end[] __asm("section$end$__DATA$__mal_evl_defs");
extern const MalPocDefinition component_launcher __asm("_mal_evl_main$def");
#else
extern byte component_rows_start[] __asm("__start_mal_evl_defs");
extern byte component_rows_end[] __asm("__stop_mal_evl_defs");
extern const MalPocDefinition component_launcher __asm("mal_evl_main$def");
#endif

const MalPocComponent mal_poc_component = {
    .definitions_start = component_rows_start,
    .definitions_end = component_rows_end,
    .function_capacity = MAL_RUNTIME_COMPILER_FUNCTIONS,
    .state_capacity = MAL_RUNTIME_COMPILER_STATE_BYTES,
};

/* The rows the component was compiled against, in table order, up to a null. */
static const char *const component_installers[] = MAL_RUNTIME_COMPILER_INSTALLERS;

/* The global binding through which the component's entry hands back its compile function. */
static const char compiler_binding[] = "__malRuntimeCompiler";

/*
 * Installs only the rows the component was compiled against, from the application's
 * table, which holds each of them. Rows share host installers, and like the table's
 * own resolution this runs each one once, in table order. A web group's classes
 * belong to a realm, but the VM records which groups it published for the
 * application's realm, so this realm publishes its own without disturbing that.
 */
static void install_compiler_realm(MalVm *vm, void *data) {
    (void) data;
    usize capacity = 0;
    for (i32 row = 0; row < mal_poc_installer_count; row++)
        capacity += (usize) mal_poc_installer_rows[row]->installer_count;
    MalHostInstaller *done = calloc(capacity + 1, sizeof *done);
    if (done == nullptr) abort();
    usize count = 0;
    u16 published = vm->web_groups_published;
    vm->web_groups_published = 0;
    for (const char *const *name = component_installers; *name != nullptr; name++) {
        for (i32 row = 0; row < mal_poc_installer_count; row++) {
            const MalPocInstaller *installer = mal_poc_installer_rows[row];
            if (strcmp(installer->name, *name) != 0) continue;
            for (i32 at = 0; at < installer->installer_count; at++) {
                MalHostInstaller install = installer->installers[at];
                usize seen = 0;
                while (seen < count && done[seen] != install) seen++;
                if (seen < count) continue;
                done[count++] = install;
                install(vm, nullptr, 0, &vm->launch);
                if (vm->completion.kind == MAL_COMPLETION_THROW) goto installed;
            }
        }
    }
installed:
    free(done);
    vm->web_groups_published = published;
    if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    MalValue global = mal_realm_global(vm->current_realm);
    mal_vm_set_property(
        vm, global, mal_intrinsic_string_key(vm, compiler_binding), MAL_VALUE_UNDEFINED, global);
    mal_vm_set_property(vm, global, mal_intrinsic_string_key(vm, MAL_POC_MODULE_LOADER_BINDING),
        mal_poc_module_host(vm), global);
}

static bool fail(MalVm *vm, const char *message) {
    mal_vm_throw_error(vm, MAL_INTRINSIC_EVAL_ERROR_PROTOTYPE, (const byte *) message);
    return false;
}

/*
 * A failure of the compiler's own code becomes a new error of the caller's realm, so
 * no object of the private one leaks. A RangeError is the caller running out of stack
 * or string length below the call, which a program catches as such.
 */
static bool compiler_failed(MalVm *vm, const char *message) {
    if (mal_gc_poll_termination(vm)) return false;
    MalValue error = vm->completion.value;
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = MAL_VALUE_UNDEFINED};
    if (!mal_value_is_object(error) || vm->runtime_compiler_realm == nullptr ||
        mal_object_prototype(mal_value_to_object(error)) != mal_value_to_object(
            vm->runtime_compiler_realm->intrinsics[MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE]))
        return fail(vm, message);
    MalPropertyLookup detail = mal_object_get_own(
        mal_value_to_object(error), mal_intrinsic_string_key(vm, "message"));
    if (!detail.present || !mal_value_is_string(detail.desc.value)) return fail(vm, message);
    mal_vm_throw_error_value(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, detail.desc.value);
    return false;
}

static MalValue component_function(MalVm *vm, const char *binding) {
    MalPropertyLookup found = mal_object_get_own(
        mal_value_to_object(mal_realm_global(vm->runtime_compiler_realm)),
        mal_intrinsic_string_key(vm, binding));
    return found.present ? found.desc.value : MAL_VALUE_UNDEFINED;
}

/*
 * Calls a function of the component in its realm. Root maps would nearly double its code,
 * so it has none, and a collection scans the stack for its roots while it runs, also in a
 * program that publishes its own.
 */
static MalCompletion call_component(MalVm *vm, MalValue function, const MalValue *args, i32 count) {
    MalRealm *caller = vm->current_realm;
    bool conservative = vm->live_runtime_image.conservative_stack_roots;
    vm->live_runtime_image.conservative_stack_roots = true;
    mal_realm_switch(vm, vm->runtime_compiler_realm);
    MalCompletion completion = mal_vm_call_value(vm, function, MAL_VALUE_UNDEFINED, args, count);
    mal_realm_switch(vm, caller);
    vm->live_runtime_image.conservative_stack_roots = conservative;
    return completion;
}

/*
 * Adds and runs the component in the isolate's private realm, whose global then holds
 * the compile function. A realm lives as long as its VM, so the next attempt reuses the
 * one a failed start left behind.
 */
static bool start_compiler(MalVm *vm) {
    mal_poc_add_component(vm);
    if (vm->runtime_compiler_realm == nullptr) {
        MalRealm *created = mal_realm_create(vm, install_compiler_realm, nullptr);
        if (vm->completion.kind == MAL_COMPLETION_THROW)
            return compiler_failed(vm, "the runtime compiler's realm could not be created");
        vm->runtime_compiler_realm = created;
    }
    // A closure belongs to the realm that creates it.
    MalRealm *caller = vm->current_realm;
    mal_realm_switch(vm, vm->runtime_compiler_realm);
    MalValue launcher = mal_poc_function_value(vm, &component_launcher);
    mal_realm_switch(vm, caller);
    MalCompletion completion = call_component(vm, launcher, nullptr, 0);
    if (completion.kind == MAL_COMPLETION_THROW)
        return compiler_failed(vm, "the runtime compiler failed to start");
    return true;
}

static const struct {
    MalIntrinsic fallback;
    const char *prefix;
} dynamic_functions[] = {
    [MAL_DYNAMIC_FUNCTION_NORMAL] = {MAL_INTRINSIC_FUNCTION_PROTOTYPE, "function"},
    [MAL_DYNAMIC_FUNCTION_GENERATOR] = {MAL_INTRINSIC_GENERATOR_FUNCTION_PROTOTYPE, "function*"},
    [MAL_DYNAMIC_FUNCTION_ASYNC] = {MAL_INTRINSIC_ASYNC_FUNCTION_PROTOTYPE, "async function"},
    [MAL_DYNAMIC_FUNCTION_ASYNC_GENERATOR] = {MAL_INTRINSIC_ASYNC_GENERATOR_FUNCTION_PROTOTYPE, "async function*"},
};

bool mal_poc_call_compiler(
    MalVm *vm, const char *binding, const MalValue *args, i32 count, MalValue *result) {
    if (mal_gc_poll_termination(vm)) return false;
    i32 interval = mal_eval_compiler_stress_interval();
    i32 previous = interval != 0 ? mal_gc_swap_stress_interval(interval) : 0;
    // The compile function is undefined until the component ran.
    bool started = (vm->runtime_compiler_realm != nullptr &&
        !mal_value_is_undefined(component_function(vm, compiler_binding))) || start_compiler(vm);
    MalCompletion completion = vm->completion;
    if (started) completion = call_component(vm, component_function(vm, binding), args, count);
    if (previous != 0) mal_gc_swap_stress_interval(previous);
    if (!started) return false;
    if (mal_gc_poll_termination(vm)) return false;
    if (completion.kind != MAL_COMPLETION_NORMAL) return compiler_failed(vm, "the runtime compiler failed");
    *result = completion.value;
    return true;
}

/*
 * Compiles a request with the isolate's compiler and loads the plan of its code,
 * charged to this isolate. The compiler runs no code of the caller, so a failure
 * inside it becomes an error of the caller's realm instead of leaking an object of
 * the private one.
 */
static MalPortablePlan *compile_in_realm(MalVm *vm, const MalRuntimeRequest *request, bool *syntax_error) {
    bool function = request->goal == MAL_RUNTIME_GOAL_FUNCTION;
    bool commonjs = request->goal == MAL_RUNTIME_GOAL_COMMONJS;
    // The arguments of the component's compile function, in its order.
    MalValue roots[] = {
        request->text,
        MAL_RUNNER_MUTABLE_PRIMORDIALS ? MAL_VALUE_TRUE : MAL_VALUE_FALSE,
        MAL_RUNNER_REALMS ? MAL_VALUE_TRUE : MAL_VALUE_FALSE,
        vm->runtime_image->conservative_stack_roots ? MAL_VALUE_FALSE : MAL_VALUE_TRUE,
        request->layout,
        function ? mal_value_from_string(mal_intrinsic_ascii(vm, dynamic_functions[request->kind].prefix))
            : MAL_VALUE_UNDEFINED,
        request->parameters,
        mal_value_new_boolean(request->goal == MAL_RUNTIME_GOAL_SCRIPT),
        mal_value_new_boolean(request->shadowed_primordials),
        MAL_VALUE_UNDEFINED,
    };
    enum { RESULT = 9 };
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalPortablePlan *plan = nullptr;
    if (commonjs) {
        roots[1] = roots[0];
        roots[0] = mal_value_from_string(mal_intrinsic_ascii(vm, "compileCommonJS"));
        roots[2] = request->parameters;
    }
    if (!mal_poc_call_compiler(vm, commonjs ? MAL_POC_MODULE_LOADER_BINDING : compiler_binding,
            roots, commonjs ? 3 : RESULT, &roots[RESULT]) ||
        (commonjs && mal_poc_throw_load_failure(vm, roots[RESULT]))) goto done;
    if (mal_value_is_array_object(roots[RESULT])) {
        MalArrayObject *pair = mal_value_to_array_object(roots[RESULT]);
        MalValue name;
        MalValue detail;
        if (!mal_array_object_dense_get(pair, 0, &name) || !mal_value_is_string(name) ||
            !mal_array_object_dense_get(pair, 1, &detail) || !mal_value_is_string(detail)) {
            fail(vm, "the runtime compiler returned an invalid response");
            goto done;
        }
        bool syntax = mal_string_equals_ascii(mal_value_to_string(name), "SyntaxError");
        if (syntax_error != nullptr) *syntax_error = syntax;
        mal_vm_throw_error_value(vm, syntax
            ? MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE : MAL_INTRINSIC_EVAL_ERROR_PROTOTYPE, detail);
        goto done;
    }
    MalTypedArraySpan bytes;
    if (!mal_value_is_typed_array_object(roots[RESULT]) ||
        !mal_typed_array_object_fixed_span(mal_value_to_typed_array_object(roots[RESULT]), &bytes)) {
        fail(vm, "the runtime compiler returned no image");
    } else {
        const char *error = mal_portable_plan_load(bytes.data, bytes.length, vm, &plan);
        if (error != nullptr) fail(vm, error);
    }
done:
    mal_gc_unroot(&span);
    return plan;
}

static void free_plan_cache(MalVm *vm) {
    MalRuntimePlanCache *cache = vm->runtime_plan_cache;
    vm->runtime_plan_cache = nullptr;
    if (cache != nullptr) mal_runtime_plan_cache_free(cache);
}

static MalRuntimePlanCache *plan_cache(MalVm *vm) {
    if (vm->runtime_plan_cache == nullptr && mal_vm_register_runtime_cleanup(vm, free_plan_cache))
        vm->runtime_plan_cache = mal_runtime_plan_cache_new(vm);
    return vm->runtime_plan_cache;
}

static void trim_plans(MalVm *vm) {
    if (vm->runtime_plan_cache != nullptr) mal_runtime_plan_cache_trim(vm->runtime_plan_cache);
}

/*
 * A plan for the request, the isolate's own from an earlier equal request or compiled
 * now. The caller has run every conversion and policy check and binds the plan to its
 * environment, so reuse repeats neither. Only a complete plan is kept, and only after
 * the compiler returned, so a request the code it runs makes again finds it instead of
 * waiting on it.
 */
MalPortablePlan *mal_poc_compile(MalVm *vm, const MalRuntimeRequest *request, bool *syntax_error) {
    if (mal_gc_poll_termination(vm)) return nullptr;
    MalRuntimePlanCache *cache = plan_cache(vm);
    MalPortablePlan *plan = cache != nullptr ? mal_runtime_plan_cache_find(cache, request) : nullptr;
    if (plan != nullptr) return plan;
    plan = compile_in_realm(vm, request, syntax_error);
    if (cache != nullptr) mal_runtime_plan_cache_compiled(cache, request, plan);
    return plan;
}

/* What an import() of code compiled now resolves against; see mal_poc_set_portable_importer. */
static MalValue importer_for(MalVm *vm, MalScriptLoader loader) {
    switch (loader) {
    case MAL_SCRIPT_LOADER_NONE: return MAL_VALUE_UNDEFINED;
    case MAL_SCRIPT_LOADER_HOST: return MAL_VALUE_NULL;
    case MAL_SCRIPT_LOADER_CALLER: return mal_poc_eval_importer(vm);
    }
    abort();
}

/*
 * A context's sandbox can shadow every built-in, also where the program's own are locked.
 * A script is compiled before it is known which realms run it.
 */
static bool may_shadow_primordials(MalRuntimeGoal goal, const MalRealm *target) {
    return !MAL_RUNNER_MUTABLE_PRIMORDIALS && (goal == MAL_RUNTIME_GOAL_SCRIPT || target->context);
}

/*
 * Whether a source holds only white space and comments, so that it runs nothing and
 * completes with undefined. False leaves the decision to the compiler, which also takes
 * the white space outside ASCII.
 */
static bool runs_nothing(MalString *source) {
    usize length = mal_string_length(source);
    usize at = 0;
    while (at < length) {
        c16 unit = mal_string_code_unit_at(source, at++);
        if (unit == ' ' || (unit >= '\t' && unit <= '\r')) continue;
        if (unit != '/' || at == length) return false;
        unit = mal_string_code_unit_at(source, at++);
        if (unit == '/') {
            while (at < length) {
                unit = mal_string_code_unit_at(source, at);
                if (unit == '\n' || unit == '\r' || unit == 0x2028 || unit == 0x2029) break;
                at++;
            }
        } else if (unit == '*') {
            c16 previous = 0;
            for (;;) {
                if (at == length) return false;
                unit = mal_string_code_unit_at(source, at++);
                if (previous == '*' && unit == '/') break;
                previous = unit;
            }
        } else return false;
    }
    return true;
}

static MalValue run_source(MalVm *vm, MalRuntimeGoal goal, MalValue text, MalValue layout,
    MalValue environment, MalRealm *target, MalScriptLoader loader, bool *syntax_error) {
    if (!mal_value_is_string(text)) return text;
    if (runs_nothing(mal_value_to_string(text))) return MAL_VALUE_UNDEFINED;
    MalValue roots[] = {text, layout, environment, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    roots[4] = importer_for(vm, loader);
    MalRuntimeRequest request = {
        .goal = goal, .text = roots[0], .parameters = MAL_VALUE_UNDEFINED, .layout = roots[1],
        .shadowed_primordials = may_shadow_primordials(goal, target),
    };
    MalPortablePlan *plan = vm->completion.kind == MAL_COMPLETION_THROW ? nullptr
        : mal_poc_compile(vm, &request, syntax_error);
    MalValue result = MAL_VALUE_UNDEFINED;
    if (plan != nullptr) {
        MalRealm *caller = vm->current_realm;
        mal_realm_switch(vm, target);
        MalPortableBinding *binding;
        const char *error = mal_portable_register(vm, plan, &binding, &roots[3]);
        mal_portable_plan_release(plan);
        if (error != nullptr) fail(vm, error);
        else {
            mal_poc_set_portable_importer(roots[3], roots[4]);
            result = mal_portable_run_with_environment(vm, binding, roots + 2,
                mal_value_is_undefined(layout) ? 0 : 1);
        }
        mal_realm_switch(vm, caller);
    }
    mal_gc_unroot(&span);
    return result;
}

static MalValue perform_eval(MalVm *vm, MalValue text, MalValue layout, MalValue environment) {
    MalValue literal;
    if (mal_eval_try_regexp_literal(vm, text, &literal)) return literal;
    MalRuntimeGoal goal = mal_value_is_undefined(layout) ? MAL_RUNTIME_GOAL_EVAL : MAL_RUNTIME_GOAL_DIRECT_EVAL;
    return run_source(
        vm, goal, text, layout, environment, vm->current_realm, MAL_SCRIPT_LOADER_CALLER, nullptr);
}

static MalValue indirect_eval(MalVm *vm, MalValue source) {
    return perform_eval(vm, source, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED);
}

static MalCompletion source_completion(MalVm *vm, MalValue result) {
    if (vm->completion.kind != MAL_COMPLETION_THROW)
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = result};
    return vm->completion;
}

static MalCompletion eval_script(
    MalVm *vm, MalRealm *realm, MalValue source, MalScriptLoader loader) {
    MalRealm *caller = vm->current_realm;
    mal_realm_switch(vm, realm);
    MalValue result = run_source(vm, MAL_RUNTIME_GOAL_SCRIPT, source, MAL_VALUE_UNDEFINED,
        MAL_VALUE_UNDEFINED, realm, loader, nullptr);
    mal_realm_switch(vm, caller);
    return source_completion(vm, result);
}

/* The plan stays in the isolate's cache, where the script's first run finds it. */
static bool check_script(MalVm *vm, MalValue source) {
    MalRootSpan span;
    mal_gc_root(&span, &source, 1);
    MalRuntimeRequest request = {
        .goal = MAL_RUNTIME_GOAL_SCRIPT, .text = source,
        .parameters = MAL_VALUE_UNDEFINED, .layout = MAL_VALUE_UNDEFINED,
        .shadowed_primordials = may_shadow_primordials(MAL_RUNTIME_GOAL_SCRIPT, vm->current_realm),
    };
    MalPortablePlan *plan = mal_poc_compile(vm, &request, nullptr);
    if (plan != nullptr) mal_portable_plan_release(plan);
    mal_gc_unroot(&span);
    return plan != nullptr;
}

static MalCompletion eval_shadow(MalVm *vm, MalRealm *caller, MalRealm *target, MalValue source,
    MalShadowRealmEvalFailure *failure_out) {
    bool syntax = false;
    mal_realm_switch(vm, caller);
    MalValue result = run_source(vm, MAL_RUNTIME_GOAL_EVAL, source, MAL_VALUE_UNDEFINED,
        MAL_VALUE_UNDEFINED, target, MAL_SCRIPT_LOADER_NONE, &syntax);
    MalCompletion completion = source_completion(vm, result);
    *failure_out = completion.kind == MAL_COMPLETION_NORMAL ? MAL_SHADOW_REALM_EVAL_FAILURE_NONE
        : syntax ? MAL_SHADOW_REALM_EVAL_FAILURE_CALLER_PARSE : MAL_SHADOW_REALM_EVAL_FAILURE_SANITIZE;
    return completion;
}

static MalValue join_parameters(MalVm *vm, const MalValue *parts, i32 count) {
    if (count == 0) return mal_value_from_string(mal_intrinsic_ascii(vm, ""));
    if (count == 1) return parts[0];
    usize length = (usize) count - 1;
    for (i32 i = 0; i < count; i++) {
        if (!mal_checked_size_add(length, mal_string_length(mal_value_to_string(parts[i])),
                MAL_STRING_MAX_CODE_UNITS, &length)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
            return MAL_VALUE_UNDEFINED;
        }
    }
    c16 *units = mal_heap_alloc_raw(&vm->heap, length * sizeof *units);
    usize offset = 0;
    for (i32 i = 0; i < count; i++) {
        if (i > 0) units[offset++] = ',';
        MalString *part = mal_value_to_string(parts[i]);
        usize length = mal_string_length(part);
        mal_string_copy_range_to(part, 0, length, units + offset);
        offset += length;
    }
    return mal_value_from_string(mal_string_new_owned(&vm->heap, units, length));
}

/*
 * The source text CreateDynamicFunction assembles, which Function.prototype.toString
 * returns. Built here rather than by the compiler, so a reused plan needs no stored copy.
 */
static MalValue function_source(
    MalVm *vm, MalDynamicFunctionKind kind, MalValue parameters, MalValue body) {
    MalString *parts[] = {
        mal_intrinsic_ascii(vm, dynamic_functions[kind].prefix),
        mal_intrinsic_ascii(vm, " anonymous("),
        mal_value_to_string(parameters),
        mal_intrinsic_ascii(vm, "\n) {\n"),
        mal_value_to_string(body),
        mal_intrinsic_ascii(vm, "\n}"),
    };
    MalString *source;
    if (mal_string_new_parts_checked(&vm->heap, parts, countof(parts), &source))
        return mal_value_from_string(source);
    mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid string length");
    return MAL_VALUE_UNDEFINED;
}

static MalValue create_dynamic_function(MalVm *vm, const MalValue *args, i32 count,
    MalDynamicFunctionKind kind, MalValue new_target, MalValue constructor, MalScriptLoader loader) {
    enum { PARAMETERS, BODY, NEW_TARGET, SOURCE, PROTOTYPE, REGISTRATION, RESULT, IMPORTER, SLOTS };
    MalValue roots[SLOTS];
    for (i32 slot = 0; slot < SLOTS; slot++) roots[slot] = MAL_VALUE_UNDEFINED;
    roots[NEW_TARGET] = mal_value_is_undefined(new_target) ? constructor : new_target;
    MalValue local_parts[8] = {0};
    MalValue *parts = count <= countof(local_parts) ? local_parts : calloc((usize) count, sizeof *parts);
    if (parts == nullptr) {
        fail(vm, "out of memory");
        return MAL_VALUE_UNDEFINED;
    }
    MalRootSpan root_span, arg_span, part_span;
    mal_gc_root(&arg_span, (MalValue *) args, count);
    mal_gc_root(&part_span, parts, count);
    mal_gc_root(&root_span, roots, countof(roots));
    MalValue value = MAL_VALUE_UNDEFINED;
    for (i32 i = 0; i < count; i++) {
        MalString *part;
        if (!mal_vm_to_string(vm, args[i], &part)) goto done;
        parts[i] = mal_value_from_string(part);
    }
    roots[PARAMETERS] = join_parameters(vm, parts, count > 0 ? count - 1 : 0);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    roots[BODY] = count > 0 ? parts[count - 1] : mal_value_from_string(mal_intrinsic_ascii(vm, ""));
    roots[SOURCE] = function_source(vm, kind, roots[PARAMETERS], roots[BODY]);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    roots[IMPORTER] = importer_for(vm, loader);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    MalRuntimeRequest request = {
        .goal = MAL_RUNTIME_GOAL_FUNCTION, .kind = kind, .text = roots[BODY],
        .parameters = roots[PARAMETERS], .layout = MAL_VALUE_UNDEFINED,
        .shadowed_primordials = may_shadow_primordials(MAL_RUNTIME_GOAL_FUNCTION, vm->current_realm),
    };
    MalPortablePlan *plan = mal_poc_compile(vm, &request, nullptr);
    if (plan == nullptr) goto done;
    MalObject *prototype;
    if (!mal_vm_get_prototype_from_constructor(
            vm, roots[NEW_TARGET], dynamic_functions[kind].fallback, &prototype)) {
        mal_portable_plan_release(plan);
        goto done;
    }
    roots[PROTOTYPE] = mal_value_from_object(prototype);
    MalPortableBinding *binding;
    const char *error = mal_portable_register(vm, plan, &binding, &roots[REGISTRATION]);
    mal_portable_plan_release(plan);
    if (error != nullptr) {
        fail(vm, error);
        goto done;
    }
    mal_poc_set_portable_importer(roots[REGISTRATION], roots[IMPORTER]);
    roots[RESULT] = mal_portable_run(vm, binding);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    if (!mal_value_is_function_object(roots[RESULT])) {
        fail(vm, "the runtime compiler returned no function");
        goto done;
    }
    MalFunctionObject *function = mal_value_to_function_object(roots[RESULT]);
    mal_object_set_prototype(&function->object, mal_value_to_object(roots[PROTOTYPE]));
    mal_poc_set_function_source(vm, function->function_index, roots[SOURCE]);
    value = roots[RESULT];
done:
    mal_gc_unroot(&root_span);
    mal_gc_unroot(&part_span);
    mal_gc_unroot(&arg_span);
    if (parts != local_parts) free(parts);
    return value;
}

static const MalRuntimeSourceHooks runtime_source = {
    .eval = indirect_eval,
    .script = eval_script,
    .check_script = check_script,
    .shadow = eval_shadow,
    .function = create_dynamic_function,
    .function_source = mal_poc_function_source,
    .trim = trim_plans,
};

static void install_eval(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    (void) slots;
    (void) count;
    (void) launch;
    vm->runtime_source = &runtime_source;
    mal_poc_install_direct_eval(vm, perform_eval);
    mal_poc_install_prepared_builtins(vm, &mal_poc_prepared_builtins);
    mal_poc_install_module_loader(vm);
}

static const MalHostInstaller installers[] = {install_eval};

/* The row an eval-enabled program's installer table lists after the pack's own rows. */
const MalPocInstaller mal_poc_installer_eval = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = "eval",
};
