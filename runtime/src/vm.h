#pragma once

#include "operation_scope.h"
#include "./defaults.h"
#include "gc.h"
#include "async_context.h"
#include "function_object.h"
#include "heap.h"
#include "heap_bigint.h"
#include "heap_string.h"
#include "intrinsics.h"
#include "intern_store.h"
#include "perf_stats.h"
#include "profile.h"
#include "shape.h"
#include "value.h"

#define MAL_COROUTINE_POOL_CLASS_COUNT 14
#define MAL_ASYNC_FUNCTION_STATE_POOL_LIMIT 64
#define MAL_TINY_STRING_CACHE_BITS 9
#define MAL_TINY_STRING_CACHE_CAPACITY (1 << MAL_TINY_STRING_CACHE_BITS)
#define MAL_SMALL_UINT_STRING_CACHE_CAPACITY 1024
#define MAL_WIDE_CODE_UNIT_CACHE_CAPACITY 64
#define MAL_SMALL_BIGINT_CACHE_MIN (-128)
#define MAL_SMALL_BIGINT_CACHE_CAPACITY 384
#define MAL_SHAPE_COPY_CACHE_CAPACITY 64

/** Repeated strings of up to eight units. A Latin-1 entry is found without reading its string. */
typedef struct MalTinyStringCache {
    struct MalString *strings[MAL_TINY_STRING_CACHE_CAPACITY];
    /** The units of a Latin-1 entry, as `mal_tiny_string_pack` returns them. */
    u64 units[MAL_TINY_STRING_CACHE_CAPACITY];
    /** One more than the length of a Latin-1 entry, zero for any other. */
    u8 sizes[MAL_TINY_STRING_CACHE_CAPACITY];
} MalTinyStringCache;

static_assert((MAL_SHAPE_COPY_CACHE_CAPACITY
               & (MAL_SHAPE_COPY_CACHE_CAPACITY - 1)) == 0,
              "shape copy cache capacity must be a power of two");

typedef enum MalBinaryOp {
    MAL_BIN_ADD,
    MAL_BIN_SUB,
    MAL_BIN_MUL,
    MAL_BIN_DIV,
    MAL_BIN_REM,
    MAL_BIN_POW,
    MAL_BIN_BIT_AND,
    MAL_BIN_BIT_OR,
    MAL_BIN_BIT_XOR,
    MAL_BIN_SHL,
    MAL_BIN_SHR,
    MAL_BIN_USHR,
    MAL_BIN_LT,
    MAL_BIN_LTE,
    MAL_BIN_GT,
    MAL_BIN_GTE,
    MAL_BIN_EQ,
    MAL_BIN_NEQ,
    MAL_BIN_STRICT_EQ,
    MAL_BIN_STRICT_NEQ,
    MAL_BIN_IN,
    MAL_BIN_INSTANCEOF,
} MalBinaryOp;

typedef enum MalUnaryOp {
    MAL_UNARY_NOT,
    MAL_UNARY_NEGATE,
    MAL_UNARY_PLUS,
    MAL_UNARY_BIT_NOT,
    MAL_UNARY_TYPEOF,
    // ToNumeric plus the `++`/`--` step: the update-expression coercion keeps a
    // BigInt as a BigInt (unlike unary `+`, which throws) and then adds the
    // unit of the operand's own numeric type.
    MAL_UNARY_TO_NUMERIC,
    MAL_UNARY_INCREMENT,
    MAL_UNARY_DECREMENT,
    MAL_UNARY_TO_STRING,
    MAL_UNARY_STRING_LENGTH,
} MalUnaryOp;

typedef enum MalTypeofResult {
    MAL_TYPEOF_UNDEFINED,
    MAL_TYPEOF_OBJECT,
    MAL_TYPEOF_BOOLEAN,
    MAL_TYPEOF_NUMBER,
    MAL_TYPEOF_STRING,
    MAL_TYPEOF_SYMBOL,
    MAL_TYPEOF_BIGINT,
    MAL_TYPEOF_FUNCTION,
    MAL_TYPEOF_RESULT_COUNT,
} MalTypeofResult;

/* Generated code tests for a throw after every call and most runtime helpers. A bool
 * underlying type tells the compiler THROW is the only other kind, so every such test
 * is one load and one bit test, and tests of the same completion fold together. */
typedef enum MalCompletionKind : bool {
    MAL_COMPLETION_NORMAL,
    MAL_COMPLETION_THROW,
} MalCompletionKind;

typedef struct MalCompletion {
    MalCompletionKind kind;
    MalValue value;
} MalCompletion;

typedef enum MalStackInitializer {
    MAL_STACK_INITIALIZER_NONE,
    MAL_STACK_INITIALIZER_INSTANCE,
    MAL_STACK_INITIALIZER_STATIC,
} MalStackInitializer;

/**
 * Debug-info: a decoded source position (1-based line, 0-based column).
 *
 * When the position is code the inliner copied from another function, the chain
 * fields describe the inline frame it stands for: `inlined_function_index` is
 * the function the code came from (>= 0), and `caller_pos_id` is the position in
 * the caller where it was inlined (itself possibly another inline node). A
 * physical position leaves both at -1. The stack formatter walks this chain so a
 * single physical frame prints as one logical frame per inline level.
 */
typedef struct MalSourcePos {
    i32 line;
    i32 column;
    MalStackInitializer initializer;
    i32 inlined_function_index;
    i32 caller_pos_id;
    /** Whether the inlined code stands for a `new` of that function. */
    bool constructs;
} MalSourcePos;

/**
 * Calling a generator function runs its parameter prologue eagerly, then the
 * invocation suspends before the body and returns the generator object.
 */
typedef enum MalFunctionKind {
    MAL_FUNCTION_KIND_NORMAL,
    MAL_FUNCTION_KIND_GENERATOR,
    MAL_FUNCTION_KIND_ASYNC,
    MAL_FUNCTION_KIND_ASYNC_GENERATOR,
} MalFunctionKind;

typedef struct MalVm MalVm;

typedef struct {
    MalValue *values;
    i32 count;
    i32 capacity;
} MalRejectionQueue;
typedef void (*MalRuntimeCleanup)(MalVm *vm);
typedef struct MalEnv MalEnv;

struct MalGeneratorObject;
struct MalIteratorRecord;
struct MalResourceTiming;

struct MalFunction;

/**
 * The section of every function that enters a compiled constructor, by which a walk of the
 * stack tells `new Name` from a call, so that calls spend nothing on it.
 */
#if defined(__APPLE__)
#define MAL_CONSTRUCT_TEXT \
    __attribute__((noinline, section("__TEXT,__mal_construct,regular,pure_instructions")))
#else
#define MAL_CONSTRUCT_TEXT __attribute__((noinline, section("mal_construct_text")))
#endif

/** Runs a compiled constructor. */
MalValue mal_vm_construct_compiled(
    const struct MalFunction *function, MalVm *vm, MalValue this_value, const MalValue *args,
    i32 arg_count, MalValue new_target, MalEnv *env, MalValue callee);

/**
 * How many arguments a caller in C can pass in registers to a compiled entry whose
 * function `takes_register_arguments`: the first in the place of `args`, the second of
 * `new_target` and the third of `entry_state`, with the complement of their number, which
 * is negative, as `arg_count`. Generated calls on x86-64 pass a third one too, in a
 * register that C cannot name.
 */
#if defined(__aarch64__)
#define MAL_COMPILED_REGISTER_ARGUMENTS 3
#elif defined(__x86_64__)
#define MAL_COMPILED_REGISTER_ARGUMENTS 2
#else
#define MAL_COMPILED_REGISTER_ARGUMENTS 0
#endif

/**
 * A function's entry whose two or three parameters are Numbers, and so is its result, all of
 * them unboxed. `MAL_NUMBERS_ARGUMENTS` is the most it takes, or zero where compiled code has
 * no such entry.
 */
#if defined(__aarch64__) || defined(__x86_64__)
#define MAL_NUMBERS_ARGUMENTS 3
typedef MAL_COMPILED_CALL f64 (*MalNumbersFunction)(
    MalValue this_value, i32 arg_count, const MalValue *args, MalValue new_target,
    MalEnv *env, MalValue callee, void *entry_state, f64 first, f64 second, f64 third,
    MAL_COMPILED_VM MalVm *vm);
#else
#define MAL_NUMBERS_ARGUMENTS 0
typedef MalCompiledFunction MalNumbersFunction;
#endif

typedef struct MalFunction {
    /*
     * Pointer-sized fields lead the structure, followed by the i32 metadata and
     * packed flags. Functions live for the VM's lifetime and large programs can
     * carry thousands of them, so avoiding the former pointer-alignment holes is
     * worthwhile.
     */
    MalCompiledFunction compiled;
    /** One alternate entry may use a private result convention. */
    union {
        MalNumbersFunction numbers;
        MalCompiledFunction iterator_next;
    };
    union {
        const u16 *native_positions;
        /** The first position id of a function with consecutive positions. */
        i32 first_position;
    };

    i32 name_string_index;
    MalFunctionKind kind;
    i32 parameter_count;

    /**
     * Function.prototype.length: formal parameters before the first default
     * or rest parameter. parameter_count keeps the full formal count for the
     * calling convention.
     */
    i32 length;

    /** Debug information for stack traces. `file_index` indexes MalRuntimeImage.files.
     * A negative position count gives the number of explicitly stored position IDs. */
    i32 file_index;
    i32 position_count;

    bool commonjs_wrapper : 1;
    bool strict : 1;
    /** Whether `first_position` stands for a table of `position_count` entries. */
    bool consecutive_positions : 1;
    bool has_iterator_next : 1;
    /**
     * Sloppy code whose entry binds `this` itself. Its row says `strict`, so calls
     * pass the receiver through and stay direct.
     */
    bool binds_sloppy_this;
    /** Whether any activation can retain supplied arguments after entry. */
    bool needs_arguments;
    /**
     * A derived class constructor. Its `this` is uninitialized (the EMPTY
     * sentinel) until super() binds it, so the construct site allocates no eager
     * `this` and reads of `this` before super() throw ReferenceError.
     */
    bool is_derived_constructor;

    /**
     * A class constructor (base or derived). Its `prototype` property is
     * non-writable (MakeConstructor with writablePrototype = false), unlike a
     * normal function's writable prototype.
     */
    bool is_class_constructor;

    /**
     * The fields that the code of a constructor gives its instances; see `MalConstructSlack`.
     * For the wrapper of a CommonJS module, the names that it exports.
     */
    u8 constructor_slot_reserve;

    /**
     * Whether the function owns a `prototype` property. False for methods,
     * getters, setters and arrows (not constructors); true for normal functions,
     * class constructors and generators. Async (non-generator) functions are
     * excluded separately by kind.
     */
    bool has_prototype;

    /** The compiled entry also takes arguments in registers; see MAL_COMPILED_REGISTER_ARGUMENTS. */
    bool takes_register_arguments;
    /** No activation can tell whether arguments after the declared parameters were passed. */
    bool ignores_further_arguments;
} MalFunction;

static inline MalCompiledFunction mal_function_call_entry(const MalFunction *function) {
    return function->strict && !function->is_class_constructor ? function->compiled : nullptr;
}

typedef struct MalPreparedValue {
    struct MalPreparedValue *next;
    char *identity;
    char *data;
    MalValue value;
} MalPreparedValue;

// Prepared data uses the same export-slot ABI as ordinary native modules.
typedef struct MalHostInstallSlot {
    const char *name;
    i32 slot;
    const char *data;
} MalHostInstallSlot;

/**
 * Engine-neutral launch context threaded to every host installer. Alongside the
 * process command line, a host driver may expose the compiled program's source
 * entry so Node's script argv slot preserves ordinary entrypoint detection.
 */
typedef struct MalHostLaunchContext {
    int argc;
    char **argv;
    const char *script_path;
} MalHostLaunchContext;

/**
 * A host installer initializes a service for the isolate and fills any export
 * slots supplied by the image. Installers such as process can read the command
 * line and script path from the launch context.
 */
typedef void (*MalHostInstaller)(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch
);

/**
 * A selected installer and its optional export slots. The pack assembles the
 * manifest from the program's linked installer table before the VM adopts the image.
 */
typedef struct MalHostInstall {
    MalHostInstaller installer;
    const MalHostInstallSlot *slots;
    i32 slot_count;
} MalHostInstall;

/** One immutable regular file of an embedded asset. */
typedef struct MalAssetFile {
    /** Slash-separated path below the asset's directory, or the file name. */
    const char *path;
    const u8 *data;
    usize length;
    /** Lowercase hexadecimal SHA-256 of the data. */
    const char *digest;
    /** Precompressed copies for serving, or null when compression would not pay. */
    const u8 *brotli;
    usize brotli_length;
    const u8 *gzip;
    usize gzip_length;
} MalAssetFile;

/** A file or directory a `maligator:assets` declaration embeds into an executable. */
typedef struct MalAsset {
    /** The declaration's `name`, which its installer slot data repeats. */
    const char *name;
    const char *hash;
    const char *version;
    bool directory;
    i32 file_count;
    const MalAssetFile *files;
} MalAsset;

/**
 * What the build's engine policy settles for a program: language features it withholds
 * and the host it runs as. The runtime archive is the same for every policy; the root
 * image carries the policy and mal_vm_init adopts it for the isolate. Zero is the full
 * language on a web host.
 */
