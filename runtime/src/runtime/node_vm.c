#include "node_vm.h"

#include <stdio.h>
#include <stdlib.h>

#include "array_object.h"
#include "ascii.h"
#include "builtin_eval.h"
#include "function_object.h"
#include "gc.h"
#include "heap_symbol.h"
#include "intrinsics.h"
#include "node_module.h"
#include "node_vm_context.h"
#include "object.h"
#include "object_ops.h"
#include "proxy_object.h"
#include "value.h"
#include "value_ops.h"
#include "vm_ops.h"

enum { VM_SLOT_CONTEXT_BRAND, VM_SLOT_SCRIPT_BRAND, VM_SLOT_DEFAULT_LOADER, VM_SLOT_COUNT };

static MalValue vm_slot(MalValue callee, i32 slot) {
    return mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), slot);
}

static MalValue vm_arg(const MalValue *args, i32 argc, i32 index) {
    return index < argc ? args[index] : mal_value_new_undefined();
}

static MalKey vm_brand_key(MalValue brand) {
    return (MalKey) {.kind = MAL_KEY_SYMBOL, .value = brand};
}

static MalValue vm_private_state(MalValue object, MalValue brand) {
    if (!mal_value_is_object(object)) return mal_value_new_undefined();
    MalPropertyLookup lookup =
        mal_object_get_own(mal_value_to_object(object), vm_brand_key(brand));
    return lookup.present ? lookup.desc.value : mal_value_new_undefined();
}

static void vm_define_private_state(MalValue object, MalValue brand, MalValue state) {
    mal_object_add_private(mal_value_to_object(object), vm_brand_key(brand), state);
}

#if !MAL_REALMS
static void vm_throw_requires_realms(MalVm *vm) {
    mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "node:vm contexts require engine.realms");
}
#endif

static bool vm_require_object(MalVm *vm, MalValue value) {
    if (mal_value_is_object(value) && !mal_value_is_callable(value)) return true;
    mal_node_throw_invalid_arg_type(vm, "object", "of type object", value);
    return false;
}

/*
 * What the `importModuleDynamically` option lets a script import. False with a pending
 * throw. Node takes a callback only with a flag that this runtime does not have, and
 * rejects every import() without it, so a callback gives the script no loader.
 */
static bool vm_script_loader(
    MalVm *vm, MalValue options, MalValue callee, MalScriptLoader *loader
) {
    *loader = MAL_SCRIPT_LOADER_NONE;
    if (!mal_value_is_object(options)) return true;
    MalValue option;
    if (!mal_vm_get_property(
            vm, options, mal_intrinsic_string_key(vm, "importModuleDynamically"), &option)) return false;
    if (option == vm_slot(callee, VM_SLOT_DEFAULT_LOADER)) *loader = MAL_SCRIPT_LOADER_HOST;
    else if (!mal_value_is_undefined(option) && !mal_value_is_callable(option)) {
        mal_node_throw_invalid_arg_type(
            vm, "options.importModuleDynamically", "of type function", option);
        return false;
    }
    return true;
}

static bool vm_script_cache_options(MalVm *vm, MalValue options) {
    if (!mal_value_is_object(options)) return true;
    MalValue cache[] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, cache, countof(cache));
    if (mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, "cachedData"), &cache[0])
        && mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, "produceCachedData"), &cache[1])) {
        bool consume = !mal_value_is_undefined(cache[0]);
        if (consume && !mal_value_is_typed_array_object(cache[0]) && !mal_value_is_data_view_object(cache[0]))
            mal_node_throw_invalid_arg_type(vm, "options.cachedData", "an instance of Buffer, TypedArray, or DataView", cache[0]);
        else if (!mal_value_is_undefined(cache[1]) && !mal_value_is_boolean(cache[1]))
            mal_node_throw_invalid_arg_type(vm, "options.produceCachedData", "of type boolean", cache[1]);
        else if (consume || cache[1] == mal_value_new_boolean(true))
            mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                "Script cached data is not implemented", "ERR_NOT_IMPLEMENTED");
    }
    mal_gc_unroot(&root);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

