#pragma once

#include "./defaults.h"
#include "gc.h"
#include "object.h"
#include "value.h"
#include "vm.h"

/**
 * Generator lifecycle (subset of the spec [[GeneratorState]] values).
 */
typedef enum MalGeneratorState : u8 {
    MAL_GENERATOR_SUSPENDED_START,
    MAL_GENERATOR_SUSPENDED_YIELD,
    MAL_GENERATOR_EXECUTING,
    MAL_GENERATOR_COMPLETED,
} MalGeneratorState;

/** Resume codes shared with the compiler's post-suspension dispatch. */
typedef enum MalGeneratorResumeMode {
    MAL_GENERATOR_RESUME_NEXT = 0,
    MAL_GENERATOR_RESUME_THROW = 1,
    MAL_GENERATOR_RESUME_RETURN = 2,
} MalGeneratorResumeMode;

typedef struct MalGeneratorObject MalGeneratorObject;
typedef struct MalAsyncGeneratorRequest MalAsyncGeneratorRequest;

/**
 * Async generators coallocate their request queue and async stack link after
 * the common generator object. Synchronous generators omit this state.
 */
typedef struct MalGeneratorAsyncData {
    /** Async stack stitching to the function awaiting this result. */
    MalHeapHeader *awaited_by;
    MalAsyncGeneratorRequest *queue_head;
    MalAsyncGeneratorRequest *queue_tail;
} MalGeneratorAsyncData;

/** The owner heap type selects the promise/yield and awaiter/queue link fields. */
typedef struct MalCoroutineActivation {
    MalVmFrame frame;
    union {
        MalValue yielded_value;
        MalValue promise;
    };
    union {
        MalGeneratorAsyncData *async_data;
        MalHeapHeader *awaited_by;
    };
    MalGeneratorState state;
    bool is_async_generator : 1;
    /** Guards against re-entrant driving while the body is mid-step (awaiting). */
    bool agen_running : 1;
    /** The current call must still package a terminal yield as done:false. */
    /** yielded_value is a sync yield*'s inner result object, handed out unchanged. */
    bool yielded_result : 1;
    /** The pending await is an async generator's Yield: fulfillment yields its value. */
    bool await_yields : 1;
} MalCoroutineActivation;

/**
 * A generator owns its object storage and the snapshot needed at its next resume.
 */
struct MalGeneratorObject {
    MalObject object;
    MalObjectDeferredStorage object_storage;
    MalCoroutineActivation activation;
};

typedef struct MalAsyncFunctionState {
    MalHeapHeader header;
    MalCoroutineActivation activation;
    MalValue registers[2];
} MalAsyncFunctionState;

static_assert(sizeof(MalAsyncFunctionState) <= 192,
              "hidden async state outgrew its compact size class");

static inline MalCoroutineActivation *mal_coroutine_activation(MalHeapHeader *owner) {
    if (owner->type == MAL_HEAP_ASYNC_FUNCTION_STATE) {
        return &((MalAsyncFunctionState *) owner)->activation;
    }
    return &((MalGeneratorObject *) owner)->activation;
}

static inline bool mal_coroutine_is_async(const MalHeapHeader *owner) {
    return owner != nullptr &&
        (owner->type == MAL_HEAP_ASYNC_FUNCTION_STATE ||
         ((const MalGeneratorObject *) owner)->activation.is_async_generator);
}

static inline MalHeapHeader *mal_coroutine_awaited_by(MalHeapHeader *owner) {
    return owner->type == MAL_HEAP_ASYNC_FUNCTION_STATE
        ? ((MalAsyncFunctionState *) owner)->activation.awaited_by
        : ((MalGeneratorObject *) owner)->activation.async_data->awaited_by;
}

static inline void mal_async_function_note_owned_storage(MalAsyncFunctionState *state) {
    if ((state->activation.frame.registers != nullptr && state->activation.frame.registers != state->registers) ||
        state->activation.frame.arguments != nullptr) {
        mal_heap_cell_needs_finalizer(&state->header);
    }
}

static_assert(sizeof(MalGeneratorObject) <= 192,
              "synchronous generator state outgrew its compact size class");
static_assert(sizeof(MalGeneratorObject) + sizeof(MalGeneratorAsyncData) <= 224,
              "coallocated async generator state outgrew its size class");

/**
 * A queued next/throw/return on an async generator: the intrinsic Promise the
 * engine settles directly, its request realm's %Promise% constructor anchor,
 * and the resume mode/value to deliver to the body.
 */
struct MalAsyncGeneratorRequest {
    struct MalAsyncGeneratorRequest *next;
    MalValue promise;
    MalValue promise_constructor;
    i32 mode;
    MalValue value;
};

/**
 * Allocate a suspended synchronous generator. Compact snapshots live in its cell.
 */
MalGeneratorObject *mal_generator_object_new(MalHeap *heap, MalObject *prototype, i32 register_count);

/** Allocate a generator with coallocated async state and room for a compact snapshot. */
MalGeneratorObject *mal_generator_object_new_async(
    MalHeap *heap, MalObject *prototype, i32 register_count);

/** How many snapshot slots fit in the largest cell of a synchronous generator. */
#define MAL_GENERATOR_INLINE_SLOTS ((i32) ((256 - sizeof(MalGeneratorObject)) / sizeof(MalValue)))

