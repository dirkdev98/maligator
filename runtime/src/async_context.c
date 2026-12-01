#include "async_context.h"

#include <limits.h>

#include "object_ops.h"
#include "function_object.h"
#include "intrinsics.h"
#include "value_ops.h"
#include "vm.h"
#include "vm_ops.h"

MalAsyncLocalStorageState *mal_async_local_storage_state_new(MalVm *vm) {
    MalAsyncLocalStorageState *state = mal_heap_alloc(
        &vm->heap, sizeof(MalAsyncLocalStorageState),
        MAL_HEAP_ASYNC_LOCAL_STORAGE_STATE);
    state->generation = 0;
    state->default_value = mal_value_new_undefined();
    state->name = mal_value_new_undefined();
    state->enabled = false;
    return state;
}

MalAsyncResourceState *mal_async_resource_state_new(MalVm *vm) {
    MalAsyncResourceState *state = mal_heap_alloc(
        &vm->heap, sizeof(MalAsyncResourceState), MAL_HEAP_ASYNC_RESOURCE_STATE);
    state->async_id = vm->async_next_id++;
    state->trigger_async_id = vm->async_execution.id;
    state->context = vm->async_context;
    return state;
}

static MalAsyncResourceState *mal_async_identity(MalVm *vm, MalValue object) {
    MalValue value;
    return mal_value_is_object(object) && mal_object_get_private(mal_value_to_object(object),
            mal_value_to_symbol(vm->async_resource_key), &value)
        ? mal_async_resource_state_from_value(value) : nullptr;
}

static MalAsyncResourceState *mal_async_attach_identity(MalVm *vm, MalValue resource) {
    MalAsyncResourceState *state = mal_async_resource_state_new(vm);
    // Promise jobs already retain the AsyncLocalStorage context of registration.
    state->context = nullptr;
    MalValue cell = mal_value_from_heap(&state->header);
    MalRootSpan root;
    mal_gc_root(&root, &cell, 1);
    mal_object_add_private(mal_value_to_object(resource), mal_key_from_value(vm->async_resource_key), cell);
    mal_gc_unroot(&root);
    return state;
}

void mal_async_emit_init(MalVm *vm, const char *type, MalAsyncExecution execution) {
    MalValue args[] = {mal_value_from_f64((f64) execution.id), MAL_VALUE_UNDEFINED,
        mal_value_from_f64((f64) execution.trigger), execution.resource};
    MalRootSpan root;
    mal_gc_root(&root, args, countof(args));
    args[1] = mal_value_from_string(mal_intrinsic_ascii(vm, type));
    vm->async_hook_emit(vm, HOOK_INIT, args, countof(args));
    mal_gc_unroot(&root);
}

void mal_async_promise_init(MalVm *vm, MalValue promise, MalValue parent) {
    MalValue roots[] = {promise, parent};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    u64 trigger = vm->async_execution.id;
    if (mal_value_is_promise_object(parent)) {
        MalAsyncResourceState *source = mal_async_identity(vm, parent);
        if (source == nullptr) {
            source = mal_async_attach_identity(vm, parent);
            source->trigger_async_id = 0;
        }
        trigger = source->async_id;
    }
    MalAsyncResourceState *state = mal_async_attach_identity(vm, promise);
    state->trigger_async_id = trigger;
    if (vm->async_hook_flags & (1u << HOOK_INIT))
        mal_async_emit_init(vm, "PROMISE", (MalAsyncExecution) {state->async_id, trigger, promise});
    mal_gc_unroot(&root);
}

void mal_async_resource_emit_id(MalVm *vm, MalAsyncHookEvent kind, u64 id) {
    if (!(vm->async_hook_flags & (1u << kind))) return;
    MalValue value = mal_value_from_f64((f64) id);
    vm->async_hook_emit(vm, kind, &value, 1);
}

void mal_async_promise_emit(MalVm *vm, MalValue promise, MalAsyncHookEvent kind) {
    MalRootSpan root;
    mal_gc_root(&root, &promise, 1);
    MalAsyncResourceState *state = mal_async_identity(vm, promise);
    if (state == nullptr) state = mal_async_attach_identity(vm, promise);
    mal_async_resource_emit_id(vm, kind, state->async_id);
    mal_gc_unroot(&root);
}

void mal_async_resource_enter(MalVm *vm, MalAsyncResourceScope *scope, MalValue resource) {
    scope->previous = vm->async_execution;
    mal_gc_root(&scope->root, &scope->previous.resource, 1);
    MalAsyncResourceState *state = mal_async_identity(vm, resource);
    if (state == nullptr) state = mal_async_attach_identity(vm, resource);
    vm->async_execution = (MalAsyncExecution) {state->async_id, state->trigger_async_id, resource};
    mal_async_resource_emit_id(vm, HOOK_BEFORE, state->async_id);
}

void mal_async_resource_leave(MalVm *vm, MalAsyncResourceScope *scope) {
    if (vm->async_execution.id != 0 && vm->completion.kind != MAL_COMPLETION_THROW)
        mal_async_resource_emit_id(vm, HOOK_AFTER, vm->async_execution.id);
    vm->async_execution = scope->previous;
    mal_gc_unroot(&scope->root);
}

