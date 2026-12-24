#include "node_https.h"
#include "node_http.h"
#include "node_module.h"
#include "http_client.h"
#include "host.h"

#include <string.h>
#include <stdio.h>
#include <stdlib.h>
#include "node_buffer.h"
#include "node_events.h"
#include "value_ops.h"

#include "function_object.h"
#include "gc.h"
#include "intrinsics.h"
#include "mal_tls.h"
#include "array_object.h"
#include "node_net.h"
#include "node_tls.h"
#include "object.h"
#include "object_ops.h"
#include "vm_ops.h"

#define HTTPS_VISIBLE \
    (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE)

bool mal_node_https_validate_options(MalVm *vm, MalValue options) {
    if (!mal_value_is_object(options)) return true;
    // The Agent owns resumption, so an explicit `session` is refused; null is Node's "none".
    static const char *unsupported[] = {
        "secureContext", "secureOptions", "dhparam",
        "ALPNProtocols", "session", "clientCertEngine", "privateKeyIdentifier",
        "privateKeyEngine", "crl", "requestOCSP",
        "psk", "pskCallback", "sessionIdContext", "localPort",
    };
    for (usize i = 0; i < countof(unsupported); i++) {
        MalValue value;
        if (!mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, unsupported[i]), &value)) return false;
        if (!mal_value_is_undefined(value) && !(mal_value_is_null(value) && !strcmp(unsupported[i], "session"))) {
            char message[128];
            snprintf(message, sizeof(message), "HTTPS option %s is not supported", unsupported[i]);
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message);
            return false;
        }
    }
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

typedef struct HttpsTicket {
    MalVm *vm;
    MalValue agent;
    MalValue key;
    MalValue checker;
    MalValue token;
    bool verified;
    const MalTlsTicket *ticket;
    struct HttpsTicket *next;
} HttpsTicket;

// The JS cache owns its Buffer. Sweep clears the weak association before any
// address can be reused. Rust destruction runs on the mutator outside GC.
static MAL_ISOLATE_LOCAL HttpsTicket *https_tickets;

static void https_ticket_sweep(MalVm *vm, void *data, bool (*live)(MalValue)) {
    (void)data;
    for (HttpsTicket *t = https_tickets; t != nullptr; t = t->next) {
        if (t->vm == vm && !mal_value_is_undefined(t->token)
            && (!live(t->agent) || !live(t->token) || !live(t->key) || !live(t->checker)))
            t->token = mal_value_new_undefined();
    }
}

static void https_tickets_release(MalVm *vm, MalValue token, bool all) {
    for (HttpsTicket **link = &https_tickets; *link != nullptr;) {
        HttpsTicket *t = *link;
        if (t->vm == vm && (all || t->token == token || mal_value_is_undefined(t->token))) {
            *link = t->next;
            mal_tls_ticket_free(t->ticket);
            free(t);
        } else link = &t->next;
    }
}

static void https_cleanup(MalVm *vm) {
    https_tickets_release(vm, mal_value_new_undefined(), true);
}

static MalValue https_data(MalVm *vm, MalValue object, const char *name) {
    if (!mal_value_is_object(object)) return mal_value_new_undefined();
    MalPropertyLookup field = mal_object_get_own(mal_value_to_object(object), mal_intrinsic_static_string_key(vm, name));
    return field.present ? field.desc.value : mal_value_new_undefined();
}

static MalValue https_cached_buffer(MalVm *vm, MalValue agent, MalValue key) {
    MalValue cache = https_data(vm, agent, "_sessionCache");
    MalValue map = https_data(vm, cache, "map");
    if (!mal_value_is_object(map) || !mal_value_is_string(key)) return mal_value_new_undefined();
    MalPropertyLookup found = mal_object_get_own(mal_value_to_object(map), mal_key_from_value(key));
    return found.present ? found.desc.value : mal_value_new_undefined();
}

static MalValue https_get_session(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void)nt; (void)callee;
    return argc ? https_cached_buffer(vm, receiver, args[0]) : mal_value_new_undefined();
}

static const MalTlsTicket *https_lookup_ticket(MalVm *vm, MalValue agent, MalValue key, MalValue checker, bool *verified) {
    if (mal_ops_to_number(https_data(vm, agent, "maxCachedSessions")) == 0) return nullptr;
    MalValue token = https_cached_buffer(vm, agent, key);
    if (mal_value_is_undefined(token)) return nullptr;
    for (HttpsTicket *t = https_tickets; t != nullptr; t = t->next)
        if (t->token == token && t->vm == vm && t->agent == agent && t->checker == checker
            && mal_ops_same_value(t->key, key)) {
            *verified = t->verified;
            return t->ticket;
        }
    return nullptr;
}

