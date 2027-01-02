#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/*
 * The C ABI a prebuilt PoC runtime pack offers to application objects, versioned
 * by `PACK_ABI_VERSION` (src/compiler/abi.ts): the target's own, AAPCS64 on arm64
 * and System V on x86-64. No helper is variadic, since Darwin arm64 passes
 * variadic arguments on the stack where the other targets use registers.
 * MalValue is the runtime's NaN-boxed word
 * (runtime/src/value.h) and MalEnv stays opaque. Of MalVm, an application reads
 * only the words below and otherwise passes on the pointer the pack hands it. Of
 * heap cells it reads only the object, array and inline cache fields below, to
 * take a property access's monomorphic cache hit without a call.
 * The compiler has its own table of every constant and layout here, and preparing a
 * pack fails unless the two agree (src/runtime-pack/compiler-abi.ts). The layouts are
 * those of the pack's runtime, which is built without realms and is the same on
 * every target.
 *
 * The compiler's operation rows describe collection, program entry and completion
 * for each helper and indexed dispatcher path. A helper that throws leaves the
 * exception pending and returns undefined; the caller tests
 * `mal_poc_exception_pending`, or the completion byte below, before it uses the
 * result. A family that advertises precise roots publishes live values before a
 * collecting call. Conservative images scan callee-saved registers and native stacks.
 *
 * An application's static data is immutable once linked and shared by every isolate
 * of the process: the pack writes only each definition row's function index and where its
 * state starts, once, before the first isolate starts. Everything that changes at run time, such as
 * interned names and inline caches, lives in state each isolate owns (see
 * MAL_POC_VM_COMPILED_STATE_OFFSET), since an isolate's heap values and shapes mean
 * nothing to another.
 */
typedef uint64_t MalValue;
typedef struct MalVm MalVm;
struct MalRootFrame;
void mal_poc_push_root_frame(MalVm *vm, struct MalRootFrame *frame);
void mal_poc_pop_root_frame(MalVm *vm, struct MalRootFrame *frame);

typedef struct MalEnv MalEnv;

/* Immediate encodings from runtime/src/value.h that generated code embeds as constants. */
#define MAL_POC_NULL ((MalValue) 0xFFF9000000000000u)
#define MAL_POC_UNDEFINED ((MalValue) 0xFFF9000000000001u)
#define MAL_POC_TRUE ((MalValue) 0xFFF9000000000003u)
#define MAL_POC_FALSE ((MalValue) 0xFFF9000000000002u)
#define MAL_POC_INT32_TAG ((MalValue) 0xFFF4000000000000u)
#define MAL_POC_ARRAY_HOLE ((MalValue) 0xFFF9000000000008u)
/*
 * No JavaScript value: an uninitialized binding holds it, and the runtime operation
 * that steps an iterator returns it once the iterator is done.
 */
#define MAL_POC_EMPTY ((MalValue) 0xFFF9000000000009u)
/* Heap references compare at or above this; the low 48 bits address the cell. */
#define MAL_POC_HEAP_LOW ((MalValue) 0xFFFA000000000000u)
#define MAL_POC_PAYLOAD_MASK ((MalValue) 0x0000FFFFFFFFFFFFu)
static inline MalValue mal_poc_int32(int32_t value) {
    return MAL_POC_INT32_TAG | (uint32_t) value;
}

/* The native capture store's fast-path inputs. */
#define MAL_POC_VM_ISOLATE_OFFSET 16
#define MAL_POC_VM_MARKING_OFFSET 76
#define MAL_POC_HEAP_MARK_OFFSET 2
#define MAL_POC_HEAP_DIRTY_OFFSET 3
#define MAL_POC_HEAP_OLD 1
#define MAL_POC_HEAP_REMEMBERED 1
#define MAL_POC_HEAP_REMEMBERED_RANGE 2

/* Where a capture vector's first slot lives: offsetof(MalEnv, slots). */
#define MAL_POC_CAPTURE_SLOTS_OFFSET 24
#define MAL_POC_ITERATOR_RECORD_WORDS 3
#define MAL_POC_FRAME_TEXT_WORDS 9
/* The last word of such a record. An entry cursor counts the parts that its reader took. */
#define MAL_POC_ACTIVE_ARRAY_CURSOR 0
#define MAL_POC_EXHAUSTED_ARRAY_CURSOR 1
#define MAL_POC_ENTRY_CURSOR 2
#define MAL_POC_ENTRY_PARTS 2
/* What a step gives for an entry that it took apart, a marker that no iterable is. */
#define MAL_POC_ENTRY_APART MAL_POC_ARRAY_HOLE

/* offsetof(MalVm, completion.kind): a byte that is zero except while an exception is pending. */
#define MAL_POC_VM_COMPLETION_KIND_OFFSET 0

/*
 * offsetof(MalVm, stack_limit) and offsetof(MalVm, stack_poll_limits.entry), uintptr_t
 * words. Every function compares SP against the entry limit once its frame is
 * allocated, and again at inner loop polls, and calls mal_poc_enter when SP is below
 * it. Outermost loop polls call mal_poc_loop_boundary when FP is at or above the
 * boundary word. An urgent request raises the entry limit and lowers the boundary. A function that calls another also tests for that raised
 * limit when it returns, and then calls mal_poc_leave with its result. The runtime
 * tests it after the calls it makes itself, such as a getter's or a conversion's. A frame
 * too large for the runtime's stack margin first checks that SP minus the frame
 * stays above the stack limit, or 0 when the stack's bounds are unknown, and calls
 * mal_poc_stack_overflow otherwise.
 */
#define MAL_POC_VM_STACK_LIMIT_OFFSET 24
#define MAL_POC_VM_ENTRY_STACK_LIMIT_OFFSET 32
#define MAL_POC_VM_LOOP_BOUNDARY_OFFSET 40

/*
 * offsetof(MalVm, compiled_state): the isolate's array of definition state blocks,
 * indexed by the function index the pack wrote into each definition row. A row's
 * block holds its MalPocDefinition `site_count` sites, then `key_count` state words
 * for cached names and literal shapes. All bytes start at zero.
 * Generated code finds its own block from the VM by the `state` of its row.
 */
#define MAL_POC_VM_COMPILED_STATE_OFFSET 56
/*
 * offsetof(MalVm, call_entries), a table by function index of what an ordinary call may
 * enter or null, and offsetof(MalVm, function_capacity), its int32_t length.
 */
#define MAL_POC_VM_CALL_ENTRIES_OFFSET 64
#define MAL_POC_VM_CALL_ENTRY_COUNT_OFFSET 72
/*
 * offsetof(MalVm, compiled_words): the uint64_t constants of MAL_POC_VM_WORDS, which the
 * generated header lists. The pack writes them before the isolate runs any code.
 */
#define MAL_POC_VM_WORDS_OFFSET 80
#define MAL_POC_VM_ADDRESS_LOW 0xFFFD0000u

/*
 * offsetof(MalVm, semantic_epochs.primordial_bindings): a uint64_t that equals
 * MAL_POC_SEMANTIC_EPOCH_INITIAL while every global primordial binding such as
 * `Math` and every builtin it protects, such as `Math.sqrt`, is the realm's own.
 * It never returns to that value once broken.
 */
#define MAL_POC_VM_PRIMORDIAL_EPOCH_OFFSET 78152
#define MAL_POC_SEMANTIC_EPOCH_INITIAL 1

/*
 * Cell fields a property hit reads, from runtime/src/{heap,object,array_object}.h.
 * A hit compares the shape word of an object, which is no shape while the object keeps its
 * fields elsewhere or other code depends on them, and reads its compact fields. For an Array
 * it checks the heap type byte before it reads the dense elements. A guarded call reads a function object's definition index and creation
 * environment the same way. A property hit stores only when neither the old nor the
 * new value is a heap reference, which needs no barrier, and otherwise calls the
 * helper.
 */
#define MAL_POC_HEAP_TYPE_OFFSET 0
#define MAL_POC_HEAP_TYPE_OBJECT 4
#define MAL_POC_HEAP_TYPE_ARRAY 9
#define MAL_POC_HEAP_TYPE_FUNCTION 6
#define MAL_POC_FUNCTION_INDEX_OFFSET 24
#define MAL_POC_FUNCTION_SETTLED_OFFSET 28
#define MAL_POC_FUNCTION_WINDOW_OFFSET 30
#define MAL_POC_FUNCTION_ENVIRONMENT_OFFSET 32
#define MAL_POC_PLAIN_FUNCTION_ENTRY_OFFSET 40
#define MAL_POC_HEAP_TYPE_NATIVE_FUNCTION 7
#define MAL_POC_HEAP_TYPE_BOUND_FUNCTION 8
#define MAL_POC_NATIVE_CALLBACK_OFFSET 56
#define MAL_POC_OBJECT_FLAGS_OFFSET 4
#define MAL_POC_OBJECT_PROTOTYPE_FLAG (1u << 5)
/* `watched_method_proto` and `primordial_locked`, which mark a built-in object, whatever its heap type. */
#define MAL_POC_OBJECT_BUILTIN_FLAGS (1u << 6 | 1u << 10)
#define MAL_POC_OBJECT_SLOT_CAPACITY_OFFSET 6
#define MAL_POC_OBJECT_STORAGE_MASK (3u << 14)
/* Set when the object has a `MalObjectStorage`, in its cell or elsewhere. */
#define MAL_POC_OBJECT_STORAGE_RECORD (2u << 14)
/* Set when named fields aren't in the cell: with a record elsewhere, or without any fields yet. */
#define MAL_POC_OBJECT_EXTERNAL_STORAGE (1u << 14)
/* Its value says that a function object borrows the properties of its definition. */
#define MAL_POC_OBJECT_BORROWS_OFFSET 7
#define MAL_POC_OBJECT_BORROWS 255
#define MAL_POC_OBJECT_SHAPE_OFFSET 8
/* In the shape word: whether the object has a `MalObjectStorage`, whether other code depends on it,
 * and the number of the layout that its shape starts with. */
#define MAL_POC_OBJECT_RECORDED_BIT 63
#define MAL_POC_OBJECT_RECORDED (1ull << 63)
#define MAL_POC_OBJECT_OBSERVED_BIT 62
#define MAL_POC_OBJECT_OBSERVED (1ull << 62)
#define MAL_POC_OBJECT_LAYOUT_SHIFT 48
#define MAL_POC_SHAPE_COUNT_OFFSET 4
#define MAL_POC_SHAPE_LAYOUT_OFFSET 6
#define MAL_POC_SHAPE_PROPERTIES_OFFSET 8
#define MAL_POC_SHAPE_BY_SLOT_OFFSET 56
#define MAL_POC_SHAPE_PROPERTY_SIZE 16
#define MAL_POC_SHAPE_FOR_IN_KEYS_OFFSET 32
#define MAL_POC_SYMBOL_FLAGS_OFFSET 4
#define MAL_POC_SYMBOL_HINT_SHIFT 6
#define MAL_POC_SYMBOL_PRIVATE_SHAPE_OFFSET 8
#define MAL_POC_OBJECT_COMPACT_FIELDS_OFFSET 24
#define MAL_POC_OBJECT_STORAGE_OFFSET 16
#define MAL_POC_STORAGE_PROTOTYPE_OFFSET 0
#define MAL_POC_STORAGE_FIELDS_OFFSET 8
#define MAL_POC_STORAGE_OVERFLOW_OFFSET 16
#define MAL_POC_TABLE_AS_MADE_OFFSET 39
#define MAL_POC_TABLE_KEYS_OFFSET 37
#define MAL_POC_TABLE_NAMES 1
#define MAL_POC_TABLE_SYMBOLS 4
#define MAL_POC_TABLE_ORDINAL_INDICES 32
#define MAL_POC_STRING_LENGTH_OFFSET 4
#define MAL_POC_STRING_FLAGS_OFFSET 8
#define MAL_POC_STRING_INDIRECT_STORAGE (1u << 2)
#define MAL_POC_STRING_ROPE_STORAGE 1
#define MAL_POC_STRING_PARENT_OFFSET 16
#define MAL_POC_STRING_SLICE_START_OFFSET 24
#define MAL_POC_STRING_INLINE_STORAGE 1
#define MAL_POC_STRING_LATIN1_BIT 3
#define MAL_POC_STRING_ATOM_BIT 6
#define MAL_POC_STRING_NO_INDEX_BIT 5
#define MAL_POC_STRING_UNITS_OFFSET 16
#define MAL_POC_ARRAY_ELEMENTS_OFFSET 24
#define MAL_POC_ARRAY_DENSE_COUNT_OFFSET 40
#define MAL_POC_ARRAY_FLAGS_OFFSET 44
#define MAL_POC_ARRAY_HOLEY_FLAG (1u << 3)
#define MAL_POC_ARRAY_WRITABLE_FLAG (1u << 4)
#define MAL_POC_ARRAY_SCAN_START_SHIFT 11
#define MAL_POC_ARRAY_POINTER_FREE_BIT 31

