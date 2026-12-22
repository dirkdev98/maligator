#include "../pack_installers.h"
#include "runtime/personality.h"

/*
 * setImmediate and clearImmediate, which only Node has, so using them selects the
 * Node personality that defines them.
 */
static const MalHostInstaller installers[] = {mal_poc_install_host, mal_host_install_node_web_personality};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .engine_policy = MAL_ENGINE_POLICY_NODE_HOST,
    .name = MAL_POC_INSTALLER_NAME,
};
