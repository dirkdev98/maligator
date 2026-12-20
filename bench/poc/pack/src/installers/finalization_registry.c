#include "../pack_installers.h"
#include "language_components.h"

static const MalHostInstaller installers[] = {mal_host_install_intrinsic_finalization_registry};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};
