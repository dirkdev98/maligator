#include "../pack_installers.h"
#include "runtime/node_module_api.h"

static void install_module_resolution(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    mal_host_install_import_meta(vm, slots, count, launch);
    mal_poc_set_import_path_resolver(mal_node_resolve_import_path);
}

static const MalHostInstaller installers[] = {install_module_resolution};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};