static MalValue https_cache_event(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void)receiver; (void)nt;
    MalNativeFunctionObject *listener = mal_value_to_native_function_object(callee);
    MalValue agent = mal_native_function_object_get_slot(listener, 0);
    MalValue key = mal_native_function_object_get_slot(listener, 1);
    MalValue cache = https_data(vm, agent, "_sessionCache");
    MalValue map = https_data(vm, cache, "map"), list = https_data(vm, cache, "list");
    MalValue undefined = mal_value_new_undefined();
    if (!mal_value_is_object(map) || !mal_value_is_array_object(list) || !argc) return undefined;
    MalArrayObject *order = mal_value_to_array_object(list);
    MalObject *entries = mal_value_to_object(map);
    MalKey map_key = mal_key_from_value(key);
    MalPropertyLookup old = mal_object_get_own(entries, map_key);
    bool closing = mal_value_is_truthy(mal_native_function_object_get_slot(listener, 2));
    double limit = mal_ops_to_number(https_data(vm, agent, "maxCachedSessions"));
    if ((closing && (!mal_value_is_truthy(args[0]) || !old.present)) || (!closing && limit == 0))
        return undefined;
    if (old.present) {
        for (u32 i = 0; i < mal_array_object_length(order); i++) {
            MalValue item;
            if (!mal_array_object_dense_get(order, i, &item) || !mal_ops_same_value(key, item)) continue;
            if (closing) mal_array_object_dense_splice(order, i, 1, nullptr, 0);
            // Keep the new ticket's exact key alive without advancing its FIFO position.
            else if (item != key) mal_array_object_set(order, mal_key_index(i), key);
            break;
        }
        if (closing || args[0] != old.desc.value) https_tickets_release(vm, old.desc.value, false);
        if (closing) {
            mal_object_delete_own(entries, map_key);
            return undefined;
        }
    } else {
        MalValue oldest;
        if (mal_array_object_length(order) >= limit && mal_array_object_dense_get(order, 0, &oldest)
            && mal_value_is_string(oldest)) {
            MalKey first = mal_key_from_value(oldest);
            MalPropertyLookup evicted = mal_object_get_own(entries, first);
            if (evicted.present) https_tickets_release(vm, evicted.desc.value, false);
            mal_object_delete_own(entries, first);
            mal_array_object_dense_shift(order);
        }
        mal_array_object_set(order, mal_key_index(mal_array_object_length(order)), key);
    }
    mal_object_set(entries, map_key, args[0]);
    return undefined;
}

static bool https_listen_session(MalVm *vm, MalValue socket, MalValue agent, MalValue key) {
    MalValue roots[3] = {mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    for (int close = 0; close <= 1; close++) {
        const char *event = close ? "close" : "session";
        MalValue slots[] = {agent, key, mal_value_new_boolean(close)};
        roots[0] = mal_value_from_string(mal_intrinsic_static_ascii(vm, event));
        roots[1] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_static_ascii(vm, event), 1, https_cache_event, slots, countof(slots)));
        if (!mal_vm_get_static(vm, socket, close ? "once" : "on", &roots[2])
            || mal_vm_call_value(vm, roots[2], socket, roots, 2).kind == MAL_COMPLETION_THROW) break;
    }
    mal_gc_unroot(&root);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

static void https_emit_ticket(MalVm *vm, MalValue socket, MalValue agent, MalValue key, MalValue checker,
    bool verified, MalHttpClientProgress *progress) {
    // The Buffer identifies this native session in this isolate. Rustls does not export its PSK.
    static MAL_ISOLATE_LOCAL u64 serial;
    const u64 id = ++serial;
    MalValue token = mal_node_buffer_encode_bytes(vm, (const byte *)&id, sizeof(id), mal_value_new_undefined(), true);
    MalRootSpan root;
    mal_gc_root(&root, &token, 1);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    https_tickets_release(vm, mal_value_new_undefined(), false);
    if (!mal_value_is_undefined(checker)) {
        HttpsTicket *entry = malloc(sizeof(*entry));
        if (entry == nullptr) { mal_vm_throw_allocation_error(vm); goto done; }
        *entry = (HttpsTicket){vm, agent, key, checker, token, verified, progress->ticket, https_tickets};
        https_tickets = entry;
        progress->ticket = nullptr;
    }
    mal_node_events_emit_named(vm, socket, "session", &token);
    if (https_cached_buffer(vm, agent, key) != token) https_tickets_release(vm, token, false);
done:
    mal_gc_unroot(&root);
}

