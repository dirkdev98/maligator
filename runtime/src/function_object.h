#pragma once

#include "./defaults.h"
#include "object.h"

typedef struct MalVm MalVm;
typedef struct MalString MalString;
typedef struct MalEnv MalEnv;
typedef struct MalClosureCaptureValue MalClosureCaptureValue;
#if MAL_REALMS
typedef struct MalRealm MalRealm;
#endif

typedef enum MalFunctionOwnKey {
    MAL_FUNCTION_OWN_LENGTH = 1 << 0,
    MAL_FUNCTION_OWN_NAME = 1 << 1,
    MAL_FUNCTION_OWN_ARGUMENTS = 1 << 2,
    MAL_FUNCTION_OWN_CALLER = 1 << 3,
    MAL_FUNCTION_OWN_PROTOTYPE = 1 << 4,
} MalFunctionOwnKey;

enum { MAL_FUNCTION_NAME_SLOT = 1 };

/** How a closure links its captures; fixed per definition by its capture layout. */
typedef enum MalClosureCapturePlan : u8 {
    // A closed image proved the closure reads no enclosing scope.
    MAL_CLOSURE_CAPTURES_NONE,
    // A dynamic image retains the whole lexical chain.
    MAL_CLOSURE_CAPTURES_CHAIN,
    // One owner, linked as a tagged single owner when the chain reaches it.
    MAL_CLOSURE_CAPTURES_OWNER,
    // Consecutive owners whose chain certificate can prove the creation scope exact.
    MAL_CLOSURE_CAPTURES_CONSECUTIVE,
    // A per-iteration block scope over consecutive function owners, whose chain
    // certificate can prove the creation scope exact.
    MAL_CLOSURE_CAPTURES_BLOCK_OWNER,
    // Several owners linked through an exact creation chain or an inline owner vector.
    MAL_CLOSURE_CAPTURES_OWNERS,
    // Value snapshots and longer owner layouts.
    MAL_CLOSURE_CAPTURES_GENERAL,
} MalClosureCapturePlan;

typedef struct MalClosureMetadata {
    MalObjectStorage storage;
    MalValue values[2];
    struct MalClosureMetadata *named;
    // `bind` derives the same "bound " name from this row each time; interning it
    // keeps it as alive as the row, which outlives every closure borrowing it.
    MalString *bound_name;
    // The creation plan precomputes what each closure of the definition would
    // otherwise rederive from its capture layout.
    const MalClosureCaptureValue *capture_values;
    const i32 *capture_owners;
    i32 capture_owner;
    u8 capture_owner_count;
    MalClosureCapturePlan capture_plan;
    // A frame copy fills the definition's whole value display, from this size class.
    u8 capture_value_count;
    u8 frame_copy_size_class;
    // An owner vector closure comes from this size class.
    u8 owner_vector_size_class;
} MalClosureMetadata;

/*
 * Construct slack tracking. A constructor that adds its fields through calls, such as
 * `this.initialize.apply(this, arguments)`, has no static reserve, so every instance would
 * grow out-of-line storage. The closure passed as new.target learns how many fields its
 * first instances hold when [[Construct]] returns. That closure owns the count because
 * OrdinaryCreateFromConstructor takes the receiver's prototype from new.target and super()
 * forwards the most derived class, so the count covers the fields of the whole chain.
 * Learning stops after a fixed window and the count is capped, so a constructor whose
 * instances vary keeps a bounded reservation. Reserved slots stay outside the shape, which
 * is all the collector and own-key enumeration read.
 */
#define MAL_CONSTRUCT_SLACK_WINDOW 8
#define MAL_CONSTRUCT_SLACK_MAX_SLOTS 16

typedef struct MalConstructSlack {
    u8 slots;
    // Constructions left to learn from; zero once `slots` is settled.
    u8 window;
} MalConstructSlack;

