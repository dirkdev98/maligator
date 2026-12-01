#include "node_https.h"
#include "node_http.h"
#include "node_module.h"
#include "http_client.h"
#include "host.h"

#include <string.h>
#include <stdio.h>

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
    static const char *unsupported[] = {
        "servername", "rejectUnauthorized", "checkServerIdentity",
        "pfx", "secureContext", "secureProtocol", "secureOptions",
        "minVersion", "maxVersion", "ciphers", "sigalgs", "ecdhCurve", "dhparam",
        "ALPNProtocols", "session", "clientCertEngine", "privateKeyIdentifier",
        "privateKeyEngine", "honorCipherOrder", "crl", "requestOCSP",
        "psk", "pskCallback", "sessionIdContext", "localPort",
    };
    for (usize i = 0; i < countof(unsupported); i++) {
        MalValue value;
        if (!mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, unsupported[i]), &value)) return false;
        if (!mal_value_is_undefined(value)) {
            char message[128];
            snprintf(message, sizeof(message), "HTTPS option %s is not supported", unsupported[i]);
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message);
            return false;
        }
    }
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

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
    if (mal_value_is_object(agent)) {
        MalObject *object = mal_value_to_object(agent);
        mal_intrinsic_define_data(vm, object, (const byte *) "defaultPort", mal_value_from_i32(443), HTTPS_VISIBLE);
        mal_intrinsic_define_data(vm, object, (const byte *) "protocol",
            mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "https:")), HTTPS_VISIBLE);
    }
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
    MalValue instance = server.value;
    roots[0] = instance;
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