#define MAL_POC_ARRAY_INLINE_CAPACITY_SHIFT 6
#define MAL_POC_ARRAY_INLINE_ELEMENTS_OFFSET 48
#define MAL_POC_ARRAY_LEAST_INLINE_CAPACITY 4

#define MAL_POC_VM_CELL_CURSORS_OFFSET 21448
#define MAL_POC_VM_FRESH_MARK_OFFSET 23436
#define MAL_POC_CELL_CURSOR_SIZE 24
#define MAL_POC_CELL_CURSOR_ADDRESS_OFFSET 16
#define MAL_POC_CELL_UNIT_SHIFT 4
#define MAL_POC_SMALL_CELL_LIMIT 128
#define MAL_POC_VM_SHAPE_ROOT_OFFSET 23448
#define MAL_POC_VM_OBJECT_PROTOTYPE_OFFSET 24176
#define MAL_POC_CAPTURE_COUNT_OFFSET 16
#define MAL_POC_CAPTURE_PARENT_OFFSET 8
#define MAL_POC_FUNCTION_SIZE 48

#define MAL_POC_VM_ARRAY_PROTOTYPE_OFFSET 24192
#define MAL_POC_VM_STRING_PROTOTYPE_OFFSET 24440
#define MAL_POC_VM_NUMBER_PROTOTYPE_OFFSET 24456
#define MAL_POC_VM_ARRAY_PUSH_OFFSET 24200
#define MAL_POC_VM_ARRAY_POP_OFFSET 26768
#define MAL_POC_VM_FUNCTION_CALL_OFFSET 24232
#define MAL_POC_VM_FUNCTION_APPLY_OFFSET 24240
#define MAL_POC_VM_DATA_VIEW_PROTOTYPE_OFFSET 25072
#define MAL_POC_VM_MAP_PROTOTYPE_OFFSET 24640
#define MAL_POC_VM_SET_PROTOTYPE_OFFSET 24664
#define MAL_POC_VM_CODE_UNIT_STRINGS_OFFSET 72280
#define MAL_POC_CODE_UNIT_STRINGS 256
#define MAL_POC_COUNT_HIGH 0xfff90001
#define MAL_POC_VM_CHAIN_ROWS_OFFSET 2520
#define MAL_POC_VM_MISSING_ROWS_OFFSET 2528
#define MAL_POC_VM_PROPERTY_ROWS_OFFSET 2512
#define MAL_POC_VM_CONSTRUCTIONS_OFFSET 78160
#define MAL_POC_VM_ATOM_ROWS_OFFSET 86352
#define MAL_POC_VM_HEAP_EPOCH_OFFSET 24032
#define MAL_POC_VM_ARRAY_ELEMENTS_EPOCH_OFFSET 78088
#define MAL_POC_VM_ARRAY_ITERATION_EPOCH_OFFSET 78120
#define MAL_POC_OBJECT_PROTOTYPE_OFFSET 16
#define MAL_POC_ARRAY_LENGTH_OFFSET 32
#define MAL_POC_ARRAY_CAPACITY_OFFSET 36
#define MAL_POC_OBJECT_EXTENSIBLE_FLAG (1u << 0)
#define MAL_POC_ARRAY_LENGTH_WRITABLE_FLAG (1u << 0)
#define MAL_POC_ARRAY_DEOPTED_FLAG (1u << 2)
#define MAL_POC_ARRAY_CONFIGURABLE_FLAG (1u << 5)
#define MAL_POC_ARRAY_SHIFTED_FLAG (1u << 10)

/* Fixed typed-array view and backing fields used by native integer-indexed access. */
#define MAL_POC_HEAP_TYPE_MAP 10
#define MAL_POC_HEAP_TYPE_SET 11
#define MAL_POC_HEAP_TYPE_ARRAY_BUFFER 15
#define MAL_POC_HEAP_TYPE_TYPED_ARRAY 16
#define MAL_POC_HEAP_TYPE_DATA_VIEW 17
#define MAL_POC_HEAP_TYPE_PROMISE 18
#define MAL_POC_HEAP_TYPE_PROXY 22
#define MAL_POC_HEAP_TYPE_DATE 23
#define MAL_POC_HEAP_TYPE_ENV 28
#define MAL_POC_HEAP_TYPE_ACCESSORS 66
#define MAL_POC_PROXY_CALLABLE_OFFSET 40
#define MAL_POC_TYPED_ARRAY_BUFFER_OFFSET 40
#define MAL_POC_TYPED_ARRAY_BYTE_OFFSET 52
#define MAL_POC_TYPED_ARRAY_LENGTH_OFFSET 56
#define MAL_POC_TYPED_ARRAY_FIXED_BOUNDS_OFFSET 62
#define MAL_POC_TYPED_ARRAY_INLINE_KIND_OFFSET 63
#define MAL_POC_ARRAY_BUFFER_DATA_OFFSET 32
/* The four flag bytes from `resizable` on. */
#define MAL_POC_ARRAY_BUFFER_STATE_OFFSET 52
#define MAL_POC_DATA_VIEW_BUFFER_OFFSET 24
#define MAL_POC_DATA_VIEW_BYTE_OFFSET 32
#define MAL_POC_DATA_VIEW_LENGTH_OFFSET 36
#define MAL_POC_TA_INT8 0
#define MAL_POC_TA_UINT8 1
#define MAL_POC_TA_UINT8_CLAMPED 2
#define MAL_POC_TA_INT16 3
#define MAL_POC_TA_UINT16 4
#define MAL_POC_TA_INT32 5
#define MAL_POC_TA_UINT32 6
#define MAL_POC_TA_FLOAT32 7
#define MAL_POC_TA_FLOAT64 8
#define MAL_POC_TA_FLOAT16 11
#define MAL_POC_TA_NONE 255

/* The words of a MalPocSite, and the fields of the runtime's inline cache inside it. */
#define MAL_POC_ENUMERATION_MISS_LIMIT 8
#define MAL_POC_SITE_OWN_SHAPE_OFFSET 0
#define MAL_POC_SITE_OWN_FIELD_OFFSET 8
#define MAL_POC_SITE_FIXED_OBJECTS 4
#define MAL_POC_INSTANCE_RECORDS 32
#define MAL_POC_SITE_CONSTANT_OFFSET 8
#define MAL_POC_SITE_KEY_OFFSET 16
#define MAL_POC_SITE_CACHE_OFFSET 24
#define MAL_POC_CACHE_SHAPE_OFFSET 0
#define MAL_POC_CACHE_MODE_OFFSET 67
#define MAL_POC_CACHE_VALUE_OFFSET 16
#define MAL_POC_CACHE_OBJECT_OFFSET 24
#define MAL_POC_CACHE_ANSWERED_SHAPE_OFFSET 24
#define MAL_POC_LAYOUT_HEADER_OFFSET 0
#define MAL_POC_LAYOUT_SHAPE_OFFSET 8
#define MAL_POC_LAYOUT_ATTEMPTS 32
#define MAL_POC_FIELDS_BEHIND_PARENT (1 << 15)
#define MAL_POC_INSTANCE_KEEPS_SLOTS (1 << 15)
/* The rows that a VM has besides, and where the address of a function begins to tell them apart. */
#define MAL_POC_CONSTRUCTION_ROWS_BITS 6
#define MAL_POC_CONSTRUCTION_ADDRESS_SHIFT 5
#define MAL_POC_LAYOUT_SETTLED_OFFSET 20
#define MAL_POC_LAYOUT_CONSTRUCTOR_OFFSET 80
#define MAL_POC_LAYOUT_PROTOTYPE_OFFSET 88
#define MAL_POC_LAYOUT_CURSOR_OFFSET 40
#define MAL_POC_LAYOUT_CELL_SIZE_OFFSET 44
#define MAL_POC_LAYOUT_PROTOTYPE_SLOT_OFFSET 48
#define MAL_POC_LAYOUT_SPARE_START_OFFSET 52
#define MAL_POC_LAYOUT_SPARE_END_OFFSET 56
#define MAL_POC_CACHE_PROTO_OFFSET 32
#define MAL_POC_CACHE_WATCHED_EPOCH_OFFSET 32
#define MAL_POC_CACHE_POLY_COUNT_OFFSET 66
#define MAL_POC_CACHE_RECEIVER_TYPE_OFFSET 68
#define MAL_POC_CACHE_MODE_INHERITED_VALUE 1
#define MAL_POC_CACHE_MODE_PRIMITIVE_VALUE 2
#define MAL_POC_CACHE_MODE_TYPED_ARRAY_LENGTH 10
#define MAL_POC_CACHE_MODE_WATCHED_VALUE 15
#define MAL_POC_VM_WATCHED_METHODS_EPOCH_OFFSET 78104
#define MAL_POC_VM_WATCHED_OBJECTS_EPOCH_OFFSET 78096
#define MAL_POC_CACHE_MODE_TRANSITION 8
#define MAL_POC_CACHE_CHILD_OFFSET 16
#define MAL_POC_CACHE_PROTOTYPES_OFFSET 40

/*
 * The runtime's calling convention for a function's code: the receiver, the
 * arguments, the capture vector its closure was created over and the function
 * object itself. `new_target` is undefined and `entry_state` null for every call a
 * pack function receives, except the resumption of a suspended async function:
 * there `entry_state` is the suspended activation, `args` null, `arg_count` the
 * resume mode and `new_target` the value sent. A throw leaves the exception pending
 * and returns anything, to the handler that the caller lists for the call: after a call
 * that lists one, the caller doesn't test for an exception.
 *
 * The VM comes in the register that generated code keeps it in for its whole body, which
 * every function preserves, so a call between two of them doesn't have to pass it.
 */
#if defined(__aarch64__) || defined(__x86_64__)
#define MAL_POC_COMPILED_CALL __attribute__((swiftcall))
#define MAL_POC_COMPILED_VM __attribute__((swift_context))
#else
#define MAL_POC_COMPILED_CALL
#define MAL_POC_COMPILED_VM
#endif
typedef MAL_POC_COMPILED_CALL MalValue (*MalPocEntry)(
    MalValue this_value, int32_t arg_count, const MalValue *args, MalValue new_target,
    MalEnv *captures, MalValue callee, void *entry_state, MAL_POC_COMPILED_VM MalVm *vm);

/* A resumption continues with the sent value, or throws it at the suspension. */
#define MAL_POC_RESUME_NEXT 0
#define MAL_POC_RESUME_THROW 1

/*
 * The runtime function a family compiles to. Each family's object holds its row in
 * the `__DATA,__mal_poc_defs` section; before the VM starts, the pack turns the
 * section's rows into function definitions 1..n, in link order, so a family needs
 * no index assigned across the program. Rows an application adds at launch (see
 * MalPocLaunch) follow them.
 *
 * The function's `name` follows the row: `name_length` Latin-1 bytes, or UTF-16
 * units under MAL_POC_DEFINITION_WIDE_NAME, zero-padded to a multiple of the row's
 * alignment. A private entry of a function has MAL_POC_ENTRY_NAME_LENGTH there and no name.
 * Native rows refer to a shared NUL-terminated URL path relative to the source
 * root. Launch rows carry their `file` bytes of UTF-8 path after the name, padded
 * the same way. The row can then carry an attachment padded to its alignment:
 * worker entry aliases or the prepared root of a CommonJS wrapper.
 * Last come `copied_count` MalPocCopiedPosition entries.
 */
typedef struct MalPocDefinition {
    /* A MalPocEntry. */
    void *entry;
    union {
        /* The function's `length`, until the pack has numbered the row. */
        int32_t length;
        /*
         * From then on where the function's state block starts, in bytes from the VM. It
         * is negative, and the same for every isolate: see `mal_vm_allocate`.
         */
        int32_t state;
    };
    union {
        int32_t parameter_count;
        /* The same for the binding cells of a module body, once the row is numbered. */
        int32_t cells;
    };
    /* Zero in the object; the row's function index once the pack has numbered it. */
    int32_t function;
    int32_t name_length;
    /* MalPocDefinitionFlag bits. */
    uint32_t flags;
    /*
     * The rows of the function's position table, which starts `positions` bytes after
     * `entry`, or after the row itself for a row added at launch. A table also says where
     * the function's calls return to, so a function without rows has one too.
     */
    int32_t position_count;
    int32_t positions;
    /* In a native row, the byte displacement from this field to its source path. */
    int32_t file;
    /*
     * The 1-based line and 0-based column of the first code the function can report,
     * which its positions count from. A build writes them into the row last, so a
     * function that moves keeps its code.
     */
    int32_t line;
    int32_t column;
    /*
     * The function's state block in each isolate (see
     * MAL_POC_VM_COMPILED_STATE_OFFSET): `site_count` MalPocSite rows, then
     * `key_count` words for cached names and literal shapes.
     */
    int32_t site_count;
    int32_t key_count;
    int32_t attachment_bytes;
    /*
     * How many of the last position table rows operations of copied bodies report. The
     * stack walk shows such a row as a frame of the function the body came from, above
     * the frame of the call it replaced.
     */
    int32_t copied_count;
    /*
     * The row of the function's entry that takes its two or three parameters as Numbers
     * and returns one, which a builtin calls for a callback. Null when it has none. In the
     * row of a private entry, the row of the function that a trace shows for it.
     */
    const struct MalPocDefinition *numbers;
    /* The entry that gives an iterator consumer done and value, or null. */
    const struct MalPocDefinition *iterator_next;
} MalPocDefinition;