typedef struct MalFunctionObject {
    // Capture displays start at function + 1, on a cell-aligned boundary.
    alignas(MAL_GC_CELL_ALIGN) MalObject object;
    MalObjectStorage *property_storage;
    i32 function_index;
    // Creation-time keys retain their order even when installed lazily or moved to a table.
    u8 initial_own_keys;
    // Receiver slots this closure learned as new.target (see MalConstructSlack).
    MalConstructSlack construct_slack;

    // Closed images select a tagged owner, inline vector, or exact complete chain.
    // Dynamic images retain the ordinary lexical chain.
    MalEnv *creation_env;

#if MAL_REALMS
    /**
     * The realm this closure was created in, stamped at init from
     * heap->current_realm. A back-pointer to malloc-owned realm metadata (not a GC
     * cell), so the collector never traces it — realms are scanned via vm->realms.
     */
    MalRealm *realm;
#endif
} MalFunctionObject;

/**
 * Native callback ABI used by runtime-provided callable objects.
 *
 * new_target is undefined for plain calls and the resolved constructor for
 * construct calls, so natives can branch on construct-ness (Map() must throw
 * without new, Symbol() must throw with new).
 *
 * callee is the native function object being invoked — the spec's "active
 * function object" F. A callback reads its own internal slots (closure state)
 * through it via mal_native_function_object_get_slot, which is how built-in
 * closures such as the Promise resolving functions and the combinator element
 * closures carry captured state. Plain builtins ignore it.
 */
typedef MalValue (*MalNativeFunctionCallback)(
    MalVm *vm,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count,
    MalValue new_target,
    MalValue callee
);

/**
 * What a built-in function enters from compiled code when it can answer without reaching a
 * safepoint, so nothing it is given needs a root or a native frame. It takes the registers of
 * a compiled function's entry: `count` is the complement of how many arguments there are when
 * `first` and `second` hold them, which is at most two, and otherwise `first` is the address
 * of a vector. Before it has changed anything, it passes on whatever it doesn't answer, such
 * as another kind of receiver or an error, with `MAL_NATIVE_DECLINE`.
 */
#define MAL_NATIVE_DIRECT_PARAMETERS \
    MalVm *vm, MalValue receiver, MalValue first, i32 count, MalValue second, MalEnv *env, \
    MalValue callee, void *entry_state
typedef MalValue (*MalNativeDirect)(MAL_NATIVE_DIRECT_PARAMETERS);
MalValue mal_vm_call_native_declined(MAL_NATIVE_DIRECT_PARAMETERS);
#define MAL_NATIVE_DECLINE() \
    MAL_TAIL_RETURN mal_vm_call_native_declined( \
        vm, receiver, first, count, second, env, callee, entry_state)

/** A getter's result when it can be read without calling JavaScript or collecting. */
typedef bool (*MalNativeGetterLeaf)(const MalNativeFunctionObject *getter, MalValue receiver, MalValue *out);

typedef struct MalNativeFunctionObject {
    MalObject object;
    MalObject *property_storage;
    MalValue metadata[3];

    MalString *name;
    MalNativeFunctionCallback callback;

    /**
     * Small closure slot sets borrow the trailing storage. Larger sets own a
     * RAW vector so the cell stays in a small size class.
     */
    MalValue *slots;
    i32 slot_count;
    /** Whether `trailing` starts with a `MalNativeDirect`. Generated code reads both. */
    bool has_direct;

    /**
     * Whether this native function implements [[Construct]]. Most built-ins
     * (prototype methods, accessors, plain functions) do not; only the built-in
     * constructors are flagged (in mal_intrinsics_init). Construct dispatch and
     * IsConstructor (Reflect.construct) consult this.
     */
    bool is_constructor;

    /**
     * Whether the constructor callback itself performed
     * OrdinaryCreateFromConstructor using new.target. Such callbacks must not
     * have the generic native-construct seam repeat the observable prototype
     * lookup after they return.
     */
    bool handles_new_target_prototype;

    bool is_async : 1;
    bool has_getter_leaf : 1;
    bool slots_inline : 1;


#if MAL_REALMS
    /**
     * The realm this native function was created in, stamped at init from
     * heap->current_realm. Back-pointer to malloc-owned realm metadata (not a GC
     * cell); the collector never traces it (realms are scanned via vm->realms).
     */
    MalRealm *realm;
#endif

    /** Keep the inline closure slots aligned on targets with narrower pointers. */
    MalValue trailing[];
} MalNativeFunctionObject;

