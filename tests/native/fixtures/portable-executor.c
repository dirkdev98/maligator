#include "portable_executor.h"

#include "gc.h"
#include "intrinsics.h"
#include "microtask.h"
#include "promise_object.h"
#include "vm.h"
#include "vm_ops.h"
#include "utf8.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/resource.h>

#define REQUIRE(condition) do { \
    if (!(condition)) { fprintf(stderr, "%s:%d: %s\n", __FILE__, __LINE__, #condition); abort(); } \
} while (false)

static MalPortablePlan *load(const char *file, MalVm *owner, const char **error) {
    FILE *stream = fopen(file, "rb");
    REQUIRE(stream != nullptr && fseek(stream, 0, SEEK_END) == 0);
    long size = ftell(stream);
    REQUIRE(size > 0 && fseek(stream, 0, SEEK_SET) == 0);
    uint8_t *bytes = malloc((size_t) size);
    REQUIRE(bytes != nullptr && fread(bytes, 1, (size_t) size, stream) == (size_t) size);
    fclose(stream);
    MalPortablePlan *plan;
    *error = mal_portable_plan_load(bytes, (size_t) size, owner, &plan);
    free(bytes);
    return plan;
}

static MalPortablePlan *load_owned(const char *file, MalVm *owner) {
    const char *error;
    MalPortablePlan *plan = load(file, owner, &error);
    if (error != nullptr) fprintf(stderr, "%s: %s\n", file, error);
    REQUIRE(error == nullptr && plan != nullptr);
    return plan;
}

static MalPortablePlan *load_plan(const char *file) {
    return load_owned(file, nullptr);
}

static MalValue global(MalVm *vm) {
    return vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS];
}

static MalValue get(MalVm *vm, MalValue object, const char *name) {
    MalRootSpan span;
    mal_gc_root(&span, &object, 1);
    MalValue value;
    REQUIRE(mal_vm_get_property(vm, object, mal_intrinsic_string_key(vm, name), &value));
    mal_gc_unroot(&span);
    return value;
}

static void clear_entry(MalVm *vm) {
    REQUIRE(mal_vm_set_property(vm, global(vm), mal_intrinsic_string_key(vm, "entry"),
        MAL_VALUE_UNDEFINED, global(vm)));
}

static MalValue invoke(MalVm *vm, MalValue function, MalValue receiver, const MalValue *args, i32 argc) {
    MalCompletion result = mal_vm_call_value(vm, function, receiver, args, argc);
    REQUIRE(result.kind == MAL_COMPLETION_NORMAL);
    return result.value;
}

static MalValue entry(MalVm *vm, MalPortablePlan *plan) {
    MalPortableBinding *binding;
    MalValue registration;
    const char *error = mal_portable_register(vm, plan, &binding, &registration);
    if (error != nullptr) fprintf(stderr, "registration: %s\n", error);
    REQUIRE(error == nullptr && mal_value_is_heap(registration));
    (void) mal_portable_run(vm, binding);
    REQUIRE(!mal_poc_exception_pending(vm));
    MalValue result = get(vm, global(vm), "entry");
    REQUIRE(mal_value_is_function_object(result));
    clear_entry(vm);
    return result;
}

static void print(MalValue value) {
    REQUIRE(mal_value_is_string(value));
    usize length;
    byte *bytes = mal_string_to_utf8(mal_value_to_string(value), &length);
    REQUIRE(bytes != nullptr);
    fwrite(bytes, 1, length, stdout);
    puts("");
    free(bytes);
}

