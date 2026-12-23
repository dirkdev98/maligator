#include "../pack_installers.h"
#include "runtime/node_byte_array.h"
#include "runtime/web_fetch_body.h"
#include "runtime/web_surface.h"

/*
 * Headers, Request, Response, Blob, File and FormData. A body is readable as a
 * ReadableStream whether or not the program names the stream classes, so the row
 * links the body's stream operations and selects the stream members too.
 */
static const MalHostInstaller installers[] = {
    mal_host_install_web_fetch_streams,
    // An iterable body's chunks become bytes; the Buffer row replaces this conversion with its own.
    mal_host_install_node_fetch_body_bytes,
    mal_host_install_web_fetch,
};

#undef MAL_POC_PICK_fetch
#undef MAL_POC_PICK_fetch_blob
#undef MAL_POC_PICK_fetch_file
#undef MAL_POC_PICK_fetch_form_data
#undef MAL_POC_PICK_fetch_request
#undef MAL_POC_PICK_streams
#define MAL_POC_PICK_fetch MAL_POC_SELECT_GROUP
#define MAL_POC_PICK_fetch_blob MAL_POC_SELECT_GROUP
#define MAL_POC_PICK_fetch_file MAL_POC_SELECT_GROUP
#define MAL_POC_PICK_fetch_form_data MAL_POC_SELECT_GROUP
#define MAL_POC_PICK_fetch_request MAL_POC_SELECT_GROUP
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
