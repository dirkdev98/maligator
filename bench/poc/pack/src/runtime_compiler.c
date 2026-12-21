#include "pack_installers.h"
#include "portable_executor.h"
#include "portable_ops.h"

#include "array_object.h"
#include "ascii.h"
#include "checked_size.h"
#include "gc.h"
#include "intrinsics.h"
#include "object_ops.h"
#include "typed_array_object.h"
#include "vm_ops.h"

#include <pthread.h>
#include <stdlib.h>
#include <string.h>

/*
 * The runtime compiler component of an eval-enabled executable: the compiler's own
 * frontend as a portable image, which each isolate registers on its first
 * eval in a private realm of its own. Compiling there keeps the application's
 * replaced globals and primordials out of the compiler; the code it emits is
 * registered in the caller's realm, so it resolves the application's globals when it
 * runs. Nothing else of the executable references this unit, so a link without the
 * `eval` installer row carries none of it.
 */

#ifndef MAL_RUNTIME_COMPILER_IMAGE
#error "MAL_RUNTIME_COMPILER_IMAGE must name the runtime compiler's portable image"
#endif

static const uint8_t component_image[] = {
#embed MAL_RUNTIME_COMPILER_IMAGE
};

static const char *const installer_names[] = MAL_RUNNER_INSTALLER_NAMES;

/* The global binding through which the component's entry hands back its compile function. */
static const byte compiler_binding[] = "__malRuntimeCompiler";

/* The image is immutable and its plan holds no VM state, so every isolate binds the same one. */
static MalPortablePlan *component_plan;
static const char *component_error;
static pthread_once_t component_loaded = PTHREAD_ONCE_INIT;

static void load_component(void) {
    component_error = mal_portable_plan_load(component_image, sizeof component_image, &component_plan);
}

/*
 * The compiler realm of the isolate on this thread. A VM never leaves the thread
 * that started it, and its teardown forgets the realm, so a later VM that reuses the
 * address starts without one.
 */
static _Thread_local struct {
    MalVm *vm;
    MalRealm *realm;
} isolate_compiler;

static void forget_compiler(MalVm *vm) {
    if (isolate_compiler.vm == vm) isolate_compiler.vm = nullptr, isolate_compiler.realm = nullptr;
}

/*
 * Installs only the rows the component was compiled against, from the application's
 * table, which holds each of them. Rows share host installers, and like the table's
 * own resolution this runs each one once, in table order. A web group's classes
 * belong to a realm, but the VM records which groups it published for the
 * application's realm, so this realm publishes its own without disturbing that.
 */