#define MAL_POC_ATTACHED_GRAPH UINT32_C(0x47)
#define MAL_POC_ATTACHED_VALUE_GRAPH UINT32_C(0x48)
#define MAL_POC_ATTACHED_EXPORT_GRAPH UINT32_C(0x49)
#define MAL_POC_ATTACHED_EXPORT_REGIONS UINT32_C(0x4a)
typedef union MalPocImageReference {
    const MalPocDefinition *definition;
    int64_t source;
} MalPocImageReference;

typedef struct MalPocImageAttachment {
    uint32_t kind;
    uint32_t count;
    MalPocImageReference refs[];
} MalPocImageAttachment;

static_assert(sizeof(MalPocImageReference) == 8 && sizeof(MalPocImageAttachment) == 8,
    "prepared graph reference layout");

/* The attachment starts at a definition-row alignment boundary. */
static inline bool mal_poc_image_reference_bytes(
    const MalPocImageAttachment *attachment, size_t length, size_t *bytes
) {
    if (length <= sizeof(*attachment) || (attachment->kind != MAL_POC_ATTACHED_EXPORT_GRAPH &&
            attachment->kind != MAL_POC_ATTACHED_VALUE_GRAPH &&
            attachment->kind != MAL_POC_ATTACHED_EXPORT_REGIONS &&
            (attachment->kind != MAL_POC_ATTACHED_GRAPH || attachment->count == 0)) ||
        attachment->count > (length - sizeof(*attachment) - 1) / sizeof(*attachment->refs)) return false;
    *bytes = sizeof(*attachment) + (size_t) attachment->count * sizeof(*attachment->refs);
    return true;
}

#define MAL_POC_ENTRY_NAME_LENGTH (-1)

/* What one copied position stands for, in the order of the position table. */
typedef struct MalPocCopiedPosition {
    /* The function the body came from, whose line and column the position counts from. */
    union {
        const MalPocDefinition *function;
        /* In a linked x64 ELF row, the byte displacement from this field to its function. */
        int64_t function_displacement;
        /* In a portable record, which has no addresses: which of its closures it is. */
        int64_t source;
    };
    /* One more than the position table row of the call the copy replaced, or zero. */
    int32_t caller;
    /* Whether that call is a `new`. */
    int32_t constructs;
} MalPocCopiedPosition;

/*
 * A source position of a function: `line` lines after its definition row's line,
 * at the 1-based `column`, which on the row's own line counts from the row's column.
 * A table lies in the function's read-only text after its instructions.
 */
typedef enum MalPocDefinitionFlag {
    /* The name is UTF-16 units rather than Latin-1 bytes. */
    MAL_POC_DEFINITION_WIDE_NAME = 1,
    /* The function is a constructor with a `prototype` object, as a declaration is. */
    MAL_POC_DEFINITION_CONSTRUCTOR = 2,
    MAL_POC_DEFINITION_CLASS = 4,
    MAL_POC_DEFINITION_DERIVED = 8,
    MAL_POC_DEFINITION_COMMONJS = 16,
    /* An async function, whose calls return its result promise. */
    MAL_POC_DEFINITION_ASYNC = 32,
    MAL_POC_DEFINITION_GENERATOR = 64,
    /*
     * The entry launcher of a program that evaluates its modules through module
     * records, which take one global slot per module of its graph.
     */
    MAL_POC_DEFINITION_MODULE_GRAPH = 128,
    MAL_POC_DEFINITION_PRECISE_ROOTS = 256,
    MAL_POC_DEFINITION_WORKER_ENTRY = 512,
    MAL_POC_DEFINITION_POOL_ENTRY = 1024,
    /*
     * The entry launcher of an ES module, which Node evaluates inside a promise job:
     * the microtasks it queues run before the `process.nextTick` callbacks, where a
     * CommonJS entry or a script runs its ticks first.
     */
    MAL_POC_DEFINITION_MODULE_ENTRY = 2048,
    /* A constructor in sloppy code, whose function object owns `arguments` and `caller`. */
    MAL_POC_DEFINITION_SLOPPY = 4096,
    /* A coroutine no resumption of which reads `this`, so a suspended activation drops it. */
    MAL_POC_DEFINITION_RELEASES_RECEIVER = 8192,
    /* Nothing of its arguments is observable but the first three. */
    MAL_POC_DEFINITION_READS_REGISTERS_ALONE = 16384,
    /* Synchronous generator rows do not carry a cell or field count. */
    MAL_POC_DEFINITION_FIRST_GENERATOR_RUN = 32768,
    /*
     * Higher bits carry the number of binding cells owned by a module body, the number of
     * module records of a MODULE_GRAPH launcher, which owns no cells, the number of
     * fields that a CONSTRUCTOR is known to give its instances, or the number of names that
     * the module of a COMMONJS wrapper is known to export.
     */
    MAL_POC_DEFINITION_COUNT_SHIFT = 15,
} MalPocDefinitionFlag;

#define MAL_POC_ATTACHED_GETTER_RECIPE 0x51

typedef enum MalPocGetterKind {
    MAL_POC_GETTER_CAPTURE = 1,
    MAL_POC_GETTER_ELEMENT,
} MalPocGetterKind;

typedef struct MalPocGetterRecipe {
    uint8_t tag;
    uint8_t kind;
    uint16_t capture;
    uint16_t operand;
    uint16_t reserved;
} MalPocGetterRecipe;

static_assert(sizeof(MalPocGetterRecipe) == 8);

/* The caller checks that the attachment fits in the row before inspecting its bytes. */
static inline bool mal_poc_definition_attachment_valid(
    const MalPocDefinition *row, const uint8_t *bytes, bool *has_graph
) {
    if (has_graph != nullptr) *has_graph = false;
    if (row->attachment_bytes == 0) return true;
    if (row->flags & MAL_POC_DEFINITION_WORKER_ENTRY) return bytes[row->attachment_bytes - 1] == '\0';
    const bool commonjs = (row->flags & MAL_POC_DEFINITION_COMMONJS) != 0;
    if (bytes[0] == MAL_POC_ATTACHED_GETTER_RECIPE) {
        if (row->attachment_bytes != (int32_t) sizeof(MalPocGetterRecipe) ||
            row->flags & (MAL_POC_DEFINITION_ASYNC | MAL_POC_DEFINITION_GENERATOR |
                MAL_POC_DEFINITION_CLASS | MAL_POC_DEFINITION_COMMONJS)) return false;
        const MalPocGetterRecipe *getter = (const MalPocGetterRecipe *) bytes;
        return getter->kind == MAL_POC_GETTER_CAPTURE || getter->kind == MAL_POC_GETTER_ELEMENT;
    }
    if (commonjs && bytes[0] == '2') return true;
    const MalPocImageAttachment *image = (const MalPocImageAttachment *) bytes;
    size_t prefix;
    if (!mal_poc_image_reference_bytes(image, (size_t) row->attachment_bytes, &prefix) ||
            bytes[prefix] != '2' || (!commonjs && image->kind != MAL_POC_ATTACHED_EXPORT_REGIONS)) return false;
    if (has_graph != nullptr) *has_graph = true;
    return true;
}

#define MAL_POC_POSITION_INITIALIZER_SHIFT 24
#define MAL_POC_POSITION_COLUMN_MASK ((1 << MAL_POC_POSITION_INITIALIZER_SHIFT) - 1)

typedef struct MalPocPosition {
    int32_t line;
    int32_t column;
} MalPocPosition;

/* What a name in a position table names, for the TypeError of the operation there. */
typedef enum MalPocNameKind {
    MAL_POC_NAME_CALLED,
    MAL_POC_NAME_ITERATED,
    MAL_POC_NAME_PRIVATE,
} MalPocNameKind;

/* What a callee does that leaves with an exception, by where the call returns to. */
typedef enum MalPocReturnKind {
    MAL_POC_RETURN_PLAIN,
    MAL_POC_RETURN_SHARED,
    MAL_POC_RETURN_OTHER,
    MAL_POC_RETURN_NEW,
} MalPocReturnKind;

/* What a private method or accessor has no function for. */
typedef enum MalPocPrivateRefusal {
    MAL_POC_REFUSAL_ASSIGN,
    MAL_POC_REFUSAL_GET,
    MAL_POC_REFUSAL_SET,
} MalPocPrivateRefusal;

/* Before a byte of a name: it has its high bit too, or it is one of these two itself. */
#define MAL_POC_NAME_ESCAPE_HIGH 1
#define MAL_POC_NAME_ESCAPE_CONTROL 2
/* The byte after the names, which only padding follows. */
#define MAL_POC_POSITIONS_END 1

/*
 * Reads the byte stream a position table is; the compiler's `encodePositions` describes
 * it. A read that would pass `end` fails, and so does every read after it.
 */
typedef struct MalPocPositionReader {
    const uint8_t *at;
    const uint8_t *end;
    MalPocPosition last;
    bool failed;
} MalPocPositionReader;

static inline __attribute__((noinline)) uint32_t mal_poc_read_number(MalPocPositionReader *reader) {
    uint32_t value = 0;
    for (int shift = 0; shift < 36 && reader->at < reader->end; shift += 6) {
        uint8_t part = *reader->at++;
        value |= (uint32_t) (part & 0x3f) << shift;
        if (part < 0x40) return value;
    }
    reader->failed = true;
    return 0;
}

static inline int32_t mal_poc_read_difference(uint32_t value) {
    return (int32_t) (value >> 1 ^ (0u - (value & 1)));
}

/*
 * The next row. Differences wrap, so the reader's user checks the row. Out of line, since
 * every program has this code and only its launch and its errors run it.
 */
static inline __attribute__((noinline)) MalPocPosition mal_poc_read_position(MalPocPositionReader *reader) {
    uint32_t moved = mal_poc_read_number(reader);
    if (moved & 1) {
        uint32_t lines = (uint32_t) mal_poc_read_difference(mal_poc_read_number(reader));
        reader->last = (MalPocPosition) {.line = (int32_t) ((uint32_t) reader->last.line + lines)};
    }
    reader->last.column =
        (int32_t) ((uint32_t) reader->last.column + (uint32_t) mal_poc_read_difference(moved >> 1));
    return reader->last;
}

/*
 * The descriptor in the stack walker's section that identifies a C executor's
 * record. Its return address alone cannot distinguish the functions it executes.
 */
typedef struct MalPocFrameDescriptor {
    _Alignas(16) int32_t record_offset;
} MalPocFrameDescriptor;

#if defined(__APPLE__)
#define MAL_POC_FRAMES_SECTION "__DATA,__mal_frames"
#else
#define MAL_POC_FRAMES_SECTION "mal_js_frames"
#endif

/* Marks the descriptor in the record of a class constructor. */
#define MAL_POC_CONSTRUCTOR_FRAME ((uintptr_t) 1)

/*
 * The portable executor's activation record. The executor clears its descriptor
 * before returning so another C frame at the same address cannot inherit it.
 */
typedef struct MalPocFrame {
    const MalPocFrameDescriptor *descriptor;
    uintptr_t frame;
    /* What a trace shows, and the function whose table has the position. */
    int32_t function;
    int32_t position;
    int32_t code;
} MalPocFrame;

#define MAL_POC_NAME_HASH_LENGTH_BITS 6
#define MAL_POC_NAME_HASH_BUCKET_BITS 18
#define MAL_POC_PRIVATE_NAME_FLAG (1 << 30)

/*
 * A name refers to immutable UTF-8 bytes `offset` bytes away. Short ASCII names can
 * use the high bit of `length` to carry an atom probe. From least to most significant,
 * the other bits then hold length, bucket and tag. The probe never owns an atom;
 * every isolate interns against its own table.
 *
 * With MAL_POC_PRIVATE_NAME_FLAG in `length` it is the name of a private field, whose class is
 * evaluated once. The text is unique to the field, and stands for the same private symbol
 * everywhere in an isolate. A site with such a name finds own fields only and throws
 * when there is none.
 */
typedef struct MalPocName {
    int32_t offset;
    int32_t length;
} MalPocName;

