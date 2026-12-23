#include <stddef.h>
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

/*
 * How a call came. Two of them pass a vector: `PREPARED` through the entry that a builtin
 * resolved once, `ORDINARY` through the dispatch that any call of a value takes.
 */
enum { NUMBERS = 1, REGISTERS = 2, PREPARED = 4, ORDINARY = 8 };

static MalFunction *own;
static u8 *noted;

static i32 index_of(MalValue callee, i32 how) {
    i32 index = mal_function_object_function_index(mal_value_to_function_object(callee));
    noted[index] |= (u8) how;
    return index;
}

/*
 * A preparation roots the vector it calls with, so the roots lead from the vector back to it.
 * A callback that it found no entry for takes the ordinary dispatch with that same vector.
 */
static bool comes_from_preparation(const MalValue *args) {
    const MalRootSpan *span = mal_isolate_locals()->root_span_head;
    while (span != nullptr && span->slots != args) span = span->prev;
    if (span == nullptr || span->count != MAL_PREPARED_ARGUMENTS) return false;
    const MalPreparedCallback *prepared =
        (const MalPreparedCallback *) ((const char *) span - offsetof(MalPreparedCallback, span));
    return prepared->args == args && prepared->entry != nullptr;
}

static MalValue probe(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalEnv *env,
    MalValue callee, void *entry_state
) {
    bool prepared = comes_from_preparation(args) ||
                    (vm->exact_script_call != nullptr && vm->exact_script_call->callee == callee);
    i32 index = index_of(callee, arg_count < 0 ? REGISTERS : prepared ? PREPARED : ORDINARY);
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
                noted[index] & ORDINARY ? " ordinary" : "");
    return status;
}
