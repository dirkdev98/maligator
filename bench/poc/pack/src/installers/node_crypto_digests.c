#include "../mal_poc.h"
#include "../pack_installers.h"
#include "runtime/node_crypto.h"

static void install(MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    (void) slots;
    (void) count;
    if (vm->runtime_image->global_count < MAL_POC_HOST_SLOT_COUNT) return;
    const MalHostInstallSlot binding = {.name = "createHash", .slot = MAL_POC_HOST_CREATE_HASH};
    mal_host_install_node_crypto_common_digests(vm, &binding, 1, launch);
}

static const MalHostInstaller installers[] = {install};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};
