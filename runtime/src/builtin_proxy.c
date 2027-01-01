#include "builtin_proxy.h"

#include "function_object.h"
#include "heap_string.h"
#include "intrinsics.h"
#include "object_ops.h"
#include "proxy_object.h"
#include "value.h"
#include "vm.h"
#include "vm_ops.h"

// Slot carried by a revocation function: the proxy it revokes (set to undefined
// after the first call so a re-invocation is a no-op).
#define MAL_PROXY_REVOKE_SLOT_PROXY 0

static MalValue mal_builtin_proxy_arg(const MalValue *args, i32 arg_count, i32 index) {
    return index < arg_count ? args[index] : mal_value_new_undefined();
}

// ProxyCreate(target, handler): both must be objects. Returns the proxy value,
// or undefined with a pending TypeError.
static MalValue mal_builtin_proxy_create(MalVm *vm, MalValue target, MalValue handler) {
    if (!mal_value_is_object(target) || !mal_value_is_object(handler)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot create proxy with a non-object as target or handler");
        return mal_value_new_undefined();
    }
    return mal_value_from_proxy_object(mal_proxy_object_new(vm, target, handler));
}

static MalValue mal_builtin_proxy_constructor(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) callee;
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Constructor Proxy requires 'new'");
        return mal_value_new_undefined();
    }
    return mal_builtin_proxy_create(vm, mal_builtin_proxy_arg(args, arg_count, 0), mal_builtin_proxy_arg(args, arg_count, 1));
}

static MalValue mal_builtin_proxy_revoke(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) args;
    (void) arg_count;
    (void) new_target;
    MalNativeFunctionObject *self = mal_value_to_native_function_object(callee);
    MalValue proxy_value = mal_native_function_object_get_slot(self, MAL_PROXY_REVOKE_SLOT_PROXY);
    if (mal_value_is_proxy_object(proxy_value)) {
        MalProxyObject *proxy = mal_value_to_proxy_object(proxy_value);
        proxy->revoked = true;
        // SATB: revoke drops the traced target/handler edges; shade the old values.
        mal_gc_write_barrier(proxy->target);
        mal_gc_write_barrier(proxy->handler);
        proxy->target = mal_value_new_null();
        proxy->handler = mal_value_new_null();
        mal_native_function_object_set_slot(self, MAL_PROXY_REVOKE_SLOT_PROXY, mal_value_new_undefined());
    }
    return mal_value_new_undefined();
}

static MalValue mal_builtin_proxy_revocable(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    MalValue proxy_value = mal_builtin_proxy_create(vm, mal_builtin_proxy_arg(args, arg_count, 0), mal_builtin_proxy_arg(args, arg_count, 1));
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }

    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalString *name = mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_EMPTY);
    MalNativeFunctionObject *revoke;
    if (vm->proxy_revoke_shape != nullptr) {
        revoke = mal_native_function_object_new_shaped(&vm->heap, function_prototype, name, 0,
            mal_builtin_proxy_revoke, &proxy_value, 1, vm->proxy_revoke_shape, nullptr);
    } else {
        revoke = mal_native_function_object_new_with_slots(
            &vm->heap, function_prototype, name, mal_builtin_proxy_revoke, &proxy_value, 1);
        vm->proxy_revoke_shape = mal_object_shape(&revoke->object);
    }

    if (vm->proxy_revocable_result_shape == nullptr) {
        MalString *keys[2] = {
            mal_intrinsic_ascii(vm, "proxy"),
            mal_intrinsic_ascii(vm, "revoke"),
        };
        vm->proxy_revocable_result_shape = mal_shape_from_string_keys(&vm->heap, keys, 2);
    }
    MalValue values[2] = {
        proxy_value,
        mal_value_from_native_function_object(revoke),
    };
    // Allocation cannot collect before the local value pair is copied into the cell.
    return mal_value_from_object(mal_object_new_shaped(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]),
        vm->proxy_revocable_result_shape,
        values,
        2));
}

MAL_DEFINE_NATIVE_LEAF(mal_builtin_proxy_revocable_direct_entry, 2,
    mal_value_is_object(first) && mal_value_is_object(second))

void mal_builtin_proxy_install(MalVm *vm) {
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, "Proxy"),
        2,
        mal_builtin_proxy_constructor
    );
    mal_native_function_object_set_constructor(constructor);
    vm->intrinsics[MAL_INTRINSIC_PROXY_CONSTRUCTOR] = mal_value_from_native_function_object(constructor);

    // Proxy.revocable(target, handler).
    mal_intrinsic_define_direct_method(vm, (MalObject *) constructor, "revocable", 2, mal_builtin_proxy_revocable,
        mal_builtin_proxy_revocable_direct_entry);
}
