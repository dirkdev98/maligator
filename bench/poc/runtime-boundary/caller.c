/*
 * A hand-written stand-in for compiled `readOwner` from boundary.js, linked against the
 * runtime pack like an application. It publishes a walked frame record and a root
 * frame as generated code does, reads `value` through the runtime's ordinary property
 * get, and runs its finally block around a pending exception. The getter and `cleanup` each force a
 * full collection. The process prints one JSON report line on stdout.
 *
 * Usage: caller <return|throw|uncaught|unrooted> <precise|conservative>
 *
 * `precise` skips the conservative native stack scan, so the root frame is the only
 * thing that can keep the owner alive across `cleanup`'s collection. `unrooted` leaves
 * the owner out of the root frame as the negative control: the owner must die, and the
 * fixture never dereferences it after that collection.
 */
#include "mal_poc.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "gc.h"
#include "intrinsics.h"
#include "utf8.h"
#include "vm.h"
#include "vm_ops.h"

#if !MAL_NATIVE_FRAME_WALK
#error "the boundary fixture publishes walked frame records"
#endif

#define READ_OWNER_INDEX 1

/* Function 0 stays the pack's entry; see pack_main.c. */
extern MalValue mal_poc_entry(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target,
    MalEnv *env, MalValue callee, void *entry_state);

static MalValue read_owner(MalVm *vm, MalValue owner, bool root_owner);

static MalString string_constants[] = {
    {
        .header = MAL_HEAP_HEADER_IMMORTAL(MAL_HEAP_STRING),
        .storage = MAL_STRING_STORAGE_EXTERNAL,
        .latin1 = 1,
        .length = 9,
        .latin1_units = (const u8 *) "readOwner",
    },
};

static const char *const files[] = {"compiled://boundary.js"};

/* boundary.js positions of `owner.value` (the property name, as V8 reports it) and of
 * the `cleanup()` call. Columns are 0-based; traces print them 1-based. */
static const MalSourcePos source_positions[] = {
    {.line = 3, .column = 15, .inlined_function_index = -1, .caller_pos_id = -1},
    {.line = 5, .column = 2, .inlined_function_index = -1, .caller_pos_id = -1},
};

enum { POSITION_GETTER, POSITION_CLEANUP };
static const u16 read_owner_positions[] = {0, 1};

static const MalFunction functions[] = {
    {
        .compiled = mal_poc_entry,
        .name_string_index = -1,
        .kind = MAL_FUNCTION_KIND_NORMAL,
        .closure_capture_owner_count = -1,
        .argument_retention_limit = -1,
        .file_index = -1,
        .strict = true,
    },
    {
        .native_positions = read_owner_positions,
        .name_string_index = 0,
        .kind = MAL_FUNCTION_KIND_NORMAL,
        .parameter_count = 1,
        .length = 1,
        .closure_capture_owner_count = -1,
        .argument_retention_limit = -1,
        .file_index = 0,
        .position_count = -(i32) countof(read_owner_positions),
        .strict = true,
    },
};

MalRuntimeImage mal_runtime_image = {
    .function_count = countof(functions),
    .functions = functions,
    .engine_policy = MAL_ENGINE_POLICY_NO_EVAL,
    .conservative_stack_roots = true,
    .string_constant_count = countof(string_constants),
    .string_constants = string_constants,
    .file_count = countof(files),
    .files = files,
    .source_position_count = countof(source_positions),
    .source_positions = source_positions,
};

/*
 * Cells whose death the report observes. A finalizer must not touch other cells, so it
 * only matches addresses. An address reused after a death can only count again for an
 * entry that already died, so the report says whether a cell died, never how often.
 */
enum { GARBAGE_PER_COLLECTION = 64, TRACK_CAPACITY = 1 + 2 * GARBAGE_PER_COLLECTION };
static MalHeapHeader *tracked[TRACK_CAPACITY];
static u32 finalizations[TRACK_CAPACITY];
static usize tracked_count;
enum { TRACKED_OWNER = 0 };

