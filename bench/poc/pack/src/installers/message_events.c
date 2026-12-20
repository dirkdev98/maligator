#include "../pack_installers.h"
#include "runtime/web_events_message.h"

/* MessageEvent, CloseEvent and ErrorEvent, which extend the event classes. */
static const MalHostInstaller installers[] = {mal_host_install_web_node_events};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};