/*
 * One named property access or global read in one isolate: the name's interned
 * string, zero until the isolate first uses the name, and the runtime's inline cache
 * for the access. The string is an atom and the cached shapes are immortal, both for
 * the life of the isolate's VM, so a site needs no root.
 *
 * `own_shape` is the word of a shape that has the name as an own data property, writable when
 * the site stores, and `own_field` where that field is in a compact object, in words from
 * its start. A site that loads adds MAL_POC_OBJECT_OBSERVED for an object that has it.
 * This holds for as long as the shape exists, whatever happens to the cache, so it is
 * replaced but never cleared.
 */
typedef struct MalPocSite {
    union {
        uintptr_t own_shape;
        uint64_t ancestry_fills;
        uint64_t enumeration_misses;
        /* Dedicated sites use this word to stop projecting after their first miss. */
        uint64_t projection_disabled;
    };
    union {
        uint64_t own_field;
        /* An immutable own global data property's value remains rooted by its slot. */
        MalValue constant;
    };
    MalValue key;
    uint64_t cache[9];
} MalPocSite;

/*
 * How the objects of a constructor begin, in one isolate: with the fields of its first stores
 * where a site has those. It has the size of a site and lies among those. From `served` on
 * it is where a site has its cache, so all of that is cleared when anything changes about the
 * prototypes that the object gets.
 */
typedef struct MalPocLayout {
    /* The first two words of the object, without its mark. */
    uint64_t header;
    uint64_t shape;
    /* Up to MAL_POC_LAYOUT_ATTEMPTS, after which code no longer asks. */
    uint32_t attempts;
    /* The word of the constructor that says how many fields its objects have room for. */
    uint32_t settled;
    /* The constructor itself while all of this is certain to serve it: cleared as well when it
     * changes, or how many slots it settled on. Zero or a hole otherwise. */
    MalValue served;
    void *prototype_object;
    /* Where the VM has the cells for the object, and what such a cell measures. */
    uint32_t cursor;
    uint32_t cell_size;
    uint32_t prototype_slot;
    /* The bytes of the object behind the fields that it begins with. */
    uint32_t spare_start;
    uint32_t spare_end;
    uint32_t slots;
    uint32_t size_class;
    /* Aligns the word behind it. */
    uint32_t reserved;
    /* The word of the empty shape that the object starts with, when `mal_poc_keep_slots` gives it
     * one. Zero until that did, and again once anything changes about the prototypes. */
    uint64_t start;
    /* The shape word of the constructor, in which `prototype_slot` has `prototype`. */
    uint64_t constructor;
    MalValue prototype;
} MalPocLayout;

/* A row of `MalVm.constructions`, for the function that is new.target. */
typedef struct MalPocConstruction {
    MalPocLayout layout;
    /* The code of that function, when a `new` of it gives this receiver to it. Null otherwise. */
    void *code;
    uint64_t reserved[3];
} MalPocConstruction;

/*
 * The names that some objects have a slot for from the start, in the order of those slots. The
 * compiler gives it to code that makes such objects, so that all of them have a name at one place,
 * whatever the order in which they get their names.
 */
typedef struct MalPocPlacement {
    int32_t count;
    MalPocName names[];
} MalPocPlacement;

typedef enum MalPocLiteralKind {
    MAL_POC_LITERAL_DATA,
    MAL_POC_LITERAL_GETTER,
    MAL_POC_LITERAL_SETTER,
    /* `__proto__: value`, which sets the prototype to an object or null and ignores other values. */
    MAL_POC_LITERAL_PROTOTYPE,
    /* No definition, but a name that its object keeps a slot for. */
    MAL_POC_LITERAL_KEPT,
} MalPocLiteralKind;

typedef struct MalPocLiteralEntry {
    /* Unused for MAL_POC_LITERAL_PROTOTYPE. */
    MalPocName name;
    int32_t kind;
    /* Where its object has the property, for a literal that keeps slots. */
    int32_t slot;
} MalPocLiteralEntry;

/*
 * The definitions of one object literal, applied in order, one per value. When all are data,
 * those of array indices are the last ones, which an object lists first anyway. A literal that
 * starts with a spread has those here that come right after it, which are data.
 */
typedef struct MalPocLiteral {
    int32_t count;
    /* How many slots its object has besides, for what the code after it adds. */
    int16_t room;
    /* Whether it makes one object at most, which goes into another right away. Code that adds
     * fields to such a row of a table is rare, and tables are long. */
    uint8_t is_row;
    /* How many slots its object keeps for names from the start, as with a `MalPocPlacement`. Those
     * of them that it doesn't define are in the entries after `count`. Without any the fields are
     * in the order of the definitions. */
    uint8_t kept;
    MalPocLiteralEntry entries[];
} MalPocLiteral;

/* Per-isolate state for a literal. Shapes belong to the same heap. */
typedef struct MalPocLiteralState {
    /* The shape word of its objects. */
    uintptr_t shape;
    /* The first word of an object of that shape, without its mark. Zero until the shape is
     * known, and for good when the shape does not hold every entry. */
    uint64_t header;
    /* `MalLiteralRoom`. */
    uint64_t room;
    /* For a literal whose first objects needed more slots than it has: the first word of an
     * object with as many, and where the isolate has free cells for it and their size. Zero
     * until that is known. */
    uint64_t roomy_header;
    uint32_t roomy_cursor;
    uint32_t roomy_size;
    MalValue keys[];
} MalPocLiteralState;

/* Per-isolate state of an `Object.assign` whose last source is a literal that nobody else sees. */
typedef struct MalPocAssignState {
    /* The runtime's `MalAssignedNames`. */
    uint64_t learned[5];
    MalValue keys[];
} MalPocAssignState;

/* Per-isolate state for an array literal without elements. */
typedef struct MalPocArrayState {
    /* The first word of an array with the least room, without its mark. Zero until the first
     * arrays got no longer than that, and for good when they did. */
    uint64_t header;
    /* How many arrays the site has made while it learns, and how often it started over. */
    uint8_t made;
    uint8_t tries;
    /* The room that its first arrays turned out to need, if more than the least. */
    uint8_t room;
    /* Of the heap, when it made the lessons. Later their cells may hold something else. */
    uint32_t epoch;
    /* Arrays whose lengths tell what the next ones need. */
    const void *lessons[4];
} MalPocArrayState;

/* What a literal that starts with a spread makes of a source of one shape. */
typedef struct MalPocCopyPlan {
    /* The shapes of the source and of the result, which has the names as well. */
    const struct MalShape *source;
    struct MalShape *shape;
    uint16_t size_class;
    uint16_t cell_size;
    /* How many slots get what a slot of the source has, and whether that is the same slot. */
    uint8_t copied;
    bool is_whole;
    uint8_t capacity;
    /* How often the literal learned. Only the plan at the site itself counts. */
    uint8_t attempts;
    /* Those slots of the source, then the slots of the names in the result. One with more is
     * made a definition at a time. */
    uint8_t slots[80];
} MalPocCopyPlan;

/* The same for such a literal: what it made of the last source that it learned from. */
typedef struct MalPocCopyState {
    MalPocCopyPlan plan;
    MalValue keys[];
} MalPocCopyState;

typedef enum MalPocBinaryOp {
    MAL_POC_ADD,
    MAL_POC_SUB,
    MAL_POC_MUL,
    MAL_POC_DIV,
    MAL_POC_MOD,
    MAL_POC_LT,
    MAL_POC_LE,
    MAL_POC_GT,
    MAL_POC_GE,
    MAL_POC_EQ,
    MAL_POC_NE,
    MAL_POC_STRICT_EQ,
    MAL_POC_STRICT_NE,
    MAL_POC_POW,
    MAL_POC_BIT_AND,
    MAL_POC_BIT_OR,
    MAL_POC_BIT_XOR,
    MAL_POC_SHL,
    MAL_POC_SHR,
    MAL_POC_USHR,
} MalPocBinaryOp;

typedef enum MalPocUnaryOp {
    MAL_POC_BIT_NOT,
    /* Never runs JavaScript or throws; the result is an interned string. */
    MAL_POC_TYPEOF,
    MAL_POC_TO_NUMERIC,
    MAL_POC_INCREMENT,
    MAL_POC_DECREMENT,
} MalPocUnaryOp;

/*
 * The operations mal_poc_runtime performs, numbered as the compiler's `RUNTIME`
 * table lists them, each with the operands it reads.
 */
