#include "node_vm_context.h"

#if MAL_REALMS

#include <pthread.h>

#include "array_object.h"
#include "builtin_object.h"
#include "function_object.h"
#include "gc.h"
#include "heap_symbol.h"
#include "intrinsics.h"
#include "object_ops.h"
#include "primordials.h"
#include "proxy_object.h"
#include "value_ops.h"
#include "vm_ops.h"

/*
 * A context's global object is a proxy cell whose target is the realm's plain global
 * object and whose handler is the sandbox. Its internal methods are native and combine
 * V8's handling of a global object with interceptors and the interceptors of Node's
 * node_contextify.cc, including the places where that departs from the specification:
 *
 * - The sandbox's prototype chain answers a read, but only its own properties exist for
 *   `in`, a strict assignment and a declaration.
 * - An exception of a sandbox getter counts as a missing property.
 * - An assignment reaches the sandbox first. The plain global object follows only for a
 *   name it has, which built-ins and `var` and function declarations give it, or for one
 *   the sandbox refuses.
 *
 * Proxies already leave every inline cache and every fast path of an ordinary object, so
 * these methods need no invalidation.
 */

/** The methods of ordinary proxies, or null ones in a program that has none. */
static MalProxyOperations proxies;

static bool pending(const MalVm *vm) {
    return vm->completion.kind == MAL_COMPLETION_THROW;
}

static bool is_accessor(const MalPropertyDesc *desc) {
    return (desc->flags & MAL_PROPERTY_ACCESSOR) != 0;
}

static bool is_read_only(const MalPropertyDesc *desc) {
    return !(desc->flags & (MAL_PROPERTY_ACCESSOR | MAL_PROPERTY_WRITABLE));
}

/* Whether the lock keeps a binding of the realm's own global object, so of its sandbox too. */
static bool is_locked_binding(
    const MalProxyObject *proxy, MalValue holder, const MalPropertyDesc *desc
) {
    return holder == proxy->target && mal_property_flags_locked_primordial(desc->flags);
}

/*
 * Moves the rooted `*holder` up its prototype chain to the first object that has `key`,
 * or to the first proxy, which has to answer itself. False when neither exists. A pending
 * throw also ends the search with true.
 */
static bool find_holder(MalVm *vm, MalValue *holder, MalKey key, MalPropertyDesc *desc) {
    while (mal_value_is_object(*holder)) {
        if (mal_value_is_proxy_object(*holder)) {
            if (!mal_value_is_context_global(*holder)) return true;
            // A lookup through a chain skips the interceptors of a context's global object.
            *holder = mal_value_to_proxy_object(*holder)->target;
            continue;
        }
        MalObject *object = mal_value_to_object(*holder);
        if (mal_value_heap_type(*holder) == MAL_HEAP_OBJECT) {
            // Nearly every sandbox and prototype, on the way to each built-in.
            MalPropertyLookup own = mal_object_get_own(object, key);
            if (own.present) {
                *desc = own.desc;
                desc->flags = mal_property_flags_shown(desc->flags);
                return true;
            }
        } else {
            bool present;
            if (!mal_vm_get_own_property(vm, *holder, key, &present, desc) || present) return true;
        }
        MalObject *prototype = mal_object_prototype(object);
        *holder = prototype != nullptr ? mal_value_from_object(prototype) : MAL_VALUE_NULL;
    }
    return false;
}