/** Call a native accessor's noncollecting read when its receiver admits it. */
static inline bool mal_native_function_object_try_getter_leaf(
    const MalNativeFunctionObject *function, MalValue receiver, MalValue *out
) {
    if (!function->has_getter_leaf) return false;
    MalNativeGetterLeaf read;
    memcpy(&read, function->trailing + function->slot_count, sizeof(read));
    return read(function, receiver, out);
}

/**
 * The shared shape whose own properties are `length` and, when named, `name`, in
 * that order. Shapes live as long as their heap, so callers may cache the result
 * for fixed keys.
 */
MalShape *mal_function_object_metadata_shape(
    MalHeap *heap, MalKey length_key, MalKey name_key, bool named);

/**
 * A fresh closure borrows immutable property values from its definition, whose
 * metadata shape holds `length` and `name` inline. The caller initializes its capture
 * tail before any allocation, publication, or safepoint.
 */
static inline __attribute__((always_inline)) MalFunctionObject *mal_function_object_init(
    MalHeap *heap,
    MalFunctionObject *function,
    MalShape *metadata_shape,
    i32 function_index,
    MalClosureMetadata *metadata
) {
    // Closures are created per call, so the fresh cell is initialized in place rather
    // than through the generic object and shaped-value constructors.
    mal_heap_copy_payload(&function->object, &(MalObject) {
        .extensible = true,
        .storage_kind = MAL_OBJECT_EXTERNAL,
        .slot_capacity = 2,
        .inline_payload_eights = MAL_OBJECT_BORROWED_FUNCTION_STORAGE,
        .shape = metadata_shape,
    }, sizeof(MalObject));
    function->property_storage = &metadata->storage;
    function->function_index = function_index;
    function->initial_own_keys = MAL_FUNCTION_OWN_LENGTH | MAL_FUNCTION_OWN_NAME;
    function->construct_slack = (MalConstructSlack) {.window = MAL_CONSTRUCT_SLACK_WINDOW};
    function->creation_env = nullptr;
#if MAL_REALMS
    function->realm = heap->current_realm;
#else
    (void) heap;
#endif
    return function;
}

static inline MalFunctionObject *mal_function_object_new(
    MalHeap *heap,
    MalShape *metadata_shape,
    i32 function_index,
    MalClosureMetadata *metadata,
    usize capture_bytes
) {
    MalFunctionObject *function = mal_heap_alloc_uninitialized(
        heap, sizeof(MalFunctionObject) + capture_bytes,
        MAL_HEAP_FUNCTION_OBJECT);
    return mal_function_object_init(heap, function, metadata_shape, function_index, metadata);
}

/** Load one of the two immutable definition properties without consulting its shape. */
static inline __attribute__((always_inline)) bool mal_function_metadata_try_load(
    MalValue receiver, u8 slot, MalValue *out
) {
    if (!mal_value_is_heap_type(receiver, MAL_HEAP_FUNCTION_OBJECT)) return false;
    const MalFunctionObject *function = (const MalFunctionObject *) mal_value_to_heap(receiver);
    if (function->object.inline_payload_eights != MAL_OBJECT_BORROWED_FUNCTION_STORAGE) return false;
    const MalClosureMetadata *metadata = (const MalClosureMetadata *) function->property_storage;
    *out = metadata->values[slot];
    return true;
}

/**
 * Read the VM function definition index carried by a script function object.
 */
static inline i32 mal_function_object_function_index(const MalFunctionObject *function) {
    return function->function_index;
}

/**
 * Allocate and initialize a new native function object with arity 0.
 */
MalNativeFunctionObject *mal_native_function_object_new(
    MalHeap *heap,
    MalObject *prototype,
    MalString *name,
    MalNativeFunctionCallback callback
);

/**
 * Allocate a native function object with an explicit arity (its `length`).
 */
MalNativeFunctionObject *mal_native_function_object_new_arity(
    MalHeap *heap,
    MalObject *prototype,
    MalString *name,
    i32 length,
    MalNativeFunctionCallback callback
);

/**
 * Allocate a native function object carrying internal slots (closure state).
 * The slot_count values are copied into heap-owned storage; pass nullptr/0 for
 * none. To share one mutable cell between two functions (e.g. a resolving
 * function pair's [[AlreadyResolved]]), store the same heap object in a slot of
 * each.
 */
