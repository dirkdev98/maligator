#include "vm.h"
#include "builtin_members.h"
#include "pack_installers.h"

#ifdef MAL_POC_TEST262
#include "language_components.h"
#endif

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>

/*
 * The smallest image the VM starts from: one native entry row that calls the
 * application, no constants, globals, files or source positions, and the installers
 * of the link's installer table (pack_installers.h). Compiled code reads free
 * identifiers from the global object, so the core's globals and those installers'
 * are the names a program finds there; a program's table lists the installers of the
 * names it can reach, and an application without one gets the pack's default table
 * (pack_default_installers.c). Compiled code reaches every builtin the core
 * installs through prototypes and `constructor`, so the image selects the member
 * lists of those builtins in full, as Node has them; an installer's row selects the
 * member lists of its own builtins. The pack builds the runtime without eval, and the
 * policy says so.
 *
 * Generated code keeps values in native registers and frames, so collections scan
 * native stacks conservatively, as the previous compiler's native images did.
 */
extern MalValue mal_poc_entry(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target,
    MalEnv *env, MalValue callee, void *entry_state);

static const MalFunction default_functions[] = {
    {
        .compiled = mal_poc_entry,
        .name_string_index = -1,
        .kind = MAL_FUNCTION_KIND_NORMAL,
        .closure_capture_owner_count = -1,
        .argument_retention_limit = -1,
        .file_index = -1,
        .strict = true,
    },
};

/*
 * Every member family names its place here, so a new family fails this build instead
 * of silently going missing from the image: in the image, selected by an installer's
 * row (pack_installers.h lists those), or left out with the components that use it.
 */
#define MAL_POC_IN_IMAGE(group) [MAL_BUILTIN_MEMBER_##group] = &mal_builtin_member_list_##group,
#define MAL_POC_BY_ROW(group)
#define MAL_POC_FAMILY_base MAL_POC_IN_IMAGE
#define MAL_POC_FAMILY_iterator MAL_POC_IN_IMAGE
#define MAL_POC_FAMILY_regexp MAL_POC_IN_IMAGE
#define MAL_POC_FAMILY_math MAL_POC_BY_ROW
#define MAL_POC_FAMILY_json MAL_POC_BY_ROW
#define MAL_POC_FAMILY_map MAL_POC_BY_ROW
#define MAL_POC_FAMILY_set MAL_POC_BY_ROW
#define MAL_POC_FAMILY_url MAL_POC_BY_ROW
#define MAL_POC_FAMILY_fetch MAL_POC_BY_ROW
#define MAL_POC_FAMILY_fetch_blob MAL_POC_BY_ROW
#define MAL_POC_FAMILY_fetch_file MAL_POC_BY_ROW
#define MAL_POC_FAMILY_fetch_form_data MAL_POC_BY_ROW
#define MAL_POC_FAMILY_fetch_request MAL_POC_BY_ROW
#define MAL_POC_FAMILY_streams MAL_POC_BY_ROW

static const MalBuiltinMemberList *selected_member_lists[MAL_BUILTIN_MEMBER_GROUP_COUNT] = {
#define MAL_BUILTIN_MEMBER_GROUP(group, family) MAL_POC_FAMILY_##family(group)
#include "builtin_member_groups.h"
#undef MAL_BUILTIN_MEMBER_GROUP
};

/*
 * The host installs of the selected rows, in table order and each installer once.
 * The image's count is this capacity: the VM skips the null entries after the
 * selected ones, and realm initialization never matches them.
 */
#ifdef MAL_POC_TEST262
// The conformance realm exposes the full language surface, without selecting
// components from the globals a particular test happens to read statically.
static MalHostInstall selected_installs[] = {
    {.installer = mal_host_install_intrinsic_bigint},
    {.installer = mal_host_install_intrinsic_map},
    {.installer = mal_host_install_intrinsic_set},
    {.installer = mal_host_install_intrinsic_weak_ref},
    {.installer = mal_host_install_intrinsic_finalization_registry},
    {.installer = mal_host_install_intrinsic_disposable_stack},
    {.installer = mal_host_install_intrinsic_math},
    {.installer = mal_host_install_intrinsic_json},
    {.installer = mal_host_install_intrinsic_atomics},
    {.installer = mal_host_install_intrinsic_proxy},
    {.installer = mal_host_install_intrinsic_date},
    {.installer = mal_host_install_temporal},
    {.installer = mal_host_install_intl},
    {.installer = mal_host_install_intl_collator},
    {.installer = mal_host_install_intl_plural_rules},
    {.installer = mal_host_install_intl_number_format},
    {.installer = mal_host_install_intl_date_time_format},
    {.installer = mal_host_install_intl_list_format},
    {.installer = mal_host_install_intl_display_names},
    {.installer = mal_host_install_intl_relative_time_format},
    {.installer = mal_host_install_intl_segmenter},
    {.installer = mal_host_install_intl_duration_format},
    {.installer = mal_host_install_regexp},
    {.installer = mal_host_install_unicode_normalization},
};
extern const MalPocInstaller mal_poc_installer_math;
extern const MalPocInstaller mal_poc_installer_json;
extern const MalPocInstaller mal_poc_installer_map;
extern const MalPocInstaller mal_poc_installer_set;
#else
enum { MAL_POC_HOST_INSTALL_CAPACITY = 48 };
static MalHostInstall selected_installs[MAL_POC_HOST_INSTALL_CAPACITY];
#endif