const MalNodeHttpsSessions mal_node_https_sessions = {
    .lookup = https_lookup_ticket, .reused = mal_tls_session_reused, .listen = https_listen_session, .emit = https_emit_ticket,
};

static MalValue node_https_agent(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    if (argc > 0) {
        MalValue target = mal_value_is_undefined(new_target) ? callee : new_target;
        MalValue prototype = mal_vm_function_prototype(vm, target);
        MalValue factory;
        if (!mal_vm_get_static(vm, prototype, (const byte *) "createConnection", &factory)
            || (mal_node_http_default_factory(factory, true) && !mal_node_https_validate_options(vm, args[0])))
            return mal_value_new_undefined();
    }
    MalValue agent = mal_node_http_agent_constructor(vm, receiver, args, argc, new_target, callee);
    if (!mal_value_is_object(agent)) return agent;
    MalValue roots[] = {agent, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *object = mal_value_to_object(agent);
    mal_intrinsic_define_data(vm, object, "defaultPort", mal_value_from_i32(443), HTTPS_VISIBLE);
    mal_intrinsic_define_data(vm, object, "protocol",
        mal_value_from_string(mal_intrinsic_static_ascii(vm, "https:")), HTTPS_VISIBLE);
    MalValue limit = https_data(vm, https_data(vm, agent, "options"), "maxCachedSessions");
    mal_intrinsic_define_data(vm, object, "maxCachedSessions", mal_value_is_undefined(limit)
        ? mal_value_from_i32(100) : limit, HTTPS_VISIBLE);
    roots[1] = mal_value_from_object(mal_intrinsic_new_object(vm));
    roots[2] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[1]), "map", roots[2], HTTPS_VISIBLE);
    roots[2] = mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0));
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[1]), "list", roots[2], HTTPS_VISIBLE);
    mal_intrinsic_define_data(vm, object, "_sessionCache", roots[1], HTTPS_VISIBLE);
    mal_gc_unroot(&root);
    return agent;
}

static MalValue node_https_server_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver;
    MalValue target = mal_value_is_undefined(new_target) ? callee : new_target;
    MalValue options = argc > 0 && !mal_value_is_callable(args[0]) ? args[0] : mal_value_new_undefined();
    MalValue roots[] = {mal_vm_function_prototype(vm, target), options};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    MalCompletion server = mal_vm_construct_value(
        vm, vm->intrinsics[MAL_INTRINSIC_NODE_HTTP_SERVER_CONSTRUCTOR], args, argc);
    if (server.kind == MAL_COMPLETION_THROW) goto done;
    if (mal_value_is_object(roots[0])) {
        mal_object_set_prototype(mal_value_to_object(server.value), mal_value_to_object(roots[0]));
    }
    roots[0] = server.value;
    // http.Server always asks net.Server for half-open sockets. https.Server does not.
    MalValue half_open = mal_value_new_undefined();
    if (mal_value_is_object(roots[1]) && !mal_vm_get_static(vm, roots[1], "allowHalfOpen", &half_open)) goto done;
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), "allowHalfOpen",
        mal_value_new_boolean(mal_value_is_truthy(half_open)), HTTPS_VISIBLE);
    if (mal_node_tls_server_setup(vm, roots[0], roots[1])) result = roots[0];
done:
    mal_gc_unroot(&root);
    return result;
}

static MalValue node_https_create_server(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target;
    MalValue constructor = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalCompletion constructed = mal_vm_construct_value(vm, constructor, args, argc);
    return constructed.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : constructed.value;
}