static void count_finalized(MalHeapHeader *cell) {
    for (usize index = 0; index < tracked_count; index++) {
        if (tracked[index] == cell) finalizations[index]++;
    }
}

static void track(MalObject *object) {
    if (tracked_count == TRACK_CAPACITY) abort();
    tracked[tracked_count++] = &object->header;
}

static void allocate_garbage(MalVm *vm) {
    for (usize index = 0; index < GARBAGE_PER_COLLECTION; index++) {
        track(mal_intrinsic_new_object(vm));
    }
}

static struct {
    i32 getter_calls;
    i32 cleanup_calls;
    bool getter_throws;
} observed;

enum { SLOT_OWNER, SLOT_RESULT, SLOT_THROWN, SLOT_CALLEE, SLOT_COUNT };
static const MalFrameDescriptor read_owner_roots_desc = {
    .function_index = READ_OWNER_INDEX,
    .slot_count = SLOT_COUNT,
};

static MalValue owner_value_getter(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target,
    MalValue callee) {
    (void) this_value;
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;
    observed.getter_calls++;
    MalValue result = mal_value_new_undefined();
    MalRootSpan span;
    mal_gc_root(&span, &result, 1);
    MalString *text = mal_string_from_utf8(&vm->heap, (const byte *) "getter result", 13);
    if (text == nullptr) abort();
    result = mal_value_from_string(text);
    allocate_garbage(vm);
    mal_gc_collect(vm);
    mal_gc_unroot(&span);
    if (observed.getter_throws) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, (const byte *) "getter threw");
        return mal_value_new_undefined();
    }
    return result;
}

static MalValue cleanup_function(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target,
    MalValue callee) {
    (void) this_value;
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) callee;
    observed.cleanup_calls++;
    allocate_garbage(vm);
    mal_gc_collect(vm);
    return mal_value_new_undefined();
}

#define MAL_COMPILED_FRAME \
    __attribute__((section(MAL_COMPILED_TEXT_SECTION), noinline, disable_tail_calls))

/* Written by stack walks, which learn the record's frame offset on first use. */
static MalCompiledFrameDesc read_owner_frame_desc
    __attribute__((section(MAL_COMPILED_FRAME_DESC_SECTION))) = {
        .code = (const void *) read_owner,
        .function_index = READ_OWNER_INDEX,
    };

/* The record is complete before the stack check: an overflow's own capture walks this frame. */
static bool enter_read_owner(MalVm *vm, MalNativeFrame *record, void *frame_address) {
    record->desc = &read_owner_frame_desc;
    record->frame = (uptr) frame_address;
    record->position_entry = 0;
    return mal_vm_native_stack_address() >= mal_vm_entry_stack_limit(vm) ||
        mal_vm_enter_compiled_frame_limit(vm, record);
}

MAL_COMPILED_FRAME static MalValue read_owner(MalVm *vm, MalValue owner, bool root_owner) {
    MalNativeFrame record;
    if (!enter_read_owner(vm, &record, __builtin_frame_address(0))) {
        return mal_value_new_undefined();
    }
    MalValue slots[SLOT_COUNT] = {
        root_owner ? owner : MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED,
        MAL_VALUE_UNDEFINED,
    };
    MalRootFrame roots = {
        .prev = vm->root_frame_head,
        .desc = &read_owner_roots_desc,
        .slots = slots,
    };
    vm->root_frame_head = &roots;

    record.position_entry = POSITION_GETTER + 1;
    bool returned = mal_vm_get_property(
        vm, owner, mal_intrinsic_string_key(vm, (const byte *) "value"), &slots[SLOT_RESULT]);

    // An isolate termination is not a JavaScript exception: no finally block runs, and
    // it keeps propagating.
    if (!returned && mal_gc_terminating()) {
        vm->root_frame_head = roots.prev;
        return mal_value_new_undefined();
    }
    // The finally block runs with no exception pending, since a pending throw poisons
    // every call, and holds the exception in a root slot across its own collections.
    MalCompletionKind pending = vm->completion.kind;
    slots[SLOT_THROWN] = vm->completion.value;
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = MAL_VALUE_UNDEFINED};
    record.position_entry = POSITION_CLEANUP + 1;
    bool cleaned = mal_vm_get_property(
        vm, vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS],
        mal_intrinsic_string_key(vm, (const byte *) "cleanup"), &slots[SLOT_CALLEE]);
    if (cleaned) {
        cleaned = mal_vm_call_value(vm, slots[SLOT_CALLEE], MAL_VALUE_UNDEFINED, nullptr, 0).kind ==
            MAL_COMPLETION_NORMAL;
    }
    // An abrupt finally replaces the try block's completion; a normal one restores it.
    if (cleaned && pending == MAL_COMPLETION_THROW) {
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = slots[SLOT_THROWN]};
    }
    MalValue result = cleaned && returned ? slots[SLOT_RESULT] : MAL_VALUE_UNDEFINED;
    vm->root_frame_head = roots.prev;
    return result;
}

