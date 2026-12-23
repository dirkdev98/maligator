#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "function_object.h"
#include "mal_poc.h"
#include "vm.h"

/*
 * Runs the program with both entries of every function replaced by one that compares the
 * runtime's root and frame stacks before and after the function's own. A function that
 * returns or throws with a root of its own still published would hand the collector a dead
 * frame, which the next exit of its caller hides.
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
    i32 index = mal_function_object_function_index(mal_value_to_function_object(callee));
    Stacks before = stacks_of(vm);
    MalValue result =
        own[index].compiled(vm, this_value, args, arg_count, new_target, env, callee, entry_state);
    require_balanced(vm, before, index);
    return result;
}

int main(int argc, char **argv) {
    MalPocIsolate *isolate = mal_poc_isolate_new(argc, argv);
    const MalRuntimeImage *image = mal_poc_isolate_vm(isolate)->runtime_image;
    usize count = (usize) image->function_count;
    MalFunction *functions = (MalFunction *) image->functions;
    own = malloc(count * sizeof *own);
    if (own == nullptr) abort();
    memcpy(own, functions, count * sizeof *own);
    // The first function is the program itself.
    for (usize index = 1; index < count; index++) {
        if (functions[index].compiled == nullptr) continue;
        functions[index].compiled = probe;
        functions[index].numbers = nullptr;
    }
    int status = mal_poc_isolate_run(isolate);
    fprintf(stderr, "%lld balanced calls\n", (long long) calls);
    return calls > 0 ? status : 1;
}
