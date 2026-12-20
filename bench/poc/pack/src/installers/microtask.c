#include "../pack_installers.h"
#include "intrinsics.h"
#include "runtime/web_globals.h"

/*
 * `queueMicrotask` alone. The web basics group would also define `atob`, `btoa`,
 * `navigator` and `structuredClone` and build the event classes first.
 */
static void mal_poc_install_queue_microtask(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    (void) slots;
    (void) count;
    (void) launch;
    mal_microtask_global_install(vm, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]));
}

static const MalHostInstaller installers[] = {mal_poc_install_queue_microtask};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};