typedef struct BoundarySnapshot {
    MalRootSpan *root_span_head;
    MalRootFrame *root_frame_head;
    i32 native_frame_count;
    i32 value_stack_size;
    i32 frame_count;
    i32 gc_native_frames;
} BoundarySnapshot;

static BoundarySnapshot boundary_snapshot(const MalVm *vm) {
    return (BoundarySnapshot) {
        .root_span_head = mal_root_span_head,
        .root_frame_head = vm->root_frame_head,
        .native_frame_count = vm->native_frame_count,
        .value_stack_size = vm->value_stack_size,
        .frame_count = vm->frame_count,
        .gc_native_frames = vm->gc_native_frames,
    };
}

static bool snapshots_equal(const BoundarySnapshot *before, const BoundarySnapshot *after) {
    return before->root_span_head == after->root_span_head &&
        before->root_frame_head == after->root_frame_head &&
        before->native_frame_count == after->native_frame_count &&
        before->value_stack_size == after->value_stack_size &&
        before->frame_count == after->frame_count &&
        before->gc_native_frames == after->gc_native_frames;
}

/* Prints a JSON string literal for a string value, or null for anything else. */
static void print_json_string(MalValue value) {
    if (!mal_value_is_string(value)) {
        printf("null");
        return;
    }
    usize length = 0;
    byte *text = mal_string_to_utf8(mal_value_to_string(value), &length);
    if (text == nullptr) abort();
    putchar('"');
    for (usize index = 0; index < length; index++) {
        byte unit = text[index];
        if (unit == '"' || unit == '\\') printf("\\%c", unit);
        else if (unit == '\n') printf("\\n");
        else if (unit < 0x20) printf("\\u%04x", unit);
        else putchar(unit);
    }
    putchar('"');
    free(text);
}

/*
 * Prints a property of the pending exception. The read runs with the throw set aside,
 * and `stack` is a getter that may reach a safepoint, so both values stay rooted.
 */
static void print_thrown_property(MalVm *vm, const char *name) {
    MalCompletion saved = vm->completion;
    MalValue roots[2] = {saved.value, MAL_VALUE_UNDEFINED};
    MalRootSpan span;
    mal_gc_root(&span, roots, 2);
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = MAL_VALUE_UNDEFINED};
    if (!mal_vm_get_property(vm, roots[0], mal_intrinsic_string_key(vm, (const byte *) name), &roots[1])) {
        roots[1] = MAL_VALUE_UNDEFINED;
    }
    vm->completion = saved;
    printf(",\"%s\":", name);
    print_json_string(roots[1]);
    mal_gc_unroot(&span);
}