/* V8's GetRealNamedProperty: false for a name the chain of `start` does not have. */
static bool get_named(MalVm *vm, MalValue start, MalKey key, MalValue receiver, MalValue *out) {
    enum { HOLDER, TRAP };
    MalValue roots[] = {start, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalPropertyDesc desc;
    bool found;
    while ((found = find_holder(vm, &roots[HOLDER], key, &desc)) && !pending(vm)) {
        if (!mal_value_is_proxy_object(roots[HOLDER])) {
            (void) mal_vm_desc_read(vm, desc, receiver, out);
            break;
        }
        // Without a `get` trap the target decides whether the name exists. A trap has every name.
        MalProxyObject *proxy = mal_value_to_proxy_object(roots[HOLDER]);
        if (!proxy->revoked) {
            if (!mal_vm_get_property(vm, proxy->handler,
                    mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_PROXY_GET), &roots[TRAP])) break;
            if (mal_value_is_nil(roots[TRAP])) {
                roots[HOLDER] = proxy->target;
                continue;
            }
        }
        (void) mal_vm_get_property_with_receiver(vm, roots[HOLDER], key, receiver, out);
        break;
    }
    mal_gc_unroot(&span);
    return found;
}

/* V8's GetRealNamedPropertyAttributes, which also leaves the holder. A proxy has every name. */
static bool find_named(MalVm *vm, MalValue *holder, MalKey key, MalPropertyDesc *desc) {
    if (!find_holder(vm, holder, key, desc)) return false;
    if (pending(vm) || !mal_value_is_proxy_object(*holder)) return true;
    bool present;
    if (mal_vm_get_own_property(vm, *holder, key, &present, desc) && !present)
        *desc = mal_intrinsic_data_desc(MAL_VALUE_UNDEFINED, MAL_PROPERTY_WRITABLE);
    return true;
}

static bool call_setter(MalVm *vm, const MalPropertyDesc *desc, MalValue receiver, MalValue value) {
    if (!mal_value_is_callable(desc->setter)) return false;
    MalCompletion completion = mal_vm_call_value(vm, desc->setter, receiver, &value, 1);
    if (completion.kind != MAL_COMPLETION_NORMAL) vm->completion = completion;
    return completion.kind == MAL_COMPLETION_NORMAL;
}

/* The binding `key` reads, or false when the realm has none. */
static bool load_binding(
    MalVm *vm, MalProxyObject *proxy, MalKey key, MalValue receiver, MalValue *out
) {
    *out = MAL_VALUE_UNDEFINED;
    MalValue roots[] = {key.value, receiver, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    bool found = get_named(vm, proxy->handler, key, proxy->handler, out);
    if (found && pending(vm)) {
        if (mal_gc_terminating()) goto done;
        roots[2] = vm->completion.value;
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = MAL_VALUE_UNDEFINED};
        found = get_named(vm, proxy->target, key, receiver, out);
        if (found && !pending(vm))
            vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = roots[2]};
    } else if (!found) {
        found = get_named(vm, proxy->target, key, receiver, out);
    }
    if (found && !pending(vm) && *out == proxy->handler) *out = mal_value_from_proxy_object(proxy);
done:
    mal_gc_unroot(&span);
    return found;
}

static bool context_load(MalVm *vm, MalProxyObject *proxy, MalKey key, MalValue *out) {
    return load_binding(vm, proxy, key, mal_value_from_proxy_object(proxy), out);
}

static bool context_get(
    MalVm *vm, MalProxyObject *proxy, MalKey key, MalValue receiver, MalValue *out
) {
    if (!proxy->context_global) return proxies.get(vm, proxy, key, receiver, out);
    (void) load_binding(vm, proxy, key, receiver, out);
    return !pending(vm);
}

static bool context_get_own_property_descriptor(
    MalVm *vm, MalProxyObject *proxy, MalKey key, bool *present, MalPropertyDesc *desc
) {
    if (!proxy->context_global)
        return proxies.get_own_property_descriptor(vm, proxy, key, present, desc);
    MalRootSpan span;
    mal_gc_root(&span, &key.value, 1);
    bool ok = mal_vm_get_own_property(vm, proxy->handler, key, present, desc) &&
        (*present || mal_vm_get_own_property(vm, proxy->target, key, present, desc));
    mal_gc_unroot(&span);
    return ok;
}

