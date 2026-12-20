#include "vm.h"
#include "builtin_members.h"
#include "language_components.h"
#include "runtime/personality.h"

/*
 * The smallest image the VM starts from: one native entry row that calls the
 * application, no constants, globals, files or source positions, the `console.log`
 * host install with Node's value formatting, and the Math and BigInt components.
 * Compiled code reads free identifiers from the global object, so these installs
 * and the core's globals are the names a program finds there; BigInt is the only
 * way to make a BigInt until the compiler lowers its literals. Compiled code reaches
 * every builtin the core installs through prototypes and `constructor`, so the image
 * selects the member lists of those builtins in full, as Node has them. Components
 * no installer adds (JSON, the collections, Date, Proxy), timers, `process` and the
 * Node personality stay out, and so do their members. The pack builds the runtime
 * without eval, and the policy says so.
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

static const MalHostInstall default_host_installs[] = {
    {.installer = mal_host_install_node_console_hooks},
    {.installer = mal_host_install_intrinsic_math},
    {.installer = mal_host_install_intrinsic_bigint},
};

/*
 * Every member family names its selection here, so a new family fails this build
 * instead of silently going missing from the image.
 */
#define MAL_POC_SELECTED(group) [MAL_BUILTIN_MEMBER_##group] = &mal_builtin_member_list_##group,
#define MAL_POC_OMITTED(group)
#define MAL_POC_FAMILY_base MAL_POC_SELECTED
#define MAL_POC_FAMILY_iterator MAL_POC_SELECTED
#define MAL_POC_FAMILY_regexp MAL_POC_SELECTED
#define MAL_POC_FAMILY_math MAL_POC_SELECTED
#define MAL_POC_FAMILY_json MAL_POC_OMITTED
#define MAL_POC_FAMILY_map MAL_POC_OMITTED
#define MAL_POC_FAMILY_set MAL_POC_OMITTED
#define MAL_POC_FAMILY_url MAL_POC_OMITTED
#define MAL_POC_FAMILY_fetch MAL_POC_OMITTED
#define MAL_POC_FAMILY_fetch_blob MAL_POC_OMITTED
#define MAL_POC_FAMILY_fetch_file MAL_POC_OMITTED
#define MAL_POC_FAMILY_fetch_form_data MAL_POC_OMITTED
#define MAL_POC_FAMILY_fetch_request MAL_POC_OMITTED
#define MAL_POC_FAMILY_streams MAL_POC_OMITTED

static const MalBuiltinMemberList *const default_member_lists[MAL_BUILTIN_MEMBER_GROUP_COUNT] = {
#define MAL_BUILTIN_MEMBER_GROUP(group, family) MAL_POC_FAMILY_##family(group)
#include "builtin_member_groups.h"
#undef MAL_BUILTIN_MEMBER_GROUP
};

const MalRuntimeImage mal_runtime_image = {
    .function_count = countof(default_functions),
    .functions = default_functions,
    .engine_policy = MAL_ENGINE_POLICY_NO_EVAL,
    .builtin_member_lists = default_member_lists,
    .conservative_stack_roots = true,
    .host_install_count = countof(default_host_installs),
    .host_installs = default_host_installs,
};
