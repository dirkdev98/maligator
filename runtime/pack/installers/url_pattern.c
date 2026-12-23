#include "../pack_installers.h"
#include "runtime/web_surface.h"

static const MalHostInstaller installers[] = {mal_host_install_web_url_pattern};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};