static bool context_has(MalVm *vm, MalProxyObject *proxy, MalKey key) {
    if (!proxy->context_global) return proxies.has(vm, proxy, key);
    MalRootSpan span;
    mal_gc_root(&span, &key.value, 1);
    bool present;
    MalPropertyDesc desc;
    bool found = mal_vm_get_own_property(vm, proxy->handler, key, &present, &desc) &&
        (present || mal_vm_has_property(vm, proxy->target, key));
    mal_gc_unroot(&span);
    return found;
}

/*
 * Assigns to the sandbox unless either side makes the name read-only. True when an own
 * accessor of the sandbox took the value, which ends the assignment.
 */
static bool set_on_sandbox(MalVm *vm, MalProxyObject *proxy, MalKey key, MalValue value) {
    MalValue holder = proxy->target;
    MalRootSpan span;
    mal_gc_root(&span, &holder, 1);
    MalPropertyDesc desc;
    bool taken = false;
    bool shared = find_named(vm, &holder, key, &desc);
    if (pending(vm) ||
        (shared && (is_read_only(&desc) || is_locked_binding(proxy, holder, &desc)))) goto done;
    holder = proxy->handler;
    bool declared = find_named(vm, &holder, key, &desc);
    if (pending(vm) || (declared && is_read_only(&desc))) goto done;
    // Node keeps a new symbol to the realm's own global object.
    if (!declared && !shared && key.kind == MAL_KEY_SYMBOL) goto done;
    (void) mal_vm_set_property(vm, proxy->handler, key, value, proxy->handler);
    if (pending(vm) || !declared) goto done;
    bool present;
    taken = mal_vm_get_own_property(vm, proxy->handler, key, &present, &desc) && present &&
        is_accessor(&desc);
done:
    mal_gc_unroot(&span);
    return taken;
}

