#include "../pack_installers.h"
#include "language_components.h"

#include "builtin_json.h"

static MalValue load_json_module(MalVm *vm, MalValue text, bool prepared) {
    return prepared ? mal_builtin_json_materialize(vm, text) : mal_builtin_json_parse_intrinsic(vm, text);
}

static void install_parser(MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    (void) vm;
    (void) slots;
    (void) count;
    (void) launch;
    mal_poc_set_json_parser(load_json_module);
}

static const MalHostInstaller installers[] = {
    mal_host_install_intrinsic_json,
    install_parser,
};

#undef MAL_POC_PICK_json
#define MAL_POC_PICK_json MAL_POC_SELECT_GROUP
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
