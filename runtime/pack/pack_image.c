#include "vm.h"
#include "builtin_members.h"
#include "pack_installers.h"

#ifdef MAL_POC_TEST262
#include "language_components.h"
#endif

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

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
 * Values can live in native registers and frames. The image defaults to
 * conservative root scanning until the linked program selects its root policy.
 */
extern MAL_COMPILED_CALL MalValue mal_poc_entry(
    MalValue this_value, i32 arg_count, const MalValue *args, MalValue new_target,
    MalEnv *env, MalValue callee, void *entry_state, MAL_COMPILED_VM MalVm *vm);

static const MalFunction default_functions[] = {
    {
        .compiled = mal_poc_entry,
        .name_string_index = -1,
        .kind = MAL_FUNCTION_KIND_NORMAL,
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
#define MAL_POC_FAMILY_regexp MAL_POC_BY_ROW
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
 */
static MalHostInstall *selected_installs;
#ifdef MAL_POC_TEST262
// The conformance realm exposes the full language surface, without selecting
// components from the globals a particular test happens to read statically.
static const MalHostInstall test262_installs[] = {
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
    {.installer = mal_host_install_intl_supported_values},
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
extern const MalPocInstaller mal_poc_installer_import_meta;
extern const MalPocInstaller mal_poc_installer_map;
extern const MalPocInstaller mal_poc_installer_set;
extern const MalPocInstaller mal_poc_installer_regexp;
#endif

[[noreturn]] static void mal_poc_reject_installer(i32 row, const char *problem) {
    fprintf(stderr, "mal_poc: installer table row %d %s\n", row, problem);
    abort();
}

static void mal_poc_select_installs(i32 row, const MalPocInstaller *installer, i32 *count) {
    for (i32 index = 0; index < installer->installer_count; index++) {
        MalHostInstaller install = installer->installers[index];
        if (install == nullptr) mal_poc_reject_installer(row, "names a missing installer");
        i32 at = 0;
        while (at < *count && selected_installs[at].installer != install) at++;
        if (at < *count) continue;
        selected_installs[(*count)++] = (MalHostInstall) {.installer = install};
    }
}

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
    mal_poc_select_members(4, &mal_poc_installer_regexp);
    // Eval is part of the language surface too: an eval-enabled program's table lists
    // the runtime compiler's row, which installs the runtime source hooks. The compiler's
    // realm runs the table's other rows, which the test's realm hides, so their classes
    // need the members the image selects.
    const MalPocInstaller *eval_row = nullptr;
    i32 eval_at = 0;
    for (i32 row = 0; row < mal_poc_installer_count; row++) {
        const MalPocInstaller *installer = mal_poc_installer_rows[row];
        if (installer == nullptr) continue;
        mal_poc_select_members(row, installer);
        if (installer->name != nullptr && strcmp(installer->name, "eval") == 0) {
            eval_row = installer;
            eval_at = row;
        }
    }
    // JSON module parsing and computed imports also need the pack's host hooks.
    i32 count = countof(test262_installs);
    selected_installs = calloc((usize) count + (usize) mal_poc_installer_json.installer_count +
        (usize) mal_poc_installer_import_meta.installer_count +
        (eval_row == nullptr ? 0 : (usize) eval_row->installer_count), sizeof *selected_installs);
    if (selected_installs == nullptr) abort();
    memcpy(selected_installs, test262_installs, sizeof test262_installs);
    mal_poc_select_installs(1, &mal_poc_installer_json, &count);
    mal_poc_select_installs(4, &mal_poc_installer_import_meta, &count);
    if (eval_row != nullptr) mal_poc_select_installs(eval_at, eval_row, &count);
    mal_runtime_image.host_installs = selected_installs;
    mal_runtime_image.host_install_count = count;
#else
    if (mal_poc_installer_count < 0) mal_poc_reject_installer(0, "count is negative");
    /*
     * Rows share installers, so the rows' installer counts together bound the
     * distinct installs. Any fixed capacity would turn a program that reaches enough
     * globals and modules into one that cannot start.
     */
    usize capacity = 0;
    for (i32 row = 0; row < mal_poc_installer_count; row++) {
        const MalPocInstaller *installer = mal_poc_installer_rows[row];
        if (installer == nullptr || installer->version != MAL_POC_INSTALLER_VERSION || installer->name == nullptr ||
            installer->installer_count < 0 || installer->member_count < 0)
            mal_poc_reject_installer(row, "is not an installer row of this pack");
        for (i32 earlier = 0; earlier < row; earlier++) {
            if (mal_poc_installer_rows[earlier] == installer) mal_poc_reject_installer(row, "repeats an earlier row");
        }
        capacity += (usize) installer->installer_count;
    }
    selected_installs = calloc(capacity + 1, sizeof *selected_installs);
    if (selected_installs == nullptr) {
        fprintf(stderr, "mal_poc: out of memory for the host installs\n");
        abort();
    }
    mal_runtime_image.host_installs = selected_installs;
    i32 count = 0;
    for (i32 row = 0; row < mal_poc_installer_count; row++) {
        const MalPocInstaller *installer = mal_poc_installer_rows[row];
        mal_runtime_image.engine_policy |= installer->engine_policy;
        mal_poc_select_installs(row, installer, &count);
        mal_poc_select_members(row, installer);
    }
    mal_runtime_image.host_install_count = count;
#endif
}

/*
 * Resolve the process-wide table and the program's definitions before any VM adopts
 * the image, which copies it. Direct VM users may enter through the image's
 * initializer on several threads.
 */
static void mal_poc_initialize_image(void) {
    static pthread_once_t selected = PTHREAD_ONCE_INIT;
    if (pthread_once(&selected, mal_poc_resolve_installer_table) != 0) abort();
    mal_poc_prepare_image();
}

MalRuntimeImage mal_runtime_image = {
    .function_count = countof(default_functions),
    .functions = default_functions,
    .engine_policy = MAL_ENGINE_POLICY_NO_EVAL,
    .builtin_member_lists = selected_member_lists,
    .conservative_stack_roots = true,
    .initialize_generated_data = mal_poc_initialize_image,
};
