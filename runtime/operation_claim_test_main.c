#include "vm.h"

#include "intrinsics.h"
#include "operation_scope.h"
#include "vm_ops.h"

#include <stdlib.h>
#include <string.h>

// Does to an operand, inside a scope whose claim rules it out, what the case in
// MAL_OPERATION_CLAIM_CASE names. A build with the assertions aborts there, and any
// other outcome is a failure.
extern const MalRuntimeImage mal_runtime_image;

#if MAL_OPERATION_ASSERTIONS

static const uint8_t no_use[] = {0};
static const uint8_t every_use[] = {MAL_OPERATION_CONVERTS | MAL_OPERATION_RETURNS | MAL_OPERATION_CALLS};

static const MalOperationClaim nothing_allowed = {.name = "probe", .use = {.prefix = 1, .bits = no_use}};
static const MalOperationClaim fresh_result = {
    .name = "probe", .use = {.prefix = 1, .bits = every_use}, .fresh = true,
};

static void convert(MalVm *vm, MalValue value) {
    MalValue primitive;
    (void) mal_vm_to_primitive(vm, value, MAL_TO_PRIMITIVE_DEFAULT, &primitive);
}

static void call(MalVm *vm, MalValue callee) {
    (void) mal_vm_call_value(vm, callee, MAL_VALUE_UNDEFINED, nullptr, 0);
}

static void run(MalVm *vm, const char *name) {
    // Both exist before any scope opens, so no scope takes them for a result of its own.
    MalValue object = vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE];
    MalValue function = vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE_CALL];
    if (strcmp(name, "converted") == 0) {
        MAL_OPERATION_SCOPE(vm, &nothing_allowed, &object, 1, nullptr);
        convert(vm, object);
    } else if (strcmp(name, "called") == 0) {
        MAL_OPERATION_SCOPE(vm, &nothing_allowed, &function, 1, nullptr);
        call(vm, function);
    } else if (strcmp(name, "returned") == 0) {
        MAL_OPERATION_SCOPE(vm, &nothing_allowed, &object, 1, nullptr);
        MAL_OPERATION_CHECK_RESULT(object);
    } else if (strcmp(name, "notFresh") == 0) {
        MAL_OPERATION_SCOPE(vm, &fresh_result, &object, 1, nullptr);
        MAL_OPERATION_CHECK_RESULT(object);
    }
}

#else

static void run(MalVm *vm, const char *name) {
    (void) vm;
    (void) name;
}

#endif

int main(void) {
    const char *name = getenv("MAL_OPERATION_CLAIM_CASE");
    MalVm *vm = mal_vm_allocate(&mal_runtime_image, sizeof *vm);
    mal_vm_init(vm, &mal_runtime_image);
    MalCallable *entry = mal_vm_create_callable(vm, 0);
    mal_vm_run(vm, entry);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return 1;
    if (name != nullptr) run(vm, name);
    return 2;
}
