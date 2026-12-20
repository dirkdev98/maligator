#include "../pack_installers.h"
#include "runtime/personality.h"

/*
 * The timers every host shares: setTimeout, setInterval and their clear functions,
 * which the web personality defines on the host's reactor.
 */
static const MalHostInstaller installers[] = {mal_poc_install_host, mal_host_install_web_personality};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};
