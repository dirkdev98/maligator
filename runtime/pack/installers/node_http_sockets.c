#include "../pack_installers.h"
#include "runtime/node_http_sockets.h"

/*
 * Connections that leave HTTP, and responses on a program's own stream, for programs that
 * name an `upgrade` or `connect` event or such a response. The row runs before node:http
 * installs, which gives its prototypes the members this row brings.
 */
static const MalHostInstaller installers[] = {mal_host_install_node_http_sockets};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};
