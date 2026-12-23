#include "pack_installers.h"
#include "pack_state.h"
#include "portable_executor.h"

#include "ascii.h"
#include "utf8.h"
#include "vm_ops.h"

#include <pthread.h>

/*
 * The source built-ins of the runtime compiler component: each one's module compiled
 * into a portable image when the pack is prepared, with the policy of the component's
 * compiler image. Code compiled at run time may name any of them, so without these an
 * eval-enabled program would have to compile and link every one in case it does. A
 * program that links a built-in itself keeps using its own; this provides only the
 * rest, registered in the program's realm on first use.
 */

typedef struct PreparedBuiltin {
    /* The names it is loaded by, as the program's own record lists them; null ends them. */
    const char *const *names;
    const uint8_t *image;
    size_t size;
} PreparedBuiltin;

/* Defines `prepared_builtins`, which the pack's preparation generates. */
#include "prepared_builtins.h"

enum { PREPARED_COUNT = countof(prepared_builtins) };

/* An image is immutable and its plan holds no VM state, so every isolate binds the same one. */
static pthread_mutex_t plans_lock = PTHREAD_MUTEX_INITIALIZER;
static MalPortablePlan *plans[PREPARED_COUNT];
static const char *plan_errors[PREPARED_COUNT];

static int32_t find(MalString *name) {
    for (int32_t index = 0; index < PREPARED_COUNT; index++) {
        for (const char *const *alias = prepared_builtins[index].names; *alias != nullptr; alias++)
            if (mal_string_equals_ascii(name, *alias)) return index;
    }
    return -1;
}

static const char *plan_of(int32_t index, MalPortablePlan **plan) {
    if (pthread_mutex_lock(&plans_lock) != 0) abort();
    if (plans[index] == nullptr && plan_errors[index] == nullptr)
        plan_errors[index] = mal_portable_plan_load(
            prepared_builtins[index].image, prepared_builtins[index].size, nullptr, &plans[index]);
    *plan = plans[index];
    const char *error = plan_errors[index];
    if (pthread_mutex_unlock(&plans_lock) != 0) abort();
    return error;
}

static MalValue load(MalVm *vm, int32_t index, MalValue *registration) {
    MalPortablePlan *plan;
    const char *error = plan_of(index, &plan);
    if (error != nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, (const byte *) error);
        return MAL_VALUE_UNDEFINED;
    }
    // Like an unlinked native built-in, one whose installers the program left out is missing.
    if (!mal_portable_plan_available(plan)) return MAL_VALUE_UNDEFINED;
    MalPortableBinding *binding;
    error = mal_portable_register_module(vm, plan, &binding, registration);
    if (error != nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, (const byte *) error);
        return MAL_VALUE_UNDEFINED;
    }
    (void) mal_portable_run(vm, binding);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return MAL_VALUE_UNDEFINED;
    const MalPocDefinition *row = mal_portable_entry_definition(binding);
    MalString *file = mal_string_from_utf8(
        &vm->heap, (const byte *) mal_poc_row_file(row), (usize) row->file_length);
    if (file == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return MAL_VALUE_UNDEFINED;
    }
    MalValue namespace = mal_poc_registered_namespace(vm, *registration, mal_value_from_string(file), false);
    if (!mal_value_is_module_namespace_object(namespace) && vm->completion.kind != MAL_COMPLETION_THROW)
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            (const byte *) "a prepared source built-in left no namespace");
    return namespace;
}

const MalPocPreparedBuiltins mal_poc_prepared_builtins = {
    .count = PREPARED_COUNT,
    .find = find,
    .load = load,
};
