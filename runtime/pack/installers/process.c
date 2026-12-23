#include "../pack_installers.h"
#include "../mal_poc.h"

#include <stdlib.h>

#include "intrinsics.h"
#include "module_namespace_object.h"
#include "runtime/node_process.h"
#include "builtin_error.h"
#include "runtime/personality.h"

static void install_process(MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    (void) slots;
    (void) count;
    // An image that never imports node:process has no slots for it but still reads
    // the `process` global.
    if (vm->runtime_image->global_count <= MAL_POC_NODE_NAMESPACE) {
        mal_host_install_process(vm, nullptr, 0, launch);
        return;
    }
    static const MalHostInstallSlot bindings[] = MAL_POC_NODE_BINDINGS;
    mal_host_install_process(vm, bindings, countof(bindings), launch);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return;

    MalModuleNamespaceExport *exports = malloc(sizeof(*exports) * countof(bindings));
    if (exports == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return;
    }
    for (usize i = 0; i < countof(bindings); i++) {
        exports[i] = (MalModuleNamespaceExport) {
            .name = mal_intrinsic_ascii(vm, (const byte *) bindings[i].name),
            .slot = bindings[i].slot,
        };
    }
    vm->globals[MAL_POC_NODE_NAMESPACE] = mal_value_from_module_namespace_object(
        mal_module_namespace_object_new(&vm->heap, exports, countof(bindings)));
}

/*
 * Node's `process`, which builds on the Node personality: its exit steps and
 * `exitCode` run in the host's turn after the main module.
 */
static const MalHostInstaller installers[] = {
    mal_poc_install_host,
    mal_host_install_node_web_personality,
    mal_host_install_node_error_hooks,
    install_process,
};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .engine_policy = MAL_ENGINE_POLICY_NODE_HOST,
    .name = MAL_POC_INSTALLER_NAME,
};