/* [[Set]] on the global object itself. The arguments are rooted. */
static bool assign(MalVm *vm, MalProxyObject *proxy, MalKey key, MalValue value) {
    MalValue receiver = mal_value_from_proxy_object(proxy);
    if (set_on_sandbox(vm, proxy, key, value)) return true;
    if (pending(vm)) return false;
    MalValue holder = proxy->target;
    MalRootSpan span;
    mal_gc_root(&span, &holder, 1);
    MalPropertyDesc desc;
    bool found = find_holder(vm, &holder, key, &desc);
    mal_gc_unroot(&span);
    if (pending(vm)) return false;
    if (found) {
        if (mal_value_is_proxy_object(holder))
            return mal_vm_set_property(vm, holder, key, value, receiver);
        if (is_accessor(&desc)) return call_setter(vm, &desc, receiver, value);
        if (holder == proxy->target)
            return mal_vm_set_property(vm, holder, key, value, holder);
        if (is_read_only(&desc)) return false;
    }
    bool present;
    if (!mal_vm_get_own_property(vm, proxy->handler, key, &present, &desc)) return false;
    if (present) return !is_accessor(&desc) && !is_read_only(&desc);
    desc = mal_intrinsic_data_desc(value,
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    return mal_object_define_own(mal_value_to_object(proxy->target), key, &desc) ==
        MAL_DEFINE_OWN_APPLIED;
}

/* [[Set]] of an object that inherits from the global object. The arguments are rooted. */
static bool assign_to_heir(
    MalVm *vm, MalProxyObject *proxy, MalKey key, MalValue value, MalValue receiver
) {
    bool present;
    MalPropertyDesc desc;
    if (!context_get_own_property_descriptor(vm, proxy, key, &present, &desc)) return false;
    if (!present) return mal_vm_set_property(vm, proxy->target, key, value, receiver);
    if (is_read_only(&desc)) return false;
    // The property hides what the prototype chain has, so the receiver gets its own, even
    // where the sandbox has a setter.
    MalValue hidden = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    MalRootSpan span;
    mal_gc_root(&span, &hidden, 1);
    bool stored = mal_vm_set_property(vm, hidden, key, value, receiver);
    mal_gc_unroot(&span);
    return stored;
}

static bool context_set(
    MalVm *vm, MalProxyObject *proxy, MalKey key, MalValue value, MalValue receiver
) {
    if (!proxy->context_global) return proxies.set(vm, proxy, key, value, receiver);
    MalValue roots[] = {key.value, value, receiver};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    bool stored = receiver == mal_value_from_proxy_object(proxy)
        ? assign(vm, proxy, key, value) : assign_to_heir(vm, proxy, key, value, receiver);
    mal_gc_unroot(&span);
    return stored;
}

static bool context_find_binding(MalVm *vm, MalProxyObject *proxy, MalKey key) {
    bool present;
    MalPropertyDesc desc;
    if (!context_get_own_property_descriptor(vm, proxy, key, &present, &desc)) return false;
    if (present) {
        if (is_read_only(&desc))
            mal_error_throw_refused(vm, mal_value_from_proxy_object(proxy), key, MAL_REFUSED_SET);
        return true;
    }
    // Of what the realm's own global object inherits, only an accessor takes the value.
    MalValue roots[] = {key.value, proxy->target};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    bool found = find_holder(vm, &roots[1], key, &desc) && !pending(vm) &&
        !mal_value_is_proxy_object(roots[1]) && is_accessor(&desc);
    mal_gc_unroot(&span);
    return found;
}

static bool context_delete(MalVm *vm, MalProxyObject *proxy, MalKey key) {
    if (!proxy->context_global) return proxies.delete(vm, proxy, key);
    MalRootSpan span;
    mal_gc_root(&span, &key.value, 1);
    bool deleted = mal_vm_delete_property(vm, proxy->handler, key) &&
        mal_vm_delete_property(vm, proxy->target, key);
    mal_gc_unroot(&span);
    return deleted;
}

static bool context_define_own_property_parsed(
    MalVm *vm, MalProxyObject *proxy, MalKey key, const MalPropertyDescriptorParse *parsed
) {
    if (!proxy->context_global) return proxies.define_own_property_parsed(vm, proxy, key, parsed);
    MalValue roots[] = {
        key.value, parsed->desc.value, parsed->desc.getter, parsed->desc.setter, proxy->target,
    };
    MalValue *holder = &roots[4];
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalPropertyDesc desc;
    bool defined = false;
    bool shared = find_named(vm, holder, key, &desc);
    if (pending(vm)) goto done;
    if (!shared || (!is_locked_binding(proxy, *holder, &desc) &&
                    (!is_read_only(&desc) || (desc.flags & MAL_PROPERTY_CONFIGURABLE)))) {
        defined = mal_builtin_object_define_own_property_parsed(vm, proxy->handler, key, parsed);
        if (defined || pending(vm)) goto done;
        // An ordinary sandbox refuses what its own property forbids, which is final, or any
        // new name, which the realm's own global object then takes.
        bool present = false;
        if (!mal_value_is_proxy_object(proxy->handler) &&
            (!mal_vm_get_own_property(vm, proxy->handler, key, &present, &desc) || present)) goto done;
    }
    defined = mal_builtin_object_define_own_property_parsed(vm, proxy->target, key, parsed);
done:
    mal_gc_unroot(&span);
    return defined;
}

static bool context_define_own_property(
    MalVm *vm, MalProxyObject *proxy, MalKey key, MalValue descriptor
) {
    if (!proxy->context_global) return proxies.define_own_property(vm, proxy, key, descriptor);
    MalRootSpan span;
    mal_gc_root(&span, &key.value, 1);
    MalPropertyDescriptorParse parsed;
    bool defined = mal_builtin_object_to_property_descriptor(vm, descriptor, &parsed) &&
        context_define_own_property_parsed(vm, proxy, key, &parsed);
    mal_gc_unroot(&span);
    return defined;
}

/* Lists indices, strings and symbols in that order, and in each the realm's names first. */
static bool context_own_property_keys(MalVm *vm, MalProxyObject *proxy, MalValue *keys_out) {
    if (!proxy->context_global) return proxies.own_property_keys(vm, proxy, keys_out);
    MalValue lists[] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, lists, countof(lists));
    bool ok = mal_vm_own_property_keys(vm, proxy->target, &lists[0]) &&
        mal_vm_own_property_keys(vm, proxy->handler, &lists[1]);
    if (!ok) goto done;
    MalArrayObject *merged = mal_intrinsic_new_array(vm, 0);
    lists[2] = mal_value_from_array_object(merged);
    MalObject *global = mal_value_to_object(proxy->target);
    static const MalKeyKind order[] = {MAL_KEY_INDEX, MAL_KEY_STRING, MAL_KEY_SYMBOL};
    for (usize group = 0; group < countof(order); group++) {
        for (usize side = 0; side < 2; side++) {
            MalArrayObject *list = mal_value_to_array_object(lists[side]);
            for (u32 index = 0; index < mal_array_object_length(list); index++) {
                MalValue name;
                MalKey key;
                mal_array_object_dense_get(list, index, &name);
                if (!mal_vm_value_to_property_key(vm, name, &key)) {
                    ok = false;
                    goto done;
                }
                if (key.kind != order[group] ||
                    (side == 1 && mal_object_get_own(global, key).present)) continue;
                mal_array_object_store(merged, mal_key_index(mal_array_object_length(merged)), name);
            }
        }
    }
    *keys_out = lists[2];
done:
    mal_gc_unroot(&span);
    return ok;
}

