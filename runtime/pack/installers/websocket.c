#include "../pack_installers.h"
#include "runtime/personality.h"
#include "runtime/web_websocket.h"

/*
 * WebSocket, which connects on the host's event loop. Its constructor reads the parts
 * of a parsed URL through the URL accessors, and a message can arrive as a Blob, so
 * the row brings the URL members and the Fetch and stream members a Blob needs.
 */
static const MalHostInstaller installers[] = {
    mal_poc_install_host,
    mal_host_install_web_personality,
    mal_host_install_web_websocket,
};

#undef MAL_POC_PICK_fetch
#undef MAL_POC_PICK_fetch_blob
#undef MAL_POC_PICK_fetch_file
#undef MAL_POC_PICK_fetch_form_data
#undef MAL_POC_PICK_fetch_request
#undef MAL_POC_PICK_streams
#undef MAL_POC_PICK_url
#define MAL_POC_PICK_fetch MAL_POC_SELECT_GROUP
#define MAL_POC_PICK_fetch_blob MAL_POC_SELECT_GROUP
#define MAL_POC_PICK_fetch_file MAL_POC_SELECT_GROUP
#define MAL_POC_PICK_fetch_form_data MAL_POC_SELECT_GROUP
#define MAL_POC_PICK_fetch_request MAL_POC_SELECT_GROUP
#define MAL_POC_PICK_streams MAL_POC_SELECT_GROUP
#define MAL_POC_PICK_url MAL_POC_SELECT_GROUP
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