static void reentry(MalVm *vm, const char *a_file, const char *b_file, char **invalid) {
    MalValue roots[6] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED,
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalPortablePlan *a = load_plan(a_file);
    roots[0] = entry(vm, a);
    mal_portable_plan_release(a);
    i32 before = vm->dynamic_function_count;
    const char *expected[] = {"another version", "primordials policies", "reaches no function", "truncated"};
    for (i32 i = 0; i < (i32) countof(expected); i++) {
        const char *error;
        REQUIRE(load(invalid[i], nullptr, &error) == nullptr);
        REQUIRE(error != nullptr && strstr(error, expected[i]) != nullptr);
        REQUIRE(vm->dynamic_function_count == before && !mal_poc_exception_pending(vm));
    }
    MalPortablePlan *missing = load_plan(invalid[countof(expected)]);
    MalPortableBinding *binding;
    MalValue registration;
    const char *error = mal_portable_register(vm, missing, &binding, &registration);
    REQUIRE(error != nullptr && strstr(error, "installer missing") != nullptr);
    REQUIRE(binding == nullptr && mal_value_is_undefined(registration));
    REQUIRE(vm->dynamic_function_count == before && !mal_poc_exception_pending(vm));
    mal_portable_plan_release(missing);

    MalPortablePlan *b = load_plan(b_file);
    roots[1] = entry(vm, b);
    mal_portable_plan_release(b);
    roots[2] = mal_value_from_object(mal_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE])));
    REQUIRE(mal_vm_set_property(vm, roots[2], mal_intrinsic_string_key(vm, "value"), mal_value_from_i32(2), roots[2]));
    roots[3] = roots[1];
    roots[4] = mal_value_from_i32(5);
    roots[5] = roots[0];
    MalRootFrame *frames = vm->root_frame_head;
    REQUIRE(mal_value_to_i32(invoke(vm, roots[0], roots[2], roots + 3, 3)) == 24);
    roots[4] = mal_value_from_i32(-1);
    MalCompletion result = mal_vm_call_value(vm, roots[0], roots[2], roots + 3, 3);
    REQUIRE(result.kind == MAL_COMPLETION_THROW);
    roots[4] = mal_poc_catch(vm);
    mal_gc_collect(vm);
    print(get(vm, roots[4], "stack"));
    roots[3] = MAL_VALUE_UNDEFINED;
    roots[4] = mal_value_from_i32(1);
    REQUIRE(mal_value_to_i32(invoke(vm, roots[0], roots[2], roots + 3, 2)) == 13);
    REQUIRE(mal_value_to_i32(invoke(vm, roots[1], roots[2], roots + 3, 2)) == 23);
    REQUIRE(vm->completion.kind == MAL_COMPLETION_NORMAL && vm->root_frame_head == frames);
    REQUIRE(mal_root_span_head == &span);
    mal_gc_unroot(&span);
}

static MalValue next(MalVm *vm, MalValue generator) {
    MalValue method = get(vm, generator, "next");
    return get(vm, invoke(vm, method, generator, nullptr, 0), "value");
}

static __attribute__((noinline)) MalValue start_lifetime(MalVm *vm, MalPortablePlan *plan, i32 index) {
    MalValue function = entry(vm, plan);
    MalValue choice = mal_value_from_i32(index);
    return invoke(vm, function, MAL_VALUE_UNDEFINED, &choice, 1);
}

static __attribute__((noinline)) void run_drop(MalVm *vm, const char *filename) {
    MalPortablePlan *plan = load_plan(filename);
    MalValue function = entry(vm, plan);
    (void) invoke(vm, function, MAL_VALUE_UNDEFINED, nullptr, 0);
    mal_portable_plan_release(plan);
}

