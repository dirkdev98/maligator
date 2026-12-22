#include "../pack_installers.h"

#include <stdlib.h>

#include "intrinsics.h"
#include "module_namespace_object.h"
#include "builtin_error.h"
#include "runtime/personality.h"

extern void MAL_POC_NODE_INSTALL(
    MalVm *, const MalHostInstallSlot *, i32, const MalHostLaunchContext *);

static void install(MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    (void) slots;
    (void) count;
    if (vm->runtime_image->global_count <= MAL_POC_NODE_NAMESPACE) return;

    static const MalHostInstallSlot bindings[] = MAL_POC_NODE_BINDINGS;
    MAL_POC_NODE_INSTALL(vm, bindings, countof(bindings), launch);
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
 * A Node module builds on the Node personality, which gives the program Node's host
 * behaviour, such as exit status 1 after an unhandled rejection.
 */
static const MalHostInstaller installers[] = {
#ifdef MAL_POC_NODE_NEEDS_HOST
    mal_poc_install_host,
#endif
#ifndef MAL_POC_PLATFORM_MODULE
    mal_host_install_node_web_personality,
    mal_host_install_node_error_hooks,
#endif
    install,
};

#ifdef MAL_POC_NODE_WEB_FETCH
#undef MAL_POC_PICK_fetch
#undef MAL_POC_PICK_fetch_blob
#undef MAL_POC_PICK_fetch_file
#undef MAL_POC_PICK_fetch_form_data
#undef MAL_POC_PICK_fetch_request
#define MAL_POC_PICK_fetch MAL_POC_SELECT_GROUP
#define MAL_POC_PICK_fetch_blob MAL_POC_SELECT_GROUP
#define MAL_POC_PICK_fetch_file MAL_POC_SELECT_GROUP
#define MAL_POC_PICK_fetch_form_data MAL_POC_SELECT_GROUP
#define MAL_POC_PICK_fetch_request MAL_POC_SELECT_GROUP
#endif

#if defined(MAL_POC_NODE_WEB_FETCH) || defined(MAL_POC_NODE_WEB_STREAMS)
#undef MAL_POC_PICK_streams
#define MAL_POC_PICK_streams MAL_POC_SELECT_GROUP
#endif

#ifdef MAL_POC_NODE_WEB_URL
#undef MAL_POC_PICK_url
#define MAL_POC_PICK_url MAL_POC_SELECT_GROUP
#endif

static const MalPocMemberSelection members[] = {
#define MAL_BUILTIN_MEMBER_GROUP(group, family) MAL_POC_PICK_##family(group)
#include "builtin_member_groups.h"
#undef MAL_BUILTIN_MEMBER_GROUP
};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .member_count = countof(members),
    .members = members,
#ifndef MAL_POC_PLATFORM_MODULE
    .engine_policy = MAL_ENGINE_POLICY_NODE_HOST,
#endif
    .name = MAL_POC_INSTALLER_NAME,
};
