#pragma once

#include "builtin_members.h"
#include "mal_poc.h"
#include "vm.h"

/*
 * The installers a program selects: each puts one global surface such as `JSON` or
 * `process` on the global object. Every installer is a row in an archive member of its
 * own, `mal_poc_installer_<name>`, so a link that references a row links exactly that
 * installer's code and member lists, and one that references none links none of them.
 *
 * A link brings an installer table, two symbols an object of the link defines:
 *
 *   const int32_t mal_poc_installer_count;
 *   const MalPocInstaller *const mal_poc_installer_rows[mal_poc_installer_count];
 *
 * A compiled program's table lists the rows of the globals it can reach, which the
 * driver checked against the pack's manifest; an application without a table gets the
 * pack's default one. The default image resolves the table when the VM starts, before
 * realm initialization selects language components from it, and stops the process
 * naming the first row it cannot use, so a program never runs with an installer
 * missing.
 */

enum { MAL_POC_INSTALLER_VERSION = 2 };

/* A member list an installer's builtins take their methods from. */
typedef struct MalPocMemberSelection {
    MalBuiltinMemberGroup group;
    const MalBuiltinMemberList *list;
} MalPocMemberSelection;

/*
 * The image every VM of the process runs, which the pack extends in place with the
 * program's definitions. A C application that supplies its own image keeps
 * mal_poc_entry as function 0.
 */
extern MalRuntimeImage mal_runtime_image;

/*
 * Prepares the program image as mal_poc_prepare does, with an empty launch unless
 * mal_poc_prepare ran first; later calls change nothing. The default image's
 * initializer calls it, so a VM a C entry starts from the image itself runs the
 * whole program.
 */
void mal_poc_prepare_image(void);

extern const int32_t mal_poc_installer_count;
extern const MalPocInstaller *const mal_poc_installer_rows[];

/*
 * Runs once the program's synchronous phase and its microtasks are done, and returns
 * the exit status. The pack's definition settles `status` with
 * mal_poc_module_graph_status; the host installer's archive member, which programs
 * using timers or `process` link, replaces it with Node's event loop and exit steps.
 */
int mal_poc_after_run(MalVm *vm, int status);

/*
 * The exit status once nothing is left to run: 13, after Node's warning, when the
 * entry is still waiting on a top-level await, otherwise `status`.
 */
int mal_poc_module_graph_status(MalVm *vm, int status);

#if MAL_REALMS
/*
 * Source built-ins compiled ahead of time into portable images, which the runtime
 * compiler component carries. Code compiled at run time can load one the program does
 * not link, so no eval-enabled program compiles them all in case it does.
 */
typedef struct MalPocPreparedBuiltins {
    int32_t count;
    /* The index of the built-in that `name` names, prefixed or bare, or -1. */
    int32_t (*find)(MalString *name);
    /*
     * Registers built-in `index` in the current realm and evaluates it. Returns its
     * namespace and sets `*registration`, which owns the cells the namespace reads,
     * so the caller keeps it as long as the namespace. Returns undefined without a
     * pending exception when the program lacks an installer the built-in needs.
     */
    MalValue (*load)(MalVm *vm, int32_t index, MalValue *registration);
} MalPocPreparedBuiltins;

void mal_poc_install_prepared_builtins(MalVm *vm, const MalPocPreparedBuiltins *builtins);

/* The runtime compiler component's own; see prepared_builtins.c. */
extern const MalPocPreparedBuiltins mal_poc_prepared_builtins;
#endif

/* Frees what the installers attached to the VM, before a leak audit frees the VM. */
void mal_poc_release(MalVm *vm);

/*
 * Attaches the host, the reactor Node's timers and `process` run on, ahead of the
 * personality that installs onto it.
 */
void mal_poc_install_host(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);

/* Worker entry definitions are shared by linked and portable programs. */
const MalPocDefinition *mal_poc_worker_entry(i32 function);
const char *mal_poc_worker_aliases(const MalPocDefinition *row);
char *mal_poc_worker_alias_url(const char *alias);
MalValue mal_poc_import_worker_module(MalVm *vm, i32 function);

typedef i32 (*MalPocWorkerModuleResolver)(MalVm *, const MalRuntimeImage *, const char *);
void mal_poc_set_worker_module_resolver(MalPocWorkerModuleResolver resolve);
typedef char *(*MalPocImportPathResolver)(MalVm *, MalString *, MalString *, MalValue);
void mal_poc_set_import_path_resolver(MalPocImportPathResolver resolve);
typedef MalValue (*MalPocJsonParser)(MalVm *, MalValue, bool);
void mal_poc_set_json_parser(MalPocJsonParser parse);

/*
 * The row an installer's unit defines, `mal_poc_installer_<name>` for the installer's
 * manifest name: preparation compiles installers/<name>.c with
 * -DMAL_POC_INSTALLER=<name>, so the symbol a table references and the name the
 * manifest lists cannot drift apart.
 */
#if defined(MAL_POC_INSTALLER)
#define MAL_POC_INSTALLER_JOIN(prefix, name) prefix##name
#define MAL_POC_INSTALLER_EXPAND(prefix, name) MAL_POC_INSTALLER_JOIN(prefix, name)
#define MAL_POC_INSTALLER_QUOTE(name) #name
#define MAL_POC_INSTALLER_STRING(name) MAL_POC_INSTALLER_QUOTE(name)
#define MAL_POC_INSTALLER_ROW MAL_POC_INSTALLER_EXPAND(mal_poc_installer_, MAL_POC_INSTALLER)
#define MAL_POC_INSTALLER_NAME MAL_POC_INSTALLER_STRING(MAL_POC_INSTALLER)
#endif

/*
 * Every member family, selecting nothing. A row redefines its own family's macro as
 * MAL_POC_SELECT_GROUP and expands builtin_member_groups.h through them, so a group
 * added to the family joins the row, and a new family fails the pack's build until it
 * is listed here.
 */
#define MAL_POC_PICK_base(group)
#define MAL_POC_PICK_iterator(group)
#define MAL_POC_PICK_regexp(group)
#define MAL_POC_PICK_math(group)
#define MAL_POC_PICK_json(group)
#define MAL_POC_PICK_map(group)
#define MAL_POC_PICK_set(group)
#define MAL_POC_PICK_url(group)
#define MAL_POC_PICK_fetch(group)
#define MAL_POC_PICK_fetch_blob(group)
#define MAL_POC_PICK_fetch_file(group)
#define MAL_POC_PICK_fetch_form_data(group)
#define MAL_POC_PICK_fetch_request(group)
#define MAL_POC_PICK_streams(group)
#define MAL_POC_SELECT_GROUP(group) {MAL_BUILTIN_MEMBER_##group, &mal_builtin_member_list_##group},
