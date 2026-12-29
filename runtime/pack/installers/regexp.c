#include "../pack_installers.h"
#include "regexp_engine.h"

static const MalHostInstaller installers[] = {mal_host_install_regexp};

static const MalPocMemberSelection members[] = {
#define MAL_REGEXP_MEMBER_ROW(group, family) MAL_POC_SELECT_GROUP(group)
    MAL_REGEXP_MEMBER_GROUPS(MAL_REGEXP_MEMBER_ROW)
#undef MAL_REGEXP_MEMBER_ROW
};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .member_count = countof(members),
    .members = members,
    .name = MAL_POC_INSTALLER_NAME,
};
