#include "mal_poc.h"

#include <stdlib.h>
#include <string.h>

#include "gc.h"
#include "intrinsics.h"
#include "utf8.h"
#include "value_ops.h"
#include "vm.h"
#include "vm_ops.h"

/*
 * The process entry of every executable linked against the pack. An application
 * that needs its own function table, files or source positions defines
 * `mal_runtime_image` itself; the linker then leaves the default image's archive
 * member out. Such an image keeps `mal_poc_entry` as function 0.
 */
extern const MalRuntimeImage mal_runtime_image;

static_assert(MAL_POC_UNDEFINED == MAL_VALUE_UNDEFINED, "mal_poc.h undefined encoding");
static_assert(MAL_POC_INT32_TAG == MAL_VALUE_INT32, "mal_poc.h int32 encoding");

MalValue mal_poc_entry(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target,
    MalEnv *env, MalValue callee, void *entry_state) {
    (void) this_value;
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) env;
    (void) callee;
    (void) entry_state;
    return mal_app_main(vm);
}

int main(int argc, char **argv) {
    MalVm vm;
    mal_vm_init(&vm, &mal_runtime_image);
    MalHostLaunchContext launch = {
        .argc = argc,
        .argv = argv,
        .script_path = mal_runtime_image.entry_path,
    };
    mal_vm_run_host_installs(&vm, &launch);
    // Running function 0 as the image entry gives the application the runtime's own
    // uncaught-exception report, microtask drain and entry completion checks.
    MalCallable *callable = mal_vm_create_callable(&vm, 0);
    mal_vm_run(&vm, callable);
    int status = vm.completion.kind == MAL_COMPLETION_THROW ? 1 : 0;
    // Leak audits (MAL_GC_AT_EXIT) need every reclaimable allocation freed; a normal
    // exit leaves that to the operating system.
    if (getenv("MAL_GC_AT_EXIT") != nullptr) {
        mal_gc_collect(&vm);
        mal_vm_free_callable(callable);
        mal_vm_free(&vm);
    }
    return status;
}

// Process arguments follow the runtime's own `process.argv`: the OS argv0, the image's
// entry path or the placeholder Maligator prints for stripped images, then the user's.
static const char script_placeholder[] = "<compiled>";

MalValue mal_poc_process_argv(MalVm *vm, int32_t index) {
    const MalHostLaunchContext *launch = &vm->launch;
    const char *text = nullptr;
    if (index == 0) {
        text = launch->argc > 0 && launch->argv[0] != nullptr ? launch->argv[0] : "";
    } else if (index == 1) {
        text = launch->script_path != nullptr ? launch->script_path : script_placeholder;
    } else if (index >= 2 && index - 1 < launch->argc) {
        text = launch->argv[index - 1];
    }
    if (text == nullptr) return mal_value_new_undefined();
    MalString *string = mal_string_from_utf8(&vm->heap, (const byte *) text, strlen(text));
    if (string == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    return mal_value_from_string(string);
}

MalValue mal_poc_to_number(MalVm *vm, MalValue value) {
    if (mal_ops_is_number(value)) return value;
    f64 number;
    if (!mal_vm_to_number(vm, value, &number)) return mal_value_new_undefined();
    return mal_ops_number_value(number);
}

MalValue mal_poc_add(MalVm *vm, MalValue left, MalValue right) {
    return mal_vm_binary_op(vm, MAL_BIN_ADD, left, right);
}

MalValue mal_poc_mul(MalVm *vm, MalValue left, MalValue right) {
    return mal_vm_binary_op(vm, MAL_BIN_MUL, left, right);
}

void mal_poc_console_log(MalVm *vm, const MalValue *args, int32_t count) {
    // `console` and its `log` are ordinary properties a program may replace, and either
    // read can run a getter that collects, so both stay rooted until the call.
    MalValue roots[2] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    if (mal_vm_get_property(vm, vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS],
            mal_intrinsic_string_key(vm, (const byte *) "console"), &roots[0]) &&
        mal_vm_get_property(vm, roots[0],
            mal_intrinsic_string_key(vm, (const byte *) "log"), &roots[1])) {
        if (mal_value_is_callable(roots[1])) {
            (void) mal_vm_call_value(vm, roots[1], roots[0], args, count);
        } else {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, (const byte *) "console.log is not a function");
        }
    }
    mal_gc_unroot(&span);
}

bool mal_poc_exception_pending(MalVm *vm) {
    return vm->completion.kind == MAL_COMPLETION_THROW;
}