MalValue mal_app_main(MalVm *vm) {
    const char *variant = vm->launch.argc > 1 ? vm->launch.argv[1] : "";
    const char *roots_mode = vm->launch.argc > 2 ? vm->launch.argv[2] : "";
    bool unrooted = strcmp(variant, "unrooted") == 0;
    bool uncaught = strcmp(variant, "uncaught") == 0;
    observed.getter_throws = uncaught || strcmp(variant, "throw") == 0;
    if (!observed.getter_throws && !unrooted && strcmp(variant, "return") != 0) {
        fprintf(stderr, "unknown variant '%s'\n", variant);
        exit(2);
    }
    if (strcmp(roots_mode, "precise") == 0) mal_gc_test_precise_stack_roots = true;
    else if (strcmp(roots_mode, "conservative") != 0) {
        fprintf(stderr, "unknown roots mode '%s'\n", roots_mode);
        exit(2);
    }
    if (unrooted && !mal_gc_test_precise_stack_roots) {
        fprintf(stderr, "the unrooted control needs precise roots\n");
        exit(2);
    }

    MalObject *global = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]);
    mal_intrinsic_define_method_n(vm, global, (const byte *) "cleanup", 0, cleanup_function);

    // Built in a root span, which readOwner's root frame replaces as the only root for
    // the call: the span ends before the call, and precise mode scans no C locals.
    MalValue setup[2] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan setup_span;
    mal_gc_root(&setup_span, setup, 2);
    MalObject *owner_object = mal_intrinsic_new_object(vm);
    setup[0] = mal_value_from_object(owner_object);
    MalString *payload = mal_string_from_utf8(&vm->heap, (const byte *) "owner payload", 13);
    if (payload == nullptr) abort();
    setup[1] = mal_value_from_string(payload);
    mal_intrinsic_define_data(vm, owner_object, (const byte *) "payload", setup[1], MAL_PROPERTY_WRITABLE);
    mal_intrinsic_define_accessor_n(
        vm, owner_object, mal_intrinsic_string_key(vm, (const byte *) "value"), (const byte *) "get value", 0,
        owner_value_getter, nullptr, 0, nullptr, MAL_PROPERTY_CONFIGURABLE);
    MalValue owner = setup[0];
    mal_gc_unroot(&setup_span);

    tracked_count = 0;
    track(owner_object);
    mal_gc_register_finalizer(MAL_HEAP_OBJECT, count_finalized);

    BoundarySnapshot before = boundary_snapshot(vm);
    MalValue result = read_owner(vm, owner, !unrooted);
    BoundarySnapshot after = boundary_snapshot(vm);
    bool threw = vm->completion.kind == MAL_COMPLETION_THROW;

    // No collection can run between readOwner's return and these reads, so an owner no
    // collection finalized is still valid; the unrooted control's dead owner is never
    // read.
    MalValue payload_after = MAL_VALUE_UNDEFINED;
    if (!unrooted && finalizations[TRACKED_OWNER] == 0) {
        MalCompletion saved = vm->completion;
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = MAL_VALUE_UNDEFINED};
        (void) mal_vm_get_property(
            vm, owner, mal_intrinsic_string_key(vm, (const byte *) "payload"), &payload_after);
        vm->completion = saved;
    }
    mal_gc_register_finalizer(MAL_HEAP_OBJECT, nullptr);

    usize garbage_survivors = 0;
    for (usize index = TRACKED_OWNER + 1; index < tracked_count; index++) {
        if (finalizations[index] == 0) garbage_survivors++;
    }

    printf("{\"variant\":\"%s\",\"roots\":\"%s\"", variant, roots_mode);
    printf(",\"getterCalls\":%d,\"cleanupCalls\":%d", observed.getter_calls, observed.cleanup_calls);
    printf(",\"balanced\":%s", snapshots_equal(&before, &after) ? "true" : "false");
    printf(",\"ownerFinalized\":%s", finalizations[TRACKED_OWNER] > 0 ? "true" : "false");
    printf(",\"garbageTracked\":%zu,\"garbageSurvivors\":%zu", tracked_count - 1, garbage_survivors);
    printf(",\"payloadAfter\":");
    print_json_string(payload_after);
    if (threw) {
        printf(",\"outcome\":\"throw\"");
        print_thrown_property(vm, "message");
        print_thrown_property(vm, "stack");
    } else {
        printf(",\"outcome\":\"return\",\"value\":");
        print_json_string(result);
    }
    printf("}\n");
    fflush(stdout);

    if (threw && !uncaught) {
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = MAL_VALUE_UNDEFINED};
    }
    return MAL_VALUE_UNDEFINED;
}
