#include "../pack_installers.h"
#include "runtime/node_http_sockets.h"

/*
 * Connections that leave HTTP, responses on a program's own stream and WebSocket masking, for
 * programs that name an `upgrade` or `connect` event, such a response or the masking. The row
 * runs before node:http installs, which gives itself the members this row brings.
 */
static const MalHostInstaller installers[] = {mal_host_install_node_http_sockets};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};
