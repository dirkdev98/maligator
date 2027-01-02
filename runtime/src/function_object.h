#pragma once

#include "./defaults.h"
#include "object.h"

typedef struct MalVm MalVm;
typedef struct MalString MalString;
typedef struct MalEnv MalEnv;
#if MAL_REALMS
typedef struct MalRealm MalRealm;
#endif

/**
 * Entry used by the VM when calling or constructing a script function. Arguments
 * point to storage supplied by the caller, and the environment carries captured
 * bindings. A throw sets vm->completion, which takes precedence over the return value.
 */
typedef MAL_COMPILED_CALL MalValue (*MalCompiledFunction)(
    MalValue this_value,
    i32 arg_count,
    const MalValue *args,
    MalValue new_target,
    MalEnv *env,
    // The invoked function object, for a sloppy-mode `arguments.callee` (the
    // compiled frame carries no callee otherwise). Undefined for the top-level
    // entry. Strict functions ignore it (their callee is poisoned).
    MalValue callee,
    // A coroutine resume receives the activation owner here, the completion
    // mode in arg_count, and its value in new_target. Ordinary direct calls may
    // use this as a native-argument entry tag. Other calls pass null.
    void *entry_state,
    MAL_COMPILED_VM MalVm *vm
);

typedef enum MalFunctionOwnKey {
    MAL_FUNCTION_OWN_LENGTH = 1 << 0,
    MAL_FUNCTION_OWN_NAME = 1 << 1,
    MAL_FUNCTION_OWN_ARGUMENTS = 1 << 2,
    MAL_FUNCTION_OWN_CALLER = 1 << 3,
    MAL_FUNCTION_OWN_PROTOTYPE = 1 << 4,
} MalFunctionOwnKey;

enum { MAL_FUNCTION_NAME_SLOT = 1 };

typedef struct MalClosureMetadata {
    MalObjectStorage storage;
    MalValue values[2];
    struct MalClosureMetadata *named;
    // `bind` derives the same "bound " name from this row each time; interning it
    // keeps it as alive as the row, which outlives every closure borrowing it.
    MalString *bound_name;
} MalClosureMetadata;

/*
 * Construct slack tracking. The closure passed as new.target knows how many fields its
 * instances get, because OrdinaryCreateFromConstructor takes the receiver's prototype from
 * it and super() forwards the most derived class. It begins with the fields that its code
 * and that of the classes it extends name, so the first instance keeps them in its cell.
 * A constructor that adds its fields through calls, such as
 * `this.initialize.apply(this, arguments)`, names none, so the closure also learns how many
 * its first instances hold when [[Construct]] returns. That stops after a fixed window
 * and what it adds is capped, so a constructor whose instances vary keeps a bounded
 * reservation. Reserved slots stay outside the shape, which is all the collector and own-key
 * enumeration read.
 *
 * Other code adds fields later: a parser completes its nodes, a framework marks what it is
 * given. An object that outgrows its cell keeps its fields elsewhere from then on, and each
 * access to it takes several times as long. So the closure also hears of each instance that
 * outgrows its cell, and gives later ones more room once a fair share of them does. That is
 * late for a parser or a renderer, of which there are only a few that all of the program uses,
 * so the cells of the first instances hold some more from the start.
 */
#define MAL_CONSTRUCT_SLACK_WINDOW 8
#define MAL_CONSTRUCT_SLACK_MAX_SLOTS 16
/** What the cells of those instances hold besides. */
#define MAL_CONSTRUCT_FIRST_MORE_SLOTS 8
/** What one instance that outgrows its cell adds to `outgrown`, and each new one takes off. */
#define MAL_CONSTRUCT_OUTGROWN_STEP 8
#define MAL_CONSTRUCT_OUTGROWN_LIMIT 32

typedef struct MalConstructSlack {
    u8 slots;
    // Constructions left to learn from; zero once the constructor's own fields are known.
    u8 window;
    // Rises only while more than one in MAL_CONSTRUCT_OUTGROWN_STEP instances outgrows its cell.
    u8 outgrown;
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
#else
    // The negated address of the permanent image's ordinary call entry, or one of
    // `mal_shared_call_entries`. Every callable but a Proxy has one at this offset, so compiled
    // code enters it without a look at what kind it is, and knows the function of an entry by it.
    uptr negated_call_entry;
#endif
} MalFunctionObject;

/**
 * The negated addresses of what compiled code enters for a callable without code of its own:
 * one that only the runtime can call, such as a class, a built-in function with a direct entry
 * and one without, `Function.prototype.call`, and a bound function. A program that has such code sets them before its
 * first VM, and they stay zero otherwise.
 */
typedef struct MalSharedCallEntries {
    uptr unresolved;
    uptr native_direct;
    uptr native;
    uptr forwarded;
    uptr bound;
} MalSharedCallEntries;
extern MalSharedCallEntries mal_shared_call_entries;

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
 * `first` and `second` hold them, at most `MAL_NATIVE_DIRECT_ARGUMENTS`, and otherwise `first` is the address
 * of a vector. Before it has changed anything, it passes on whatever it doesn't answer, such
 * as another kind of receiver or an error, with `MAL_NATIVE_DECLINE`. It never throws by itself,
 * since compiled code doesn't look for an exception where it returns.
 */