typedef enum MalEnginePolicy {
    /** `engine.regexp: false`: %RegExp% is not installed and no RegExp object can be created. */
    MAL_ENGINE_POLICY_NO_REGEXP = 1u << 0,
    /** `engine.eval` other than true: eval and the Function constructors throw EvalError. */
    MAL_ENGINE_POLICY_NO_EVAL = 1u << 1,
    /**
     * `engine.realms: false` on a realms runtime, which an eval-enabled program runs on
     * for its private compiler realm: no realm creates %ShadowRealm%, so neither the
     * global nor any other path reaches it.
     */
    MAL_ENGINE_POLICY_NO_SHADOW_REALM = 1u << 2,
    /**
     * An installer of the program brings Node's personality. Installers that run before
     * it already shape their globals for Node.
     */
    MAL_ENGINE_POLICY_NODE_HOST = 1u << 3,
    /**
     * With `engine.intl.enabled: false`, locale-sensitive methods take the fallback
     * ECMA-402 permits. If the compiler left out an enabled service, those methods throw.
     */
    MAL_ENGINE_POLICY_NO_INTL = 1u << 4,
} MalEnginePolicy;

typedef struct MalRuntimeImage {
    i32 function_count;
    /**
     * How many functions a VM of the image makes room for, when it can gain some after it
     * started, or 0. `functions` then has that many entries, and those past
     * `function_count` hold nothing yet.
     */
    i32 function_capacity;
    const MalFunction *functions;

    /** MalEnginePolicy bits. Only the image an isolate starts from sets its policy. */
    u32 engine_policy;

    /** Ordered builtin member lists selected by the image. */
    const struct MalBuiltinMemberList *const *builtin_member_lists;

    /** Conservative images scan the native stack for roots. Precise images publish
     * roots through shadow frames. */
    bool conservative_stack_roots;
    bool compiled_entry_polls;
    /** The entry evaluates inside the ES module loader's microtask checkpoint. */
    bool module_entry;
    /** Whether `read_source_position` stands for the table of positions. */
    bool reads_source_positions;
    /** Whether `read_string_constant` stands for the table of name headers. */
    bool reads_string_constants;

    /** Prepare the process-wide installer table and definitions before VM adoption. */
    void (*initialize_generated_data)(void);
    /**
     * Gives a VM that adopted the image the state its compiled code keeps per
     * isolate (MalVm.compiled_state), as the last step of mal_vm_init, and registers
     * that state's teardown with the VM. Every VM made from the image gets it,
     * whoever creates the VM, so the image's code may rely on it from its first
     * instruction.
     */
    void (*initialize_isolate)(MalVm *vm);

    /**
     * Image-owned strings backed by immutable external code units. Isolates
     * initialize private headers because hashing and flattening can mutate a string.
     */
    i32 string_constant_count;
    union {
        const MalString *string_constants;
        /* Build the header over image-owned bytes when a definition's name is read. */
        void (*read_string_constant)(i32 index, MalString *out);
    };

    i32 global_count;
    /** What `mal_vm_allocate` leaves in front of a VM for `initialize_isolate`. */
    u32 isolate_bytes;

    /** Source entry retained for Node-compatible process.argv[1]. */
    const char *entry_path;

    /**
     * CommonJS module table: cjs_module_function_indices[id] is the function
     * index of module `id`'s wrapper — `function (exports, require, module,
     * __filename, __dirname) { …module body… }`. mal_vm_cjs_require runs a
     * wrapper once on first require and caches its `module.exports`. Zero/null
     * for programs with no CommonJS modules.
     */
    i32 cjs_module_count;
    const i32 *cjs_module_function_indices;

    /**
     * Debug-info tables for stack traces. files[function->file_index] is a source
     * path already prefixed `compiled://` (rendered verbatim into trace frames);
     * source_positions[pos_id] decodes a function position-table entry to a
     * line/column. Stripped images omit the file and source-position tables.
     */
    i32 file_count;
    const char *const *files;
    /** File paths shown in CommonJS stacks. Other entries use files[]. */
    const char *const *stack_files;
    i32 stack_file_count;
    i32 source_position_count;
    union {
        const MalSourcePos *source_positions;
        /**
         * Reads the position `id` from the tables that the program's code has, since hardly
         * any position is ever in a trace.
         */
        void (*read_source_position)(const struct MalRuntimeImage *image, i32 id, MalSourcePos *out);
    };

    /** Immutable assets embedded into this native executable. */
    i32 asset_count;
    const MalAsset *assets;

    /**
     * Installers selected for this image, in startup order. The VM runs the manifest
     * after initialization and host attachment, before the entry point.
     */
    i32 host_install_count;
    const MalHostInstall *host_installs;

    /** Optional shared ordinary call table with the same indexes and lifetime as functions. */
    const MalCompiledFunction *call_entries;
} MalRuntimeImage;

static inline const MalString *mal_image_string_constant(
    const MalRuntimeImage *image, i32 index, MalString *scratch
) {
    if (!image->reads_string_constants) return &image->string_constants[index];
    image->read_string_constant(index, scratch);
    return scratch;
}

static inline bool mal_image_source_position(
    const MalRuntimeImage *image, i32 id, MalSourcePos *out) {
    if (id < 0 || id >= image->source_position_count) return false;
    if (image->reads_source_positions) image->read_source_position(image, id, out);
    else *out = image->source_positions[id];
    return true;
}

/**
 * A CommonJS module's registry slot. `module_object` is its `module` object
 * (with the `exports` property); `loaded` is set true the moment loading begins
 * — before the wrapper runs — so a circular `require` returns the partial
 * `module.exports` rather than re-entering the wrapper. A throwing wrapper
 * clears the slot so a later require retries evaluation with a fresh object.
 */
typedef struct MalCjsModuleSlot {
    MalValue module_object;
    bool loaded;
    MalValue pending_constants;
    /* Points into the image's isolate state. A guard belongs to a completed load. */
    MalValue *constant_guard;
} MalCjsModuleSlot;

// Lexical cells and capture vectors share the same tracing layout.
typedef struct MalEnv {
    MalHeapHeader header;
    struct MalEnv *parent;
    i32 function_index;
    // The collector reads the count from the cell itself.
    i32 slot_count;
    _Atomic(MalValue) slots[];
} MalEnv;

static_assert(sizeof(_Atomic(MalValue)) == sizeof(MalValue),
    "captured slots must retain the MalValue cell layout");
static_assert(alignof(_Atomic(MalValue)) == alignof(MalValue),
    "captured slots must retain the MalValue alignment");

// Slots are atomic so concurrent tracing workers read whole values; the mutator is
// their only writer. Its own reads therefore need no ordering, and a release store
// publishes a cell's initialization to a worker that reads the slot. Plain syntax
// would make every access sequentially consistent: a full fence per store on x86-64,
// and on AArch64 a later load would wait for the store buffer to drain.
static inline __attribute__((always_inline)) MalValue mal_env_slot_load(
    const MalEnv *env, i32 index
) {
    return atomic_load_explicit(&env->slots[index], memory_order_relaxed);
}

static inline __attribute__((always_inline)) void mal_env_slot_store(
    MalEnv *env, i32 index, MalValue value
) {
    atomic_store_explicit(&env->slots[index], value, memory_order_release);
}

/*
 * Compiled frames keep their stack-trace record on their own C stack, and a capture
 * finds it by walking frame-pointer chains, so a call stores nothing into the VM.
 * The sampling timer only requests a poll. Its owning mutator reads the same
 * records at a safepoint, while frame data and source-position IDs are stable.
 */
#if (defined(__APPLE__) || defined(__linux__)) && \
    (defined(__aarch64__) || defined(__x86_64__))
#define MAL_NATIVE_FRAME_WALK 1
#else
#define MAL_NATIVE_FRAME_WALK 0
#endif

struct MalCompiledFrameDesc;

/** Function and current source position of a native activation. */
typedef struct MalNativeFrame {
    /** What a trace shows, or negative for a frame that it leaves out. */
    i32 function_index;
    /** One past the current position, or zero without one. */
    i32 position_entry;
    /** The function whose positions have it: a private entry of `function_index` has its own. */
    i32 code_index;
} MalNativeFrame;

/** A combined call and consumer report the source position of the active phase. */
typedef struct MalNativeCallPosition {
    struct MalNativeCallPosition *previous;
    uptr helper_frame;
    i32 entry;
} MalNativeCallPosition;

/* A table that follows code never has a byte with its top bit set. */
#define MAL_NATIVE_FRAME_MAP_BITS 7

/** Which words of a compiled frame its function still needs after a call. */
typedef struct MalNativeFrameMap {
    /** How many words it is about, from the frame record down. Without any, all may be needed. */
    u32 words;
    u32 bytes;
    /** `MAL_NATIVE_FRAME_MAP_BITS` words to a byte from its lowest bit. Those past the last are not needed. */
    const u8 *live;
} MalNativeFrameMap;

/** What the address that a call returns to tells about the activation that made it. */
typedef struct MalNativeReturn {
    MalNativeFrame frame;
    /** Whether the call is a `new`, for a callee that is no class constructor. */
    bool constructs;
    bool in_loop;
    bool drops_exception;
    /** Where the callee returns to instead with an exception, or zero if the caller tests for one. */
    uptr handler;
    MalNativeFrameMap map;
} MalNativeReturn;

#if MAL_NATIVE_FRAME_WALK
/** The load-time address bounds of linked code that stays live for the VM. */
typedef struct MalNativeTextRange {
    uptr start;
    usize size;
} MalNativeTextRange;

/** A portable activation uses a C frame that serves many functions. */
typedef struct MalExecutorFrameRecord {
    /** The writer's descriptor, tagged in bit 0 for a class constructor. Null while absent. */
    const struct MalCompiledFrameDesc *desc;
    /** The frame pointer of the C activation that owns this record. */
    uptr frame;
    MalNativeFrame row;
} MalExecutorFrameRecord;

/**
 * One kind of code that keeps frame records, all at the same distance from their frame
 * pointers. Every descriptor sits in one section, so a walk knows each kind without
 * registration; see mal_compiled_frames_load.
 */
typedef struct MalCompiledFrameDesc {
    // A walk reads the section as an array, which the alignment keeps contiguous.
    /** The record's offset from the frame pointer; zero until its code has run. */
    _Alignas(16) i32 record_offset;
} MalCompiledFrameDesc;
#endif

#define MAL_NATIVE_CONSTRUCTOR_FRAME ((uptr) 1)

static inline bool mal_native_frame_hidden(const MalNativeFrame *frame) {
    return frame->function_index < 0;
}

/**
 * One captured frame: the function and its source position, -1 without one. A trace with
 * `native_addresses` has where its frames return to instead.
 */
typedef struct MalStackFrameRecord {
    union {
        struct {
            i32 function_index;
            i32 pos_id;
            bool constructor;
        };
        struct {
            u32 return_offset;
            u32 caller_offset;
            i32 position_entry;
        } native;
    };
} MalStackFrameRecord;

/**
 * A captured stack trace: a flat list of frames (top first), plus — for async
 * stitching — the parent async trace (the awaiting context, null when none). An
 * Error stores one at construction (looked up by a recyclable id), formatted
 * lazily by the .stack getter; console.trace formats one immediately.
 *
 * A record can stand for several logical frames, its function and the functions
 * inlined into it, so a reader expands records and applies the head trace's
 * frame_skip and frame_limit to the logical frames, across every async segment.
 */
typedef struct MalStackTrace {
    i32 frame_count;
    bool native_addresses;
    struct MalStackTrace *async_parent;
    /** Logical frames of the first record that precede the shown ones. */
    i32 frame_skip;
    /** Logical frames to show at most; the last record may expand past it. */
    i32 frame_limit;
    /** Coallocated frame records, ordered top first. */
    MalStackFrameRecord frames[];
} MalStackTrace;

typedef struct MalDynamicStack {
    MalHeapHeader header;
    MalStackTrace *trace;
} MalDynamicStack;

typedef struct {
    /** The binding's name: an atom, which the VM's atom store keeps alive. */
    MalString *name;
    /** The lexical cell holds the empty value until initialization. */
    MalValue *cell;
#if MAL_REALMS
    MalHeapHeader *owner;
#endif
    bool immutable;
} MalGlobalBinding;

typedef struct {
    MalGlobalBinding *bindings;
    i32 count;
    i32 capacity;
} MalGlobalEnvironment;

typedef enum MalGlobalDeclaration {
    /* CanDeclareGlobalFunction, a TypeError when it fails. */
    MAL_GLOBAL_DECLARATION_FUNCTION_CHECK,
    /* CanDeclareGlobalVar, a TypeError when it fails. */
    MAL_GLOBAL_DECLARATION_VAR_CHECK,
    /* CreateGlobalVarBinding. */
    MAL_GLOBAL_DECLARATION_VAR,
    /* CreateGlobalFunctionBinding with the function object. */
    MAL_GLOBAL_DECLARATION_FUNCTION,
} MalGlobalDeclaration;

enum { MAL_CLOSURE_METADATA_PAGE_SIZE = 128 };

/** Closures retain pointers into immutable rows, so directory growth leaves the pages in place. */
typedef struct MalClosureMetadataPool {
    MalClosureMetadata **pages;
    usize page_count;
} MalClosureMetadataPool;

void mal_closure_metadata_pool_free(MalClosureMetadataPool *pool);

#if MAL_REALMS
/**
 * A realm: isolated global slots and intrinsics (%Object.prototype%, the error
 * prototypes, …). Realms are plain malloc-owned metadata, NOT GC cells. Every
 * realm is linked into the VM's singly linked `realms` list so the collector can
 * scan each realm's roots and teardown can free its globals buffer and metadata.
 * The VM's `globals` and `intrinsics` pointers alias the current realm, keeping
 * the engine-wide indexed access paths unchanged. Created via mal_realm_new; the
 * whole list is freed by mal_realm_free_all.
 */
