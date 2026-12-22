#include "../pack_installers.h"
#include "builtin_error.h"

/* Node's `Error.prepareStackTrace` and `Error.stackTraceLimit`, which take assignments. */
static const MalHostInstaller installers[] = {mal_host_install_node_error_hooks};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};
