#include "../pack_installers.h"

#include <stdlib.h>

#include "language_components.h"
#include "runtime/atomics_async.h"

static void mal_poc_install_atomics_async(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    (void) slots;
    (void) count;
    (void) launch;
    if (!mal_atomics_async_install(vm, false)) abort();
}

/* Atomics.waitAsync settles from the event loop, so a program with Atomics has one. */
static const MalHostInstaller installers[] = {
    mal_host_install_intrinsic_atomics, mal_poc_install_host, mal_poc_install_atomics_async};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};
