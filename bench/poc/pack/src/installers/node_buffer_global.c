#include "../pack_installers.h"
#include "runtime/node_buffer.h"

static const MalHostInstaller installers[] = {mal_host_install_node_buffer_global};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};
