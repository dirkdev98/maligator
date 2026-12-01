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

static void deliver_warning(MalVm *vm, void *data, MalValue warning, bool rejected) {
    (void) data; (void) rejected;
    const char *quiet = getenv("NODE_NO_WARNINGS");
    if (quiet == nullptr || strcmp(quiet, "1") != 0) {
        MalString *text;
        if (!mal_vm_to_string(vm, warning, &text)) return;
        usize length;
        byte *bytes = mal_string_to_utf8(text, &length);
        if (bytes == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return;
        }
        fwrite(bytes, 1, length, stderr);
        fputc('\n', stderr);
        free(bytes);
    }
    MalValue process = vm->intrinsics[MAL_INTRINSIC_NODE_PROCESS_MODULE];
    if (mal_value_is_object(process)) {
        MalValue args[] = {mal_value_from_string(mal_intrinsic_ascii(vm, "warning")), warning};
        MalValue emit;
        if (mal_vm_get_property(vm, process, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_EMIT), &emit))
            mal_vm_call_value(vm, emit, process, args, 2);
    }
}

void mal_node_queue_warning(MalVm *vm, MalValue message, MalValue name) {
    MalValue roots[] = {message, name, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[2] = mal_builtin_new_error(vm,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ERROR_PROTOTYPE]), message, true);
    if (mal_value_is_object(roots[2])) {
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[2]), "name", name,
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE | MAL_PROPERTY_ENUMERABLE);
        mal_vm_enqueue_next_tick_job(vm, deliver_warning, nullptr, roots[2]);
    }
    mal_gc_unroot(&root);
}