typedef struct MalRealm {
    MalGlobalEnvironment global_environment;
    MalValue *globals;
    MalValue intrinsics[MAL_INTRINSIC_COUNT];
    MalClosureMetadataPool closure_metadata;
    /** A ShadowRealm's, which only primitives and wrapped callables may enter. */
    bool isolated;
    /** A node:vm context's, whose global object is a context global over its sandbox. */
    bool context;
    struct MalRealm *next;
} MalRealm;

// Allocate a realm's globals at the VM's shared global capacity, pre-fill its
// active globals and intrinsics to `undefined` (so it is safe to scan the instant
// it is linked), and link it into vm->realms. Internal to the engine's own realm
// bookkeeping — this is not the language-level createRealm.
MalRealm *mal_realm_new(MalVm *vm);

// Free every realm's globals and metadata and null the list head. Call at teardown
// once the collector can no longer scan these roots.
void mal_realm_free_all(MalVm *vm);

// Make `realm` the current realm, updating the four views of "current" together:
// vm->current_realm, the globals/intrinsics aliases, and vm->heap.current_realm
// (the cache function-object init stamps from). The single choke point for
// entering a realm — no caller should assign these fields independently.
void mal_realm_switch(MalVm *vm, MalRealm *realm);

/** Called while a newly created realm is current so an embedding can install it. */
typedef void (*MalRealmInstaller)(MalVm *vm, void *data);

/**
 * Create a fresh realm in `vm`, optionally running an embedding installer while
 * it is current. The caller's realm is current again when this returns, including
 * when intrinsic initialization or the installer leaves a pending throw.
 */
MalRealm *mal_realm_create(MalVm *vm, MalRealmInstaller installer, void *data);

/** Return the realm's global object. */
MalValue mal_realm_global(const MalRealm *realm);
#endif

/**
 * Per-VM versions of broad semantic assumptions used by compiled proof regions.
 * Every word starts at one and saturates to zero on theoretical u64 exhaustion;
 * zero is permanently fail-closed. The JavaScript heap has one mutator today, so
 * ordinary accesses are sufficient. A future multi-mutator VM must make bumps
 * release operations and region snapshots acquire operations.
 */
#define MAL_WATCHED_LOOKUP_CACHE_CAPACITY 32
#define MAL_WATCHED_LOOKUP_CACHE_PROBES 4
static_assert(
    (MAL_WATCHED_LOOKUP_CACHE_CAPACITY & (MAL_WATCHED_LOOKUP_CACHE_CAPACITY - 1)) == 0,
    "watched lookup cache capacity must be a power of two");

typedef struct MalWatchedLookupEntry {
    const struct MalObject *prototype;
    MalValue key;
    MalValue value;
} MalWatchedLookupEntry;

#define MAL_TO_STRING_TAG_CACHE_CAPACITY 64
#define MAL_TO_STRING_TAG_CACHE_PROBES 4
static_assert(
    (MAL_TO_STRING_TAG_CACHE_CAPACITY & (MAL_TO_STRING_TAG_CACHE_CAPACITY - 1)) == 0,
    "toString tag cache capacity must be a power of two");

/** Object.prototype.toString's answer once a receiver's lookup reaches `prototype`. */
typedef struct MalToStringTagEntry {
    const struct MalObject *prototype;
    MalValue result;
} MalToStringTagEntry;

typedef struct MalBuiltinInstancePrototype {
    const struct MalObject *constructor;
    const struct MalObject *prototype;
} MalBuiltinInstancePrototype;

/** Every semantic epoch starts here; zero is the exhausted state. */
#define MAL_SEMANTIC_EPOCH_INITIAL UINT64_C(1)

/** What a host adds to the language. Each one extends the one before it. */
typedef enum MalHostPersonality : u8 {
    MAL_HOST_PERSONALITY_NONE,
    MAL_HOST_PERSONALITY_WEB,
    MAL_HOST_PERSONALITY_NODE,
} MalHostPersonality;

/**
 * Protectors over the watched built-in objects. `watched_objects` breaks on every
 * mutation of one, for consumers that rely on a name being absent. The others
 * break only when a mutation can change a lookup they rely on (see
 * mal_invalidate_watched_key), so a polyfill that adds an unrelated method leaves
 * them intact.
 */
typedef struct MalSemanticEpochs {
    /** Inherited integer-index behaviour of watched Array/Object prototypes. */
    u64 array_elements;
    /** Every property and the prototype of every watched built-in object. */
    u64 watched_objects;
    /**
     * Builtin identities: every key that resolves through watched built-in objects
     * still resolves to the same property, and no watched object gained one of the
     * protocol hooks that algorithms look up expecting absence. Breaks when a
     * mutation replaces, redefines or deletes an existing own property, adds one that
     * shadows a key its prototype chain resolves, adds a well-known symbol or
     * `then`, `toJSON`, `return` or `throw`, or reparents the object. Adding any
     * other new name keeps it.
     */
    u64 watched_methods;
    /**
     * @@iterator, `next`, `return` and `throw` as resolved through any chain of
     * watched built-in objects.
     */
    u64 iterator_lookups;
    /**
     * %Array.prototype%[@@iterator] and %ArrayIteratorPrototype%.next are the
     * realm's own, and an Array iterator inherits no `return` or `throw`.
     */
    u64 array_iteration;
    /** The String counterpart of `array_iteration`, for primitive strings. */
    u64 string_iteration;
    /** The Map and Set counterpart of `array_iteration`. */
    u64 collection_iteration;
    /**
     * %GeneratorPrototype% `next`, `return` and `throw` and the @@iterator a
     * generator inherits are the realm's own.
     */
    u64 generator_protocol;
    /**
     * Every global primordial binding (`Math`, `Number`, `parseInt`, ...) is still
     * the global object's data property holding the realm's own value, and no
     * global lexical declaration shadows one. It also advances with
     * `watched_methods`, so one comparison admits a call such as `Math.max(...)`
     * as the known operation: the global load and the method load would both
     * answer the realm's own values without running code.
     */
    u64 primordial_bindings;
} MalSemanticEpochs;

// Callback facts borrow the rooted builtin arguments. Function indices survive
// eval relocating the metadata table; previous is scoped to the current fiber.
typedef struct MalExactScriptCall {
    struct MalExactScriptCall *previous;
    MalValue callee;
    i32 function_index;
    MalCompiledFunction compiled_callback;
    MalEnv *env;
} MalExactScriptCall;

typedef struct MalShapeCopyCacheEntry {
    MalShape *source_shape;
    MalShapeAppendPlan append_plan;
    /**
     * Where the original has each value that gets a new field, and behind those where the
     * original and the object have each value that replaces one.
     */
    u8 source_slots[MAL_SHAPE_MAX_INLINE_SLOTS];
    u8 count;
    u8 replaced;
    bool identity_projection;
} MalShapeCopyCacheEntry;

typedef struct MalJobQueue {
    struct MalJob *head;
    struct MalJob *tail;
    /** The last job the latest collection's root scan reached, until it leaves the queue. */
    struct MalJob *rooted;
} MalJobQueue;

/* Dynamic rows keep stable indices until their owning code is reclaimed. */
#define MAL_DYNAMIC_FUNCTION_BASE (1 << 30)

typedef struct MalDynamicCode {
    MalHeapHeader header;
    i32 first;
    u64 script_id;
    MalRuntimeImage image;
    MalClosureMetadata *metadata;
    const void *const *definitions;
    void *state;
    void (*mark_state)(struct MalDynamicCode *);
    void (*release)(struct MalDynamicCode *);
} MalDynamicCode;

/** Rows of prototypes for `instanceof`. A longer chain has none. */
#define MAL_ANCESTRY_ROWS 256
#define MAL_ANCESTRY_DEPTH 16
#define MAL_CONSTRUCTION_ROWS 64
/** `shared-rows.ts` finds the rows of `key_atom_cache` by these too. */
#define MAL_KEY_ATOM_ROWS 256
#define MAL_KEY_ATOM_SHIFT 5
#define MAL_NAME_ATOM_ROWS 128
#define MAL_CONSTRUCTION_ROW_WORDS 16

#define MAL_ZONE_SPANS 32
/** Instants in milliseconds, from the first up to the second, that have one offset of local time. */
typedef struct MalZoneSpan {
    i64 from;
    i64 to;
    i64 offset;
} MalZoneSpan;