static void node_https_install_server(MalVm *vm, MalObject *module) {
    MalValue roots[] = {
        mal_value_from_object(mal_object_new(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_NODE_HTTP_SERVER_PROTOTYPE]))),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[0]), (const byte *) "listen", 3,
        mal_node_https_server_listen);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[0]), (const byte *) "setSecureContext", 1,
        mal_node_tls_server_set_secure_context);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[0]), (const byte *) "addContext", 2,
        mal_node_tls_server_add_context);
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "Server"), 2, node_https_server_constructor);
    mal_native_function_object_set_constructor(constructor);
    roots[1] = mal_value_from_native_function_object(constructor);
    mal_object_set_prototype((MalObject *) constructor,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_NODE_HTTP_SERVER_CONSTRUCTOR]));
    mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) "prototype", roots[0], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "constructor", roots[1],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_data(vm, module, (const byte *) "Server", roots[1], HTTPS_VISIBLE);
    roots[2] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "createServer"), 2, node_https_create_server, &roots[1], 1));
    mal_intrinsic_define_data(vm, module, (const byte *) "createServer", roots[2], HTTPS_VISIBLE);
    mal_gc_unroot(&root);
}

void mal_host_install_node_https(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    (void) launch;
    if (mal_node_module_install_cached(vm, "node:https", slots, count)) return;
    if (!mal_vm_register_runtime_cleanup(vm, https_cleanup)) {
        mal_vm_throw_allocation_error(vm);
        return;
    }
    mal_gc_register_weak_source(https_ticket_sweep, nullptr);
    mal_host_install_node_http(vm, nullptr, 0, launch);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    mal_host_install_node_tls(vm, nullptr, 0, launch);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    enum {
        HTTPS_MODULE,
        HTTPS_AGENT_PROTOTYPE,
        HTTPS_AGENT,
        HTTPS_GLOBAL_AGENT,
        HTTPS_REQUEST,
        HTTPS_GET,
        HTTPS_ROOT_COUNT,
    };
    MalValue roots[HTTPS_ROOT_COUNT];
    for (usize i = 0; i < countof(roots); i++) roots[i] = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));

    roots[HTTPS_MODULE] = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalValue http_agent;
    mal_vm_get_static(vm, vm->intrinsics[MAL_INTRINSIC_NODE_HTTP_MODULE], (const byte *) "Agent", &http_agent);
    roots[HTTPS_AGENT_PROTOTYPE] = mal_value_from_object(mal_object_new(
        &vm->heap, mal_value_to_object(mal_vm_function_prototype(vm, http_agent))));
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[HTTPS_AGENT_PROTOTYPE]),
        (const byte *) "getName", 1, mal_node_https_agent_name);

    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[HTTPS_AGENT_PROTOTYPE]),
        "_getSession", 1, https_get_session);
    mal_node_http_install_connection_factory(vm, mal_value_to_object(roots[HTTPS_AGENT_PROTOTYPE]), true);

    MalNativeFunctionObject *agent = mal_native_function_object_new_arity(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "Agent"), 1, node_https_agent);
    mal_native_function_object_set_constructor(agent);
    mal_object_set_prototype((MalObject *) agent, mal_value_to_object(http_agent));
    roots[HTTPS_AGENT] = mal_value_from_native_function_object(agent);
    mal_intrinsic_define_data(vm, (MalObject *) agent, (const byte *) "prototype",
        roots[HTTPS_AGENT_PROTOTYPE], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(
        vm, mal_value_to_object(roots[HTTPS_AGENT_PROTOTYPE]),
        (const byte *) "constructor", roots[HTTPS_AGENT],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);

    roots[HTTPS_GLOBAL_AGENT] = mal_node_http_global_agent(vm, roots[HTTPS_AGENT]);
    roots[HTTPS_REQUEST] = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots_arity(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) "request"), 3,
            mal_node_https_request, roots + HTTPS_MODULE, 1));
    roots[HTTPS_GET] = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots_arity(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) "get"), 3,
            mal_node_https_get, roots + HTTPS_MODULE, 1));

    static const char *names[] = {"Agent", "globalAgent", "request", "get"};
    MalValue values[] = {
        roots[HTTPS_AGENT], roots[HTTPS_GLOBAL_AGENT],
        roots[HTTPS_REQUEST], roots[HTTPS_GET],
    };
    for (usize i = 0; i < countof(names); i++) {
        mal_intrinsic_define_data(
            vm, mal_value_to_object(roots[HTTPS_MODULE]),
            (const byte *) names[i], values[i], HTTPS_VISIBLE);
    }
    node_https_install_server(vm, mal_value_to_object(roots[HTTPS_MODULE]));
    mal_node_module_publish(vm, "node:https", slots, count, roots[HTTPS_MODULE]);
    mal_gc_unroot(&root);
}