// Conservative collection can see stale observer values until this frame returns.
static __attribute__((noinline)) void observe_lifetime(MalVm *vm, const char *file, const char *other_file) {
    MalValue roots[4] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalPortablePlan *plan = load_plan(file);
    // Each observer gets its own registration so it must retain its own rows.
    for (u32 i = 0; i < countof(roots); i++) roots[i] = start_lifetime(vm, plan, i);
    mal_portable_plan_release(plan);

    print(next(vm, roots[1]));
    mal_gc_collect(vm);
    print(invoke(vm, roots[0], MAL_VALUE_UNDEFINED, nullptr, 0));
    print(next(vm, roots[1]));
    REQUIRE(mal_value_is_heap_type(roots[3], MAL_HEAP_PROMISE_OBJECT));
    MalPromiseObject *promise = (MalPromiseObject *) mal_value_to_object(roots[3]);
    REQUIRE(promise->state == MAL_PROMISE_PENDING);
    mal_vm_drain_microtasks(vm);
    REQUIRE(promise->state == MAL_PROMISE_FULFILLED);
    print(promise->result);
    roots[0] = roots[1] = roots[3] = MAL_VALUE_UNDEFINED;
    mal_gc_collect(vm);
    run_drop(vm, other_file);
    mal_gc_collect(vm);
    print(get(vm, roots[2], "stack"));
    roots[2] = MAL_VALUE_UNDEFINED;
    mal_gc_unroot(&span);
}

static i32 occupied_function_slots(const MalVm *vm) {
    i32 occupied = 0;
    for (i32 slot = 0; slot < vm->dynamic_function_count; slot++) {
        occupied += vm->dynamic_functions[slot] != nullptr;
    }
    return occupied;
}

static void lifetime(MalVm *vm, const char *file, const char *other_file) {
    observe_lifetime(vm, file, other_file);
    // Check bounded reuse through the normal registration and GC paths.
    for (i32 i = 0; i < 32; i++) {
        run_drop(vm, file);
        mal_gc_collect(vm);
    }
    struct rusage start, end;
    REQUIRE(getrusage(RUSAGE_SELF, &start) == 0);
    i32 peak_span = 0;
    i32 retained_span = 0;
    i32 peak_occupied = 0;
    i32 retained_occupied = 0;
    for (i32 i = 0; i < 1000; i++) {
        run_drop(vm, file);
        i32 occupied = occupied_function_slots(vm);
        if (vm->dynamic_function_count > peak_span) peak_span = vm->dynamic_function_count;
        if (occupied > peak_occupied) peak_occupied = occupied;
        mal_gc_collect(vm);
        occupied = occupied_function_slots(vm);
        if (vm->dynamic_function_count > retained_span) retained_span = vm->dynamic_function_count;
        if (occupied > retained_occupied) retained_occupied = occupied;
    }
    REQUIRE(getrusage(RUSAGE_SELF, &end) == 0);
#if defined(__APPLE__)
    long scale = 1;
#else
    long scale = 1024;
#endif
    long rss_growth = scale * (end.ru_maxrss - start.ru_maxrss);
    printf("function slot span: peak %d, retained %d\n", peak_span, retained_span);
    printf("occupied function slots: peak %d, retained %d\n", peak_occupied, retained_occupied);
    printf("peak RSS growth %ld bytes\n", rss_growth);
    // A failed requirement aborts, which would lose the figures.
    fflush(stdout);
    REQUIRE(peak_occupied > retained_occupied && peak_span <= 16 && rss_growth < 32 * 1024 * 1024);
}

static usize code_bytes(const MalVm *vm) {
    return vm->heap.current_usage.code_bytes;
}

/* Closures leave the plan through these frames only, so no stale stack word keeps one alive. */
static MalValue shared_closures[2];

static __attribute__((noinline)) void share_closure(MalVm *vm, MalPortablePlan *plan, u32 index) {
    shared_closures[index] = start_lifetime(vm, plan, 0);
}

static __attribute__((noinline)) void drop_closure(MalVm *vm, u32 index) {
    shared_closures[index] = MAL_VALUE_UNDEFINED;
    mal_gc_collect(vm);
}

static __attribute__((noinline)) void call_closure(MalVm *vm, u32 index) {
    print(invoke(vm, shared_closures[index], MAL_VALUE_UNDEFINED, nullptr, 0));
}

/*
 * A plan an isolate loads counts toward its budget from its load to its last
 * reference, once however many registrations share it, and each registration counts
 * on its own until it is reclaimed. Releasing the loader's reference, as a cache does
 * on eviction, leaves the plan charged while a closure still runs it.
 */
