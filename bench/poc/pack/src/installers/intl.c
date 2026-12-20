#include "../pack_installers.h"
#include "language_components.h"

static const MalHostInstaller installers[] = {
    MAL_POC_INSTALLER_EXPAND(mal_host_install_, MAL_POC_INSTALLER),
};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};