typedef struct MalVm {
    // Generated code reaches these on every call and throw check; leading the struct
    // keeps each access within a load's immediate offset.
    MalCompletion completion;
    /**
     * The isolate record of the thread that initialized this VM, which is the only
     * thread that runs it. Loop and call polls read it through this pointer because
     * on macOS a thread-local access is a lookup call once a second isolate exists.
     */
    MalIsolateLocals *isolate;
    /**
     * Lowest safe C-stack address (the real stack bottom plus a safety margin), or 0
     * when the platform stack bounds could not be queried. A compiled-function entry
     * whose frame is below this throws a RangeError before the C stack is actually
     * exhausted — robust to per-frame size, unlike the fixed depth counter alone
     * (which stays as a backstop). The stack grows down, so "below" means a smaller
     * address.
     */
    uptr stack_limit;
    /** The generated entry and loop polls compare in opposite directions. */
    MalStackPollLimits stack_poll_limits;

    /** Innermost compiled-function root frame; a field, not a thread-local, so
     * generated prologues and epilogues need no thread-local lookup. */
    struct MalRootFrame *root_frame_head;
    /**
     * The isolate's state of code an embedder compiled ahead of time, such as its
     * property caches, which the image's `initialize_isolate` attaches and whose
     * teardown it registers. The runtime never reads it. Generated code finds its
     * state through the VM on every function entry, so the word stays within a
     * load's immediate offset.
     */
    void *compiled_state;
    /**
     * Per function: the compiled entry of a strict ordinary callee, which receives
     * `this` unchanged, or nullptr. Generic dispatch reads this dense table before the
     * function's metadata row, and generated code at every call of a function it doesn't
     * know; see mal_function_call_entry.
     */
    const MalCompiledFunction *call_entries;
    i32 function_capacity;
    /** What the isolate's flag of that name says, for compiled code. */
    bool gc_marking_active;
    /** Here since most helpers check it, and a distant field takes one more instruction. */
    bool gc_stress_enabled;
    /** Constants that code an embedder compiled reads through the VM. They come with `compiled_state`. */
    u64 compiled_words[16];
    /**
     * The address of the prototype that a row of `ancestors` is about, in the row of its hash or
     * the one after it. A change of the prototype or of one of its own prototypes clears it.
     */
    MalValue ancestry_heads[MAL_ANCESTRY_ROWS + 1];

    const MalRuntimeImage *runtime_image;

    /** Mutable headers for image strings used by this isolate. */
    MalString *string_constant_cells;

    /** Startup tables prepared for this VM. Their backing rows stay valid until teardown. */
    MalRuntimeImage live_runtime_image;
    i32 global_capacity;
#if !MAL_REALMS
    MalGlobalEnvironment global_environment;
#endif

    /** Lazily atomized debug filenames, indexed with live_runtime_image.files. */
    MalString **file_string_atoms;

    /** Whether this isolate built its own call table for an image without one. */
    bool owns_call_entries;

    /** Lazily resolved canonical property atoms for image strings used as keys. */
    struct MalString **string_constant_atoms;

    /**
     * Megamorphic shaped-property stub cache: a shared, direct-mapped (shape, key)
     * -> slot/attributes table probed when a load or store site's inline N-way
     * cache has gone megamorphic. Allocated at VM init, zero-initialized (empty).
     * See MalPropertyStubEntry / mal_stub_hash in vm_ops.h.
     */
    struct MalPropertyStubEntry *property_stub;

    /**
     * Shared inherited-property stub rows. Unlike the shape-only own-property
     * table, every full cache row is registered against its exact prototype
     * chain and is invalidated eagerly on mutation.
     */
    struct MalInlineCache *inherited_property_stub;

    /**
     * Static names that no property on a builtin prototype chain answers, by the
     * prototype where the chain starts. A row holds while the watched-objects epoch
     * it records is current, since every change to a watched prototype advances it. One
     * about a chain through Function.prototype, which isn't watched, goes when that changes.
     */
    struct MalBuiltinMissingRow *builtin_missing_rows;

    /** Process launch context available to host module installers. */
    MalHostLaunchContext launch;

    /** Shared final shape for CreateIterResultObject's `{ value, done }` layout. */
    struct MalShape *iterator_result_shape;
    /** Shared final shape for a Web Streams ReadableStreamReadResult, `{ done, value }`. */
    struct MalShape *read_result_shape;
    struct MalShape *arguments_shapes[2];

    /** Shared `{ proxy, revoke }` layout of Proxy.revocable results. */
    struct MalShape *proxy_revocable_result_shape;

    /** Shared `{ read, written }` layout of Uint8Array setFromBase64/setFromHex results. */
    struct MalShape *uint8_set_from_result_shape;

    /** Shared final layouts of FromPropertyDescriptor's data and accessor descriptors. */
    struct MalShape *data_descriptor_shape;
    struct MalShape *accessor_descriptor_shape;

    /** Canonical RegExp instance layout: the sole shaped `lastIndex` property. */
    struct MalShape *regexp_instance_shape;

    /** Shared final named-property layouts for RegExp match/indices arrays. */
    struct MalShape *regexp_result_shape;
    struct MalShape *regexp_result_indices_shape;
    struct MalShape *regexp_indices_shape;

    /** Non-owning normalized object-spread plans keyed by immutable shapes. */
    MalShapeCopyCacheEntry shape_copy_cache[MAL_SHAPE_COPY_CACHE_CAPACITY];

    /** Shared EventEmitter plus `{ encrypted, readable, writable }` socket layout. */
    MalShapeAppendPlan node_http_socket_append_plan;

    /** Canonical node:http IncomingMessage layout before/after dispatch fields. */
    MalShapeAppendPlan node_http_incoming_message_source_append_plan;
    MalShapeAppendPlan node_http_incoming_message_dispatch_append_plan;
    MalShapeAppendPlan node_http_incoming_message_constructed_dispatch_append_plan;

    /** Prototype shapes guarding direct construction of canonical HTTP streams. */
    struct MalShape *node_http_object_prototype_shape;
    struct MalShape *node_http_event_emitter_prototype_shape;
    struct MalShape *node_http_stream_prototype_shape;
    struct MalShape *node_http_readable_prototype_shape;
    struct MalShape *node_http_incoming_message_prototype_shape;
    struct MalShape *node_http_server_response_prototype_shape;
    usize node_http_object_prototype_properties;
    usize node_http_event_emitter_prototype_properties;
    usize node_http_stream_prototype_properties;
    usize node_http_readable_prototype_properties;
    usize node_http_incoming_message_prototype_properties;
    usize node_http_server_response_prototype_properties;

    /** Canonical node:http ServerResponse parent/constructor/dispatch layouts. */
    MalShapeAppendPlan node_http_server_response_constructor_append_plan;
    MalShapeAppendPlan node_http_server_response_dispatch_append_plan;
    MalShapeAppendPlan node_http_server_response_constructed_dispatch_append_plan;

    struct MalShape *node_path_parse_shape;
    struct MalShape *node_url_instance_shape;
    /** fs.Stats' own number fields and hidden type tag, in definition order. */
    struct MalShape *node_fs_stats_shape;

    /** StringDecoder `{ encoding, pending }` state and branded decoder layouts. */
    struct MalShape *node_string_decoder_state_shape;
    struct MalShape *node_string_decoder_shape;

    /** Canonical null-prototype `{ changes, lastInsertRowid }` result layout. */
    struct MalShape *node_sqlite_run_result_shape;

    /** C library binding state, owned by runtime/mal_ffi.c; null until first used. */
    struct MalFfiState *ffi;
    void (*ffi_callbacks_shutdown)(MalVm *vm);
    /** Library callbacks that entered this VM; bindings compare it around a C call. */
    u64 ffi_reentries;

    /** Innermost generated-code proof for a native builtin's script callback. */
    MalExactScriptCall *exact_script_call;

    MalHeap heap;
    /** Per-isolate collector cycle, worklists, remembered set, and statistics. */
    MalGcState *gc;
    /** Isolate-wide private symbol backing captured Error stacks. Rooted even
     * before any Error exists or a realm retains it. */
    MalValue error_stack_marker;
    MalValue error_callsite_marker;
    /** Blob URL registrations span the realms of this isolate until revoked. */
    MalValue blob_url_store;
    /** Set when the Fetch surface can produce FormData objects in this isolate. */
    byte *(*form_data_serialize)(MalVm *vm, MalValue value, usize *length, char *content_type);
    /** Set by node:perf_hooks, so a native fetch records resource timing only when it can be observed. */
    void (*mark_resource_timing)(MalVm *vm, MalValue url, const struct MalResourceTiming *timing);
    /** Installed by the optional URL surface for spread over its intrinsic iterators. */
    bool (*url_search_params_copy)(MalVm *vm, MalUrlSearchParamsObject *params,
        MalValue method, MalArrayObject *fresh);
    MalValue node_http_headers_marker;
    MalValue node_net_timeout_marker;
#if MAL_REALMS
    /** Current-realm globals; aliases current_realm->globals and is not owned here. */
    MalValue *globals;
    /**
     * Intrinsics of the current realm. Aliases current_realm->intrinsics (which
     * lives inline in the realm), so `vm->intrinsics[slot]` reads/writes the
     * active realm's table unchanged. Not owned here.
     */
    MalValue *intrinsics;
    // The realm created at init, before intrinsic initialization; owns the
    // initial globals and intrinsics. Held so teardown and default-realm logic
    // can find it directly.
    MalRealm *initial_realm;
    // The realm the globals and intrinsics pointers currently alias.
    MalRealm *current_realm;
    // Head of the singly linked list of all realms, for GC root scanning and
    // teardown (see mal_realm_new / mal_realm_free_all).
    MalRealm *realms;
#else
    MalValue *globals;
    MalValue intrinsics[MAL_INTRINSIC_COUNT];
#endif
    /** Preallocated, permanently rooted exception used when allocation cannot continue. */
    MalValue allocation_error;

    /**
     * Current immutable AsyncLocalStorage binding chain. It belongs to the
     * executing fiber and is captured by async resources at creation time. It is
     * null until the program binds a store, and capture sites record nothing for a
     * null context, so programs without AsyncLocalStorage skip that bookkeeping.
     */
    struct MalAsyncContext *async_context;
    /** Whether node:v8 requested explicit GC exposure for future VM contexts. */
    bool node_v8_expose_gc;
    /** Enabled JS callbacks and the Promise observation owed through the next checkpoint. */
    u8 async_hook_flags;

    MalJobQueue microtasks;
    MalJobQueue next_ticks;
    /** Reclaimable isolate-owned blocks backing pending, queued, active, and free jobs. */
    struct MalJobBlock *job_blocks;
    struct MalJobBlock *job_active_block;
    /** Every other block with a free slot, so allocation never walks full blocks. */
    struct MalJobBlock *job_spare_blocks;
    /** Completely idle blocks retained for reuse; bounded by the microtask layer. */
    u32 job_idle_block_count;

    /**
     * The job currently being run by the microtask drain, unlinked from the queue
     * but still holding live MalValues (its handler, argument, and capabilities)
     * that the handler may settle after a collection. Traced as a root so those
     * values survive a GC triggered while the handler runs. Null when idle.
     */
    struct MalJob *active_job;

    /**
     * Byte-bounded, untraced size-class pools of cleared suspendable-frame value
     * buffers and their retained-byte totals. Classes are indexed directly; the
     * final class is the largest capacity permitted by the per-buffer policy.
     */
    struct MalCoroutineBuffer *coroutine_buffer_pools[MAL_COROUTINE_POOL_CLASS_COUNT];
    usize coroutine_buffer_pool_class_bytes[MAL_COROUTINE_POOL_CLASS_COUNT];
    usize coroutine_buffer_pool_bytes;
    u32 coroutine_buffer_pool_count;

    /** Completed hidden activations, rooted with no remaining user-value edges. */
    struct MalAsyncFunctionState *async_function_state_pool[MAL_ASYNC_FUNCTION_STATE_POOL_LIMIT];
    u32 async_function_state_pool_count;

    /** Cleared async-generator request nodes retained for reuse. */
    struct MalAsyncGeneratorRequest *async_generator_request_pool;
    u32 async_generator_request_pool_count;
    /** Cleared FinalizationRegistry registration cells retained for reuse. */
    struct MalFinRegCell *finalization_registry_cell_pool;
    u32 finalization_registry_cell_pool_count;

    /**
     * [[KeptObjects]]: WeakRef targets observed (constructed or deref'd) since the
     * last microtask checkpoint, held strongly so a target cannot be reclaimed
     * partway through a synchronous turn (deref must stay stable within a job).
     * Traced as a root; emptied at each checkpoint (ClearKeptObjects).
     */
    MalValue *kept_objects;
    i32 kept_count;
    i32 kept_capacity;

    /** MalEnginePolicy bits adopted from the startup image. */
    u32 engine_policy;

    MalRejectionQueue unhandled_rejections;
    MalRejectionQueue late_handled_rejections;
    u32 next_rejection_id;
    bool (*notify_rejection)(MalVm *vm, MalValue promise, bool handled);
    bool (*handle_uncaught)(MalVm *vm, MalValue error, bool from_rejection);
    MalValue (*rejection_error)(MalVm *vm, MalValue reason);

    /**
     * The result promise of an async program entry (a top-level-await module),
     * recorded at its ASYNC_START since it has no caller register. After the
     * microtask drain, a rejected entry promise means the module failed to
     * evaluate, which the entry turns into a non-zero exit. Undefined otherwise.
     */
    MalValue entry_async_promise;
    i32 worker_module_function;
#if MAL_REALMS
    /* The URL of a worker whose entry is a file on the disk instead of a function. */
    const char *worker_module_url;
#endif
    // Child isolates forward uncaught failures to their parent, so an unhandled rejection
    // is fatal there regardless of host personality.
    bool errors_forwarded;
    // The parent takes an unhandled rejection's reason itself, not Node's error for it.
    bool rejection_reasons_forwarded;
    // The pending throw was printed or is left for the parent, so the event loop only stops.
    bool uncaught_reported;

    MalSymbolRegistry symbol_registry;
    // Shapes and caches borrow these canonical pointers for the VM lifetime.
    MalAtomStore atoms;
    MalNativeSourceCache native_source_cache;

    /**
     * Direct pointers for measured request-hot atom names. The atom table owns
     * and roots the strings; this array only removes repeated content probes.
     */
    MalString *hot_intrinsic_keys[MAL_HOT_KEY_COUNT];

    /**
     * The heap's shared shape of a fresh script closure (own `length`, then `name`).
     * Its keys are this VM's hot atoms and its base is the heap root, neither of
     * which changes, so closure creation needs no per-call validation.
     */
    MalShape *closure_metadata_shape;

    /**
     * Direct-mapped by the address of the caller's name, which is nearly always a
     * literal. Entries are still content-validated because a reused buffer can
     * hold another name; the atom table owns the strings.
     */
    MalAsciiAtomCacheEntry ascii_atom_cache[MAL_ASCII_ATOM_CACHE_CAPACITY];

    /** Shape positions of static names, filled by mal_object_get_own_static. */
    MalStaticSlotCacheEntry static_slot_cache[MAL_STATIC_SLOT_CACHE_CAPACITY];

    /** Compiled programs of literal-like RegExp sources, owned by builtin_regexp.c. */
    struct MalRegExpTemplates *regexp_templates;
    /**
     * RegExp.prototype's match, matchAll, replace, search, and split methods by the
     * prototype they were read from; trusted only while watched methods are intact.
     */
    struct {
        const struct MalObject *prototype;
        MalValue method;
    } regexp_protocol_methods[5];
    /** Inline caches for mal_vm_get_static, keyed by literal address. */
    struct MalStaticLoadSites *static_load_sites;
    /** node:stream's per-shape field layouts and method load sites, owned by node_stream.c. */
    struct MalNodeStreamCaches *node_stream_caches;
    /** The native `emit` load sites, owned by node_events.c. */
    struct MalNodeEmitLoads *node_emit_loads;
    /** JSON.parse's keys by source bytes and last record shape, owned by builtin_json.c. */
    struct MalJsonKeyCache *json_key_cache;
    /** JSON.stringify's escaped-key plans by shape, owned by builtin_json.c. */
    struct MalJsonPlanCache *json_plan_cache;

    /**
     * Data properties that iteration protocols inherit through watched built-in
     * prototypes, keyed by the receiver's prototype. Entries are consulted only
     * while the iterator-lookups protector holds; the prototype keeps each value
     * reachable.
     */
    MalWatchedLookupEntry watched_lookup_cache[MAL_WATCHED_LOOKUP_CACHE_CAPACITY];
    void *iterator_symbol_entry_hint;
    /**
     * Object.prototype.toString results by the first watched prototype on a receiver's
     * chain, consulted only while watched methods are intact. Results are atoms, so
     * the atom store keeps them alive.
     */
    MalToStringTagEntry to_string_tag_cache[MAL_TO_STRING_TAG_CACHE_CAPACITY];
    // Each rooted intrinsic keeps its cached prototype alive while the protector holds.
    MalBuiltinInstancePrototype builtin_instance_prototypes[64];

    /**
     * Lazily interned Latin-1 one-code-unit strings. The atom table owns and roots
     * each populated entry; direct indexing removes allocation and content probes
     * from character extraction, iteration, RegExp, and string-spread paths.
     */
    MalString *code_unit_strings[256];
    MalString *wide_code_unit_strings[MAL_WIDE_CODE_UNIT_CACHE_CAPACITY];
    /** Root-locale case conversions of atoms, as atoms; see mal_builtin_string_case_known. */
    struct {
        MalString *input;
        MalString *result;
        bool upper;
    } string_case_cache[128];

    /** Fixed-capacity argument staging keeps every borrowed vector stable across reentry. */
    MalValue *value_stack;
    i32 value_stack_size;
    i32 value_stack_capacity;

    /** Active nested Proxy meta-object dispatches; bounds recursive Proxy chains. */
    i32 proxy_dispatch_depth;

    /**
     * Count of active *un-rooted* native builtin invocations on the C stack. A
     * builtin holds MalValue scratch in C locals the root scan cannot enumerate, so
     * the collector must not run while any are active — the safepoint poll is gated
     * on this being zero. A builtin that has rooted all such scratch lifts its own
     * contribution for the rooted region via mal_gc_native_rooted_begin/end, so the
     * collector can run inside it (preventing unbounded heap growth in long callback
     * loops). Compiled-backend frames are NOT counted here: each publishes a
     * MalRootFrame, so the collector can scan their registers and run inside them.
     */
    i32 gc_native_frames;

    /**
     * Captured stack traces, indexed by recyclable id. The private property on
     * the owning object releases its slot when that object is finalized; the
     * parallel free-list preserves stable ids for live captures.
     */
    MalStackTrace **captured_traces;
    i32 *captured_trace_free_next;
    i32 captured_trace_count;
    i32 captured_trace_capacity;
    i32 captured_trace_free_head;
    i32 captured_trace_live_count;

    /**
     * CommonJS module registry, sized to program->cjs_module_count (null when
     * the program has none). Each slot caches a module's `module` object after
     * (and during) its first require, so require() returns `module.exports` live.
     */
    MalCjsModuleSlot *cjs_registry;

    /**
     * Fibers. This MalVm is the *isolate*: it owns the
     * heap + globals, and one or more fibers execute on it (one at a time on this
     * thread). `current_fiber` is the running one — its per-execution slice
     * (value stack, frames, completion, GC root chains, stack limit) is live in
     * the fields above and is swapped out to the fiber on a context switch.
     * `fibers_head` links every live fiber so the collector can enumerate the
     * suspended ones' saved roots. Both null until mal_fiber_init_main runs.
     */
    struct MalFiber *current_fiber;
    struct MalFiber *fibers_head;

    /**
     * Opaque host context (the "host" layer: reactor, timers, later threads/clock),
     * attached by mal_host_attach. The engine never dereferences it — host-layer
     * code casts it back via mal_host(vm). Null for an engine-only embedding (e.g.
     * the bare test262 runner). See host.h.
     */
    void *host;
    // The richest one installed so far.
    MalHostPersonality host_personality;
    // The program runs as a Node program, known before its personality installs.
    bool host_node;
    // MalWebGroup bits whose globals this isolate defined (web_surface.c).
    u16 web_groups_published;
    /* Node's console formatting, registered by the runtime personality (see builtin_console.h). */
    const struct MalConsoleNodeHooks *console_node_hooks;

    // Reuse prepared exports for the lifetime of this isolate.
    MalPreparedValue *prepared_values;

    /** Runtime modules reached by this isolate register their teardown here. */
    MalRuntimeCleanup *runtime_cleanups;
    usize runtime_cleanup_count;
    usize runtime_cleanup_capacity;

    /**
     * Lazily allocated strong roots for repeated 2-4-unit concatenations. Keep
     * this tail-only so enabling the optimization does not perturb offsets of
     * the VM's established hot fields.
     */
    MalTinyStringCache *tiny_string_cache;

    /** Lazily allocated canonical decimal strings for int32 values 0..1023. */
    struct MalString **small_uint_string_cache;
    /** One past the largest populated uint slot; bounds every GC root scan. */
    u16 small_uint_string_cache_scan_limit;

    /** Lazily allocated immutable BigInt cells for values -128 through 255. */
    struct MalBigInt **small_bigint_cache;

    /** C-stack-linked receivers currently being joined, used to terminate array cycles. */
    struct MalArrayJoinFrame *array_join_frames;

    /** Tail-only semantic versions: do not perturb established hot VM offsets. */
    MalSemanticEpochs semantic_epochs;
    /** Rows of the pack about the constructors of the program. */
    u64 constructions[MAL_CONSTRUCTION_ROWS][MAL_CONSTRUCTION_ROW_WORDS];
    /**
     * Recent non-atom property queries. The heap epoch guards weak string identities. Compiled
     * code finds the atom of a name that the program just made here as well.
     */
    struct {
        const struct MalString *string;
        struct MalString *atom;
        u32 heap_epoch;
        u32 atom_count;
    } key_atom_cache[MAL_KEY_ATOM_ROWS];
    /**
     * Atoms of recent names of up to 16 Latin-1 units by their text, for code that makes the
     * same names again, such as `"$" + event`. `first` and `last` are the eight units at each
     * end, or all of a shorter name and nothing. Atoms live as long as the VM.
     */
    struct MalNameAtom {
        u64 first;
        u64 last;
        u64 length;
        struct MalString *atom;
    } name_atoms[MAL_NAME_ATOM_ROWS];
    /**
     * Shapes reached by installing a run of private elements, keyed by the source
     * shape and first name. Shapes are immortal and their transitions immutable, so
     * an entry whose tail names match stays exact.
     */
    struct {
        const struct MalShape *source;
        struct MalShape *final;
    } private_append_cache[128];
#if !MAL_REALMS
    MalClosureMetadataPool closure_metadata;
#endif
    /** Node Fetch bodies use the realm's selected byte conversion. */
    MalValue (*node_body_chunk_converter)(MalVm *vm, MalValue chunk, MalValue encoding);
    int (*iterator_helper_step)(
        MalVm *vm, const struct MalIteratorRecord *record, MalValue *value, bool *done, bool skip);
    u64 async_next_id;
    MalAsyncExecution async_execution;
    MalValue async_resource_key;
    MalValue event_resist_stop_key;
    void (*async_hook_emit)(MalVm *, MalAsyncHookEvent, MalValue *, i32);
    // The outermost async body running after a suspension, which its driver keeps alive.
    MalHeapHeader *resumed_async;

    /**
     * The image this VM started from, which every isolate of the program shares. A VM adds
     * functions to its own copy, `runtime_image`, so another one can't start from that.
     */
    const MalRuntimeImage *program_image;

    /** Resolves source-built modules linked into the active image. */
    MalValue (*linked_source_builtin)(struct MalVm *vm, MalString *name);

    MalDynamicCode **dynamic_functions;
    i32 dynamic_function_count;
    i32 dynamic_function_capacity;
    u64 dynamic_script_count;
#if MAL_REALMS
    const struct MalRuntimeSourceHooks *runtime_source;
    MalRealm *runtime_compiler_realm;
    /* Plans the runtime compiler keeps for reuse in this isolate. */
    struct MalRuntimePlanCache *runtime_plan_cache;
    /* What loads modules from the disk, or null in a program that holds all of its own. */
    const struct MalModuleLoader *module_loader;
    /* The loader's values, a dense array by MalModuleLoaderSlot; a root. */
    MalValue module_loader_state;
#endif

    /** The keys of `for..in` over objects whose prototypes add some; see MalForInList. */
    struct MalForInList *for_in_lists;
    MalPrivateNames private_names;
    /** Doesn't return: a program that checks its own link stops where it uses what that left out. */
    void (*stop_at_left_out)(MalVm *vm, const char *name);
    /** Set by node:crypto: a key's bytes, which its properties leave out, for deep equality. */
    bool (*crypto_key_material)(MalValue value, const byte **data, usize *length);
    /** By the index of the function, modulo their number. */
    MalConstructRoom construct_rooms[MAL_CONSTRUCT_ROOMS];
    /** Highest known address of the OS thread stack, where its root scan ends. */
    uptr native_stack_top;
#if MAL_NATIVE_FRAME_WALK
    /** Set by the pack: null for an address outside its linked code. The next call may reuse the result. */
    const MalNativeReturn *(*native_return)(MalVm *vm, uptr address);
    bool native_boundary_polls;
#endif
    /**
     * A prototype and all of its own prototypes, each at the number of prototypes that it has
     * itself. So one load tells whether another object is among them.
     */
    MalObject *ancestors[MAL_ANCESTRY_ROWS + 1][MAL_ANCESTRY_DEPTH];
    /** Offsets of the time zone, which a process never changes; see `date_zone_span`. */
    MalZoneSpan zone_spans[MAL_ZONE_SPANS];
    /** The day that a Date was last asked for a field of; see `date_get_day_field`. */
    struct {
        u32 day;
        i32 fields[4];
    } recent_day;
    /**
     * The prototype of the class that was last seen to leave iteration to Map or Set. Any change
     * to a prototype advances the first epoch, and an address is free again after the second.
     */
    struct {
        const MalObject *prototype;
        const MalObject *intrinsic;
        u64 chain_epoch;
        u32 heap_epoch;
    } iterated_class;
#if MAL_NATIVE_FRAME_WALK
    MalNativeTextRange (*native_stack_text)(void);
#endif
    /** The shape of what `Proxy.revocable` returns as `revoke`, once there was one. */
    struct MalShape *proxy_revoke_shape;
    struct {
        struct MalShape *message;
        struct MalShape *stack;
        struct MalShape *stack_message;
        const struct MalShape *limit;
        u8 limit_slot;
        bool locked_limit;
    } error_shapes;
    /** RegExp.prototype's `exec` and `test` as last called; compared while watched methods are intact. */
    MalValue regexp_exec_method;
    MalValue regexp_test_method;
    /** The shapes of what tells about a segment of text, without and with `isWordLike`. */
    struct MalShape *segment_data_shapes[2];
    MalValue node_cwd;
    u64 node_cwd_epoch;
} MalVm;