static bool context_get_prototype_of(MalVm *vm, MalProxyObject *proxy, MalValue *out) {
    if (!proxy->context_global) return proxies.get_prototype_of(vm, proxy, out);
    MalObject *prototype = mal_object_get_prototype(mal_value_to_object(proxy->target));
    *out = prototype != nullptr ? mal_value_from_object(prototype) : MAL_VALUE_NULL;
    return true;
}

static bool context_set_prototype_of(
    MalVm *vm, MalProxyObject *proxy, MalValue prototype, bool *success
) {
    if (!proxy->context_global) return proxies.set_prototype_of(vm, proxy, prototype, success);
    *success = mal_object_set_prototype(mal_value_to_object(proxy->target),
        mal_value_is_object(prototype) ? mal_value_to_object(prototype) : nullptr);
    return true;
}

static bool context_is_extensible(MalVm *vm, MalProxyObject *proxy, bool *extensible) {
    if (!proxy->context_global) return proxies.is_extensible(vm, proxy, extensible);
    *extensible = true;
    return true;
}

static bool context_prevent_extensions(MalVm *vm, MalProxyObject *proxy, bool *prevented) {
    if (!proxy->context_global) return proxies.prevent_extensions(vm, proxy, prevented);
    *prevented = false;
    return true;
}

static MalCompletion context_apply(
    MalVm *vm, MalProxyObject *proxy, MalValue this_value, const MalValue *args, i32 arg_count
) {
    if (!proxy->context_global) return proxies.apply(vm, proxy, this_value, args, arg_count);
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Value is not a function");
    return vm->completion;
}

static MalCompletion context_construct(
    MalVm *vm, MalProxyObject *proxy, const MalValue *args, i32 arg_count, MalValue new_target
) {
    if (!proxy->context_global) return proxies.construct(vm, proxy, args, arg_count, new_target);
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Value is not a constructor");
    return vm->completion;
}