// Replaces the rooted `code` with a script any realm can run any number of times: its
// source text where the runtime compiler runs source, a spliced entry's number otherwise.
// False with a pending throw. Only a `check` reports early errors before a run, in the
// calling realm.
static bool vm_compile_code(MalVm *vm, MalValue *code, MalValue options,
    MalValue callee, MalScriptLoader *loader, bool check) {
    MalString *source = nullptr;
    if (!mal_vm_to_string(vm, *code, &source)) return false;
    *code = mal_value_from_string(source);
    if (!vm_script_cache_options(vm, options) || !vm_script_loader(vm, options, callee, loader)) return false;
#if MAL_REALMS
    if (vm->runtime_source != nullptr) {
        if (!check) return true;
        mal_gc_native_rooted_begin(vm);
        bool compiled = vm->runtime_source->check_script(vm, *code);
        mal_gc_native_rooted_end(vm);
        return compiled;
    }
#endif
    (void) check;
    i32 entry = mal_vm_compile_script(vm, *code);
    if (entry < 0) return false;
    *code = mal_value_from_f64((f64) entry);
    return true;
}

// Runs a compiled script in the current realm.
static MalValue vm_run_script(MalVm *vm, MalValue script, MalScriptLoader loader) {
#if MAL_REALMS
    if (mal_value_is_string(script)) {
        mal_gc_native_rooted_begin(vm);
        MalValue result =
            vm->runtime_source->script(vm, vm->current_realm, script, loader).value;
        mal_gc_native_rooted_end(vm);
        return result;
    }
#endif
    (void) loader;
    return mal_vm_run_script_entry(vm, (i32) mal_ops_number_as_f64(script));
}

#if MAL_REALMS
static MalValue node_vm_collect_garbage(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    mal_gc_collect(vm);
    return mal_value_new_undefined();
}

// Node names the global object after the class of its sandbox.
static MalString *vm_class_name(MalVm *vm, MalValue sandbox) {
    if (mal_value_is_proxy_object(sandbox)) return nullptr;
    MalPropertyResolution constructor = mal_object_resolve_property(
        mal_value_to_object(sandbox), mal_intrinsic_string_key(vm, "constructor"));
    if (!constructor.found || !mal_value_is_callable(constructor.desc.value)) return nullptr;
    MalString *name = mal_vm_callable_name(vm, constructor.desc.value);
    return name == nullptr || mal_string_length(name) == 0 || mal_string_equals_ascii(name, "Object")
        ? nullptr : name;
}

// Puts the sandbox in front of a new realm's global object.
static void node_vm_install_context(MalVm *vm, void *data) {
    const MalValue *sandbox = data;
    MalObject *global = mal_value_to_object(mal_realm_global(vm->current_realm));
    if (vm->node_v8_expose_gc)
        mal_intrinsic_define_method_n(vm, global, "gc", 0, node_vm_collect_garbage);
    MalString *class_name = vm_class_name(vm, *sandbox);
    if (class_name != nullptr) {
        MalPropertyDesc tag = mal_intrinsic_data_desc(mal_value_from_string(class_name),
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
        mal_object_define_own(
            global, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG), &tag);
    }
    MalValue context = mal_node_vm_context_global_new(vm, mal_value_from_object(global), *sandbox);
    vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS] = context;
    vm->current_realm->context = true;
    // As in Node, an object of the realm's own sits between the global object and
    // %Object.prototype%.
    mal_object_set_prototype(global, mal_intrinsic_new_object(vm));
    // Written in place: no attribute changes, and the main realm keeps the fast paths
    // that replacing a primordial binding would turn off.
    MalPropertyLookup self = mal_object_get_own(global, mal_intrinsic_string_key(vm, "globalThis"));
    if (self.entry == nullptr) abort();
    mal_table_entry_set_value(mal_object_overflow(global), self.entry, context);
    mal_gc_card(&global->header, context);
}

static MalRealm *vm_context_realm(MalVm *vm, MalValue callee, MalValue sandbox) {
    MalValue global = vm_private_state(sandbox, vm_slot(callee, VM_SLOT_CONTEXT_BRAND));
    if (!mal_value_is_object(global)) return nullptr;
    for (MalRealm *realm = vm->realms; realm != nullptr; realm = realm->next) {
        if (mal_ops_same_value(mal_realm_global(realm), global)) return realm;
    }
    return nullptr;
}

