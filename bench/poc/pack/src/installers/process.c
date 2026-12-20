#include "../pack_installers.h"
#include "../mal_poc.h"
#include "runtime/node_process.h"
#include "builtin_error.h"
#include "runtime/personality.h"

static void install_process(MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    (void) slots;
    (void) count;
    static const MalHostInstallSlot bindings[] = {
        {.name = "default", .slot = MAL_POC_HOST_PROCESS_DEFAULT},
        {.name = "argv", .slot = MAL_POC_HOST_PROCESS_ARGV},
        {.name = "cwd", .slot = MAL_POC_HOST_PROCESS_CWD},
        {.name = "env", .slot = MAL_POC_HOST_PROCESS_ENV},
        {.name = "exit", .slot = MAL_POC_HOST_PROCESS_EXIT},
        {.name = "nextTick", .slot = MAL_POC_HOST_PROCESS_NEXT_TICK},
        {.name = "pid", .slot = MAL_POC_HOST_PROCESS_PID},
        {.name = "platform", .slot = MAL_POC_HOST_PROCESS_PLATFORM},
        {.name = "arch", .slot = MAL_POC_HOST_PROCESS_ARCH},
        {.name = "version", .slot = MAL_POC_HOST_PROCESS_VERSION},
        {.name = "versions", .slot = MAL_POC_HOST_PROCESS_VERSIONS},
        {.name = "execPath", .slot = MAL_POC_HOST_PROCESS_EXEC_PATH},
        {.name = "stdin", .slot = MAL_POC_HOST_PROCESS_STDIN},
        {.name = "stdout", .slot = MAL_POC_HOST_PROCESS_STDOUT},
        {.name = "stderr", .slot = MAL_POC_HOST_PROCESS_STDERR},
    };
    if (vm->runtime_image->global_count < MAL_POC_HOST_SLOT_COUNT) {
        mal_host_install_process(vm, nullptr, 0, launch);
        return;
    }
    mal_host_install_process(vm, bindings, countof(bindings), launch);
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
    .name = MAL_POC_INSTALLER_NAME,
};