typedef enum MalPocRuntimeFunction {
    /* `new callee(...arguments)`: the callee, then the arguments. */
    MAL_POC_RUNTIME_CONSTRUCT,
    /* `new callee(...array)`: the callee, then an array of the arguments. */
    MAL_POC_RUNTIME_CONSTRUCT_SPREAD,
    /* A call with an argument array: the callee, the receiver, then the array. */
    MAL_POC_RUNTIME_CALL_SPREAD,
    /* A call for `mal_poc_spread`: the callee, the receiver, the callee's source text. */
    MAL_POC_RUNTIME_CALL_ITERABLE,
    /* `new` for `mal_poc_spread`: the callee, its source text. */
    MAL_POC_RUNTIME_CONSTRUCT_ITERABLE,
    /* `super()` for `mal_poc_spread`: the parent, new.target, the receiver. */
    MAL_POC_RUNTIME_SUPER_CONSTRUCT_ITERABLE,
    /* Defines each value after an array's last element: the array, then the values. */
    MAL_POC_RUNTIME_ARRAY_APPEND,
    /* Defines what iterating a value yields after an array's last element: the array, the iterable. */
    MAL_POC_RUNTIME_ARRAY_SPREAD,
    /* GetIterator: an iterator record, which only the iterator operations below read. */
    MAL_POC_RUNTIME_GET_ITERATOR,
    /* The record's next value, or MAL_POC_EMPTY once its iterator is done. */
    MAL_POC_RUNTIME_ITERATOR_STEP,
    /* IteratorClose of a record for a normal completion. */
    MAL_POC_RUNTIME_ITERATOR_CLOSE,
    /*
     * IteratorClose of a record for a throw completion: what `return` returns or
     * throws is discarded, but a termination stays pending.
     */
    MAL_POC_RUNTIME_ITERATOR_CLOSE_QUIETLY,
    /* RequireObjectCoercible for a destructuring pattern: the value, then the first name it reads or undefined. */
    MAL_POC_RUNTIME_REQUIRE_DESTRUCTURABLE,
    /* A rest property's object: the source, then the names the pattern read before it. */
    MAL_POC_RUNTIME_OBJECT_REST,
    MAL_POC_RUNTIME_INSTANCE_OF,
    MAL_POC_RUNTIME_CLASS_HERITAGE,
    MAL_POC_RUNTIME_CLASS_LINK,
    MAL_POC_RUNTIME_DEFINE_METHOD,
    MAL_POC_RUNTIME_DEFINE_GETTER,
    MAL_POC_RUNTIME_DEFINE_SETTER,
    MAL_POC_RUNTIME_DEFINE_FIELD,
    MAL_POC_RUNTIME_SUPER_CONSTRUCT,
    MAL_POC_RUNTIME_SUPER_CONSTRUCT_SPREAD,
    MAL_POC_RUNTIME_SUPER_GET,
    MAL_POC_RUNTIME_SUPER_SET,
    MAL_POC_RUNTIME_REQUIRE_THIS,
    MAL_POC_RUNTIME_UNINITIALIZED,
    MAL_POC_RUNTIME_DERIVED_RETURN,
    MAL_POC_RUNTIME_KEY,
    MAL_POC_RUNTIME_GET_PROTOTYPE,
    MAL_POC_RUNTIME_PRIVATE_NAME,
    MAL_POC_RUNTIME_DEFINE_PRIVATE,
    MAL_POC_RUNTIME_LOAD_PRIVATE,
    MAL_POC_RUNTIME_STORE_PRIVATE,
    MAL_POC_RUNTIME_HAS_PRIVATE,
    MAL_POC_RUNTIME_NEW_CONTEXT,
    MAL_POC_RUNTIME_RAW_CONTEXT,
    MAL_POC_RUNTIME_READ_CONTEXT,
    MAL_POC_RUNTIME_INITIALIZE_CONTEXT,
    MAL_POC_RUNTIME_ASSIGN_CONTEXT,
    MAL_POC_RUNTIME_COPY_CONTEXT,
    MAL_POC_RUNTIME_KEEP_SLOTS,
    MAL_POC_RUNTIME_NEW_RECEIVER,
    MAL_POC_RUNTIME_BIGINT_LITERAL,
    MAL_POC_RUNTIME_LITERAL_DEFINE,
    MAL_POC_RUNTIME_LITERAL_PROTO,
    MAL_POC_RUNTIME_REFUSE_PRIVATE,
    MAL_POC_RUNTIME_HOST_READ,
    MAL_POC_RUNTIME_MODULE_NAMESPACE,
    MAL_POC_RUNTIME_POPULATE_NAMESPACE,
    MAL_POC_RUNTIME_REQUIRE_COMMON_JS,
    MAL_POC_RUNTIME_REQUIRE_FUNCTION,
    MAL_POC_RUNTIME_SNAPSHOT_COMMON_JS_EXPORT,
    MAL_POC_RUNTIME_EVALUATE_MODULE,
    MAL_POC_RUNTIME_IMPORT_MODULE,
    MAL_POC_RUNTIME_OBJECT_SPREAD,
    MAL_POC_RUNTIME_TO_NUMERIC,
    MAL_POC_RUNTIME_NUMERIC_UPDATE,
    MAL_POC_RUNTIME_REQUIRE_PRIVATE,
    MAL_POC_RUNTIME_SLOPPY_THIS,
    MAL_POC_RUNTIME_ARGUMENTS_OBJECT,
    MAL_POC_RUNTIME_ASSIGN_CONSTANT,
    MAL_POC_RUNTIME_BIND_THIS,
    MAL_POC_RUNTIME_HAS_PROPERTY,
    MAL_POC_RUNTIME_DELETE_PROPERTY,
    MAL_POC_RUNTIME_DELETE_SUPER,
    MAL_POC_RUNTIME_GLOBAL_OBJECT,
    MAL_POC_RUNTIME_ARRAY_APPEND_HOLES,
    MAL_POC_RUNTIME_STRING_CODE_UNITS,
    MAL_POC_RUNTIME_REGEXP_LITERAL,
    MAL_POC_RUNTIME_REGEXP_SHARED,
    MAL_POC_RUNTIME_FOR_IN_KEYS,
    MAL_POC_RUNTIME_FOR_IN_HAS,
    MAL_POC_RUNTIME_TEMPLATE_OBJECT,
    MAL_POC_RUNTIME_IMPORT_META,
    /* The result promise of an async function call, before its body runs. */
    MAL_POC_RUNTIME_ASYNC_START,
    /* Resolves an async function's result promise: the promise, then the returned value. */
    MAL_POC_RUNTIME_ASYNC_RESOLVE,
    /* Rejects an async function's result promise: the promise, then the thrown value. */
    MAL_POC_RUNTIME_ASYNC_REJECT,
    MAL_POC_RUNTIME_JSON_MODULE,
    MAL_POC_RUNTIME_GET_ASYNC_ITERATOR,
    MAL_POC_RUNTIME_ITERATOR_INVOKE,
    MAL_POC_RUNTIME_ITERATOR_RESULT,
    MAL_POC_RUNTIME_MISSING_ITERATOR_THROW,
    MAL_POC_RUNTIME_SET_MAIN_MODULE,
    /*
     * Evaluates the program's modules through module records, one per module. The
     * first operand holds each module's body, or undefined for a module without one,
     * followed by an array of its requests in source order: the index of a module it
     * imports, or the complement of the index for an `import defer`; the entry comes
     * first. The second holds the namespace of each module a dynamic import loads,
     * and the deferred namespace of each module an `import defer` loads, each
     * followed by that module's index.
     */
    MAL_POC_RUNTIME_EVALUATE_MODULE_GRAPH,
    MAL_POC_RUNTIME_ATTACH_CREATED_REQUIRE,
    /* The deferred namespace of a module, by its id, apart from its ordinary namespace. */
    MAL_POC_RUNTIME_DEFERRED_NAMESPACE,
    MAL_POC_RUNTIME_NEW_DISPOSE_CAPABILITY,
    MAL_POC_RUNTIME_ADD_DISPOSABLE_RESOURCE,
    MAL_POC_RUNTIME_DISPOSE_SCOPE,
    MAL_POC_RUNTIME_DISPOSE_SCOPE_STEP,
    MAL_POC_RUNTIME_ASSET_HANDLE,
    MAL_POC_RUNTIME_IMPORT_REGISTERED_MODULE,
    MAL_POC_RUNTIME_WITH_OBJECT,
    MAL_POC_RUNTIME_WITH_HAS_BINDING,
    MAL_POC_RUNTIME_WITH_GET_BINDING,
    MAL_POC_RUNTIME_WITH_SET_BINDING,
    MAL_POC_RUNTIME_PUBLISH_SOURCE_BUILTIN,
    /*
     * GlobalDeclarationInstantiation of a script: its body's function value, then one
     * triple per declaration, MalPocScriptDeclaration, its name, and the slot of the
     * body's cell or the function object it names.
     */
    MAL_POC_RUNTIME_SCRIPT_DECLARATIONS,
    /* Sloppy `delete name` of a name no declaration in scope binds. */
    MAL_POC_RUNTIME_DELETE_GLOBAL,
    MAL_POC_RUNTIME_HAS_MODULE_NAMESPACE,
    MAL_POC_RUNTIME_IMPORT_MODULE_REQUEST,
    MAL_POC_RUNTIME_TEMPLATE_PART,
    MAL_POC_RUNTIME_TEMPLATE_LENGTH,
    MAL_POC_RUNTIME_TEMPLATE_CONCAT,
    MAL_POC_RUNTIME_REGEXP_EXEC_CALL,
    MAL_POC_RUNTIME_REGEXP_TEST_CALL,
    MAL_POC_RUNTIME_STRING_CHAR_CODE_AT_CALL,
    /* Only portable plans of eval code carry it; see mal_poc_eval_declarations. */
    MAL_POC_RUNTIME_EVAL_DECLARATIONS,
    MAL_POC_RUNTIME_IS_EVAL_INTRINSIC,
    MAL_POC_RUNTIME_DIRECT_EVAL,
    MAL_POC_RUNTIME_EVAL_MODULE_READ,
    MAL_POC_RUNTIME_EVAL_MODULE_ASSIGN,
    MAL_POC_RUNTIME_HAS_GLOBAL,
    MAL_POC_RUNTIME_REFERENCE_ERROR,
    MAL_POC_RUNTIME_SYNTAX_ERROR,
    MAL_POC_RUNTIME_BYTES_MODULE,
    /* Steps the record past a value nobody reads: MAL_POC_EMPTY once its iterator is done, else undefined. */
    MAL_POC_RUNTIME_ITERATOR_SKIP,
    MAL_POC_RUNTIME_COUNTED_CALL,
    MAL_POC_RUNTIME_ITERATED_CALL,
    MAL_POC_RUNTIME_CLONE_OBJECT,
    MAL_POC_RUNTIME_ITERATOR_REST,
    MAL_POC_RUNTIME_ENTRIES_ITERATOR,
    MAL_POC_RUNTIME_ARRAY_RESERVE,
    /* How many elements a loop in the place of a callback method goes over, or a negative number. */
    MAL_POC_RUNTIME_ARRAY_LOOP,
    /* An array literal up to its first spread: the iterable, its text, how many elements follow, then those before it. */
    MAL_POC_RUNTIME_ARRAY_FROM,
    MAL_POC_RUNTIME_ITERATOR_DELEGATE,
    MAL_POC_RUNTIME_MATERIALIZE_MODULE_DATA,
    MAL_POC_RUNTIME_REQUIRE_BUILTIN,
    MAL_POC_RUNTIME_PREPARE_COMMON_JS_EXPORTS,
    MAL_POC_RUNTIME_DEFINE_PROPERTY_FIELDS,
    MAL_POC_RUNTIME_CONSTRUCT_MODULE_COLLECTION,
    MAL_POC_RUNTIME_PREPARED_VIEW_SAFE,
    MAL_POC_RUNTIME_PREPARED_VIEW_DATA,
    MAL_POC_RUNTIME_APPLY_LIST,
    MAL_POC_RUNTIME_DELEGATE_START,
    MAL_POC_RUNTIME_DELEGATE_CALL,
    MAL_POC_RUNTIME_SPREAD_GENERATOR_CALL,
    MAL_POC_RUNTIME_ITERATOR_GENERATOR_CALL,
    MAL_POC_RUNTIME_DESTRUCTURE_GENERATOR_CALL,
    MAL_POC_RUNTIME_ARRAY_FROM_GENERATOR_CALL,
    MAL_POC_RUNTIME_GENERATOR_FIRST_RUN,
    MAL_POC_RUNTIME_APPEND_OWNED_TEXT,
    MAL_POC_RUNTIME_READ_SEALED_CONTEXT,
    MAL_POC_RUNTIME_BUILTIN_RESULT_CALL,
    MAL_POC_RUNTIME_BUILTIN_RESULT_READ,
    MAL_POC_RUNTIME_BUILTIN_RESULT_WHOLE,
    MAL_POC_RUNTIME_BUILTIN_RESULT_DISCARD,
    MAL_POC_RUNTIME_TABLE_ELEMENT,
    MAL_POC_RUNTIME_ENUMERATED_READ,
    MAL_POC_RUNTIME_ENUMERATED_TEST,
    MAL_POC_RUNTIME_ENUMERATED_WRITE,
    MAL_POC_RUNTIME_TRY_INSTALL_MODULE_DATA,
    MAL_POC_RUNTIME_FRAME_TEXT_APPEND,
    MAL_POC_RUNTIME_FRAME_TEXT_FINISH,
    MAL_POC_RUNTIME_ASSIGN_LITERAL,
    MAL_POC_RUNTIME_JOIN_AROUND_NUMBER,
    MAL_POC_RUNTIME_FUNCTION_COUNT,
} MalPocRuntimeFunction;

/* What a triple of MAL_POC_RUNTIME_SCRIPT_DECLARATIONS declares, with its third word. */
typedef enum MalPocScriptDeclaration {
    /* A `let` or `class` binding in the global declarative record: the cell's slot. */
    MAL_POC_SCRIPT_LET,
    /* A `const` binding in the global declarative record: the cell's slot. */
    MAL_POC_SCRIPT_CONST,
    /* A function declaration the script initializes: the function object. */
    MAL_POC_SCRIPT_FUNCTION,
    /* A var declaration: undefined. */
    MAL_POC_SCRIPT_VAR,
    /*
     * The name of a function in a block that Annex B also binds as a global var, where
     * it may and the script declares no var or function of that name: the slot of a
     * cell that holds true once it does, which the function's evaluation tests.
     */
    MAL_POC_SCRIPT_BLOCK_FUNCTION,
} MalPocScriptDeclaration;

/** The application's entry, called once after the VM and its host installs are ready. */
MalValue mal_app_main(MalVm *vm);

/*
 * What a dynamic import() of the running function resolves against: the module's file,
 * null for the host's built-in modules alone, or undefined for no module at all, as in
 * a ShadowRealm, which no other realm's namespace may enter.
 */
MalValue mal_poc_eval_importer(MalVm *vm);
/* The importer given to the registration that `function` belongs to. */
MalValue mal_poc_portable_importer(MalVm *vm, int32_t function);
void mal_poc_set_portable_importer(MalValue registration, MalValue importer);
/*
 * The namespace object a module registration's code names `id`, created on first use
 * when `create` is set. It belongs to the registration rather than the isolate, so the
 * registration's module identities never meet the program's.
 */
MalValue mal_poc_registered_namespace(MalVm *vm, MalValue registration, MalValue id, bool create);
/* Identifies the realm a portable binding belongs to; null in a pack without realms. */
const void *mal_poc_current_realm(const MalVm *vm);
/*
 * A live portable binding can be held by publishing owner as a GC root. The
 * registration counts `owner_bytes` and its own state toward the VM's heap budget
 * until the collector reclaims it, and traces the binding's `string_count` strings.
 */
bool mal_poc_register_portable(
    MalVm *vm, MalPocDefinition **rows, int32_t count, const char *source_root,
    bool precise, void *owner, void (*release)(void *), size_t owner_bytes,
    MalValue *strings, int32_t string_count, MalValue *registration, void ***blocks);
/*
 * Runtime-compiled code reads strings and names through these. They reuse an atom
 * the isolate already has but intern nothing, since atoms outlive the code: a string
 * constant stays in its registration's `*slot`, and a name without an atom gets an
 * uncached lookup.
 */
MalValue mal_poc_dynamic_string(MalVm *vm, MalValue registration, const MalPocName *name, MalValue *slot);
MalValue mal_poc_dynamic_global(MalVm *vm, const MalPocName *name, MalPocSite *site, bool typeof_read);
MalValue mal_poc_dynamic_get(MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site);
/*
 * The native memory of runtime-compiled code: plans, cache entries and registrations.
 * Cells free it like an ArrayBuffer's store, and it counts toward the VM's budget and
 * allocation clock, but memoryUsage reports it as heap, where V8 keeps compiled code.
 */
void mal_poc_charge_code(MalVm *vm, size_t bytes);
void mal_poc_release_code(MalVm *vm, size_t bytes);
bool mal_poc_portable_installer_available(const char *name);
/*
 * Global EvalDeclarationInstantiation. Each entry holds a declaration kind,
 * its name and its function value if hoisted. Annex B names enabled by this
 * evaluation become properties of the private flags object.
 */
