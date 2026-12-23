#include "../pack_installers.h"
#include "runtime/node_process_stdin.h"

/*
 * The streams behind process.stdin, for programs that can read `stdin`; on a
 * terminal that is a tty.ReadStream. The row runs before `process`, whose
 * node:process bindings read stdin as they install.
 */
static const MalHostInstaller installers[] = {mal_host_install_process_stdin};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};
