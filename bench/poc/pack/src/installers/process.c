#include "../pack_installers.h"
#include "runtime/node_process.h"
#include "runtime/personality.h"

/*
 * Node's `process`, which builds on the Node personality: its exit steps and
 * `exitCode` run in the host's turn after the main module.
 */
static const MalHostInstaller installers[] = {
    mal_poc_install_host,
    mal_host_install_node_web_personality,
    mal_host_install_process,
};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};