void mal_poc_eval_declarations(MalVm *vm, MalValue flags, const MalValue *entries, int32_t count);
typedef MalValue (*MalPocDirectEval)(MalVm *vm, MalValue text, MalValue layout, MalValue environment);
void mal_poc_install_direct_eval(MalVm *vm, MalPocDirectEval eval);
bool mal_poc_portable_roots_compatible(const MalVm *vm, bool precise);
void mal_poc_set_function_source(MalVm *vm, int32_t function, MalValue text);
MalValue mal_poc_function_source(MalVm *vm, int32_t function);

/* What the pack starts the VM with; `mal_poc_launch` may change it first. */
typedef struct MalPocLaunch {
    /*
     * The process arguments: `process.argv` is argv[0], the entry script, then
     * argv[1] up to argv[argc - 1].
     */
    int argc;
    char **argv;
    /*
     * Definition rows besides the linked ones, numbered after them, for code that
     * creates closures of functions it loaded at run time. Each row is aligned like
     * MalPocDefinition, followed by its name and file, and stays in place for the
     * process. Such a row has no code of its own for its position table to follow, so
     * the table follows the row.
     */
    MalPocDefinition *const *definitions;
    int32_t definition_count;
    /* A loaded entry's row, since its entry stub is shared with the other loaded families. */
    const MalPocDefinition *entry_definition;
    /*
     * What every row's file is relative to, so a stack trace names files the way
     * Node does: the file URL of the package root with a trailing slash. The pack
     * starts with `mal_poc_source_root`, which a link defines; an empty root leaves
     * files relative.
     */
    const char *source_root;
} MalPocLaunch;

/* The source root a link records; the pack's own definition is empty. */
extern const char mal_poc_source_root[];

/* Where code goes on that looked for an object that keeps certain slots and found another: a
 * cell whose slots are all vacant, so that each access asks for its property by name. */
extern const uint64_t mal_poc_vacant_object[];

/*
 * Called once before the VM starts, with no VM to call helpers on. The pack's own
 * definition changes nothing; an application that loads code at run time defines it
 * to consume its own leading arguments and add the definition rows of the closures
 * that code creates.
 */
void mal_poc_launch(MalPocLaunch *launch);

struct MalHostInstallSlot;
struct MalHostLaunchContext;
struct MalPocMemberSelection;

typedef void (*MalPocHostInstaller)(
    MalVm *, const struct MalHostInstallSlot *, int32_t, const struct MalHostLaunchContext *);

/* An installer row shared by the runtime pack and portable runner. The pack
 * installs each callback once in row order before running JavaScript. */
typedef struct MalPocInstaller {
    int32_t version;
    int32_t installer_count;
    const MalPocHostInstaller *installers;
    int32_t member_count;
    uint32_t engine_policy;
    const struct MalPocMemberSelection *members;
    const char *name;
} MalPocInstaller;

/*
 * One isolate of the program: a VM with its own state of every definition, its own
 * function objects and its own module bindings, which only the thread that started
 * it may use. The pack's `main` runs one. An application that defines `main` itself,
 * which replaces the pack's, may run several, each on a thread of its own that it
 * brackets as runtime/src/isolate.h describes. Isolates share the image and nothing
 * mutable.
 *
 * The state comes with the image, not with this record: every VM that mal_vm_init
 * starts from `mal_runtime_image` gets it and mal_vm_free releases it. A C entry may
 * therefore also start VMs through the runtime's own API, which leaves out what
 * mal_poc_isolate_new adds: `process.argv`, the link's host installs and the entry
 * callable.
 */
typedef struct MalPocIsolate MalPocIsolate;

/*
 * Builds the image every VM of the process runs from `launch`: the linked definition
 * rows, then the launch's, numbered from 1. Call it at most once, before the first VM
 * starts; the pack's `main` calls it after `mal_poc_launch`. Without it, the first VM
 * prepares the image from an empty launch, with no added rows and
 * `mal_poc_source_root` as the source root.
 */
void mal_poc_prepare(const MalPocLaunch *launch);

/*
 * Starts an isolate on the calling thread with `process.argv` taken from `argc` and
 * `argv` as MalPocLaunch describes, and runs the link's host installs. Its main
 * module has not run yet.
 */
MalPocIsolate *mal_poc_isolate_new(int argc, char **argv);

MalVm *mal_poc_isolate_vm(MalPocIsolate *isolate);

/*
 * Runs the program's main module in the isolate, once: the module body, its
 * microtasks, then the host's turn after it. Returns the exit status the run asks
 * for, 1 after an uncaught exception, which it reports on stderr.
 */
int mal_poc_isolate_run(MalPocIsolate *isolate);

/*
 * Tears the isolate down on its thread and frees its VM and state. The caller first
 * releases every root it registered on the thread after the isolate started.
 */
void mal_poc_isolate_free(MalPocIsolate *isolate);

/** `process.argv[index]` in Node's layout: index 2 is the first user argument. */
MalValue mal_poc_process_argv(MalVm *vm, int32_t index);
/** ToNumber, including ToPrimitive on objects. */
MalValue mal_poc_number(MalVm *vm, MalValue value);
MalValue mal_poc_to_number(MalVm *vm, MalValue value);
#define MAL_POC_BUILTIN_COUNT 77
/** Calls the function that the compiler's `BUILTINS` has at `builtin`, and roots its operands. */
MalValue mal_poc_builtin(
    MalVm *vm, int32_t builtin, MalValue receiver, const MalValue *args, int32_t count);
/** As `mal_poc_builtin`, also for those that compiled code calls by their symbol. */
MalValue mal_poc_any_builtin(
    MalVm *vm, int32_t builtin, MalValue receiver, const MalValue *args, int32_t count);
/** The code of a built-in function. */
typedef MalValue (*MalPocNative)(
    MalVm *vm, MalValue this_value, const MalValue *args, int32_t arg_count, MalValue new_target,
    MalValue callee);
/** Calls a built-in function that needs no function object, and roots its operands. */
MalValue mal_poc_native(
    MalVm *vm, MalPocNative callback, MalValue receiver, const MalValue *args, int32_t count);
/** A binary operator (MalPocBinaryOp) with the complete language semantics. */
MalValue mal_poc_binary(MalVm *vm, int32_t op, MalValue left, MalValue right);
MalValue mal_poc_append_owned_text(MalVm *vm, MalValue left, MalValue right);
MalValue mal_poc_frame_text_append(MalVm *vm, MalValue left, MalValue right, void *frame);
MalValue mal_poc_frame_text_finish(MalVm *vm, MalValue value, const void *frame);
MalValue mal_poc_join_around_number(MalVm *vm, MalValue first, MalValue number, MalValue last, bool number_first);
void mal_poc_string_length_error(MalVm *vm);
/** `value === s` for a one-unit string `s`. Never runs JavaScript, allocates or throws. */
MalValue mal_poc_string_equals_code_unit(MalVm *vm, MalValue value, uint32_t unit);
/* Strict equality. It neither throws nor collects, unlike the other operators of `mal_poc_binary`. */
bool mal_poc_strict_equals(MalVm *vm, MalValue left, MalValue right);
/* `typeof`, which never throws, unlike the other operators of `mal_poc_unary`. */
MalValue mal_poc_typeof(MalVm *vm, MalValue value);
/* Whether `typeof value` is the answer with this MalTypeofResult. Compiled code tests it in place. */
#define MAL_POC_TYPEOF_ANSWERS 8
enum MalPocForwardingBuiltin {
    MAL_POC_FORWARD_CALL = -1,
    MAL_POC_FORWARD_APPLY = -2,
    MAL_POC_REFLECT_APPLY = -3,
};
bool mal_poc_builtin_identity(MalVm *vm, int32_t builtin, MalValue callee, MalValue receiver);
bool mal_poc_builtin_has_receiver(int32_t builtin);
bool mal_poc_typeof_is(MalValue value, int32_t answer);
/**
 * The UTF-16 code unit `object[key]` reads when `object` is a string and `key` an int32
 * index below its length, or -1 when the read is anything else. Never runs JavaScript,
 * allocates or throws.
 */
int32_t mal_poc_code_unit(MalVm *vm, MalValue object, MalValue key);
/** Unary `-`. */
MalValue mal_poc_negate(MalVm *vm, MalValue value);
/** A unary operator (MalPocUnaryOp) with the complete language semantics. */
MalValue mal_poc_unary(MalVm *vm, int32_t op, MalValue value);
/** ToBoolean. Never runs JavaScript, allocates or throws. */
bool mal_poc_to_boolean(MalVm *vm, MalValue value);
/** `left + right`; kept for C applications written against v1. */
MalValue mal_poc_add(MalVm *vm, MalValue left, MalValue right);
/** `left * right`; kept for C applications written against v1. */
MalValue mal_poc_mul(MalVm *vm, MalValue left, MalValue right);
/** `console.log(...args)`, looked up on the global object like a script would. */
void mal_poc_console_log(MalVm *vm, const MalValue *args, int32_t count);
/** `callee(...args)` with an undefined receiver. */
MalValue mal_poc_call(MalVm *vm, MalValue callee, const MalValue *args, int32_t count);
/** A capture vector of `count` slots, each undefined. */
MalEnv *mal_poc_captures_new(MalVm *vm, int32_t count);
/** Stores into a capture vector slot with the collector's write barrier. Never throws. */
void mal_poc_captures_store(MalVm *vm, MalEnv *captures, int32_t slot, MalValue value);
/*
 * The `newContext`, `copyContext`, `initializeContext` and `assignContext` runtime operations,
 * which generated code calls directly: a captured binding's cell, uninitialized or
 * holding another cell's value, and its initialization and assignment, which throws
 * a ReferenceError naming `name` while the binding is uninitialized.
 */
MalValue mal_poc_new_context(MalVm *vm, MalValue count);
/*
 * The object that `new constructor` starts with, for a constructor that has settled its size.
 * Has `layout` remember it, unless that is null.
 */
MalValue mal_poc_new_receiver(MalVm *vm, MalValue constructor, MalPocLayout *layout);
/*
 * Lets an object without properties keep a slot for each name of `placement`, where the caller's
 * code puts them. `start` remembers the shape word of such an object in this isolate.
 */
void mal_poc_keep_slots(
    MalVm *vm, MalValue value, const MalPocPlacement *placement, uint64_t *start);
/*
 * That receiver with those slots, whose shape word `layout` has. With `remembers`, `layout` also
 * remembers the receiver, once it has that word.
 */
MalValue mal_poc_new_kept_receiver(
    MalVm *vm, MalValue constructor, MalPocLayout *layout, const MalPocPlacement *placement,
    bool remembers);
/*
 * The same behind the slots that an object has from the constructor of a parent, for names that
 * it has none of yet. `known` has the shape word that the last object came with and the one it
 * got, zero for an object that has to stay as it is.
 */
void mal_poc_keep_more_slots(
    MalVm *vm, MalValue value, const MalPocPlacement *placement, uint64_t *known);
/*
 * That object with the shape it has once the constructor made its first stores, whose values
 * the caller has to put in its fields before it calls anything. MAL_POC_EMPTY when `layout`
 * doesn't know the constructor's prototype, or no cell is at hand. `layout` then remembers what
 * the first stores lead to, once their sites say that each of them only adds or replaces a
 * field. The sites of the definitions start at `defined` and those of the assignments after
 * them at `assigned`. The high half of `counts` is how many of the former there are, its low
 * bits how many of the latter. MAL_POC_INSTANCE_KEEPS_SLOTS in it says that the object keeps
 * slots, so that there is no shape to start from before a receiver has them.
 */
MalValue mal_poc_new_instance(
    MalVm *vm, MalValue constructor, MalPocLayout *layout, const MalPocSite *defined,
    const MalPocSite *assigned, int32_t counts);
/*
 * Has `row` remember what the first stores of a constructor make of an object like `value`, which
 * comes to them through `mal_poc_keep_slots` or, with MAL_POC_FIELDS_BEHIND_PARENT in `counts`,
 * `mal_poc_keep_more_slots`, either with its state at `start`. The rows of the stores have to say
 * that each only adds or replaces a field: those of the definitions follow `row`, those of the
 * assignments start at `assigned`. The high half of `counts` is how many of the former there
 * are, its low bits how many of the latter. Answers whether the row serves the object.
 */
bool mal_poc_learn_fields(
    MalVm *vm, MalValue value, MalPocSite *row, const uint64_t *start,
    const MalPocSite *assigned, int32_t counts);
/* Ends a construction that compiled code did with what a class that extends another returned, which is no object: throws. */
MalValue mal_poc_constructed(MalVm *vm, MalValue value);
MalValue mal_poc_copy_context(MalVm *vm, MalValue context);
/*
 * Per-isolate template for closures of one definition. The words before the environment
 * are followed by its immutable call entry. All zero until the first closure is made.
 */
typedef struct MalPocClosureState {
    uint64_t words[5];
} MalPocClosureState;
/**
 * A closure of `definition`, whose code reads `captures` as its environment. Fills `state`,
 * unless that is null or the closure has more in its cell.
 */
