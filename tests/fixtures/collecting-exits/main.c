#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "function_object.h"
#include "gc.h"
#include "intrinsics.h"
#include "mal_poc.h"
#include "utf8.h"
#include "vm.h"

/*
 * Runs the program with every function's entry replaced by one that compares the runtime's
 * root and frame stacks before and after the function's own. A function that returns or
 * throws with a root of its own still published would hand the collector a dead frame,
 * which the next exit of its caller hides. Calls from the function's own module go past
 * this entry; the walk over the machine code in exits.test.ts sees those exits.
 *
 * It also reports, by the name the program gives each place, whether the garbage made there
 * between two calls of `churning` was collected right there. The runtime holds collections
 * back while a builtin written in C runs that has not rooted what it holds, such as the
 * `next` of a generator: what its body keeps is only collected around while it is suspended.
 */

typedef struct Stacks {
    MalRootSpan *spans;
    MalRootFrame *roots;
    i32 values;
    i32 collector_frames;
} Stacks;

static MalFunction *own;
static i64 calls;

/* How often the garbage of one place was collected, held back by a builtin, or neither. */
typedef struct Place {
    byte *name;
    usize length;
    i64 collected;
    i64 held;
    i64 missed;
} Place;

static Place places[64];
static usize place_count;
static u64 collections_before;

static Place *place_of(MalValue name) {
    usize length = 0;
    byte *bytes = mal_string_to_utf8(mal_value_to_string(name), &length);
    if (bytes == nullptr) abort();
    for (usize index = 0; index < place_count; index++) {
        if (places[index].length != length || memcmp(places[index].name, bytes, length) != 0) continue;
        free(bytes);
        return &places[index];
    }
    if (place_count == countof(places)) abort();
    places[place_count] = (Place) {.name = bytes, .length = length};
    return &places[place_count++];
}

static MalValue churning(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalValue callee
) {
    (void) this_value;
    (void) new_target;
    (void) callee;
    u64 collections = mal_gc_collection_count(vm);
    if (arg_count > 1 && args[1] == MAL_VALUE_TRUE) {
        Place *place = place_of(args[0]);
        // This function is a builtin written in C itself.
        if (collections != collections_before) place->collected++;
        else if (vm->gc_native_frames > 1) place->held++;
        else place->missed++;
    }
    collections_before = collections;
    return MAL_VALUE_UNDEFINED;
}

static Stacks stacks_of(const MalVm *vm) {
    return (Stacks) {
        .spans = mal_isolate_locals()->root_span_head,
        .roots = vm->root_frame_head,
        .values = vm->value_stack_size,
        .collector_frames = vm->gc_native_frames,
    };
}

static void require_balanced(const MalVm *vm, Stacks before, i32 index) {
    Stacks after = stacks_of(vm);
    calls++;
    if (before.spans == after.spans && before.roots == after.roots &&
        before.values == after.values &&
        before.collector_frames == after.collector_frames)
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

/* The entry that steps an iterator shares the field of the numbers entry, and `next` has no other. */
static MalValue probe_step(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target, MalEnv *env,
    MalValue callee, void *entry_state
) {
    i32 index = mal_function_object_function_index(mal_value_to_function_object(callee));
    Stacks before = stacks_of(vm);
    MalValue result =
        own[index].iterator_next(vm, this_value, args, arg_count, new_target, env, callee, entry_state);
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
        if (functions[index].has_iterator_next) functions[index].iterator_next = probe_step;
        else functions[index].numbers = nullptr;
    }
    int status = mal_poc_isolate_run(isolate);
    fprintf(stderr, "balanced calls: %lld\n", (long long) calls);
    for (usize index = 0; index < place_count; index++) {
        const Place *place = &places[index];
        fprintf(stderr, "place: %.*s: %lld collected, %lld held, %lld missed\n", (int) place->length,
            (const char *) place->name, (long long) place->collected, (long long) place->held,
            (long long) place->missed);
    }
    return calls == 0 ? 1 : status;
}