// The realm's global object keeps the sandbox, which closures of the context still reach
// once the program dropped it. A realm lives as long as its VM, and so does the sandbox.
static MalRealm *vm_contextify(MalVm *vm, MalValue callee, MalValue sandbox) {
    MalRealm *existing = vm_context_realm(vm, callee, sandbox);
    if (existing != nullptr) return existing;
    MalValue roots[] = {sandbox, vm_slot(callee, VM_SLOT_CONTEXT_BRAND)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalRealm *realm = mal_realm_create(vm, node_vm_install_context, &roots[0]);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_gc_unroot(&root);
        return nullptr;
    }
    vm_define_private_state(roots[0], roots[1], mal_realm_global(realm));
    mal_gc_unroot(&root);
    return realm;
}

static MalRealm *vm_require_context(MalVm *vm, MalValue callee, MalValue value) {
    if (!vm_require_object(vm, value)) return nullptr;
    MalRealm *realm = vm_context_realm(vm, callee, value);
    if (realm == nullptr) {
        mal_node_throw_invalid_arg_type(vm, "contextifiedObject", "an vm.Context", value);
    }
    return realm;
}
#endif

// `context` and `script` must be rooted by the caller.
static MalValue vm_run_script_in_context_arg(
    MalVm *vm, MalValue callee, MalValue context, MalValue script, MalScriptLoader loader, bool create) {
#if MAL_REALMS
    MalRealm *realm = create ? vm_contextify(vm, callee, context)
                             : vm_require_context(vm, callee, context);
    if (realm == nullptr) return mal_value_new_undefined();
    MalRealm *caller_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, realm);
    MalValue result = vm_run_script(vm, script, loader);
    mal_vm_realm_switch_to(vm, caller_realm);
    return result;
#else
    (void) callee;
    (void) context;
    (void) script;
    (void) loader;
    (void) create;
    vm_throw_requires_realms(vm);
    return mal_value_new_undefined();
#endif
}

// Node's runInNewContext/createContext default the sandbox to a fresh object.
static bool vm_new_context_object(MalVm *vm, MalValue *context) {
    if (mal_value_is_undefined(*context)) {
        *context = mal_value_from_object(mal_intrinsic_new_object(vm));
        return true;
    }
    return vm_require_object(vm, *context);
}