[[noreturn]] static void mal_poc_reject_installer(i32 row, const char *problem) {
    fprintf(stderr, "mal_poc: installer table row %d %s\n", row, problem);
    abort();
}

#ifndef MAL_POC_TEST262
static void mal_poc_select_installs(i32 row, const MalPocInstaller *installer, i32 *count) {
    for (i32 index = 0; index < installer->installer_count; index++) {
        MalHostInstaller install = installer->installers[index];
        if (install == nullptr) mal_poc_reject_installer(row, "names a missing installer");
        i32 at = 0;
        while (at < *count && selected_installs[at].installer != install) at++;
        if (at < *count) continue;
        if (*count == MAL_POC_HOST_INSTALL_CAPACITY)
            mal_poc_reject_installer(row, "exceeds the image's host install capacity");
        selected_installs[(*count)++] = (MalHostInstall) {.installer = install};
    }
}

#endif

static void mal_poc_select_members(i32 row, const MalPocInstaller *installer) {
    for (i32 index = 0; index < installer->member_count; index++) {
        MalPocMemberSelection selection = installer->members[index];
        if (selection.group < 0 || selection.group >= MAL_BUILTIN_MEMBER_GROUP_COUNT || selection.list == nullptr)
            mal_poc_reject_installer(row, "selects a member list this image lacks");
        const MalBuiltinMemberList *selected = selected_member_lists[selection.group];
        if (selected != nullptr && selected != selection.list)
            mal_poc_reject_installer(row, "replaces a member list the image selects");
        selected_member_lists[selection.group] = selection.list;
    }
}

static void mal_poc_resolve_installer_table(void) {
#ifdef MAL_POC_TEST262
    mal_poc_select_members(0, &mal_poc_installer_math);
    mal_poc_select_members(1, &mal_poc_installer_json);
    mal_poc_select_members(2, &mal_poc_installer_map);
    mal_poc_select_members(3, &mal_poc_installer_set);
#else
    if (mal_poc_installer_count < 0) mal_poc_reject_installer(0, "count is negative");
    i32 count = 0;
    for (i32 row = 0; row < mal_poc_installer_count; row++) {
        const MalPocInstaller *installer = mal_poc_installer_rows[row];
        if (installer == nullptr || installer->version != MAL_POC_INSTALLER_VERSION || installer->name == nullptr ||
            installer->installer_count < 0 || installer->member_count < 0)
            mal_poc_reject_installer(row, "is not an installer row of this pack");
        for (i32 earlier = 0; earlier < row; earlier++) {
            if (mal_poc_installer_rows[earlier] == installer) mal_poc_reject_installer(row, "repeats an earlier row");
        }
        mal_poc_select_installs(row, installer, &count);
        mal_poc_select_members(row, installer);
    }
#endif
}

/*
 * Resolves the link's installer table into the image's host installs and member
 * lists. Every VM calls it while it initializes, before realm initialization selects
 * language components from the host installs, so no row is used before the whole
 * table checked out. The image is the process's, so the first VM resolves it, also
 * when isolates start on several threads at once.
 */
static void mal_poc_select_installers(void) {
    static pthread_once_t selected = PTHREAD_ONCE_INIT;
    if (pthread_once(&selected, mal_poc_resolve_installer_table) != 0) abort();
}

const MalRuntimeImage mal_runtime_image = {
    .function_count = countof(default_functions),
    .functions = default_functions,
    .engine_policy = MAL_ENGINE_POLICY_NO_EVAL,
    .builtin_member_lists = selected_member_lists,
    .conservative_stack_roots = true,
    .initialize_generated_data = mal_poc_select_installers,
    .host_install_count = countof(selected_installs),
    .host_installs = selected_installs,
};