static inline bool mal_vm_is_dynamic_function(i32 index) {
    return index >= MAL_DYNAMIC_FUNCTION_BASE;
}

static inline MalDynamicCode *mal_vm_dynamic_code(const MalVm *vm, i32 index) {
    u32 slot = (u32) index - MAL_DYNAMIC_FUNCTION_BASE;
    return slot < (u32) vm->dynamic_function_count ? vm->dynamic_functions[slot] : nullptr;
}

static inline const MalFunction *mal_vm_function(const MalVm *vm, i32 index) {
    if (__builtin_expect(mal_vm_is_dynamic_function(index), 0)) {
        const MalDynamicCode *code = mal_vm_dynamic_code(vm, index);
        return &code->image.functions[index - code->first];
    }
    return &vm->runtime_image->functions[index];
}

static inline const MalRuntimeImage *mal_vm_function_image(const MalVm *vm, i32 index) {
    if (__builtin_expect(mal_vm_is_dynamic_function(index), 0))
        return &mal_vm_dynamic_code(vm, index)->image;
    return vm->runtime_image;
}

/**
 * Whether a position was copied into the code of another function of the image. Functions
 * compiled at run time are numbered across images, which only binding their code does.
 */
static inline bool mal_vm_position_inlined(const MalRuntimeImage *image, const MalSourcePos *position) {
    return position->inlined_function_index >= 0 &&
        (mal_vm_is_dynamic_function(position->inlined_function_index) ||
            position->inlined_function_index < image->function_count);
}

static inline MalString *mal_vm_dynamic_function_name(const MalVm *vm, i32 index) {
    const MalDynamicCode *code = mal_vm_dynamic_code(vm, index);
    return mal_value_to_string(code->metadata[index - code->first].values[MAL_FUNCTION_NAME_SLOT]);
}

bool mal_vm_publish_dynamic_code(MalVm *vm, MalDynamicCode *code);
void mal_vm_reclaim_dynamic_code(MalVm *vm, MalDynamicCode *code);

static inline MalString *mal_vm_cached_code_unit(MalVm *vm, c16 unit) {
    if (unit <= UINT8_MAX) return vm->code_unit_strings[unit];
    MalString *cached = vm->wide_code_unit_strings[unit & (MAL_WIDE_CODE_UNIT_CACHE_CAPACITY - 1)];
    return cached != nullptr && mal_string_flat_code_unit_at(cached, 0) == unit ? cached : nullptr;
}

/** Up to eight units in one word, which differs for every two texts of the same length. */
static inline u64 mal_tiny_string_pack(const u8 *units, usize length) {
    if (length >= sizeof(u32)) {
        u32 first, last;
        memcpy(&first, units, sizeof(first));
        memcpy(&last, units + length - sizeof(last), sizeof(last));
        return (u64) first | (u64) last << 32;
    }
    if (length >= sizeof(u16)) {
        u16 first, last;
        memcpy(&first, units, sizeof(first));
        memcpy(&last, units + length - sizeof(last), sizeof(last));
        return (u64) first | (u64) last << 16;
    }
    return length == 0 ? 0 : units[0];
}

static inline usize mal_tiny_string_index(u64 packed, usize length) {
    return (usize) ((packed + length) * UINT64_C(0x9e3779b97f4a7c15) >> (64 - MAL_TINY_STRING_CACHE_BITS));
}

/** The cached string of up to eight Latin-1 units, or null. */
static inline MalString *mal_vm_cached_tiny_string(MalVm *vm, const u8 *units, usize length) {
    const MalTinyStringCache *cache = vm->tiny_string_cache;
    if (cache == nullptr) return nullptr;
    u64 packed = mal_tiny_string_pack(units, length);
    usize index = mal_tiny_string_index(packed, length);
    return cache->units[index] == packed && cache->sizes[index] == length + 1
        ? cache->strings[index] : nullptr;
}

static inline __attribute__((always_inline)) bool mal_vm_gc_poll_requested(const MalVm *vm) {
    return mal_gc_poll_requested_in(vm->isolate);
}

static inline MalString *mal_vm_string_constant(MalVm *vm, i32 index) {
    MalString *cell = &vm->string_constant_cells[index];
    if (cell->header.storage != MAL_HEAP_STORAGE_IMMORTAL) {
        const MalString *image_name = mal_image_string_constant(vm->program_image, index, cell);
        if (image_name != cell) *cell = *image_name;
    }
    return cell;
}

/**
 * The first entry of the static slot cache set for `name` in `shape`. Both addresses
 * come from the process layout, so which reads share a set differs between builds
 * and platforms; the second way keeps one such pair from evicting each other.
 */
static inline MalStaticSlotCacheEntry *mal_static_slot_cache_set(
    MalVm *vm, const MalShape *shape, const byte *name
) {
    u32 index = (u32) ((((uptr) name ^ ((uptr) shape >> 4)) * 0x9E3779B97F4A7C15ull) >> 32) &
        (MAL_STATIC_SLOT_CACHE_CAPACITY - MAL_STATIC_SLOT_CACHE_WAYS);
    return &vm->static_slot_cache[index];
}

/**
 * mal_object_get_own for a string literal `name`, which the runtime keeps reading
 * from objects of a few recurring shapes. Like mal_intrinsic_static_string_key, it
 * identifies the name by its address. Native glue reads such fields many times per
 * call, so a cached shape position resolves without a call.
 */
