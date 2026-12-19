#include "vm.h"
#include "runtime/personality.h"

/*
 * The smallest image the VM starts from: one native entry row that calls the
 * application, no constants, globals, files or source positions, and a single host
 * install that gives `console.log` Node's value formatting. Without builtin member
 * lists, the methods an image selects per builtin are absent (`Object.keys`,
 * `String.prototype.slice`, `Promise.prototype.then`); only those the core installers
 * define themselves remain, such as `Array.prototype.push` and Error's. No installer
 * adds the image-selected globals (Math, JSON, the collections, RegExp, Date), timers,
 * `process` or the Node personality. The pack builds the runtime without eval, and the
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

static const MalHostInstall default_host_installs[] = {
    {.installer = mal_host_install_node_console_hooks},
};

const MalRuntimeImage mal_runtime_image = {
    .function_count = countof(default_functions),
    .functions = default_functions,
    .engine_policy = MAL_ENGINE_POLICY_NO_EVAL,
    .conservative_stack_roots = true,
    .host_install_count = countof(default_host_installs),
    .host_installs = default_host_installs,
};