static void declare_function(
    MalVm *vm, MalProxyObject *proxy, bool check, MalKey key, MalValue value, bool configurable
) {
    MalObject *global = mal_value_to_object(proxy->target);
    MalPropertyLookup shared = mal_object_get_own(global, key);
    if (shared.present && mal_property_flags_locked_primordial(shared.desc.flags)) {
        mal_primordials_throw_property_mutation(vm, "Cannot declare locked primordial binding '", key);
        return;
    }
    bool present;
    MalPropertyDesc desc;
    if (!context_get_own_property_descriptor(vm, proxy, key, &present, &desc)) return;
    bool fixed = present && !(desc.flags & MAL_PROPERTY_CONFIGURABLE);
    if (check) {
        if (fixed && (is_read_only(&desc) || !(desc.flags & MAL_PROPERTY_ENUMERABLE)))
            mal_vm_throw_error(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE,
                "Cannot redeclare a restricted global binding");
        return;
    }
    MalPropertyFlags flags = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE;
    if (configurable && !fixed) flags |= MAL_PROPERTY_CONFIGURABLE;
    if (set_on_sandbox(vm, proxy, key, value) || pending(vm)) return;
    desc = mal_intrinsic_data_desc(value, flags);
    (void) mal_object_define_own(global, key, &desc);
}

/*
 * A var exists on the realm's own global object until an assignment gives it to the
 * sandbox. A function is assigned to the sandbox by its declaration.
 */
static void context_declare(MalVm *vm, MalProxyObject *proxy, MalGlobalDeclaration step,
    MalKey key, MalValue value, bool configurable) {
    MalValue roots[] = {key.value, value};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalObject *global = mal_value_to_object(proxy->target);
    switch (step) {
    case MAL_GLOBAL_DECLARATION_VAR_CHECK:
        break;
    case MAL_GLOBAL_DECLARATION_VAR:
        if (!mal_object_get_own(global, key).present) {
            MalPropertyDesc desc = mal_intrinsic_data_desc(MAL_VALUE_UNDEFINED,
                MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE |
                    (configurable ? MAL_PROPERTY_CONFIGURABLE : MAL_PROPERTY_NONE));
            (void) mal_object_define_own(global, key, &desc);
        }
        break;
    case MAL_GLOBAL_DECLARATION_FUNCTION_CHECK:
    case MAL_GLOBAL_DECLARATION_FUNCTION:
        declare_function(
            vm, proxy, step == MAL_GLOBAL_DECLARATION_FUNCTION_CHECK, key, value, configurable);
        break;
    }
    mal_gc_unroot(&span);
}

static void context_throw_refused(MalVm *vm, MalProxyObject *proxy, MalKey key, MalRefusal refused) {
    if (proxy->context_global) mal_error_throw_refused(vm, proxy->handler, key, refused);
    else proxies.throw_refused(vm, proxy, key, refused);
}

static void register_operations(void) {
    proxies = mal_proxy_traps;
    mal_proxy_traps = (MalProxyOperations) {
        .get = context_get,
        .set = context_set,
        .has = context_has,
        .delete = context_delete,
        .get_own_property_descriptor = context_get_own_property_descriptor,
        .define_own_property = context_define_own_property,
        .define_own_property_parsed = context_define_own_property_parsed,
        .own_property_keys = context_own_property_keys,
        .get_prototype_of = context_get_prototype_of,
        .set_prototype_of = context_set_prototype_of,
        .is_extensible = context_is_extensible,
        .prevent_extensions = context_prevent_extensions,
        .apply = context_apply,
        .construct = context_construct,
        .throw_refused = context_throw_refused,
        .load_binding = context_load,
        .find_binding = context_find_binding,
        .declare_binding = context_declare,
    };
}

void mal_node_vm_context_register(void) {
    static pthread_once_t registered = PTHREAD_ONCE_INIT;
    if (pthread_once(&registered, register_operations) != 0) abort();
}

MalValue mal_node_vm_context_global_new(MalVm *vm, MalValue global, MalValue sandbox) {
    MalProxyObject *proxy = mal_heap_alloc(&vm->heap, sizeof(MalProxyObject), MAL_HEAP_PROXY_OBJECT);
    mal_object_init_deferred(&vm->heap, &proxy->object, nullptr);
    proxy->target = global;
    proxy->handler = sandbox;
    proxy->context_global = true;
    return mal_value_from_proxy_object(proxy);
}

#endif
