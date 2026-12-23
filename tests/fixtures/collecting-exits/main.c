#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "function_object.h"
#include "gc.h"
#include "intrinsics.h"
#include "mal_poc.h"
#include "vm.h"

/*
 * Runs the program with every function's entry replaced by one that compares the runtime's
 * root and frame stacks before and after the function's own. A function that returns or
 * throws with a root of its own still published would hand the collector a dead frame,
 * which the next exit of its caller hides. Calls from the function's own module go past
 * this entry; the walk over the machine code in exits.test.ts sees those exits.
 *
 * It also checks that the garbage the program makes in each kind of exit, between two calls
 * of `churning`, was collected right there. The runtime holds collections back while a
 * builtin written in C runs, which is where a generator's body always runs: what such a
 * body keeps is only collected around while the generator is suspended.
 */

typedef struct Stacks {
    MalRootSpan *spans;
    MalRootFrame *roots;
    i32 native_frames;
    i32 values;
    i32 frames;
    i32 collector_frames;
} Stacks;

static MalFunction *own;
static i64 calls;
static i64 collected_churns;
static i64 held_churns;
static i64 missed_churns;
static u64 collections_before;

static MalValue churning(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee
) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    u64 collections = mal_gc_collection_count(vm);
    if (arg_count > 0 && args[0] == MAL_VALUE_TRUE) {
        // This function is a builtin written in C itself.
        if (collections != collections_before) collected_churns++;
        else if (vm->gc_native_frames > 1) held_churns++;
        else missed_churns++;
    }
    collections_before = collections;
    return MAL_VALUE_UNDEFINED;
}

static Stacks stacks_of(const MalVm *vm) {
    return (Stacks) {
        .spans = mal_isolate_locals()->root_span_head,
        .roots = vm->root_frame_head,
        .native_frames = vm->native_frame_count,
        .values = vm->value_stack_size,
        .frames = vm->frame_count,
        .collector_frames = vm->gc_native_frames,
    };
}

static void require_balanced(const MalVm *vm, Stacks before, i32 index) {
    Stacks after = stacks_of(vm);
    calls++;
    if (before.spans == after.spans && before.roots == after.roots &&
        before.native_frames == after.native_frames && before.values == after.values &&
        before.frames == after.frames && before.collector_frames == after.collector_frames)
        return;
    fprintf(stderr, "function %d left the root or frame stacks unbalanced\n", (int) index);
    abort();
}

static MalValue probe(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalEnv *env,
    MalValue callee, void *entry_state
) {
    // The program itself runs without a function object.
    i32 index = mal_value_is_function_object(callee)
        ? mal_function_object_function_index(mal_value_to_function_object(callee)) : 0;
    Stacks before = stacks_of(vm);
    MalValue result =
        own[index].compiled(vm, this_value, args, arg_count, new_target, env, callee, entry_state);
    require_balanced(vm, before, index);
    return result;
}

int main(int argc, char **argv) {
    MalPocIsolate *isolate = mal_poc_isolate_new(argc, argv);
    MalVm *vm = mal_poc_isolate_vm(isolate);
    mal_intrinsic_define_method(
        vm, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]), "churning", churning);
    const MalRuntimeImage *image = vm->runtime_image;
    usize count = (usize) image->function_count;
    MalFunction *functions = (MalFunction *) image->functions;
    own = malloc(count * sizeof *own);
    if (own == nullptr) abort();
    memcpy(own, functions, count * sizeof *own);
    for (usize index = 0; index < count; index++) {
        if (functions[index].compiled == nullptr) continue;
        functions[index].compiled = probe;
        functions[index].numbers = nullptr;
    }
    int status = mal_poc_isolate_run(isolate);
    fprintf(stderr, "%lld balanced calls, churns: %lld collected, %lld held back, %lld missed\n",
        (long long) calls, (long long) collected_churns, (long long) held_churns, (long long) missed_churns);
    if (calls == 0 || (vm->gc_stress_enabled && (collected_churns == 0 || missed_churns > 0))) return 1;
    return status;
}