#define MAL_NATIVE_DIRECT_ARGUMENTS 2
#define MAL_NATIVE_DIRECT_PARAMETERS \
    MalValue receiver, i32 count, MalValue first, MalValue second, MalEnv *env, \
    MalValue callee, void *entry_state, MAL_COMPILED_VM MalVm *vm
typedef MAL_COMPILED_CALL MalValue (*MalNativeDirect)(MAL_NATIVE_DIRECT_PARAMETERS);
/** How many arguments a call can have in registers, of which the third is `entry_state`. */
#define MAL_NATIVE_REGISTER_ARGUMENTS 3
/** Calls a built-in function by its callback, with everything that it is given in roots. */
MAL_COMPILED_CALL MalValue mal_vm_call_native_declined(MAL_NATIVE_DIRECT_PARAMETERS);
#define MAL_NATIVE_DECLINE() \
    MAL_COMPILED_TAIL_RETURN(vm, mal_vm_call_native_declined( \
        receiver, count, first, second, env, callee, entry_state, vm))

/** The receiver check of this native entry throws before any other work. */
MAL_COMPILED_CALL MalValue mal_vm_call_native_bad_receiver(MAL_NATIVE_DIRECT_PARAMETERS);
#define MAL_NATIVE_BAD_RECEIVER() \
    MAL_COMPILED_TAIL_RETURN(vm, mal_vm_call_native_bad_receiver( \
        receiver, count, first, second, env, callee, entry_state, vm))

/**
 * Defines the direct entry `name` that runs `callback` itself where `applies`, with which that
 * reaches no safepoint. There are at least `least` arguments then, which `applies` can use.
 */
#define MAL_DEFINE_NATIVE_DIRECT(name, callback, least, applies) \
    static MAL_COMPILED_CALL MalValue name(MAL_NATIVE_DIRECT_PARAMETERS) { \
        if (count > ~(least) || !(applies)) MAL_NATIVE_DECLINE(); \
        const struct { MalValue slots[MAL_NATIVE_DIRECT_ARGUMENTS]; } args = {{first, second}}; \
        [[clang::always_inline]] return callback( \
            vm, receiver, args.slots, ~count, MAL_VALUE_UNDEFINED, callee); \
    }

/** Calls the callback of a built-in function that reaches no safepoint with what it is given. */
MAL_COMPILED_CALL MalValue mal_vm_call_native_leaf(MAL_NATIVE_DIRECT_PARAMETERS);

/**
 * The same as `MAL_DEFINE_NATIVE_DIRECT` with a call of the function's callback, for the many
 * that are worth a shorter way in but no copy of their own.
 */
#define MAL_DEFINE_NATIVE_LEAF(name, least, applies) \
    static MAL_COMPILED_CALL MalValue name(MAL_NATIVE_DIRECT_PARAMETERS) { \
        if (count > ~(least) || !(applies)) MAL_NATIVE_DECLINE(); \
        MAL_COMPILED_TAIL_RETURN(vm, mal_vm_call_native_leaf( \
            receiver, count, first, second, env, callee, entry_state, vm)); \
    }

/** A getter's result when it can be read without calling JavaScript or collecting. */
typedef bool (*MalNativeGetterLeaf)(const MalNativeFunctionObject *getter, MalValue receiver, MalValue *out);

typedef struct MalNativeFunctionObject {
    MalObject object;
    MalObject *property_storage;
    MalValue metadata[2];
    /** At the same offset as that of a `MalFunctionObject`. */
    uptr negated_call_entry;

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
     * `call` or `apply`, which compiled code leaves to the runtime, since that runs what they
     * call without a frame for them. Generated code reads it.
     */
    bool forwards;

    /**
     * Whether construction already accounted for new.target. The native result
     * then keeps its own prototype.
     */
    bool handles_new_target_prototype : 1;
    /** The dispatcher creates the receiver and uses it when the callback returns a primitive. */
    bool ordinary_constructor : 1;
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
        .shape_word = mal_object_shape_word(metadata_shape, MAL_OBJECT_EXTERNAL),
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

/** Reserves the fields that the instances of a class get from the one it extends as well. */
static inline void mal_function_object_reserve_inherited(
    MalFunctionObject *derived, const MalFunctionObject *parent
) {
    u32 slots = derived->construct_slack.slots + parent->construct_slack.slots;
    derived->construct_slack.slots = slots > MAL_SHAPE_MAX_INLINE_SLOTS ? MAL_SHAPE_MAX_INLINE_SLOTS : (u8) slots;
}

static inline MalFunctionObject *mal_function_object_new(
    MalHeap *heap,
    MalShape *metadata_shape,
    i32 function_index,
    MalClosureMetadata *metadata
) {
    MalFunctionObject *function = mal_heap_alloc_uninitialized(
        heap, sizeof(MalFunctionObject),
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

/** Allocate a named direct function with a small set of copied internal slots. */
MalNativeFunctionObject *mal_native_function_object_new_direct_with_slots(
    MalHeap *heap, MalObject *prototype, MalString *name, i32 length,
    MalNativeFunctionCallback callback, MalNativeDirect direct,
    const MalValue *slots, i32 slot_count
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
void mal_native_function_object_set_ordinary_constructor(MalNativeFunctionObject *function);

/**
 * The runtime runs what the function calls, as `call` and `apply` do, instead of its callback.
 * `negated_entry` is the one of `mal_shared_call_entries` that does so.
 */
void mal_native_function_object_set_forwards(MalNativeFunctionObject *function, uptr negated_entry);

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