static void install_compiler_realm(MalVm *vm, void *data) {
    const MalPortablePlan *plan = data;
    usize capacity = 0;
    for (i32 row = 0; row < mal_poc_installer_count; row++)
        capacity += (usize) mal_poc_installer_rows[row]->installer_count;
    MalHostInstaller *done = calloc(capacity + 1, sizeof *done);
    if (done == nullptr) abort();
    usize count = 0;
    u16 published = vm->web_groups_published;
    vm->web_groups_published = 0;
    for (uint32_t index = 0; installer_names[index] != nullptr; index++) {
        if (!mal_portable_plan_installer(plan, index)) continue;
        for (i32 row = 0; row < mal_poc_installer_count; row++) {
            const MalPocInstaller *installer = mal_poc_installer_rows[row];
            if (strcmp(installer->name, installer_names[index]) != 0) continue;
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
    mal_vm_set_property(vm, mal_realm_global(vm->current_realm),
        mal_intrinsic_string_key(vm, compiler_binding), MAL_VALUE_UNDEFINED,
        mal_realm_global(vm->current_realm));
}

static bool fail(MalVm *vm, const char *message) {
    mal_vm_throw_error(vm, MAL_INTRINSIC_EVAL_ERROR_PROTOTYPE, (const byte *) message);
    return false;
}

/*
 * A failure of the compiler's own code, which may carry an object of its private
 * realm, becomes an EvalError of the caller's realm, so no object of that realm leaks.
 */
static bool compiler_failed(MalVm *vm, const char *message) {
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = MAL_VALUE_UNDEFINED};
    return fail(vm, message);
}

/* Registers and runs the component in a new private realm, whose global then holds the compile function. */
static bool start_compiler(MalVm *vm) {
    if (pthread_once(&component_loaded, load_component) != 0) abort();
    if (component_error != nullptr) return fail(vm, component_error);
    MalRealm *caller = vm->current_realm;
    MalRealm *realm = mal_realm_create(vm, install_compiler_realm, component_plan);
    if (vm->completion.kind == MAL_COMPLETION_THROW)
        return compiler_failed(vm, "the runtime compiler's realm could not be created");
    if (!mal_vm_register_runtime_cleanup(vm, forget_compiler)) return fail(vm, "out of memory");
    mal_realm_switch(vm, realm);
    MalPortableBinding *binding;
    MalValue registration;
    const char *error = mal_portable_register(vm, component_plan, &binding, &registration);
    if (error == nullptr) {
        MalRootSpan span;
        mal_gc_root(&span, &registration, 1);
        (void) mal_portable_run(vm, binding);
        mal_gc_unroot(&span);
    }
    mal_realm_switch(vm, caller);
    if (error != nullptr) return fail(vm, error);
    if (vm->completion.kind == MAL_COMPLETION_THROW)
        return compiler_failed(vm, "the runtime compiler failed to start");
    isolate_compiler.vm = vm;
    isolate_compiler.realm = realm;
    return true;
}

/*
 * Compiles `text` with the isolate's compiler and loads the plan of its code. The
 * compiler runs no code of the caller, so a failure inside it becomes an EvalError
 * of the caller's realm instead of leaking an object of the private one.
 */
static MalPortablePlan *compile_code(MalVm *vm, MalValue text, MalValue layout,
    const MalValue *function, MalValue *function_source) {
    if (isolate_compiler.vm != vm && !start_compiler(vm)) return nullptr;
    MalRealm *caller = vm->current_realm;
    MalValue roots[] = {
        MAL_VALUE_UNDEFINED,
        text,
        MAL_RUNNER_MUTABLE_PRIMORDIALS ? MAL_VALUE_TRUE : MAL_VALUE_FALSE,
        MAL_RUNNER_REALMS ? MAL_VALUE_TRUE : MAL_VALUE_FALSE,
        vm->runtime_image->conservative_stack_roots ? MAL_VALUE_FALSE : MAL_VALUE_TRUE,
        layout,
        function != nullptr ? function[0] : MAL_VALUE_UNDEFINED,
        function != nullptr ? function[1] : MAL_VALUE_UNDEFINED,
        MAL_VALUE_UNDEFINED,
    };
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    mal_realm_switch(vm, isolate_compiler.realm);
    MalCompletion result = {.kind = MAL_COMPLETION_THROW};
    if (mal_vm_get_property(vm, mal_realm_global(isolate_compiler.realm),
            mal_intrinsic_string_key(vm, compiler_binding), &roots[0]))
        result = mal_vm_call_value(vm, roots[0], MAL_VALUE_UNDEFINED, roots + 1, 7);
    mal_realm_switch(vm, caller);
    MalPortablePlan *plan = nullptr;
    if (result.kind != MAL_COMPLETION_NORMAL) {
        compiler_failed(vm, "the runtime compiler failed");
    } else {
        roots[8] = result.value;
        MalValue image = result.value;
        if (mal_value_is_array_object(result.value)) {
            MalArrayObject *pair = mal_value_to_array_object(result.value);
            MalValue detail;
            if (!mal_array_object_dense_get(pair, 0, &image) ||
                !mal_array_object_dense_get(pair, 1, &detail) || !mal_value_is_string(detail)) {
                fail(vm, "the runtime compiler returned an invalid response");
                goto done;
            }
            if (mal_value_is_string(image)) {
                mal_vm_throw_error_value(vm,
                    mal_string_equals_ascii(mal_value_to_string(image), "SyntaxError")
                        ? MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE : MAL_INTRINSIC_EVAL_ERROR_PROTOTYPE,
                    detail);
                goto done;
            }
            if (function_source != nullptr) *function_source = detail;
        }
        MalTypedArraySpan bytes;
        if ((function_source != nullptr && !mal_value_is_string(*function_source)) ||
            !mal_value_is_typed_array_object(image) ||
            !mal_typed_array_object_fixed_span(mal_value_to_typed_array_object(image), &bytes)) {
            fail(vm, "the runtime compiler returned no image");
        } else {
            const char *error = mal_portable_plan_load(bytes.data, bytes.length, &plan);
            if (error != nullptr) fail(vm, error);
        }
    }
done:
    mal_gc_unroot(&span);
    return plan;
}

static MalValue perform_eval(MalVm *vm, MalValue text, MalValue layout, MalValue environment) {
    if (!mal_value_is_string(text)) return text;
    MalValue roots[] = {text, layout, environment, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    mal_gc_native_rooted_begin(vm);
    MalPortablePlan *plan = compile_code(vm, roots[0], roots[1], nullptr, nullptr);
    MalValue result = MAL_VALUE_UNDEFINED;
    if (plan != nullptr) {
        MalPortableBinding *binding;
        const char *error = mal_portable_register(vm, plan, &binding, &roots[3]);
        mal_portable_plan_release(plan);
        if (error != nullptr) fail(vm, error);
        else result = mal_portable_run_with_environment(vm, binding, roots + 2,
            mal_value_is_undefined(layout) ? 0 : 1);
    }
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&span);
    return result;
}

static const struct {
    MalIntrinsic constructor;
    MalIntrinsic fallback;
    const char *prefix;
} dynamic_functions[] = {
    {MAL_INTRINSIC_FUNCTION_CONSTRUCTOR, MAL_INTRINSIC_FUNCTION_PROTOTYPE, "function"},
    {MAL_INTRINSIC_GENERATOR_FUNCTION_CONSTRUCTOR, MAL_INTRINSIC_GENERATOR_FUNCTION_PROTOTYPE, "function*"},
    {MAL_INTRINSIC_ASYNC_FUNCTION_CONSTRUCTOR, MAL_INTRINSIC_ASYNC_FUNCTION_PROTOTYPE, "async function"},
    {MAL_INTRINSIC_ASYNC_GENERATOR_FUNCTION_CONSTRUCTOR, MAL_INTRINSIC_ASYNC_GENERATOR_FUNCTION_PROTOTYPE, "async function*"},
};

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

static MalValue create_dynamic_function(MalVm *vm, MalValue this_value, const MalValue *args,
    i32 count, MalValue new_target, MalValue callee) {
    (void) this_value;
    usize kind = 0;
    while (vm->intrinsics[dynamic_functions[kind].constructor] != callee) {
        if (++kind == countof(dynamic_functions)) abort();
    }
    MalValue roots[] = {
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED,
        mal_value_is_undefined(new_target) ? callee : new_target,
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED,
    };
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
    mal_gc_native_rooted_begin(vm);
    MalValue value = MAL_VALUE_UNDEFINED;
    for (i32 i = 0; i < count; i++) {
        MalString *part;
        if (!mal_vm_to_string(vm, args[i], &part)) goto done;
        parts[i] = mal_value_from_string(part);
    }
    roots[0] = mal_value_from_string(mal_intrinsic_ascii(vm, dynamic_functions[kind].prefix));
    roots[1] = join_parameters(vm, parts, count > 0 ? count - 1 : 0);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    roots[2] = count > 0 ? parts[count - 1] : mal_value_from_string(mal_intrinsic_ascii(vm, ""));
    MalPortablePlan *plan = compile_code(vm, roots[2], MAL_VALUE_UNDEFINED, roots, &roots[4]);
    if (plan == nullptr) goto done;
    MalObject *prototype;
    if (!mal_vm_get_prototype_from_constructor(vm, roots[3], dynamic_functions[kind].fallback, &prototype)) {
        mal_portable_plan_release(plan);
        goto done;
    }
    roots[5] = mal_value_from_object(prototype);
    MalPortableBinding *binding;
    const char *error = mal_portable_register(vm, plan, &binding, &roots[6]);
    mal_portable_plan_release(plan);
    if (error != nullptr) {
        fail(vm, error);
        goto done;
    }
    roots[7] = mal_portable_run(vm, binding);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    if (!mal_value_is_function_object(roots[7])) {
        fail(vm, "the runtime compiler returned no function");
        goto done;
    }
    MalFunctionObject *function = mal_value_to_function_object(roots[7]);
    mal_object_set_prototype(&function->object, mal_value_to_object(roots[5]));
    mal_poc_set_function_source(vm, function->function_index, roots[4]);
    value = roots[7];
done:
    mal_gc_native_rooted_end(vm);
    mal_gc_unroot(&root_span);
    mal_gc_unroot(&part_span);
    mal_gc_unroot(&arg_span);
    if (parts != local_parts) free(parts);
    return value;
}

static _Thread_local MalNativeFunctionCallback ordinary_function_to_string;

static MalValue function_to_string(MalVm *vm, MalValue this_value, const MalValue *args,
    i32 count, MalValue new_target, MalValue callee) {
    if (mal_value_is_function_object(this_value)) {
        MalValue source = mal_poc_function_source(vm, mal_value_to_function_object(this_value)->function_index);
        if (!mal_value_is_undefined(source)) return source;
    }
    return ordinary_function_to_string(vm, this_value, args, count, new_target, callee);
}

/* The native call convention enters the intrinsic's realm before indirect eval. */
static MalValue indirect_eval(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count,
    MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    return perform_eval(vm, arg_count >= 1 ? args[0] : MAL_VALUE_UNDEFINED,
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED);
}

static void install_eval(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    (void) slots;
    (void) count;
    (void) launch;
    // Locked primordials freeze the global `eval` binding before host installs run,
    // and %eval% keeps its identity either way, so the row changes what that
    // function does instead of replacing it. No code has run yet to cache the old
    // behaviour.
    MalValue eval = vm->intrinsics[MAL_INTRINSIC_EVAL];
    if (!mal_value_is_native_function_object(eval)) abort();
    mal_value_to_native_function_object(eval)->callback = indirect_eval;
    for (usize kind = 0; kind < countof(dynamic_functions); kind++) {
        MalValue constructor = vm->intrinsics[dynamic_functions[kind].constructor];
        if (!mal_value_is_native_function_object(constructor)) abort();
        mal_value_to_native_function_object(constructor)->callback = create_dynamic_function;
    }
    MalValue to_string;
    if (!mal_vm_get_property(vm, vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE],
            mal_intrinsic_string_key(vm, (const byte *) "toString"), &to_string) ||
        !mal_value_is_native_function_object(to_string)) abort();
    MalNativeFunctionObject *method = mal_value_to_native_function_object(to_string);
    if (method->callback != function_to_string) {
        ordinary_function_to_string = method->callback;
        method->callback = function_to_string;
    }
    mal_poc_install_direct_eval(vm, perform_eval);
}

static const MalHostInstaller installers[] = {install_eval};

/* The row an eval-enabled program's installer table lists after the pack's own rows. */
const MalPocInstaller mal_poc_installer_eval = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = "eval",
};