MalValue mal_poc_closure_new(
    MalVm *vm, const MalPocDefinition *definition, MalEnv *captures, MalPocClosureState *state);
/**
 * The definition row the closure `callee` was created from, or null for any other
 * value, so one entry shared by several definitions finds which one it runs. Never
 * runs JavaScript, allocates or throws.
 */
const MalPocDefinition *mal_poc_callee_definition(MalVm *vm, MalValue callee);
/** An array literal of `count` values. */
MalValue mal_poc_array_new(MalVm *vm, const MalValue *values, int32_t count);
/* One without elements, at a site that learns how much room its arrays need. */
MalValue mal_poc_empty_array(MalVm *vm, MalPocArrayState *state);
MalValue mal_poc_array_reserve(MalVm *vm, MalValue count);
MalValue mal_poc_array_append(MalVm *vm, MalValue array, MalValue value);
MalValue mal_poc_array_append_in_runtime(MalVm *vm, MalValue array, MalValue value);
MalValue mal_poc_array_from(MalVm *vm, int32_t function, const MalValue *operands, int32_t count);
/**
 * Array destructuring `[out[0], ..., out[count - 1]] = iterable` through the
 * iterator protocol: missing elements are undefined, and an iterator that is not
 * done afterwards is closed.
 */
void mal_poc_destructure(MalVm *vm, MalValue iterable, MalValue *out, int32_t count);
/**
 * The same with elisions: bit `i` of `skipped` marks a position that has no target, so
 * its step reads no value.
 */
void mal_poc_destructure_skipping(MalVm *vm, MalValue iterable, MalValue *out, int32_t count, int32_t skipped);
/*
 * A site argument below is the calling isolate's state of the access whose name is
 * `name`, never another isolate's.
 */
/** The global variable `name`; a missing one throws a ReferenceError. */
MalValue mal_poc_global(MalVm *vm, const MalPocName *name, MalPocSite *site);
/** The global variable `name`, or undefined when it is missing, as `typeof` reads it. */
MalValue mal_poc_global_typeof(MalVm *vm, const MalPocName *name, MalPocSite *site);
/**
 * Assigns the global variable `name` in strict code: a ReferenceError when the
 * global object lacks it at the store, as V8 checks it, and a TypeError when it is
 * read-only.
 */
void mal_poc_set_global(MalVm *vm, const MalPocName *name, MalPocSite *site, MalValue value);
/** Assigns the global variable `name` in sloppy code, creating a missing one. */
void mal_poc_set_global_sloppy(MalVm *vm, const MalPocName *name, MalPocSite *site, MalValue value);
/** `object.name`, through the site's inline cache. */
MalValue mal_poc_get(MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site);
/**
 * The same for a read of what most likely is one object, whose site has a row behind it: where
 * that has its cache, this keeps `object` and what it has for the name, for as long as both hold.
 * With `entry` it only does so for the function whose code starts there.
 */
MalValue mal_poc_get_fixed(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site, const void *entry);
/** `object.name = value` in strict code, through the site's inline cache. */
void mal_poc_set(MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site, MalValue value);
void mal_poc_set_sloppy(MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site, MalValue value);
/**
 * What the four above leave to C, and what C itself calls: they enter an accessor with the
 * registers of the code that called them, which only compiled code has.
 */
MalValue mal_poc_get_in_runtime(MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site);
MalValue mal_poc_get_fixed_in_runtime(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site, const void *entry);
void mal_poc_set_in_runtime(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site, MalValue value);
void mal_poc_set_sloppy_in_runtime(
    MalVm *vm, MalValue object, const MalPocName *name, MalPocSite *site, MalValue value);
/**
 * Overwrites the own data field at `field`, which the caller's site found, with the
 * collector's write barrier. Never throws.
 */
void mal_poc_store_field(MalVm *vm, MalValue object, MalValue *field, MalValue value);
/** `object[key]`. */
MalValue mal_poc_get_element(MalVm *vm, MalValue object, MalValue key, MalPocSite *site);
MalValue mal_poc_get_element_in_runtime(
    MalVm *vm, MalValue object, MalValue key, MalPocSite *site);
void mal_poc_set_fixed_symbol(MalVm *vm, MalValue object, MalValue key, MalValue value, MalPocSite *site, int32_t strict);
/**
 * An array's element. A missing one is MAL_POC_EMPTY, or with `reads` what `array[index]`
 * gives.
 */
MalValue mal_poc_present_element(MalVm *vm, MalValue array, MalValue index, int32_t reads);
MalValue mal_poc_array_loop(MalVm *vm, MalValue method, MalValue receiver, MalValue id);
MalValue mal_poc_get_registered_element(MalVm *vm, MalValue object, MalValue key, MalPocSite *site);
/** `object[key] = value` in strict code. */
void mal_poc_set_element(MalVm *vm, MalValue object, MalValue key, MalValue value);
void mal_poc_set_element_in_runtime(MalVm *vm, MalValue object, MalValue key, MalValue value);
/*
 * A copy of `source` with `literal`'s definitions applied in order, entry i to values[i].
 * Running the getters of the source can leave an exception pending.
 */
MalValue mal_poc_clone_object(
    MalVm *vm, MalValue source, const MalPocLiteral *literal, MalPocCopyState *state, const MalValue *values);
/**
 * `Object.assign` of `prefix` values, the target first, and then of a literal whose fields nobody
 * else sees: `names` in the order of its keys, with a value after the others for each.
 */
MalValue mal_poc_assign_literal(
    MalVm *vm, const MalPocPlacement *names, MalPocAssignState *state, const MalValue *values, int32_t prefix);
/** Defines plain data under a key that is the same string each time `site` is used. */
MalValue mal_poc_define(MalVm *vm, MalValue object, MalValue key, MalValue value, MalPocSite *site);
/*
 * `value instanceof target`. The site's dependency row validates the constructor
 * identity and its ordinary prototype before consulting the receiver's current chain.
 */
MalValue mal_poc_instance_of(MalVm *vm, MalValue value, MalValue target, MalPocSite *site);
MalValue mal_poc_instance_of_in_runtime(MalVm *vm, MalValue value, MalValue target, MalPocSite *site);
void mal_poc_set_element_sloppy(MalVm *vm, MalValue object, MalValue key, MalValue value);
void mal_poc_set_element_sloppy_in_runtime(MalVm *vm, MalValue object, MalValue key, MalValue value);
/**
 * Throws for a null or undefined object, then returns ToPropertyKey(key), so a
 * read-modify-write of `object[key]` converts the key once.
 */
MalValue mal_poc_property_key(MalVm *vm, MalValue object, MalValue key);
/**
 * A new object with `literal`'s definitions applied in order, entry i to values[i].
 */
MalValue mal_poc_object_new(
    MalVm *vm, const MalPocLiteral *literal, MalPocLiteralState *state, const MalValue *values, int32_t count);
/** What that leaves to C. */
MalValue mal_poc_object_new_in_runtime(
    MalVm *vm, const MalPocLiteral *literal, MalPocLiteralState *state, const MalValue *values, int32_t count);
/** How many arguments `mal_poc_call_dispatched` takes in registers. */
#define MAL_POC_DISPATCHED_ARGUMENTS 3
/**
 * A call of whatever `callee` is, with `receiver` as `this`. It takes the registers of a
 * compiled function, so a call whose callee is no function that compiled code may enter itself
 * only changes its target. `count` is the complement of how many arguments there are when
 * `first`, `second` and `third` hold them, and otherwise `first` is the address of a vector.
 */
MAL_POC_COMPILED_CALL MalValue mal_poc_call_dispatched(
    MalValue receiver,
    int32_t count,
    MalValue first,
    MalValue second,
    MalEnv *environment,
    MalValue callee,
    void *third,
    MAL_POC_COMPILED_VM MalVm *vm
);
/** The methods that `mal_poc_call_named` has the name of. */
#define MAL_POC_CALLED_NAME_GET 0
#define MAL_POC_CALLED_NAME_HAS 1
#define MAL_POC_CALLED_NAME_SET 2
#define MAL_POC_CALLED_NAME_ADD 3
#define MAL_POC_CALLED_NAME_DELETE 4
/**
 * `mal_poc_call_dispatched` of the method that it first reads from `receiver`, since nothing can
 * run between the two: the one of the name that `name` counts, for the `MalPocSite` in `site`.
 */
MAL_POC_COMPILED_CALL MalValue mal_poc_call_named(
    MalValue receiver,
    int32_t count,
    MalValue first,
    MalValue second,
    MalEnv *name,
    MalValue site,
    void *third,
    MAL_POC_COMPILED_VM MalVm *vm
);
/**
 * `mal_poc_call_dispatched` of the built-in method with that name, for a Map or Set that had it
 * from the realm's prototype when the program read it.
 */
MAL_POC_COMPILED_CALL MalValue mal_poc_call_found(
    MalValue receiver,
    int32_t count,
    MalValue first,
    MalValue second,
    MalEnv *name,
    MalValue unused,
    void *third,
    MAL_POC_COMPILED_VM MalVm *vm
);
/** `callee(...args)` with `receiver` as `this`. */
MalValue mal_poc_call_method(
    MalVm *vm,
    MalValue receiver,
    const MalValue *args,
    int32_t count,
    MalValue callee
);
MalValue mal_poc_object_create(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue prototype, uint64_t *state);
MalValue mal_poc_regexp_exec_call(MalVm *vm, MalValue callee, MalValue receiver, MalValue argument);
MalValue mal_poc_regexp_test_call(MalVm *vm, MalValue callee, MalValue receiver, MalValue argument);
/** `receiver.exec(argument)` and `receiver.test(argument)` at once, with the site of the read. */
MalValue mal_poc_regexp_exec(
    MalVm *vm, MalValue receiver, MalValue argument, const MalPocName *name, MalPocSite *site);
MalValue mal_poc_regexp_test(
    MalVm *vm, MalValue receiver, MalValue argument, const MalPocName *name, MalPocSite *site);
/**
 * A RegExp literal whose object only built-in methods see when `receiver` is a string. It
 * is then the same object at every evaluation of the pattern and flags, else a new one.
 */
MalValue mal_poc_regexp_shared(MalVm *vm, MalValue pattern, MalValue flags, MalValue receiver);
/**
 * `callee` is MAL_POC_EMPTY where nothing can replace the method of strings. A receiver that
 * turns out to be no string is then asked for its own.
 */
MalValue mal_poc_string_char_code_at_call(MalVm *vm, MalValue callee, MalValue receiver, MalValue argument);
/*
 * A call with one argument whose result code asks for its `length` and nothing else.
 * It returns a count in place of the array `Object.keys` or `Object.values` would make,
 * as a value only mal_poc_get reads, or whatever the call returns.
 */
MalValue mal_poc_has_own_property(MalVm *vm, MalValue receiver, MalValue key);
MalValue mal_poc_has_own_property_in_runtime(MalVm *vm, MalValue receiver, MalValue key);
#define MAL_POC_BUILTIN_RESULT_WORDS 8
MalValue mal_poc_builtin_result_call(MalVm *vm, const MalValue *args, MalValue *fields, MalPocSite *site);
MalValue mal_poc_builtin_result_read(MalVm *vm, MalValue result, MalValue field,
    MalValue receiver, MalValue key, const MalPocName *name, MalPocSite *site);
MalValue mal_poc_builtin_result_discard(MalVm *vm, MalValue callee, MalValue receiver,
    MalValue first, MalValue second, MalPocSite *site);
MalValue mal_poc_builtin_result_whole(MalVm *vm, MalValue result, MalValue argument, MalValue recipe);
MalValue mal_poc_counted_call(MalVm *vm, MalValue callee, MalValue receiver, MalValue argument);
/** A call with one argument whose result the next operation iterates and nothing else sees. */
MalValue mal_poc_get_enumerated_element(MalVm *vm, MalValue receiver, MalValue key,
    MalValue index, MalValue cursor_mode, MalPocSite *site);
MalValue mal_poc_test_enumerated_element(MalVm *vm, MalValue receiver, MalValue key,
    MalValue index, MalValue own);
MalValue mal_poc_set_enumerated_element(MalVm *vm, MalValue receiver, MalValue key,
    MalValue index, MalValue value, MalValue strict);
MalValue mal_poc_iterated_call(MalVm *vm, MalValue callee, MalValue receiver, MalValue argument);
/** The arguments a function got, as its frame keeps them. */
typedef struct MalPocArguments {
    const MalValue *values;
    int32_t count;
} MalPocArguments;
/**
 * `arguments[key]` for a key that names none of the incoming values. `*object` is where the
 * frame keeps the arguments object: undefined until this builds it. `callee` is undefined
 * for strict code, whose object throws for that name.
 */
MalValue mal_poc_arguments_element(
    MalVm *vm, MalValue *object, MalValue key, const MalPocArguments *incoming,
    MalValue callee, MalPocSite *site);
