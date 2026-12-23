#include "../pack_installers.h"
#include "runtime/personality.h"
#include "runtime/web_surface.h"

/* The event classes and AbortController. AbortSignal.timeout runs on the host's timers. */
static const MalHostInstaller installers[] = {
    mal_poc_install_host,
    mal_host_install_web_personality,
    mal_host_install_web_events,
};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};
