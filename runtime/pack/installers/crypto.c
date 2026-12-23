#include "../pack_installers.h"
#include "runtime/node_crypto.h"
#include "runtime/personality.h"

/*
 * `crypto` as Node has it: the WebCrypto object with `subtle`, and its Crypto,
 * CryptoKey and SubtleCrypto interfaces. The runtime's Web crypto group has only the
 * two random methods, so the row installs node:crypto's WebCrypto, which defines
 * these globals, under the Web personality; `subtle` settles its promises on the
 * host's event loop.
 */
static const MalHostInstaller installers[] = {
    mal_poc_install_host,
    mal_host_install_web_personality,
    mal_host_install_node_crypto,
};

#undef MAL_POC_PICK_streams
#define MAL_POC_PICK_streams MAL_POC_SELECT_GROUP
static const MalPocMemberSelection members[] = {
#define MAL_BUILTIN_MEMBER_GROUP(group, family) MAL_POC_PICK_##family(group)
#include "builtin_member_groups.h"
#undef MAL_BUILTIN_MEMBER_GROUP
};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .member_count = countof(members),
    .members = members,
    .name = MAL_POC_INSTALLER_NAME,
};
