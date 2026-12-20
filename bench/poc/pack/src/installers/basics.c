#include "../pack_installers.h"
#include "runtime/web_surface.h"

/*
 * atob, btoa, navigator and structuredClone. The group also defines queueMicrotask,
 * which the microtask row defines alone.
 */
static const MalHostInstaller installers[] = {mal_host_install_web_basics};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};