MalNativeFunctionObject *mal_native_function_object_new_with_slots(
    MalHeap *heap,
    MalObject *prototype,
    MalString *name,
    MalNativeFunctionCallback callback,
    const MalValue *slots,
    i32 slot_count
);

/** Allocate a native function with explicit arity and copied internal slots. */
MalNativeFunctionObject *mal_native_function_object_new_with_slots_arity(
    MalHeap *heap,
    MalObject *prototype,
    MalString *name,
    i32 length,
    MalNativeFunctionCallback callback,
    const MalValue *slots,
    i32 slot_count
);

/** Allocate a named function that compiled code may enter through `direct`. */
MalNativeFunctionObject *mal_native_function_object_new_direct(
    MalHeap *heap, MalObject *prototype, MalString *name, i32 length,
    MalNativeFunctionCallback callback, MalNativeDirect direct
);

/** Allocate a getter with a noncollecting read for admitted receivers. */
MalNativeFunctionObject *mal_native_function_object_new_getter_leaf(
    MalHeap *heap, MalObject *prototype, MalString *name, MalNativeFunctionCallback callback,
    const MalValue *slots, i32 slot_count, MalNativeGetterLeaf read
);

/** Explicit-arity slots constructor using caller-supplied canonical metadata keys. */
MalNativeFunctionObject *mal_native_function_object_new_with_slots_arity_keys(
    MalHeap *heap,
    MalObject *prototype,
    MalString *name,
    i32 length,
    MalNativeFunctionCallback callback,
    const MalValue *slots,
    i32 slot_count,
    MalKey length_key,
    MalKey name_key
);

/* Allocate with a shape extending the usual metadata by the supplied data fields. */
MalNativeFunctionObject *mal_native_function_object_new_shaped(
    MalHeap *heap, MalObject *prototype, MalString *name, i32 length,
    MalNativeFunctionCallback callback, const MalValue *slots, i32 slot_count,
    MalShape *shape, const MalValue *extra_fields
);

/* A native constructor can reserve `prototype` as an accessor-shaped empty field.
 * It keeps its insertion order, and data-slot inline caches defer to the VM's
 * property operations until the ordinary non-configurable descriptor is installed. */
static inline bool mal_native_function_lazy_prototype(const MalObject *object, MalPropertyDesc desc) {
    return (desc.flags & MAL_PROPERTY_ACCESSOR) && mal_value_is_empty(desc.getter)
        && object->header.type == MAL_HEAP_NATIVE_FUNCTION_OBJECT;
}

/**
 * Return the display name attached to a native function object.
 */
MalString *mal_native_function_object_name(const MalNativeFunctionObject *function);

static inline MalNativeFunctionCallback mal_native_function_object_callback(
    const MalNativeFunctionObject *function
) {
    return function->callback;
}

/**
 * Whether the native function implements [[Construct]].
 */
bool mal_native_function_object_is_constructor(const MalNativeFunctionObject *function);

/**
 * Flag the native function as a constructor (implements [[Construct]]).
 */
void mal_native_function_object_set_constructor(MalNativeFunctionObject *function);

bool mal_native_function_object_is_async(const MalNativeFunctionObject *function);
// JS-compatible async callbacks must return a Promise for every completion.
void mal_native_function_object_set_async(MalNativeFunctionObject *function);

/** Mark/query a native constructor that selects its instance prototype itself. */
bool mal_native_function_object_handles_new_target_prototype(
    const MalNativeFunctionObject *function);
void mal_native_function_object_set_handles_new_target_prototype(
    MalNativeFunctionObject *function);

/**
 * A getter callback whose result is its function's last internal slot. It runs no
 * code and cannot throw, and the slot never changes after creation, so a property
 * cache that resolved it keeps the slot's value instead of calling it. A getter whose
 * answer changes needs its own callback.
 */
MalValue mal_native_constant_getter(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count,
    MalValue new_target, MalValue callee);

/**
 * Read internal slot `index` (the spec's closure state). Returns undefined when
 * out of range, so callbacks can read optional slots without bounds checks.
 */
MalValue mal_native_function_object_get_slot(const MalNativeFunctionObject *function, i32 index);

/**
 * Overwrite internal slot `index` in place. Used for mutable shared cells.
 */
void mal_native_function_object_set_slot(MalNativeFunctionObject *function, i32 index, MalValue value);
