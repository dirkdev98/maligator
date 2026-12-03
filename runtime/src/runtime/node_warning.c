#include "node_warning.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "builtin_error.h"
#include "gc.h"
#include "intrinsics.h"
#include "microtask.h"
#include "utf8.h"
#include "vm_ops.h"

static bool write_warning_string(MalVm *vm, MalString *text) {
    usize length;
    byte *bytes = mal_string_to_utf8(text, &length);
    if (bytes == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    fwrite(bytes, 1, length, stderr);
    free(bytes);
    return true;
}

static MalValue print_warning(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    if (argc < 1 || !mal_value_is_object(args[0])) return MAL_VALUE_UNDEFINED;
    MalValue code, detail;
    if (!mal_vm_get_property(vm, args[0], mal_intrinsic_string_key(vm, "code"), &code)) return MAL_VALUE_UNDEFINED;
    if (mal_value_is_truthy(code)) {
        MalString *text;
        if (!mal_vm_to_string(vm, code, &text)) return MAL_VALUE_UNDEFINED;
        fputc('[', stderr);
        if (!write_warning_string(vm, text)) return MAL_VALUE_UNDEFINED;
        fputs("] ", stderr);
    }
    MalString *message;
    if (!mal_vm_to_string(vm, args[0], &message) || !write_warning_string(vm, message)) return MAL_VALUE_UNDEFINED;
    fputc('\n', stderr);
    if (!mal_vm_get_property(vm, args[0], mal_intrinsic_string_key(vm, "detail"), &detail)) return MAL_VALUE_UNDEFINED;
    if (mal_value_is_string(detail) && write_warning_string(vm, mal_value_to_string(detail))) fputc('\n', stderr);
    return MAL_VALUE_UNDEFINED;
}

static bool warnings_quiet(void) {
    const char *quiet = getenv("NODE_NO_WARNINGS");
    return quiet != nullptr && strcmp(quiet, "1") == 0;
}

void mal_node_install_warning_listener(MalVm *vm, MalValue process) {
    if (warnings_quiet()) return;
    MalValue slots[] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, slots, countof(slots));
    slots[0] = mal_value_from_string(mal_intrinsic_ascii(vm, "warning"));
    slots[1] = mal_value_from_native_function_object(mal_native_function_object_new_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]), mal_intrinsic_ascii(vm, "onWarning"), 1, print_warning));
    if (mal_vm_get_property(vm, process, mal_intrinsic_string_key(vm, "on"), &slots[2]))
        mal_vm_call_value(vm, slots[2], process, slots, 2);
    mal_gc_unroot(&root);
}

static void deliver_warning(MalVm *vm, void *data, MalValue warning, bool rejected) {
    (void) data; (void) rejected;
    MalValue process = vm->intrinsics[MAL_INTRINSIC_NODE_PROCESS_MODULE];
    if (mal_value_is_object(process)) {
        MalValue args[] = {mal_value_from_string(mal_intrinsic_ascii(vm, "warning")), warning};
        MalValue emit;
        if (mal_vm_get_property(vm, process, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_EMIT), &emit))
            mal_vm_call_value(vm, emit, process, args, 2);
    } else if (!warnings_quiet()) {
        print_warning(vm, MAL_VALUE_UNDEFINED, &warning, 1, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED);
    }
}

static void throw_warning(MalVm *vm, void *data, MalValue warning, bool rejected) {
    (void) data; (void) rejected;
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = warning};
}

void mal_node_schedule_warning(MalVm *vm, MalValue warning, bool throw_deprecation) {
    mal_vm_enqueue_next_tick_job(vm, throw_deprecation ? throw_warning : deliver_warning, nullptr, warning);
}

MalValue mal_node_new_warning(MalVm *vm, MalValue message, MalValue name) {
    MalValue warning = mal_builtin_new_error(vm,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ERROR_PROTOTYPE]), message, true);
    MalRootSpan root;
    mal_gc_root(&root, &warning, 1);
    if (mal_value_is_object(warning)) {
        mal_intrinsic_define_data(vm, mal_value_to_object(warning), "name", name,
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE | MAL_PROPERTY_ENUMERABLE);
    }
    mal_gc_unroot(&root);
    return warning;
}

void mal_node_queue_warning(MalVm *vm, MalValue message, MalValue name) {
    MalValue warning = mal_node_new_warning(vm, message, name);
    if (mal_value_is_object(warning)) mal_node_schedule_warning(vm, warning, false);
}
