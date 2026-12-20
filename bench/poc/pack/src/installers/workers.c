#include "../pack_installers.h"

#include <stdlib.h>
#include <string.h>

#include "intrinsics.h"
#include "module_namespace_object.h"
#include "runtime/workers.h"

static MalValue load_pool_task(MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) self;
    (void) new_target;
    (void) callee;
    i32 function = argc > 0 ? mal_workers_module_function(vm, args[0]) : 0;
    return mal_poc_import_worker_module(vm, function);
}

static bool bind_entries(MalVm *vm) {
    if (mal_workers_is_worker()) return true;
    const MalRuntimeImage *image = vm->runtime_image;
    usize count = 0;
    for (i32 function = 1; function < image->function_count; function++) {
        const MalPocDefinition *row = mal_poc_worker_entry(function);
        if (row == nullptr) continue;
        count++;
        const char *alias = mal_poc_worker_aliases(row);
        const char *end = alias + row->worker_alias_bytes;
        for (; alias < end; alias += strlen(alias) + 1) count++;
    }
    if (count == 0) return true;
    MalWorkerEntry *entries = calloc(count, sizeof(*entries));
    if (entries == nullptr) return false;
    char *pool = nullptr;
    usize next = 0;
    for (i32 function = 1; function < image->function_count; function++) {
        const MalPocDefinition *row = mal_poc_worker_entry(function);
        if (row == nullptr) continue;
        const char *href = image->files[image->functions[function].file_index];
        char *canonical = strdup(href);
        if (canonical == nullptr) goto failed;
        entries[next++] = (MalWorkerEntry) {
            .href = canonical, .image = &mal_runtime_image, .module_function = function,
        };
        if (row->flags & MAL_POC_DEFINITION_POOL_ENTRY) {
            pool = strdup(href);
            if (pool == nullptr) goto failed;
        }
        const char *alias = mal_poc_worker_aliases(row);
        const char *end = alias + row->worker_alias_bytes;
        for (; alias < end; alias += strlen(alias) + 1) {
            entries[next] = entries[next - 1];
            entries[next++].href = mal_poc_worker_alias_url(alias);
        }
    }
    MalWorkerDomain *domain = mal_worker_domain_adopt(entries, count, pool);
    if (domain == nullptr) return false;
    bool bound = mal_workers_bind_domain(vm, domain);
    mal_worker_domain_release(domain);
    return bound;
failed:
    free(pool);
    for (usize index = 0; index < next; index++) free((void *) entries[index].href);
    free(entries);
    return false;
}

static void install(MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch) {
    (void) slots;
    (void) count;
    if (!bind_entries(vm)) {
        if (vm->completion.kind != MAL_COMPLETION_THROW) mal_vm_throw_allocation_error(vm);
        return;
    }
    mal_poc_set_worker_module_resolver(mal_workers_resolve_module);
    static const MalHostInstallSlot bindings[] = MAL_POC_NODE_BINDINGS;
    mal_host_install_maligator_internal_workers(vm, bindings, countof(bindings), launch);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return;

    MalModuleNamespaceExport *exports = malloc(sizeof(*exports) * countof(bindings));
    if (exports == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return;
    }
    for (usize index = 0; index < countof(bindings); index++) {
        const MalHostInstallSlot *binding = &bindings[index];
        MalString *name = mal_intrinsic_ascii(vm, (const byte *) binding->name);
        if (strcmp(binding->name, "loadPoolTask") == 0) {
            vm->globals[binding->slot] = mal_value_from_native_function_object(
                mal_native_function_object_new_arity(&vm->heap,
                    mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                    name, 1, load_pool_task));
        }
        exports[index] = (MalModuleNamespaceExport) {.name = name, .slot = binding->slot};
    }
    MalValue ns = mal_value_from_module_namespace_object(
        mal_module_namespace_object_new(&vm->heap, exports, countof(bindings)));
    vm->globals[MAL_POC_NODE_NAMESPACE] = ns;

    const char *names[] = {"MessageChannel", "MessagePort", "BroadcastChannel"};
    MalValue constructors[] = {
        mal_workers_node_message_channel_constructor(vm),
        mal_workers_node_message_port_constructor(vm),
        mal_workers_node_broadcast_channel_constructor(vm),
    };
    MalObject *global = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]);
    for (usize index = 0; index < countof(names); index++)
        mal_intrinsic_define_data(vm, global, (const byte *) names[index], constructors[index],
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
}

static const MalHostInstaller installers[] = {mal_poc_install_host, install};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};
