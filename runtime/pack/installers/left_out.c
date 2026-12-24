#include "../pack_installers.h"
#include "builtin_intl.h"
#include "function_object.h"
#include "object_ops.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

/*
 * A check of the compiler's selection, for the developer driver: every global and Intl
 * service that the link left out is there as an accessor that stops the process. The link
 * supplies their names, each ending in a null and the last one empty.
 */
__attribute__((weak)) const char mal_poc_left_out_names[] = "";

static void stop_at(MalVm *vm, const char *name) {
    char message[256];
    snprintf(message, sizeof message, "the program uses `%s`, which its link left out", name);
    mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message);
    // Neither a handler of the program nor a parent isolate gets to swallow the report.
    vm->handle_uncaught = nullptr;
    vm->errors_forwarded = false;
    mal_vm_report_uncaught(vm, false);
    fflush(nullptr);
    abort();
}

static MalValue use(MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee) {
    (void) this_value;
    (void) args;
    (void) arg_count;
    (void) new_target;
    MalValue name = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    stop_at(vm, mal_poc_left_out_names + mal_value_to_i32(name));
    return mal_value_new_undefined();
}

static void trap(MalVm *vm, MalObject *holder, const char *property, const char *name) {
    MalKey key = mal_intrinsic_string_key(vm, property);
    if (mal_object_get_own(holder, key).present) return;
    MalValue slot = mal_value_from_i32((i32) (name - mal_poc_left_out_names));
    MalValue accessor = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, property), use, &slot, 1));
    MalPropertyDesc desc = mal_intrinsic_accessor_desc(accessor, accessor, MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(holder, key, &desc);
}

static void mal_host_install_left_out(MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    (void) slots;
    (void) count;
    (void) launch;
    vm->stop_at_left_out = stop_at;
    MalValue intl = vm->intrinsics[MAL_INTRINSIC_INTL];
    static const char services[] = "Intl.";
    for (const char *name = mal_poc_left_out_names; *name != '\0'; name += strlen(name) + 1) {
        if (strncmp(name, services, sizeof services - 1) != 0)
            trap(vm, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]), name, name);
        else if (mal_value_is_object(intl))
            trap(vm, mal_value_to_object(intl), name + sizeof services - 1, name);
    }
}

static const MalHostInstaller installers[] = {mal_host_install_left_out};

const MalPocInstaller MAL_POC_INSTALLER_ROW = {
    .version = MAL_POC_INSTALLER_VERSION,
    .installer_count = countof(installers),
    .installers = installers,
    .name = MAL_POC_INSTALLER_NAME,
};
