#include "node_cluster.h"
#include "node_module.h"

#include <string.h>

#include "function_object.h"
#include "gc.h"
#include "intrinsics.h"
#include "object.h"
#include "vm_ops.h"

#define CLUSTER_VISIBLE \
    (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE)

static MalValue node_cluster_chain(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) vm;
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    return receiver;
}

void mal_host_install_node_cluster(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    (void) launch;
    if (mal_node_module_install_cached(vm, "node:cluster", slots, count)) return;
    MalValue roots[] = {
        mal_value_from_object(mal_intrinsic_new_object(vm)),
        mal_value_new_undefined(),
        mal_value_new_undefined(),
        mal_value_new_undefined(),
        mal_value_from_object(mal_intrinsic_new_object(vm)),
        mal_value_new_boolean(true),
        mal_value_new_boolean(false),
        mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    static const char *function_names[] = {"on", "once", "setMaxListeners"};
    for (usize i = 0; i < countof(function_names); i++) {
        roots[i + 1] = mal_value_from_native_function_object(
            mal_native_function_object_new_arity(
                &vm->heap,
                mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                mal_intrinsic_ascii(vm, (const byte *) function_names[i]), 2,
                node_cluster_chain));
    }
    const char *names[] = {
        "on", "once", "setMaxListeners", "workers",
        "isPrimary", "isMaster", "isWorker", "worker",
    };
    MalValue values[] = {
        roots[1], roots[2], roots[3], roots[4],
        roots[5], roots[5], roots[6], roots[7],
    };
    for (usize i = 0; i < countof(names); i++) {
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]),
            (const byte *) names[i], values[i], CLUSTER_VISIBLE);
    }
    MAL_NODE_MODULE_PUBLISH(vm, "node:cluster", slots, count, roots[0], node_cluster);
    mal_gc_unroot(&root);
}