static MalValue node_vm_run_in_this_context(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    MalValue roots[] = {vm_arg(args, argc, 0), vm_arg(args, argc, 1)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalScriptLoader loader;
    if (vm_compile_code(vm, &roots[0], roots[1], callee, &loader, false))
        result = vm_run_script(vm, roots[0], loader);
    mal_gc_unroot(&root);
    return result;
}

static MalValue node_vm_run_in_context(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    MalValue roots[] = {vm_arg(args, argc, 0), vm_arg(args, argc, 1), vm_arg(args, argc, 2)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalScriptLoader loader;
#if MAL_REALMS
    if (vm_require_context(vm, callee, roots[1]) == nullptr) goto done;
#endif
    if (!vm_compile_code(vm, &roots[0], roots[2], callee, &loader, false)) goto done;
    result = vm_run_script_in_context_arg(vm, callee, roots[1], roots[0], loader, false);
done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue node_vm_run_in_new_context(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    MalValue roots[] = {vm_arg(args, argc, 0), vm_arg(args, argc, 1), vm_arg(args, argc, 2)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalScriptLoader loader;
    if (!vm_new_context_object(vm, &roots[1])) goto done;
    if (!vm_compile_code(vm, &roots[0], roots[2], callee, &loader, false)) goto done;
    result = vm_run_script_in_context_arg(vm, callee, roots[1], roots[0], loader, true);
done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue node_vm_create_context(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    MalValue context = vm_arg(args, argc, 0);
    MalRootSpan root;
    mal_gc_root(&root, &context, 1);
    MalValue result = mal_value_new_undefined();
    if (!vm_new_context_object(vm, &context)) goto done;
#if MAL_REALMS
    if (vm_contextify(vm, callee, context) == nullptr) goto done;
    result = context;
#else
    (void) callee;
    vm_throw_requires_realms(vm);
#endif
done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue node_vm_is_context(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    MalValue value = vm_arg(args, argc, 0);
    if (!vm_require_object(vm, value)) return mal_value_new_undefined();
#if MAL_REALMS
    return mal_value_new_boolean(vm_context_realm(vm, callee, value) != nullptr);
#else
    (void) callee;
    return mal_value_new_boolean(false);
#endif
}

static MalValue node_vm_compile_function(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    MalValue code = vm_arg(args, argc, 0);
    MalValue params = vm_arg(args, argc, 1);
    MalValue options = vm_arg(args, argc, 2);
    if (!mal_value_is_string(code)) {
        mal_node_throw_invalid_arg_type(vm, "code", "of type string", code);
        return mal_value_new_undefined();
    }
    if (!mal_value_is_undefined(params) && !mal_value_is_array_object(params)) {
        mal_node_throw_invalid_arg_type(vm, "params", "an instance of Array", params);
        return mal_value_new_undefined();
    }
    u32 param_count = mal_value_is_undefined(params)
        ? 0
        : mal_array_object_length(mal_value_to_array_object(params));
    MalValue *pieces = calloc((usize) param_count + 1, sizeof(MalValue));
    if (pieces == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    for (u32 i = 0; i <= param_count; i++) pieces[i] = mal_value_new_undefined();
    MalValue roots[] = {code, params, options, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalRootSpan pieces_root;
    mal_gc_root(&pieces_root, pieces, (i32) param_count + 1);
    MalValue result = mal_value_new_undefined();

    for (u32 i = 0; i < param_count; i++) {
        mal_array_object_dense_get(mal_value_to_array_object(roots[1]), i, &pieces[i]);
        if (!mal_value_is_string(pieces[i])) {
            char name[32];
            snprintf(name, sizeof name, "params[%u]", i);
            mal_node_throw_invalid_arg_type(vm, name, "of type string", pieces[i]);
            goto done;
        }
    }
    pieces[param_count] = roots[0];

    MalScriptLoader loader;
    if (!vm_script_loader(vm, roots[2], callee, &loader)) goto done;
    if (mal_value_is_object(roots[2])
        && !mal_vm_get_property(
            vm, roots[2], mal_intrinsic_string_key(vm, "parsingContext"), &roots[3])) {
        goto done;
    }
#if MAL_REALMS
    MalRealm *caller_realm = vm->current_realm;
    MalRealm *realm = caller_realm;
    if (!mal_value_is_undefined(roots[3])) {
        realm = vm_require_context(vm, callee, roots[3]);
        if (realm == nullptr) goto done;
    }
    mal_vm_realm_switch_to(vm, realm);
    MalValue constructor = vm->intrinsics[MAL_INTRINSIC_FUNCTION_CONSTRUCTOR];
    result = vm->runtime_source != nullptr
        ? vm->runtime_source->function(vm, pieces, (i32) param_count + 1,
            MAL_DYNAMIC_FUNCTION_NORMAL, mal_value_new_undefined(), constructor, loader)
        : mal_vm_construct_function(vm, pieces, (i32) param_count + 1,
            MAL_DYNAMIC_FUNCTION_NORMAL, mal_value_new_undefined(), constructor);
    mal_vm_realm_switch_to(vm, caller_realm);
#else
    if (!mal_value_is_undefined(roots[3])) {
        vm_throw_requires_realms(vm);
        goto done;
    }
    result = mal_vm_construct_function(
        vm, pieces, (i32) param_count + 1, MAL_DYNAMIC_FUNCTION_NORMAL,
        mal_value_new_undefined(), vm->intrinsics[MAL_INTRINSIC_FUNCTION_CONSTRUCTOR]);
#endif

done:
    mal_gc_unroot(&pieces_root);
    mal_gc_unroot(&root);
    free(pieces);
    return result;
}

static MalValue node_vm_script_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Class constructor Script cannot be invoked without 'new'");
        return mal_value_new_undefined();
    }
    // The last two become the script's private state: what to run, and its loader.
    MalValue roots[] = {
        new_target, mal_value_new_undefined(), vm_arg(args, argc, 0), vm_arg(args, argc, 1)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalScriptLoader loader;
    if (!vm_compile_code(vm, &roots[2], roots[3], callee, &loader, true)) goto done;
    roots[3] = mal_value_from_i32(loader);
    MalObject *prototype;
    if (!mal_vm_get_prototype_from_constructor(
            vm, roots[0], MAL_INTRINSIC_OBJECT_PROTOTYPE, &prototype)) {
        goto done;
    }
    roots[1] = mal_value_from_object(mal_object_new(&vm->heap, prototype));
    MalValue state = mal_value_from_array_object(
        mal_array_object_new_from_values(&vm->heap, nullptr, &roots[2], 2));
    vm_define_private_state(roots[1], vm_slot(callee, VM_SLOT_SCRIPT_BRAND), state);
    result = roots[1];
done:
    mal_gc_unroot(&root);
    return result;
}

/* What a `vm.Script` runs, or undefined with a pending throw for another receiver. */
static MalValue vm_script_of(
    MalVm *vm, MalValue receiver, MalValue callee, const char *method, MalScriptLoader *loader) {
    MalValue state = vm_private_state(receiver, vm_slot(callee, VM_SLOT_SCRIPT_BRAND));
    if (mal_value_is_undefined(state)) {
        char message[96];
        snprintf(message, sizeof message, "Script.prototype.%s called on an incompatible receiver", method);
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message);
        return state;
    }
    const MalValue *fields = mal_value_to_array_object(state)->elements;
    *loader = (MalScriptLoader) mal_value_to_i32(fields[1]);
    return fields[0];
}

static MalValue node_vm_script_run_in_this_context(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    MalScriptLoader loader;
    MalValue script = vm_script_of(vm, receiver, callee, "runInThisContext", &loader);
    if (mal_value_is_undefined(script)) return script;
    return vm_run_script(vm, script, loader);
}

static MalValue vm_script_run_in(MalVm *vm, MalValue receiver, MalValue context,
    MalValue callee, const char *method, bool create) {
    MalScriptLoader loader;
    MalValue roots[] = {vm_script_of(vm, receiver, callee, method, &loader), context};
    if (mal_value_is_undefined(roots[0])) return roots[0];
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    if (!create || vm_new_context_object(vm, &roots[1]))
        result = vm_run_script_in_context_arg(vm, callee, roots[1], roots[0], loader, create);
    mal_gc_unroot(&root);
    return result;
}

static MalValue node_vm_script_run_in_context(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    return vm_script_run_in(vm, receiver, vm_arg(args, argc, 0), callee, "runInContext", false);
}

static MalValue node_vm_script_run_in_new_context(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    return vm_script_run_in(vm, receiver, vm_arg(args, argc, 0), callee, "runInNewContext", true);
}

static MalValue node_vm_script_create_cached_data(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    MalScriptLoader loader;
    if (mal_value_is_undefined(vm_script_of(vm, receiver, callee, "createCachedData", &loader))) {
        return mal_value_new_undefined();
    }
    mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
        "Script cached data production is not implemented", "ERR_NOT_IMPLEMENTED");
    return mal_value_new_undefined();
}

static MalValue node_vm_create_script(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    MalValue script_constructor = vm_slot(callee, VM_SLOT_COUNT);
    return node_vm_script_constructor(vm, mal_value_new_undefined(), args, argc,
        script_constructor, script_constructor);
}

enum {
    INSTALL_MODULE,
    INSTALL_CONTEXT_BRAND,
    INSTALL_SCRIPT_BRAND,
    INSTALL_DEFAULT_LOADER,
    INSTALL_SCRIPT_CTOR,
    INSTALL_SCRIPT_PROTO,
    INSTALL_TEMP,
    INSTALL_ROOT_COUNT,
};

static MalValue vm_define_function(
    MalVm *vm, MalValue *roots, MalValue target, const char *name, i32 length,
    MalNativeFunctionCallback callback, i32 extra_slots) {
    // A class method is hidden; the module is an object literal.
    MalPropertyFlags flags = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE
        | (target == roots[INSTALL_MODULE] ? MAL_PROPERTY_ENUMERABLE : MAL_PROPERTY_NONE);
    MalValue slots[VM_SLOT_COUNT + 1] = {
        roots[INSTALL_CONTEXT_BRAND], roots[INSTALL_SCRIPT_BRAND],
        roots[INSTALL_DEFAULT_LOADER], roots[INSTALL_SCRIPT_CTOR]};
    roots[INSTALL_TEMP] = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots_arity(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) name), length, callback,
            slots, VM_SLOT_COUNT + extra_slots));
    mal_intrinsic_define_data(vm, mal_value_to_object(target), (const byte *) name,
        roots[INSTALL_TEMP], flags);
    return roots[INSTALL_TEMP];
}

static void vm_install_module(MalVm *vm, MalValue *roots) {
    roots[INSTALL_CONTEXT_BRAND] = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
    roots[INSTALL_SCRIPT_BRAND] = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
    roots[INSTALL_DEFAULT_LOADER] = mal_value_from_symbol(mal_symbol_new(
        &vm->heap, mal_intrinsic_ascii(vm, "vm_dynamic_import_main_context_default")));
#if MAL_REALMS
    mal_node_vm_context_register();
#endif
    roots[INSTALL_MODULE] = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalValue module = roots[INSTALL_MODULE];

    roots[INSTALL_SCRIPT_CTOR] = vm_define_function(
        vm, roots, module, "Script", 1, node_vm_script_constructor, 0);
    mal_native_function_object_set_constructor(
        mal_value_to_native_function_object(roots[INSTALL_SCRIPT_CTOR]));
    roots[INSTALL_SCRIPT_PROTO] = mal_value_from_object(mal_intrinsic_new_object(vm));
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[INSTALL_SCRIPT_CTOR]),
        (const byte *) "prototype", roots[INSTALL_SCRIPT_PROTO], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[INSTALL_SCRIPT_PROTO]),
        (const byte *) "constructor", roots[INSTALL_SCRIPT_CTOR],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    MalValue prototype = roots[INSTALL_SCRIPT_PROTO];
    vm_define_function(vm, roots, prototype, "runInThisContext", 1,
        node_vm_script_run_in_this_context, 0);
    vm_define_function(vm, roots, prototype, "runInContext", 2,
        node_vm_script_run_in_context, 0);
    vm_define_function(vm, roots, prototype, "runInNewContext", 2,
        node_vm_script_run_in_new_context, 0);
    vm_define_function(vm, roots, prototype, "createCachedData", 0,
        node_vm_script_create_cached_data, 0);

    vm_define_function(vm, roots, module, "compileFunction", 2, node_vm_compile_function, 0);
    vm_define_function(vm, roots, module, "createContext", 0, node_vm_create_context, 0);
    vm_define_function(vm, roots, module, "createScript", 2, node_vm_create_script, 1);
    vm_define_function(vm, roots, module, "isContext", 1, node_vm_is_context, 0);
    vm_define_function(vm, roots, module, "runInContext", 3, node_vm_run_in_context, 0);
    vm_define_function(vm, roots, module, "runInNewContext", 3, node_vm_run_in_new_context, 0);
    vm_define_function(vm, roots, module, "runInThisContext", 2, node_vm_run_in_this_context, 0);

    roots[INSTALL_TEMP] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    MalValue constants = roots[INSTALL_TEMP];
    mal_intrinsic_define_data(vm, mal_value_to_object(module), (const byte *) "constants",
        constants, MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE | MAL_PROPERTY_ENUMERABLE);
    mal_intrinsic_define_data(vm, mal_value_to_object(constants),
        (const byte *) "USE_MAIN_CONTEXT_DEFAULT_LOADER", roots[INSTALL_DEFAULT_LOADER],
        MAL_PROPERTY_ENUMERABLE);
    mal_intrinsic_define_data(vm, mal_value_to_object(constants),
        (const byte *) "DONT_CONTEXTIFY", mal_value_from_symbol(mal_symbol_new(
            &vm->heap, mal_intrinsic_ascii(vm, "vm_context_no_contextify"))), MAL_PROPERTY_ENUMERABLE);
}

void mal_host_install_node_vm(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    if (mal_node_module_install_cached(vm, "node:vm", slots, count)) return;
    (void) launch;
    MalValue module = vm->intrinsics[MAL_INTRINSIC_NODE_VM_MODULE];
    if (mal_value_is_undefined(module)) {
        MalValue roots[INSTALL_ROOT_COUNT];
        for (i32 i = 0; i < INSTALL_ROOT_COUNT; i++) roots[i] = mal_value_new_undefined();
        MalRootSpan root;
        mal_gc_root(&root, roots, INSTALL_ROOT_COUNT);
        vm_install_module(vm, roots);
        module = roots[INSTALL_MODULE];
        vm->intrinsics[MAL_INTRINSIC_NODE_VM_MODULE] = module;
        mal_gc_unroot(&root);
    }
    MAL_NODE_MODULE_PUBLISH(vm, "node:vm", slots, count, module, node_vm);
}