/**
 * A synchronous generator whose first run has reached a yield, so its cell gets every field once.
 * `frame` tells what it keeps besides its `slots` snapshot slots, which have to lie in its cell.
 * The caller stores those before anything allocates, and remembers the generator if it is old.
 */
static inline __attribute__((always_inline)) MalGeneratorObject *mal_generator_object_new_suspended(
    MalHeap *heap, MalObject *prototype, i32 slots, MalVmFrame frame, MalValue yielded, bool delegated
) {
    MalGeneratorObject *generator = mal_heap_alloc_uninitialized(
        heap, sizeof(MalGeneratorObject) + (usize) slots * sizeof(MalValue), MAL_HEAP_GENERATOR_OBJECT);
    mal_object_init_deferred(heap, &generator->object, prototype);
    frame.registers = (MalValue *) (generator + 1);
    frame.generator = generator;
    generator->activation = (MalCoroutineActivation) {
        .frame = frame,
        .yielded_value = yielded,
        .state = MAL_GENERATOR_SUSPENDED_YIELD,
        .yielded_result = delegated,
    };
    return generator;
}

static inline const MalValue *mal_generator_inline_registers(const MalGeneratorObject *generator) {
    return generator->activation.is_async_generator
        ? (const MalValue *) (generator->activation.async_data + 1)
        : (const MalValue *) (generator + 1);
}

static inline bool mal_generator_owns_register_buffer(const MalGeneratorObject *generator) {
    const MalValue *registers = generator->activation.frame.registers;
    return registers != nullptr && registers != mal_generator_inline_registers(generator);
}

static inline bool mal_generator_owns_frame_buffers(const MalGeneratorObject *generator) {
    return mal_generator_owns_register_buffer(generator) ||
        generator->activation.frame.arguments != nullptr;
}

/** A suspended frame or a queued request now holds storage the finalizer releases. */
static inline void mal_generator_note_owned_storage(MalGeneratorObject *generator) {
    if (mal_generator_owns_frame_buffers(generator) || generator->activation.is_async_generator) {
        mal_heap_cell_needs_finalizer(&generator->object.header);
    }
}

/**
 * After a completed coroutine released its frame, its death needs no finalizer unless
 * an async generator still queues requests or ordinary object state owns storage.
 */
static inline void mal_generator_note_released_storage(MalGeneratorObject *generator) {
    if ((!generator->activation.is_async_generator || generator->activation.async_data->queue_head == nullptr) &&
        !mal_object_finalizes(&generator->object)) {
        mal_heap_cell_owns_nothing(&generator->object.header);
    }
}

/**
 * Leaves a running generator suspended at a yield. Its frame keeps the
 * environment it runs with; `position_entry` is one past the entry of the yield.
 */
static inline void mal_vm_generator_suspend_compiled(
    MalVm *vm, MalGeneratorObject *generator, MalValue yielded, bool delegated_result,
    i32 resume_ip, i32 position_entry
) {
    MalCoroutineActivation *activation = &generator->activation;
    // Snapshot replacement shades its old slots; this independently traced field needs a barrier too.
    mal_gc_write_barrier(activation->yielded_value);
    activation->yielded_value = yielded;
    activation->yielded_result = delegated_result;
    activation->state = MAL_GENERATOR_SUSPENDED_YIELD;
    activation->frame.instruction_pointer = resume_ip;
    activation->frame.compiled_suspend_position_entry = position_entry;
    mal_gc_remember_if_old(&generator->object.header);
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
}

/* The caller publishes the owner and handles completion, including an entry that fails. */
static inline MalValue mal_vm_call_compiled_coroutine(
    MalVm *vm, MalHeapHeader *owner, MalCoroutineActivation *activation,
    const MalFunction *function, MalValue sent_value, i32 resume_mode
) {
    const MalVmFrame *suspended = &activation->frame;
    activation->state = MAL_GENERATOR_EXECUTING;
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    return MAL_OPERATION_PROGRAM_CALL(vm, suspended->callee,
        function->compiled(suspended->this_value, resume_mode, nullptr,
            sent_value, suspended->env, suspended->callee, owner, vm));
}

/*
 * A native synchronous generator carries a plain yield back in its return register.
 * Completion, throws and yield*'s forwarded objects use the activation instead.
 */
static inline bool mal_generator_take_direct_yield(
    MalVm *vm, MalCoroutineActivation *activation, MalValue yielded
) {
    if (yielded == MAL_VALUE_EMPTY || vm->isolate->gc_marking_active) return false;
    activation->yielded_value = MAL_VALUE_UNDEFINED;
    return true;
}

/**
 * Runs compiled code from where its activation suspended up to its next suspension or its
 * end. False when it threw, which completes the activation.
 */
static inline bool mal_vm_enter_compiled_coroutine(
    MalVm *vm, MalHeapHeader *owner, MalCoroutineActivation *activation,
    const MalFunction *function, MalValue sent_value, i32 resume_mode
) {
    activation->frame.function = function;
    mal_vm_call_compiled_coroutine(vm, owner, activation, function, sent_value, resume_mode);
    if (vm->completion.kind != MAL_COMPLETION_THROW) return true;
    activation->state = MAL_GENERATOR_COMPLETED;
    return false;
}

/** Shade the snapshot, return external buffers to the pool, and detach the frame. */
void mal_generator_release_frame(MalVm *vm, MalGeneratorObject *generator);
