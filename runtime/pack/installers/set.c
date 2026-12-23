#include "../pack_installers.h"
#include "language_components.h"

/* The set component defines Set and WeakSet. */
static const MalHostInstaller installers[] = {mal_host_install_intrinsic_set};

#undef MAL_POC_PICK_set
#define MAL_POC_PICK_set MAL_POC_SELECT_GROUP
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
