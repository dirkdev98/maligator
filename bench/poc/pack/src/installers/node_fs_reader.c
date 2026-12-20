#include "../mal_poc.h"
#include "../pack_installers.h"
#include "runtime/node_fs.h"

static void install(MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    (void) slots;
    (void) count;
    if (vm->runtime_image->global_count < MAL_POC_HOST_SLOT_COUNT) return;
    const MalHostInstallSlot binding = {.name = "readFileSync", .slot = MAL_POC_HOST_READ_FILE_SYNC};
    mal_host_install_node_fs_read_file(vm, &binding, 1, launch);
}

static const MalHostInstaller installers[] = {install};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};
