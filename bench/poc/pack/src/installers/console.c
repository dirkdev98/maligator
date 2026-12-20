#include "../pack_installers.h"
#include "runtime/personality.h"

/* The core defines `console`; the hooks format its output as Node does. */
static const MalHostInstaller installers[] = {mal_host_install_node_console_hooks};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};