static inline MalPropertyLookup mal_object_get_own_static(
    MalVm *vm, const MalObject *object, const byte *name
) {
    const MalShape *shape = mal_object_shape(object);
    const MalStaticSlotCacheEntry *set = mal_static_slot_cache_set(vm, shape, name);
    for (u32 way = 0; way < MAL_STATIC_SLOT_CACHE_WAYS; way++) {
        const MalStaticSlotCacheEntry *entry = &set[way];
        if (entry->name == name && entry->shape == shape && entry->index >= 0) {
            const MalShapeProp *prop = &shape->props[entry->index];
            return (MalPropertyLookup) {
                .present = true,
                .entry = nullptr,
                .desc = mal_object_shaped_descriptor(object, prop),
            };
        }
    }
    return mal_object_get_own_static_resolve(vm, object, name);
}

/** Every engine heap is the unique inline heap of one MalVm. */
static inline MalVm *mal_vm_from_heap(MalHeap *heap) {
    return (MalVm *) ((byte *) heap - offsetof(MalVm, heap));
}

/**
 * The result of a [[Construct]] call into compiled code: a non-object completion
 * becomes `this` (OrdinaryCallEvaluateBody). Compiled entries return their completion
 * unchanged even when constructing, so each construct caller applies the rule after
 * the call; ordinary calls then pay nothing for it at every return. A derived
 * constructor's completion reaches this already checked to be an object.
 */
static inline MalValue mal_vm_compiled_construct_result(MalValue value, MalValue this_value) {
    return mal_value_is_object(value) ? value : this_value;
}

/**
 * Checks a derived constructor's completion from compiled code: the object it
 * returned, else its `this` binding, which stays empty without super(). [[Construct]]
 * checks it after restoring the caller's context, so the caller's realm must be
 * current: the errors are that realm's. Returns false after throwing.
 */
static inline bool mal_vm_check_derived_construct_result(MalVm *vm, MalValue value) {
    if (mal_value_is_object(value)) return true;
    if (mal_value_is_empty(value))
        mal_vm_throw_error(vm, MAL_INTRINSIC_REFERENCE_ERROR_PROTOTYPE,
            "Must call super constructor in derived class before accessing 'this' or returning from derived constructor");
    else
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Derived constructors may only return object or undefined");
    return false;
}

#if MAL_REALMS
/**
 * Enter `target` realm if it is not already current. The predicted same-realm
 * comparison makes an in-realm call (the overwhelming common case) a single branch
 * with no switch; the actual switch runs only at a genuine realm boundary. `nullptr`
 * is treated as "no change" so a stamp that was never assigned cannot null out the
 * active realm. This is the one lever call/construct seams pull to cross into (and
 * back out of) a callee's realm.
 */
static inline void mal_vm_realm_switch_to(MalVm *vm, MalRealm *target) {
    if (target != nullptr && target != vm->current_realm) {
        mal_realm_switch(vm, target);
    }
}

/**
 * The realm to enter for a resolved (post-bound) callee — its stamped owning realm.
 * Only plain script and native function objects carry one; a value that reaches a
 * call seam without resolving to one of those (a proxy forwarded here, say) stays in
 * the caller's realm until its own target/trap runs, so this returns the current
 * realm for it. Deliberately NOT GetFunctionRealm: no bound/proxy unwrapping (bound
 * targets are already resolved before this is consulted) and no exotic fallback.
 */
MalRealm *mal_vm_callee_realm(MalVm *vm, MalValue callee);
bool mal_vm_owns_realm(const MalVm *vm, const MalRealm *realm);


/**
 * GetFunctionRealm (ECMA-262 10.2.2): resolve a callable's owning realm through
 * any interleaved bound-function and Proxy wrappers. A revoked Proxy fails with
 * a pending TypeError created in the current realm. Values without a stamped
 * function realm fall back to the current realm.
 */
bool mal_vm_get_function_realm(MalVm *vm, MalValue callable, MalRealm **realm_out);
#endif

/**
 * GetPrototypeFromConstructor (ECMA-262 10.1.14): read constructor.prototype
 * through the normal MOP and return it when it is an object. Otherwise use the
 * named intrinsic from the constructor's realm. In a realms-disabled build the
 * fallback remains the current VM intrinsic, preserving the former behavior.
 * The helper never switches the current realm.
 */
bool mal_vm_get_prototype_from_constructor(
    MalVm *vm,
    MalValue constructor,
    MalIntrinsic intrinsic_default_proto,
    MalObject **prototype_out
);

/**
 * The current value of a function's own data `prototype` when its shape is one the
 * heap's constructor prototype entries recorded. A miss leaves the lookup to
 * mal_vm_constructor_prototype_data or the full [[Get]].
 */
static inline __attribute__((always_inline)) bool mal_vm_try_constructor_prototype_shape(
    const MalVm *vm, const MalObject *constructor, MalValue *out
) {
    const MalHeap *heap = &vm->heap;
    const MalShape *shape = mal_object_shape(constructor);
    for (usize i = 0; i < countof(heap->constructor_prototype_shapes); i++) {
        if (heap->constructor_prototype_shapes[i].shape == shape) {
            *out = mal_object_field_load_shaped(
                constructor, heap->constructor_prototype_shapes[i].slot);
            return true;
        }
    }
    return false;
}

/**
 * OrdinaryGetOwnProperty(constructor, "prototype") of a script or native function
 * when it is a data property, recording where it lives for later reads. False
 * means the property is absent or an accessor and needs the full [[Get]], which
 * also creates a script function's lazy `prototype`. Never allocates or throws.
 */
bool mal_vm_constructor_prototype_data(MalVm *vm, const MalObject *constructor, MalValue *out);

/**
 * Whether `callable` lacks an own @@hasInstance, answering as
 * OrdinaryGetOwnProperty would. Never allocates or throws.
 */
bool mal_vm_lacks_own_has_instance_slow(MalVm *vm, const MalObject *callable);

static inline __attribute__((always_inline)) bool mal_vm_lacks_own_has_instance(
    MalVm *vm, const MalObject *callable
) {
    const MalTable *table = mal_object_overflow(callable);
    if (table == nullptr || !table->public_symbol_keys) return true;
    const MalHeap *heap = &vm->heap;
    for (usize i = 0; i < countof(heap->has_instance_free_tables); i++) {
        if (heap->has_instance_free_tables[i].table == table &&
            heap->has_instance_free_tables[i].entry_count == table->entry_count &&
            heap->has_instance_free_tables[i].handle_epoch == table->handle_epoch &&
            heap->has_instance_free_tables[i].heap_epoch == heap->epoch) {
            return true;
        }
    }
    return mal_vm_lacks_own_has_instance_slow(vm, callable);
}

/**
 * The value of `callable`'s own @@hasInstance when it is a data property, as
 * OrdinaryGetOwnProperty would answer, remembering its overflow row for later
 * reads. False means the property is absent or an accessor. Never allocates or
 * throws.
 */
bool mal_vm_own_has_instance_data(MalVm *vm, const MalObject *callable, MalValue *out);

/**
 * GetPrototypeFromConstructor's answer for a script function from the constructor
 * prototype entries, inline for construct sites. A non-object `prototype` takes the
 * full path, which falls back to the realm's intrinsic.
 */
static inline __attribute__((always_inline)) bool mal_vm_try_constructor_prototype_object(
    const MalVm *vm, MalValue constructor, MalObject **prototype_out
) {
    if (!mal_value_is_function_object(constructor)) return false;
    MalValue prototype;
    if (!mal_vm_try_constructor_prototype_shape(vm, mal_value_to_object(constructor), &prototype) ||
        !mal_value_is_object(prototype)) {
        return false;
    }
    *prototype_out = mal_value_to_object(prototype);
    return true;
}

/**
 * Lift this native builtin's GC suppression once it has made every MalValue it
 * holds live across an allocation reachable from a root (a MalRootSpan, the value
 * stack, or a live managed object). Between begin/end the collector may run — so a
 * long allocating callback loop (map/filter/reduce/...) can reclaim instead of
 * growing the heap without bound.
 *
 * Mechanism: gc_native_frames counts active *un-rooted* native frames; the
 * safepoint poll collects only when it is zero. A builtin is always entered
 * through a call seam that incremented the counter, so on entry it is >= 1.
 * `begin` removes this frame's contribution; if no other un-rooted native is
 * active the counter reaches zero and collection is enabled. If an outer un-rooted
 * native is still on the stack the counter stays >= 1 and collection remains
 * suppressed (that outer frame's scratch is not safe) — correct, just no relief in
 * that nested case. Must be balanced (route every exit, including throw, through
 * `end`); the worst case of an imbalance is extra suppression, never an unsafe
 * collection.
 */
static inline void mal_gc_native_rooted_begin(MalVm *vm) {
    vm->gc_native_frames--;
}

static inline void mal_gc_native_rooted_end(MalVm *vm) {
    vm->gc_native_frames++;
}

/**
 * Roots the receiver, new.target, callee, and argument buffer handed to a callee across a
 * GC-able call so a collection inside it cannot reclaim them. Two cases need this:
 *
 *  - native builtins: the receiver and new.target arrive as plain C locals (the
 *    caller keeps only the value-stack args live, not the receiver), and a bound
 *    call's args live in a malloc'd buffer off the value stack;
 *  - compiled constructors: the instance is freshly allocated *in the dispatcher*
 *    (mal_object_new) and exists only as `this_value` until the body stores it
 *    somewhere — no other root holds it, so a collection inside the body would
 *    sweep it. (Interpreted constructors are safe: the instance lives in the
 *    pushed frame's this_value, which the root scan covers.)
 *
 * Declare on the dispatcher's C stack so the span outlives the call; balance
 * begin/end across every exit.
 */
static inline void mal_gc_callee_roots_begin(
    MalVm *vm, MalCalleeRoots *roots, MalValue this_value, MalValue new_target,
    MalValue callee, const MalValue *args, i32 arg_count
) {
    assert(arg_count >= 0);
    MalIsolateLocals *isolate = vm->isolate;
    *roots = (MalCalleeRoots) {
        // The collector reads but never mutates the argument vector.
        .span = {.prev = isolate->root_span_head, .slots = (MalValue *) args, .count = ~arg_count},
        .receiver_slots = {this_value, new_target, callee},
    };
    isolate->root_span_head = &roots->span;
}

static inline void mal_gc_callee_roots_end(MalVm *vm, MalCalleeRoots *roots) {
    vm->isolate->root_span_head = roots->span.prev;
}

void mal_vm_throw_stack_overflow(MalVm *vm);

static inline uptr mal_vm_entry_stack_limit(const MalVm *vm) {
    return atomic_load_explicit(&vm->stack_poll_limits.entry, memory_order_relaxed);
}

/** Publish both poll limits for the running stack. */
void mal_vm_sync_entry_stack_limit(MalVm *vm);
/** Withdraw the VM's limits from poll requests before its memory goes away. */
void mal_vm_detach_entry_stack_limit(MalVm *vm);
/** An entry below its limit: false after an overflow or termination, else polls serviced. */
bool mal_vm_enter_compiled_limit(MalVm *vm);
/** The same service on the way out, where the stack is known to fit: false after a termination. */
bool mal_vm_leave_compiled_limit(MalVm *vm);
/** mal_vm_leave_compiled_limit with `result` rooted: undefined after a termination. */
MalValue mal_vm_leave_with_result(MalVm *vm, MalValue result);
/**
 * Compiled code doesn't test for an exception after it enters a function. Whatever it can enter
 * leaves with a pending one by this, which makes the activation with the frame record at
 * `frame` return to its caller's handler. It does nothing if that caller tests, as C does. Once
 * per activation: the handler can be where another call returns to.
 */
void mal_vm_return_to_handler(MalVm *vm, void *frame);

/** Returns `result` from a function that compiled code can enter. */
#define MAL_COMPILED_RETURN(vm, result) \
    do { \
        const MalValue mal_compiled_result = (result); \
        if (__builtin_expect((vm)->completion.kind == MAL_COMPLETION_THROW, 0)) \
            mal_vm_return_to_handler(vm, __builtin_frame_address(0)); \
        return mal_compiled_result; \
    } while (0)

/** The same for the call of another such function, which can take the place of this one. */
#if MAL_TAIL_RETURN_KEEPS_FRAME
#define MAL_COMPILED_TAIL_RETURN(vm, call) MAL_COMPILED_RETURN(vm, call)
#else
#define MAL_COMPILED_TAIL_RETURN(vm, call) MAL_TAIL_RETURN call
#endif

/** The service of mal_vm_poll_returned. */
MalValue mal_vm_poll_returned_slow(MalVm *vm, MalValue result);

/**
 * Polls once a call that C made has returned, and hands on its result. Compiled code
 * polls where it allocated after its own calls, but doesn't know what the runtime did after
 * a getter, a setter or a conversion that it called for an operation, so a deep recursion
 * through those would unwind without a poll.
 * May collect, as the call before it could, and may leave a termination pending.
 */
static inline __attribute__((always_inline)) MalValue mal_vm_poll_returned(
    MalVm *vm, MalValue result
) {
    return __builtin_expect(mal_vm_entry_stack_limit(vm) == UINTPTR_MAX, 0)
        ? mal_vm_poll_returned_slow(vm, result) : result;
}
#if UINTPTR_MAX != UINT64_MAX || (!defined(__aarch64__) && !defined(__x86_64__))
uptr mal_vm_native_stack_address(void);
#else
static inline uptr mal_vm_native_stack_address(void) {
    uptr address;
    // A frame pointer can sit above a large caller's locals; the guard needs its SP.
#if defined(__aarch64__)
    __asm__ volatile("mov %0, sp" : "=r" (address) : : "memory");
#else
    __asm__ volatile("mov %%rsp, %0" : "=r" (address) : : "memory");
#endif
    return address;
}
#endif

