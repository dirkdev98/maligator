#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "function_object.h"
#include "heap_string.h"
#include "mal_poc.h"
#include "vm.h"

/*
 * Runs the program with both entries of every function that has an underscore in its name
 * replaced by one that notes how C called it, and then calls the function's own. Generated
 * code never enters a function through these pointers, so only a builtin is noted.
 */

/* How a call came: `PREPARED` with a vector, by a builtin that resolved the callback once. */
enum { NUMBERS = 1, REGISTERS = 2, PREPARED = 4, VECTOR = 8 };

static MalFunction *own;
static u8 *noted;

static i32 index_of(MalValue callee, i32 how) {
    i32 index = mal_function_object_function_index(mal_value_to_function_object(callee));
    noted[index] |= (u8) how;
    return index;
}

static MalValue probe(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalEnv *env,
    MalValue callee, void *entry_state
) {
    bool prepared = vm->exact_script_call != nullptr && vm->exact_script_call->callee == callee;
    i32 index = index_of(callee, arg_count < 0 ? REGISTERS : prepared ? PREPARED : VECTOR);
    return own[index].compiled(vm, this_value, args, arg_count, new_target, env, callee, entry_state);
}

#if defined(__aarch64__)
static f64 probe_numbers(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalEnv *env,
    MalValue callee, void *entry_state, f64 first, f64 second, f64 third
) {
    i32 index = index_of(callee, NUMBERS);
    return own[index].numbers(
        vm, this_value, args, arg_count, new_target, env, callee, entry_state, first, second, third);
}
#else
static MalValue probe_numbers(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalEnv *env,
    MalValue callee, void *entry_state
) {
    i32 index = index_of(callee, NUMBERS);
    return own[index].numbers(vm, this_value, args, arg_count, new_target, env, callee, entry_state);
}
#endif

int main(int argc, char **argv) {
    MalPocIsolate *isolate = mal_poc_isolate_new(argc, argv);
    const MalRuntimeImage *image = mal_poc_isolate_vm(isolate)->runtime_image;
    usize count = (usize) image->function_count;
    MalFunction *functions = (MalFunction *) image->functions;
    own = malloc(count * sizeof *own);
    noted = calloc(count, 1);
    char (*names)[64] = calloc(count, sizeof *names);
    if (own == nullptr || noted == nullptr || names == nullptr) abort();
    memcpy(own, functions, count * sizeof *own);
    for (usize index = 1; index < count; index++) {
        const MalString *name = &image->string_constants[functions[index].name_string_index];
        usize length = mal_string_length(name);
        if (length >= sizeof *names) continue;
        for (usize unit = 0; unit < length; unit++)
            names[index][unit] = (char) mal_string_code_unit_at(name, unit);
        if (strchr(names[index], '_') == nullptr || functions[index].compiled == nullptr) continue;
        functions[index].compiled = probe;
        if (functions[index].numbers != nullptr) functions[index].numbers = probe_numbers;
    }
    int status = mal_poc_isolate_run(isolate);
    for (usize index = 1; index < count; index++)
        if (noted[index] != 0)
            printf("%s:%s%s%s%s\n", names[index], noted[index] & NUMBERS ? " numbers" : "",
                noted[index] & REGISTERS ? " registers" : "", noted[index] & PREPARED ? " prepared" : "",
                noted[index] & VECTOR ? " vector" : "");
    return status;
}