static void accounting(MalVm *vm, const char *file) {
    shared_closures[0] = shared_closures[1] = MAL_VALUE_UNDEFINED;
    MalRootSpan span;
    mal_gc_root(&span, shared_closures, countof(shared_closures));
    mal_gc_collect(vm);
    usize baseline = code_bytes(vm);
    MalPortablePlan *plan = load_owned(file, vm);
    usize plan_bytes = code_bytes(vm) - baseline;
    REQUIRE(plan_bytes > 0 && plan_bytes == mal_portable_plan_bytes(plan));
    share_closure(vm, plan, 0);
    usize first = code_bytes(vm) - baseline - plan_bytes;
    share_closure(vm, plan, 1);
    usize second = code_bytes(vm) - baseline - plan_bytes - first;
    REQUIRE(first > 0 && second == first);
    mal_portable_plan_release(plan);
    mal_gc_collect(vm);
    REQUIRE(code_bytes(vm) == baseline + plan_bytes + first + second);
    drop_closure(vm, 0);
    REQUIRE(code_bytes(vm) == baseline + plan_bytes + second);
    call_closure(vm, 1);
    drop_closure(vm, 1);
    REQUIRE(code_bytes(vm) == baseline);
    printf("plan %zu bytes, registration %zu bytes\n", plan_bytes, first);
    mal_gc_unroot(&span);
}

typedef struct Child {
    MalPortablePlan *plan;
    char **argv;
} Child;

static void *second_vm(void *data) {
    Child *child = data;
    mal_isolate_thread_entered();
    MalPocIsolate *isolate = mal_poc_isolate_new(1, child->argv);
    MalVm *vm = mal_poc_isolate_vm(isolate);
    MalValue root = entry(vm, child->plan);
    MalRootSpan span;
    mal_gc_root(&span, &root, 1);
    REQUIRE(invoke(vm, root, MAL_VALUE_UNDEFINED, nullptr, 0) == mal_value_from_i32(1));
    mal_gc_unroot(&span);
    mal_poc_isolate_free(isolate);
    return nullptr;
}

static void isolation(MalVm *vm, const char *file, char **argv) {
    MalPortablePlan *plan = load_plan(file);
    MalValue roots[] = {entry(vm, plan), MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    REQUIRE(invoke(vm, roots[0], MAL_VALUE_UNDEFINED, nullptr, 0) == mal_value_from_i32(1));
    Child child = {.plan = plan, .argv = argv};
    pthread_t thread;
    mal_isolate_thread_starting();
    REQUIRE(pthread_create(&thread, nullptr, second_vm, &child) == 0);
    REQUIRE(pthread_join(thread, nullptr) == 0);
    mal_isolate_thread_joined();
    mal_portable_plan_release(plan);
    mal_gc_collect(vm);
    roots[1] = invoke(vm, roots[0], MAL_VALUE_UNDEFINED, nullptr, 0);
    REQUIRE(roots[1] == mal_value_from_i32(2));
    puts("surviving isolate called its plan");
    mal_gc_unroot(&span);
}

int mal_poc_run_fixture_main(int argc, char **argv) {
    MalPocIsolate *isolate = mal_poc_isolate_new(1, argv);
    MalVm *vm = mal_poc_isolate_vm(isolate);
    if (argc == 9 && strcmp(argv[1], "reentry") == 0) reentry(vm, argv[2], argv[3], argv + 4);
    else if (argc == 4 && strcmp(argv[1], "lifetime") == 0) lifetime(vm, argv[2], argv[3]);
    else if (argc == 3 && strcmp(argv[1], "isolation") == 0) isolation(vm, argv[2], argv);
    else if (argc == 3 && strcmp(argv[1], "accounting") == 0) accounting(vm, argv[2]);
    else REQUIRE(false);
    mal_poc_isolate_free(isolate);
    return 0;
}