/**
 * `receiver.apply(operands[0], arguments)`, where `callee` is the value of that `apply`. The
 * incoming values go straight to `receiver` when that is the original method. Otherwise it
 * leaves the arguments object in `operands[1]`, which holds undefined until there is one.
 * `operands[2]` is its `callee`, as above.
 */
MalValue mal_poc_apply_arguments(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue *operands,
    const MalPocArguments *incoming);
/**
 * As `mal_poc_apply_arguments`, for the rest array of the incoming values from `first` on.
 * It leaves that array in `operands[1]` when the method isn't the original one.
 */
MalValue mal_poc_apply_rest(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue *operands,
    const MalPocArguments *incoming, int32_t first);
/**
 * One of the operations whose last argument is a spread. Its operands are those that the same
 * operation has before a list of arguments, the iterable and then the arguments before it.
 */
MalValue mal_poc_spread(MalVm *vm, int32_t function, const MalValue *operands, int32_t count);
/**
 * As `mal_poc_spread`, for the rest array of the incoming values from `first` on, or
 * `MAL_POC_RUNTIME_SUPER_CONSTRUCT_SPREAD` of that array. The operand for it holds the array
 * or else undefined. This leaves the array there when it has to build one.
 */
MalValue mal_poc_spread_rest(
    MalVm *vm, int32_t function, MalValue *operands, int32_t count,
    const MalPocArguments *incoming, int32_t first);
/** The prototype that an object which isn't a Proxy has. */
MalValue mal_poc_get_prototype(MalVm *vm, MalValue object);
/**
 * `receiver.call(arguments, ...)` with `count` operands, of which `operands[0]` is the
 * arguments object and `operands[count]` its `callee`, as above. The original
 * `Array.prototype.slice` copies the incoming values.
 */
MalValue mal_poc_call_with_arguments(
    MalVm *vm, MalValue callee, MalValue receiver, MalValue *operands,
    const MalPocArguments *incoming, int32_t count);
bool mal_poc_exception_pending(MalVm *vm);
/** `throw value`. Leaves the exception pending. */
void mal_poc_throw(MalVm *vm, MalValue value);
/**
 * Takes the pending exception for a catch or finally block and returns it. A
 * termination stays pending and returns undefined: no handler may run once the
 * isolate is terminating.
 */
MalValue mal_poc_catch(MalVm *vm);
/**
 * A function entry whose SP is below the entry limit: throws a RangeError when SP is
 * below the stack limit, otherwise services a pending collection or termination
 * request. Returns false when an exception is pending afterwards.
 */
bool mal_poc_enter(MalVm *vm);
bool mal_poc_loop_boundary(MalVm *vm, const void *frame);
/**
 * A return while the entry limit is above every address: services the waiting request
 * with `result` rooted and returns it, or undefined when that left an exception pending.
 */
MalValue mal_poc_leave(MalVm *vm, MalValue result);
/**
 * mal_poc_leave for a private entry, which returns `count` more fields in the argument
 * vector of its caller.
 */
MalValue mal_poc_leave_fields(MalVm *vm, MalValue result, MalValue *fields, int32_t count);
/**
 * The last call of a function that leaves with a pending exception, which makes it return to
 * its caller's handler; see MalPocEntry. The function has its frame record linked. Returns
 * undefined.
 */
MAL_POC_COMPILED_CALL MalValue mal_poc_leave_thrown(MAL_POC_COMPILED_VM MalVm *vm);
/** Throws the RangeError of a stack overflow, for a frame that would cross the stack limit. */
void mal_poc_stack_overflow(MalVm *vm);
/*
 * The interned string of `name`, which the calling isolate caches in `key` once it
 * interned it. Never throws: interning fails only when memory is exhausted, which
 * aborts.
 */
MalValue mal_poc_string(MalVm *vm, const MalPocName *name, MalValue *key);
/* ToString, as a template literal applies it to a substitution. */
MalValue mal_poc_to_string(MalVm *vm, MalValue value);
/* Performs a MalPocRuntimeFunction on `count` operands. */
typedef enum MalPocModuleOperation {
    MAL_POC_MODULE_READ,
    MAL_POC_MODULE_INITIALIZE,
    MAL_POC_MODULE_ASSIGN,
} MalPocModuleOperation;

/* The slot is one's complement for a var binding, which starts as undefined. */
MalValue mal_poc_module_binding(MalVm *vm, const MalPocDefinition *row, const MalValue *operands, int32_t operation);
/*
 * What such a slot holds, or a ReferenceError that gives `name` while it is empty.
 * Compiled code reads the cell itself and calls this for an empty one.
 */
MalValue mal_poc_module_read(MalVm *vm, const MalPocDefinition *row, const MalPocName *name, int32_t slot);
/* Throws the ReferenceError of a binding that is read or assigned while it is empty. */
void mal_poc_throw_uninitialized(MalVm *vm, MalValue name);
/*
 * An iterator record is a value that `mal_poc_get_iterator` makes, or the address of
 * MAL_POC_ITERATOR_RECORD_WORDS words in the caller's frame that `mal_poc_open_iterator`
 * fills. The words are the caller's roots: the first two can be heap references.
 */
MalValue mal_poc_get_iterator(MalVm *vm, MalValue iterable);
MalValue mal_poc_open_iterator(MalVm *vm, MalValue iterable, MalValue *words);
MalValue mal_poc_iterator_step(MalVm *vm, MalValue record);
/*
 * `mal_poc_iterator_step` for a value that only an array pattern reads. For a pair that no
 * Array exists for yet it gives the two parts in `entry` and returns `MAL_POC_ENTRY_APART`.
 */
MalValue mal_poc_iterator_step_entry(MalVm *vm, MalValue record, MalValue *entry);
MalValue mal_poc_iterator_skip(MalVm *vm, MalValue record);

typedef enum MalPocDelegateResult {
    MAL_POC_DELEGATE_MISSING,
    MAL_POC_DELEGATE_YIELDED,
    MAL_POC_DELEGATE_FORWARDED,
    MAL_POC_DELEGATE_DONE,
} MalPocDelegateResult;

/* A synchronous yield* step. The status says whether the slot holds a value or a result object. */
MalValue mal_poc_delegate_start(MalVm *vm, MalValue iterable, MalValue *out);
MalValue mal_poc_destructure_generator_call(
    MalVm *vm, const MalValue *words, int32_t count, MalValue *out, int32_t call_position);
MalValue mal_poc_array_from_generator_call(
    MalVm *vm, const MalValue *words, int32_t count, int32_t call_position);
MalValue mal_poc_iterator_generator_call(
    MalVm *vm, const MalValue *words, int32_t count, MalValue *out, int32_t call_position);
typedef enum MalPocGeneratorSpread {
    MAL_POC_GENERATOR_SPREAD_APPEND,
    MAL_POC_GENERATOR_SPREAD_ARRAY,
    MAL_POC_GENERATOR_SPREAD_CALL,
    MAL_POC_GENERATOR_SPREAD_CONSTRUCT,
    MAL_POC_GENERATOR_SPREAD_DERIVED,
    MAL_POC_GENERATOR_SPREAD_BITS = 3,
} MalPocGeneratorSpread;

MalValue mal_poc_spread_generator_call(
    MalVm *vm, MalValue *words, int32_t count, int32_t call_position);
MalValue mal_poc_delegate_call(
    MalVm *vm, const MalValue *words, int32_t count, MalValue *out, int32_t call_position);
MalValue mal_poc_iterator_delegate(
    MalVm *vm, MalValue record, MalValue mode, MalValue sent, MalValue *out);
/* An array of all values that are left. */
MalValue mal_poc_iterator_rest(MalVm *vm, MalValue record);
/* The record of an iterator over `Object.entries(object)`. */
MalValue mal_poc_entries_iterator(MalVm *vm, MalValue object);
MalValue mal_poc_iterator_close(MalVm *vm, MalValue record);
MalValue mal_poc_iterator_close_quietly(MalVm *vm, MalValue record);
MalValue mal_poc_load_private(MalVm *vm, MalValue object, MalValue key);
MalValue mal_poc_store_private(MalVm *vm, MalValue object, MalValue key, MalValue value);
MalValue mal_poc_define_private(MalVm *vm, MalValue object, MalValue key, MalValue value);
MalValue mal_poc_has_private(MalVm *vm, MalValue object, MalValue key);
/* Throws unless `object` has the private name `key`. `write` words the error. */
MalValue mal_poc_require_private(MalVm *vm, MalValue object, MalValue key, MalValue write);
MalValue mal_poc_has_property(MalVm *vm, MalValue key, MalValue object);
MalValue mal_poc_has_property_in_runtime(MalVm *vm, MalValue key, MalValue object);
MalValue mal_poc_for_in_has(MalVm *vm, MalValue source, MalValue keys, MalValue key);
MalValue mal_poc_runtime(MalVm *vm, int32_t function, const MalValue *operands, int32_t count);
MalValue mal_poc_prepared_view_safe(MalVm *vm);
MalValue mal_poc_prepared_view_data(MalVm *vm, MalValue kind, MalValue data);
/* What a new literal with the constants in `data` has at `key`. */
MalValue mal_poc_table_element(MalVm *vm, MalValue data, MalValue key);
/** `mal_poc_runtime` for `new callee(...)` and `super(...)`, short for a compiled constructor. */
MalValue mal_poc_construct(MalVm *vm, int32_t function, const MalValue *operands, int32_t count);
MalValue mal_poc_super_construct(MalVm *vm, int32_t function, const MalValue *operands, int32_t count);
/* This helper lives in the optional assets installer so unrelated executables never link it. */
bool mal_poc_prepare_assets(void);
MalValue mal_poc_asset_handle(MalVm *vm, int32_t function, const MalValue *operands, int32_t count);
/*
 * The calling isolate's one function object of a declared function, created on
 * first use. Never throws: creating it fails only when memory is exhausted, which
 * aborts.
 */
MalValue mal_poc_function_value(MalVm *vm, const MalPocDefinition *definition);

/* The words `mal_poc_await` reads, by index; `words` holds `operands` + `count` of them. */
typedef enum MalPocAwaitWord {
    MAL_POC_AWAIT_THIS,
    /* Function value on entry, generator activation pointer on resumption. */
    MAL_POC_AWAIT_CALLEE,
    /* The activation's capture vector, a MalEnv pointer. */
    MAL_POC_AWAIT_CAPTURES,
    /* One more than the position table row of the `await`, or zero. */
    MAL_POC_AWAIT_POSITION,
    /* The awaited value, the result promise, then the saved slots. */
    MAL_POC_AWAIT_OPERANDS,
} MalPocAwaitWord;

typedef enum MalPocSuspension {
    MAL_POC_SUSPENSION_AWAIT,
    MAL_POC_SUSPENSION_START,
    MAL_POC_SUSPENSION_YIELD,
    MAL_POC_SUSPENSION_DELEGATE,
    MAL_POC_SUSPENSION_KIND_BITS = 2,
} MalPocSuspension;

/* Stores live slots and returns the result of the function's current entry. */
MalValue mal_poc_await(
    MalVm *vm, const MalValue *words, int32_t count, int32_t suspension, int32_t capacity,
    const MalPocDefinition *definition);
typedef struct MalPocFirstGenerator MalPocFirstGenerator;
MalValue mal_poc_generator_first_run(MalVm *vm, MalPocFirstGenerator *start);
MalValue mal_poc_first_generator_yield(
    MalVm *vm, const MalValue *words, int32_t count, int32_t suspension, int32_t capacity,
    const MalPocDefinition *definition);
MalValue mal_poc_generator_complete(MalVm *vm, void *entry_state, MalValue value);
/*
 * Publishes a synchronous generator's yield. Its compiler has saved the live values directly
 * in the snapshot. Only the first `references` slots can hold references. `position` is one
 * past the source position of the yield.
 */
MalValue mal_poc_yield(
    MalVm *vm, void *entry_state, MalValue yielded, int32_t position, int32_t references, int32_t suspension);
/*
 * Retires the snapshot and returns its suspension point. With `out`, copies `capacity` slots
 * for the portable runner and clears the retired references. With a null `out`, the native
 * entry reads the retired slots directly before its next safepoint.
 */
int32_t mal_poc_resume(MalVm *vm, void *entry_state, MalValue *out, int32_t capacity);

/*
 * Terminates the program the pack's `main` runs, like `worker.terminate()` ends a
 * worker: the next function entry or loop header leaves a throw completion that no
 * catch and no finally block takes, every frame unwinds, and the process exits with
 * `status` and reports nothing. Thread-safe; any thread may call it once the
 * isolate runs, and the first request's status wins.
 *
 * When the environment sets MAL_POC_WATCHDOG_MS to a positive count of milliseconds,
 * the pack requests termination with status 1, a terminated worker's exit code,
 * once the program has run that long.
 */
void mal_poc_terminate(int32_t status);
