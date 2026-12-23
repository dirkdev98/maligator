#include "../pack_installers.h"
#include "runtime/node_tty_reading.h"

/*
 * tty.ReadStream as a Readable, for programs that can reach `ReadStream`. The row runs
 * before node:tty installs, which builds ReadStream.prototype on Readable.prototype.
 */
static const MalHostInstaller installers[] = {mal_host_install_node_tty_reading};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};