void mal_async_call_resource(
    MalVm *vm, MalAsyncExecution execution, MalAsyncContext *context,
    MalValue callback, const MalValue *args, i32 argc
) {
    MalAsyncContextScope scope;
    mal_async_context_scope_enter(vm, &scope, context);
    MalAsyncExecution previous = vm->async_execution;
    MalRootSpan root;
    if (previous.id != 0) mal_gc_root(&root, &previous.resource, 1);
    if (!mal_value_is_undefined(execution.resource)) {
        vm->async_execution = execution;
        mal_async_resource_emit_id(vm, HOOK_BEFORE, execution.id);
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW)
        mal_vm_call_value(vm, callback, execution.resource, args, argc);
    if (!mal_value_is_undefined(execution.resource) && vm->completion.kind != MAL_COMPLETION_THROW)
        mal_async_resource_emit_id(vm, HOOK_AFTER, execution.id);
    vm->async_execution = previous;
    if (previous.id != 0) mal_gc_unroot(&root);
    mal_async_context_scope_exit(vm, &scope);
}

MalAsyncRunScopeState *mal_async_run_scope_state_new(
    MalVm *vm,
    MalAsyncLocalStorageState *storage,
    MalValue previous_store
) {
    MalAsyncRunScopeState *state = mal_heap_alloc(
        &vm->heap, sizeof(MalAsyncRunScopeState),
        MAL_HEAP_ASYNC_RUN_SCOPE_STATE);
    state->storage = storage;
    state->previous_store = previous_store;
    state->disposed = false;
    return state;
}

MalValue mal_async_internal_value(MalHeapHeader *cell) {
    return cell == nullptr ? mal_value_new_undefined() : mal_value_from_heap(cell);
}

MalAsyncLocalStorageState *mal_async_local_storage_state_from_value(MalValue value) {
    return mal_value_is_heap_type(value, MAL_HEAP_ASYNC_LOCAL_STORAGE_STATE)
        ? (MalAsyncLocalStorageState *) mal_value_to_heap(value)
        : nullptr;
}

MalAsyncResourceState *mal_async_resource_state_from_value(MalValue value) {
    return mal_value_is_heap_type(value, MAL_HEAP_ASYNC_RESOURCE_STATE)
        ? (MalAsyncResourceState *) mal_value_to_heap(value)
        : nullptr;
}

MalAsyncRunScopeState *mal_async_run_scope_state_from_value(MalValue value) {
    return mal_value_is_heap_type(value, MAL_HEAP_ASYNC_RUN_SCOPE_STATE)
        ? (MalAsyncRunScopeState *) mal_value_to_heap(value)
        : nullptr;
}

MalAsyncContext *mal_async_context_capture(const MalVm *vm) {
    return vm->async_context;
}

MalAsyncContext *mal_async_context_push(
    MalVm *vm,
    MalAsyncLocalStorageState *storage,
    MalValue store,
    bool has_store
) {
    MalAsyncContext *context = mal_heap_alloc(
        &vm->heap, sizeof(MalAsyncContext), MAL_HEAP_ASYNC_CONTEXT);
    context->parent = vm->async_context;
    context->storage = storage;
    context->store = store;
    context->generation = storage->generation;
    context->has_store = has_store;
    return context;
}

bool mal_async_context_lookup(
    const MalVm *vm,
    const MalAsyncLocalStorageState *storage,
    MalValue *store
) {
    if (!storage->enabled) {
        return false;
    }
    for (MalAsyncContext *context = vm->async_context;
         context != nullptr; context = context->parent) {
        if (context->storage != storage) {
            continue;
        }
        if (context->generation != storage->generation || !context->has_store) {
            return false;
        }
        *store = context->store;
        return true;
    }
    return false;
}

void mal_async_context_scope_enter(
    MalVm *vm, MalAsyncContextScope *scope, MalAsyncContext *context) {
    scope->previous = vm->async_context;
    scope->rooted = scope->previous != nullptr || context != nullptr;
    if (!scope->rooted) {
        return;
    }
    scope->roots[0] = mal_async_internal_value((MalHeapHeader *) scope->previous);
    scope->roots[1] = mal_async_internal_value((MalHeapHeader *) context);
    mal_gc_root(&scope->root, scope->roots, countof(scope->roots));
    vm->async_context = context;
}

void mal_async_context_scope_exit(MalVm *vm, MalAsyncContextScope *scope) {
    // An unrooted scope entered from a null context still restores it: the
    // callback may have installed one with enterWith().
    vm->async_context = scope->previous;
    if (scope->rooted) {
        mal_gc_unroot(&scope->root);
    }
}

static MalValue mal_async_bound_callback_call(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    MalValue callback = mal_native_function_object_get_slot(function, 0);
    MalValue raw_context = mal_native_function_object_get_slot(function, 1);
    MalAsyncContext *context = mal_value_is_heap_type(
        raw_context, MAL_HEAP_ASYNC_CONTEXT)
        ? (MalAsyncContext *) mal_value_to_heap(raw_context)
        : nullptr;
    MalAsyncContextScope scope;
    mal_async_context_scope_enter(vm, &scope, context);
    MalCompletion completion =
        mal_vm_call_value(vm, callback, receiver, args, argc);
    mal_async_context_scope_exit(vm, &scope);
    return completion.value;
}

MalValue mal_async_context_bind_callback(
    MalVm *vm, MalValue callback, MalAsyncContext *context) {
    i32 length = 0;
    MalValue raw_length;
    if (!mal_vm_get_property(
            vm, callback, mal_intrinsic_string_key(vm, "length"), &raw_length)) {
        return mal_value_new_undefined();
    }
    if (mal_ops_is_number(raw_length)) {
        f64 number =
            mal_ops_number_to_integer_or_infinity(mal_ops_to_number(raw_length));
        if (number > 0) {
            length = number >= INT_MAX ? INT_MAX : (i32) number;
        }
    }
    MalValue slots[] = {
        callback, mal_async_internal_value((MalHeapHeader *) context)};
    return mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots_arity(
            &vm->heap,
            mal_value_to_object(
                vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, "bound"), length,
            mal_async_bound_callback_call, slots, countof(slots)));
}
