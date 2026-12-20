#include "../pack_installers.h"
#include "runtime/web_stream_transfer.h"

static const MalHostInstaller installers[] = {mal_poc_install_host, mal_host_install_web_stream_transfer};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};