/** Copies the innermost visible compiled frame on the running stack, or returns false without one. */
bool mal_vm_innermost_compiled_frame(MalVm *vm, MalNativeFrame *out);
/** The innermost visible compiled JavaScript function on the running stack, or -1. */
i32 mal_vm_innermost_compiled_function(MalVm *vm);
/** The innermost JavaScript function on the running stack, or -1. */
i32 mal_vm_innermost_function(MalVm *vm);

/** Source position id of entry `entry` in a function's position table, or -1 outside it. */
static inline i32 mal_function_position_entry_id(const MalFunction *function, i32 entry) {
    if (entry < 0) return -1;
    i32 count = function->position_count;
    if (count < 0) {
        if (entry >= -count) return -1;
        u16 id = function->native_positions[entry];
        return id == UINT16_MAX ? -1 : (i32) id;
    }
    if (entry >= count) return -1;
    return function->consecutive_positions ? function->first_position + entry : -1;
}

static inline i32 mal_vm_native_frame_pos_id(const MalVm *vm, const MalNativeFrame *frame) {
    return mal_function_position_entry_id(
        mal_vm_function(vm, frame->code_index), frame->position_entry - 1);
}

// A numeric leaf cannot throw, call or poll, so only the sampling profiler sees its frame.
static inline bool mal_vm_leaf_unobserved(const MalVm *vm) {
    (void) vm;
    return !MAL_PROFILE;
}
/**
 * The caller may have already used the stack margin. Below the limit,
 * the full entry reports the overflow.
 */
static inline bool mal_vm_leaf_stack_available(const MalVm *vm) {
    const uptr stack_limit = vm->stack_limit;
    return stack_limit == 0 || mal_vm_native_stack_address() >= stack_limit;
}


/**
 * Capture the active JavaScript call chain from innermost to outermost, followed
 * by suspended async callers. Like V8 under Error.stackTraceLimit, it omits the
 * logical frames up to and including
 * the innermost one of function `skip_until` (none when negative) and shows
 * at most `frame_limit` logical frames after them. The walk can retain physical
 * frames whose inline expansion will reach the limit during formatting.
 * The caller owns the trace unless the VM stores it on an Error.
 */
MalStackTrace *mal_vm_capture_stack(MalVm *vm, i32 frame_limit, i32 skip_until);

/** A capture that can delay decoding linked return addresses until the Error is read. */
MalStackTrace *mal_vm_capture_error_stack(MalVm *vm, i32 frame_limit, i32 skip_until);

/** Capture only the active JavaScript call chain. The caller owns the trace. */
MalStackTrace *mal_vm_capture_current_stack(MalVm *vm, i32 frame_limit);

/** Free a captured trace and its async-parent chain. */
void mal_vm_free_stack_trace(MalStackTrace *trace);

/**
 * Store a captured trace in the VM's table and return its id (for stashing on an
 * Error). The VM owns it thereafter.
 */
i32 mal_vm_store_stack_trace(MalVm *vm, MalStackTrace *trace);

/** Look up a stored trace by id, or nullptr if out of range. */
MalStackTrace *mal_vm_stored_stack_trace(MalVm *vm, i32 id);

/** Release a stored trace id when its private-property owner dies or replaces it. */
void mal_vm_release_stack_trace(MalVm *vm, i32 id);

const char *mal_vm_stack_filename(const MalRuntimeImage *image, i32 file);
const char *mal_vm_stack_initializer_name(MalStackInitializer initializer);
bool mal_vm_stack_frame_visible(const MalRuntimeImage *image, const MalFunction *function, bool have_pos);

/**
 * Format a captured trace as the lines following an Error header — each frame as
 * "\n    at <name> (<file>:<line>:<column>)" (column 1-based), including any
 * async-parent frames. Returns a heap MalString the caller concatenates after
 * the "Name: message" header.
 */
MalString *mal_vm_format_stack_frames(MalVm *vm, const MalStackTrace *trace);

typedef struct MalGeneratorObject MalGeneratorObject;
typedef struct MalAsyncFunctionState MalAsyncFunctionState;

/** The suspended state restored by a generator or async body. */
typedef struct MalVmFrame {
    const MalFunction *function;
    MalValue *registers;
    MalValue *arguments;
    MalValue this_value;
    /** A null trace mask means every snapshot slot is traced. */
    const u32 *compiled_trace_mask;
    MalValue callee;
    union {
        MalGeneratorObject *generator;
        struct MalAsyncFunctionState *async_function;
        MalHeapHeader *coroutine;
    };
    MalEnv *env;
    i32 function_index;
    i32 argument_count;
    i32 instruction_pointer;
    i32 compiled_register_count;
    /** One past the suspension site's entry in the source position table. */
    i32 compiled_suspend_position_entry;
#if MAL_REALMS
    MalRealm *realm;
#endif
} MalVmFrame;

typedef struct MalCallable {
    i32 function_index;
} MalCallable;

/**
 * Initialize one isolate through ordered engine, program-adoption, execution,
 * and language-state phases. Host attachment and host installs happen only
 * after this contract completes.
 */
void mal_vm_init(MalVm *vm, const MalRuntimeImage *program);

/**
 * The low half of the address of every VM, which is the high half of the least object. AArch64
 * code has the VM in a register, and a compare can shift that by 32 bits. So what tests for an
 * object there, which nearly every access to a property does, needs no constant, and neither
 * does a test for an int32.
 */
#define MAL_VM_ADDRESS_LOW ((u32) (MAL_VALUE_OBJECT >> 32))

/**
 * `size` zeroed bytes that start with a MalVm for `mal_vm_init`, or null without memory. The
 * image's `isolate_bytes` lie in front of them, so that its code finds what it keeps per
 * isolate at the same distance from every VM.
 */
MalVm *mal_vm_allocate(const MalRuntimeImage *program, usize size);
/** Frees what `mal_vm_allocate` returned, once `mal_vm_free` is done with it. */
void mal_vm_release(MalVm *vm, const MalRuntimeImage *program);

/** Register a teardown once per isolate. Teardowns run in reverse registration order. */
bool mal_vm_register_runtime_cleanup(MalVm *vm, MalRuntimeCleanup cleanup);

// Close native producers while their reactor and mutator-owned roots still exist.
void mal_vm_run_runtime_cleanups(MalVm *vm);

/** Native suspendable-frame allocation counters used by benchmark telemetry. */
u64 mal_coroutine_buffer_request_count(void);
u64 mal_coroutine_buffer_allocation_count(void);
u64 mal_coroutine_buffer_reuse_count(void);
u64 mal_coroutine_buffer_release_count(void);
u64 mal_coroutine_buffer_pooled_count(void);
u64 mal_coroutine_buffer_dropped_count(void);
u64 mal_coroutine_buffer_peak_retained_bytes(void);
MalValue *mal_vm_alloc_coroutine_buffer(MalVm *vm, i32 slot_count);
/** Skip per-slot barriers; the owning frame must be exact-shaded during active marking. */
void mal_vm_release_shaded_coroutine_buffer(MalVm *vm, MalValue *values);
void mal_vm_free_coroutine_buffer_pool(MalVm *vm);

/**
 * Run the image's host installers after mal_vm_init and, for hosted programs,
 * after mal_host_attach. Complete installation before running the entry so that
 * modules and globals can use the selected services. Pass the program's launch
 * context so installers such as process see its argv and script path.
 */
static inline void mal_vm_run_program_host_installs(
    MalVm *vm, const MalRuntimeImage *program, const MalHostLaunchContext *launch) {
    for (i32 i = 0; i < program->host_install_count; i++) {
        const MalHostInstall *install = &program->host_installs[i];
        if (install->installer != nullptr) {
            install->installer(vm, install->slots, install->slot_count, launch);
        }
    }
}

static inline void mal_vm_run_host_installs(MalVm *vm, const MalHostLaunchContext *launch) {
    if (launch != nullptr) vm->launch = *launch;
    mal_vm_run_program_host_installs(vm, vm->runtime_image, launch);
}

void mal_vm_free(MalVm *vm);

/** Allocate a traced environment with `count` slots initialized to undefined.
 * The caller roots `parent` and its live values across allocation. */
MalEnv *mal_env_new(MalVm *vm, MalEnv *parent, i32 function_index, i32 count);

/** Allocate a parentless capture vector initialized to `value`, which must stay rooted. */
static inline __attribute__((always_inline)) MalEnv *mal_env_new_detached(
    MalVm *vm, i32 count, MalValue value
) {
    MalEnv *env = mal_heap_alloc_uninitialized(
        &vm->heap, sizeof(MalEnv) + sizeof(MalValue) * (usize) count, MAL_HEAP_ENV);
    env->parent = nullptr;
    env->function_index = -1;
    env->slot_count = count;
    for (i32 i = 0; i < count; i++) {
        // Clang turns a loop of plain stores into a memset_pattern16 call, which costs
        // more than the few stores of a cell or a typical capture vector; it leaves
        // atomic ones alone. Relaxed stores compile to the same plain stores.
        atomic_store_explicit(&env->slots[i], value, memory_order_relaxed);
    }
    // A cell allocated black during marking is old and may now hold a young value.
    if (mal_value_is_heap(value)) mal_gc_remember_if_old(&env->header);
    return env;
}

/** AddToKeptObjects: pin a WeakRef target for the rest of the current turn. */
void mal_vm_add_kept_object(MalVm *vm, MalValue value);

/** ClearKeptObjects: release the kept set at a microtask checkpoint. */
void mal_vm_clear_kept_objects(MalVm *vm);

/** Record a promise that rejected while unhandled (for the microtask checkpoint). */
void mal_vm_note_unhandled_rejection(MalVm *vm, MalValue promise);

/** Report (to stderr) any still-unhandled rejected promises, then clear the list. */
void mal_vm_report_unhandled_rejections(MalVm *vm);

/**
 * Offer `error` to the uncaught handler. Returns true when the handler consumed it;
 * otherwise it, or what the handler threw instead, is the pending throw completion.
 */
bool mal_vm_offer_uncaught(MalVm *vm, MalValue error, bool from_rejection);

/**
 * Offer the pending throw completion to the uncaught handler; when it is not consumed,
 * keep it pending and print it to stderr, unless a parent isolate reports it. Returns
 * true when the handler consumed it and the completion is normal again. `from_rejection`
 * says that a promise failed with it, such as the evaluation of a module.
 */
bool mal_vm_report_uncaught(MalVm *vm, bool from_rejection);

MalCallable *mal_vm_create_callable(MalVm *vm, i32 function_index);

void mal_vm_free_callable(MalCallable *callable);

void mal_vm_run(MalVm *vm, MalCallable *callable);
/** Evaluate a linked image in the current job, leaving callbacks queued for its importer. */
void mal_vm_evaluate_image_entry(MalVm *vm, MalCallable *callable);
bool mal_vm_check_entry_evaluation(MalVm *vm);

/** Resume a suspended coroutine until it yields, returns, awaits or throws. */
/** The driver roots the owner and incoming value across entry, which can poll. */
void mal_vm_resume_coroutine(MalVm *vm, MalHeapHeader *owner, MalValue sent_value, i32 resume_mode);

/**
 * Reject an ordinary [[Call]] entry into an ECMAScript class constructor.
 * Callers invoke this after entering (or proving they are already in) the
 * resolved callee realm and before entering the body.
 */
bool mal_vm_require_ordinary_call_target(
    MalVm *vm,
    const MalFunction *function
);

MalCompletion mal_vm_call_value(
    MalVm *vm,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
);

/** Calls the method `callback` implements for a caller that has no function object of it. */
MalValue mal_vm_call_known_native(
    MalVm *vm, MalNativeFunctionCallback callback, MalValue receiver, const MalValue *args, i32 count);

/**
 * Enter an already resolved native function for [[Call]]. The caller excludes
 * pending throws. The VM owns the callee roots, realm and native frame.
 */
MalCompletion mal_vm_call_native_prepared(
    MalVm *vm,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
);

/** Enter a native function with no pending throw. On a throw the result is undefined. */
MalValue mal_vm_call_native_result(
    MalVm *vm, MalValue callee, MalValue this_value, const MalValue *args, i32 arg_count
);

/**
 * Produce a native getter's result for `receiver` without calling it, as a host
 * library can for C struct fields. False leaves the read to the getter call, so a
 * reader declines anything whose getter could throw, allocate or run JavaScript.
 */
typedef bool (*MalNativeGetterRead)(MalVm *vm, MalValue getter, MalValue receiver, MalValue *out);

/** Install the process's native getter reader; every caller installs the same one. */
void mal_vm_register_native_getter_read(MalNativeGetterRead read);


/** [[Call]] from a compiled site, with its completion left in vm->completion. An ordinary
 * compiled callee is entered as a tail call, since it owns its activation, and a plain
 * native callee is entered without the generic call's bound and proxy resolution. */
MalValue mal_vm_call_cached_value(
    MalVm *vm,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
);

// A closure keeps its function index for life. Use the index to read its current call entry.
static inline i32 mal_vm_compiled_call_index(const MalVm *vm, MalValue callee) {
    if (!mal_value_is_function_object(callee)) return -1;
    i32 index = mal_function_object_function_index(mal_value_to_function_object(callee));
    return (u32) index < (u32) vm->function_capacity ? index : -1;
}

static inline __attribute__((always_inline)) MalCompletion mal_vm_call_prepared(
    MalVm *vm, MalValue callee, MalValue this_value, const MalValue *args, i32 arg_count,
    i32 function_index
) {
    MalValue value;
#if !MAL_REALMS && !(MAL_PROFILE && MAL_PERF_STATS)
    MalCompiledFunction entry = function_index < 0 ? nullptr : vm->call_entries[function_index];
    if (entry != nullptr) {
        MAL_PERF_COUNT(call_cache_probes);
        MAL_PERF_COUNT(call_cache_compiled_dispatches);
        value = MAL_OPERATION_PROGRAM_CALL(vm, callee,
            entry(this_value, arg_count, args, mal_value_new_undefined(),
                mal_value_to_function_object(callee)->creation_env, callee, nullptr, vm));
    } else
#else
    (void) function_index;
#endif
    {
        value = mal_vm_call_cached_value(vm, callee, this_value, args, arg_count);
    }
    return vm->completion.kind == MAL_COMPLETION_THROW
        ? vm->completion
        : (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = value};
}

