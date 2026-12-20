#include "../pack_installers.h"
#include "runtime/node_module_api.h"

static const MalHostInstaller installers[] = {mal_host_install_import_meta};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};