typedef struct {
    MalCompiledFunction entry;
    MalValue callee;
    i32 first_argument, argument_count, completion_argument;
} MalHostForwarding;

// A host call may reuse lookups while the producer and consumer only update numeric
// bindings. A probe that needs ordinary JavaScript returns empty before any effects.
typedef struct MalHostCallback MalHostCallback;
typedef struct {
    // An empty slot in the completion arguments takes the first call's result.
    MalValue (*call_then_done)(MalHostCallback *, MalVm *, MalValue, MalValue, const MalValue *, i32,
        MalValue, const MalValue *, i32);
    // Resolve the unary method and both callbacks before committing the mapped value.
    MalValue (*map_then_call_then_done)(MalHostCallback *, MalVm *, MalValue, MalValue, const MalValue *, i32,
        MalValue, MalValue, MalValue);
} MalHostCallSequence;

struct MalHostCallback {
    // Declining a terminal call must leave JavaScript and host state untouched.
    MalValue (*try_call)(MalHostCallback *, MalVm *, MalValue, MalValue, const MalValue *, i32);
    const MalHostCallSequence *sequence;
    MalHostForwarding *forwarding;
    // One-based index of a parameter observed only by its terminal call. A probe
    // of that entry returns empty before any visible effect when the call declines.
    i32 terminal_argument;
    bool handled, numeric_leaf, probe_only;

};

static inline MalCompletion mal_vm_call_host_callback(MalVm *vm, MalValue callee, MalValue receiver,
    const MalValue *args, i32 argc, MalHostCallback *scope) {
    scope->handled = false;
    scope->numeric_leaf = false;
    scope->terminal_argument = 0;
    i32 index = vm->completion.kind == MAL_COMPLETION_THROW ? -1 : mal_vm_compiled_call_index(vm, callee);
#if !MAL_REALMS && !MAL_PROFILE
    if (index >= 0 && vm->call_entries[index] != nullptr && mal_vm_function(vm, index)->kind == MAL_FUNCTION_KIND_NORMAL) {
        MalValue value = MAL_OPERATION_PROGRAM_CALL(vm, callee,
            vm->call_entries[index](receiver, argc, args, MAL_VALUE_UNDEFINED,
                mal_value_to_function_object(callee)->creation_env, callee, scope, vm));
        return vm->completion.kind == MAL_COMPLETION_THROW ? vm->completion
            : (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = value};
    }
#endif
    return mal_vm_call_prepared(vm, callee, receiver, args, argc, index);
}

static inline __attribute__((always_inline)) MalCompletion mal_vm_call_cached_dispatch(
    MalVm *vm, MalValue callee, MalValue this_value, const MalValue *args, i32 arg_count,
    bool check_completion
) {
    i32 index = check_completion && vm->completion.kind == MAL_COMPLETION_THROW
        ? -1 : mal_vm_compiled_call_index(vm, callee);
    return mal_vm_call_prepared(vm, callee, this_value, args, arg_count, index);
}

/**
 * Generated call sites have already handled any pending throw.
 * The indirect branch stays at each site so it can predict that site's callee.
 */
static inline __attribute__((always_inline)) MalCompletion mal_vm_call_cached(
    MalVm *vm,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
) {
    return mal_vm_call_cached_dispatch(vm, callee, this_value, args, arg_count, false);
}

/** For runtime callers outside the generated dispatch contract. */
static inline __attribute__((always_inline)) MalCompletion mal_vm_call_cached_checked(
    MalVm *vm,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
) {
    return mal_vm_call_cached_dispatch(vm, callee, this_value, args, arg_count, true);
}

/**
 * Guarded direct script-function call for native sites with an exact static target.
 * A matching live plain closure bypasses generic dispatch while
 * retaining its own environment, realm, identity, and this binding. Guard misses
 * use the ordinary cached call path.
 */
MalCompletion mal_vm_call_direct(
    MalVm *vm,
    i32 expected_function_index,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
);

/**
 * Exact ordinary script-function call. Generated code has proved that `callee`
 * is a plain function object for `function_index`; this path deliberately has no
 * identity/type guard and no generic fallback. It still performs every semantic
 * part of [[Call]]: realm switching, class rejection, this binding, compiled
 * stack accounting, interpreted fallback, and abrupt completion propagation.
 */
MalCompletion mal_vm_call_exact_script(
    MalVm *vm,
    i32 function_index,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
);

/**
 * Guarded flattening of `target.call(thisArg, ...args)`. The fast path is entered
 * only when `call_method` is the retained %Function.prototype.call% object. An
 * exact script target reuses mal_vm_call_direct; other targets retain ordinary
 * cached dispatch. A method-guard miss calls the originally loaded method with
 * the original receiver and arguments.
 */
MalCompletion mal_vm_call_function_call_direct(
    MalVm *vm,
    i32 expected_function_index,
    MalValue call_method,
    MalValue target,
    const MalValue *args,
    i32 arg_count
);

/**
 * What a built-in constructor returns with itself as new.target, which is the object unless an
 * exception is pending.
 */
MalValue mal_vm_construct_native_self(MalVm *vm, MalValue callee, const MalValue *args, i32 arg_count);

/**
 * Construct a value with callee as new.target. Return the constructed object or
 * the pending throw according to the callee's constructor semantics.
 */
MalCompletion mal_vm_construct_value(MalVm *vm, MalValue callee, const MalValue *args, i32 arg_count);

/**
 * Guarded direct script-function construction for native sites with an exact static
 * target. A matching live plain closure bypasses bound/proxy/native dispatch while
 * retaining its environment, realm, callee/new.target identity, and full ordinary
 * constructor semantics. Guard misses use mal_vm_construct_value unchanged.
 */
MalCompletion mal_vm_construct_direct(
    MalVm *vm,
    i32 expected_function_index,
    MalValue callee,
    const MalValue *args,
    i32 arg_count
);

/**
 * Whether [[Construct]] of `callee` leaves an instance as its constructor makes it. In `super()`
 * it returns to a derived constructor, which goes on with the instance.
 */
bool mal_vm_construct_completes(const MalVm *vm, MalValue callee, MalValue new_target);

/** mal_vm_construct_direct with a distinct new.target, as super() constructs its parent. */
MalCompletion mal_vm_construct_direct_with_target(
    MalVm *vm,
    i32 expected_function_index,
    MalValue callee,
    const MalValue *args,
    i32 arg_count,
    MalValue new_target
);

/**
 * Return a CommonJS module's `module.exports`, running its wrapper exactly once
 * (lazily, on first require) and caching the result. The compiler resolves each
 * `require("specifier")` to a module id and calls this through the CJS `require`
 * native; a circular require observes the in-progress module's partial exports.
 * A throw out of the wrapper is left in vm->completion and undefined returned.
 */
MalValue mal_vm_cjs_require(MalVm *vm, i32 id);
struct MalModuleDataImage;
MalValue mal_vm_cjs_require_wrapper(MalVm *vm, i32 id, MalValue wrapper, MalValue filename,
    MalValue dirname, MalValue parent, bool main, const struct MalModuleDataImage *image);

/** A CommonJS module object that has not run, with empty `exports`. */
/* `export_count` is how many names its exports object has room for. */
MalValue mal_vm_cjs_new_module(
    MalVm *vm, MalValue filename, MalValue dirname, MalValue parent, bool main, u8 export_count);
/**
 * Adds a module to `parent.children`, or takes it out while the exception of its code is
 * pending. A `cached` one may be there already. Both skip a parent that is no object.
 */
bool mal_vm_cjs_add_child(MalVm *vm, MalValue parent, MalValue child, bool cached);
void mal_vm_cjs_remove_child(MalVm *vm, MalValue parent, MalValue child);

/**
 * The `this` a callee sees after sloppy-mode substitution (undefined/null this in
 * a non-strict function becomes the global object). Pass-through for strict
 * functions. push_function_frame applies this for interpreted frames; the
 * compiled-backend call paths apply it explicitly.
 */
MalValue mal_vm_callee_this(MalVm *vm, const MalFunction *function, MalValue this_value);

// Borrows the rooted callback; preparation cannot allocate, throw, or invoke JavaScript.
bool mal_vm_prepare_builtin_callback(MalVm *vm, MalValue callback, MalExactScriptCall *exact);

/**
 * Exact script call through a generated typed callback bridge. Keep this in the
 * header: the hot Array loop then folds the proved target setup into its callback
 * seam instead of adding a runtime helper frame between the loop and adapter.
 */
static inline __attribute__((always_inline)) MalCompletion
mal_vm_call_exact_script_compiled_callback(
    MalVm *vm,
    const MalExactScriptCall *exact,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return vm->completion;
    }
#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, exact->callee));
#endif

    MalValue value = MAL_OPERATION_PROGRAM_CALL(vm, exact->callee,
        exact->compiled_callback(
            mal_vm_callee_this(vm, mal_vm_function(vm, exact->function_index), this_value),
            arg_count,
            args,
            MAL_VALUE_UNDEFINED,
            exact->env,
            exact->callee,
            nullptr,
            vm));
    MalCompletion completion = vm->completion.kind == MAL_COMPLETION_THROW
        ? vm->completion
        : (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = value};

#if MAL_REALMS
    mal_vm_realm_switch_to(vm, saved_realm);
#endif
    return completion;
}

static inline __attribute__((always_inline)) MalCompletion mal_vm_call_builtin_callback(
    MalVm *vm,
    MalValue callback,
    MalValue this_arg,
    const MalValue *args,
    i32 arg_count
) {
    MalExactScriptCall *exact = vm->exact_script_call;
    if (exact != nullptr && exact->callee == callback) {
        if (exact->compiled_callback != nullptr) {
            return mal_vm_call_exact_script_compiled_callback(
                vm, exact, this_arg, args, arg_count);
        }
        return mal_vm_call_exact_script(
            vm, exact->function_index, callback, this_arg, args, arg_count);
    }
    return mal_vm_call_value(vm, callback, this_arg, args, arg_count);
}


enum { MAL_PREPARED_ARGUMENTS = 4 };

/**
 * A callback resolved once for one builtin call. It belongs to that call alone: a nested
 * builtin prepares its own, so no exit has anything to restore. It borrows the callback
 * value and the receiver, which the caller keeps rooted.
 */
typedef struct MalPreparedCallback {
    /** Null for a callback that takes the ordinary call, such as a Proxy. */
    MalCompiledFunction entry;
    /** Null unless the function has an entry for as many Numbers as the builtin passes. */
    MalNumbersFunction numbers;
    MalEnv *env;
    MalValue callee;
    MalValue this_value;
    /** The complement of how many arguments go in registers, or how many the vector holds. */
    i32 arg_count;
    /** The vector and its root, which a register call leaves unused. */
    MalRootSpan span;
    MalValue args[MAL_PREPARED_ARGUMENTS];
} MalPreparedCallback;

/**
 * Resolves `callback` for calls with `arg_count` arguments, of which those up to the third
 * are Numbers when the first two are. Runs no JavaScript and cannot throw.
 */
void mal_vm_prepare_callback(
    MalVm *vm, MalValue callback, MalValue this_value, i32 arg_count, MalPreparedCallback *out);

/** Ends the preparation, on every exit of the builtin that made it. */
static inline void mal_vm_release_callback(MalPreparedCallback *prepared) {
    if (prepared->arg_count >= 0) mal_gc_unroot(&prepared->span);
}

/**
 * Calls a prepared callback. The callee roots what comes in registers, so a caller that
 * uses an argument afterwards roots it itself. Returns false when an exception is pending.
 */
static inline __attribute__((always_inline)) bool mal_vm_call_prepared_callback(
    MalVm *vm, MalPreparedCallback *prepared, MalValue first, MalValue second, MalValue third,
    MalValue fourth, MalValue *result
) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    if (prepared->arg_count < 0) {
        *result = MAL_OPERATION_PROGRAM_CALL(vm, prepared->callee,
            prepared->entry(
                prepared->this_value, prepared->arg_count, (const MalValue *) (uintptr_t) first, second,
                prepared->env, prepared->callee, (void *) (uintptr_t) third, vm));
        return vm->completion.kind != MAL_COMPLETION_THROW;
    }
    prepared->args[0] = first;
    prepared->args[1] = second;
    prepared->args[2] = third;
    prepared->args[3] = fourth;
    if (prepared->entry != nullptr) {
        *result = MAL_OPERATION_PROGRAM_CALL(vm, prepared->callee,
            prepared->entry(
                prepared->this_value, prepared->arg_count, prepared->args, MAL_VALUE_UNDEFINED,
                prepared->env, prepared->callee, nullptr, vm));
        return vm->completion.kind != MAL_COMPLETION_THROW;
    }
    MalCompletion completion = mal_vm_call_value(
        vm, prepared->callee, prepared->this_value, prepared->args, prepared->arg_count);
    if (completion.kind != MAL_COMPLETION_NORMAL) {
        vm->completion = completion;
        return false;
    }
    *result = completion.value;
    return true;
}

MalCompletion mal_vm_construct_value_with_target(MalVm *vm, MalValue callee, const MalValue *args, i32 arg_count, MalValue new_target);

/**
 * Resolve the display name of a callable, or null for non-callables.
 */
MalString *mal_vm_callable_name(MalVm *vm, MalValue callee);
