#pragma once

#include "./defaults.h"
#include "value.h"

typedef struct MalVm MalVm;
typedef struct MalVmFrame MalVmFrame;
typedef struct MalAsyncFunctionState MalAsyncFunctionState;

/**
 * The async/await driver. ASYNC_START sets up a hidden activation and result
 * promise and hands the promise back to the caller. The body runs until its first
 * AWAIT (or return/throw), and the runtime resumes it when each awaited promise
 * settles: fulfillment resumes with NEXT(value), rejection with THROW(reason),
 * reusing the same resume-mode dispatch the compiler emits for yield.
 */

/** Borrow a completed activation or allocate its hidden suspendable state. */
MalAsyncFunctionState *mal_async_function_state_new(MalVm *vm);

/** Shade and release the activation's malloc-owned frame buffers. */
void mal_async_function_release_frame(MalVm *vm, MalAsyncFunctionState *state);

/**
 * Resolve `awaited` and resume `state` when the promise settles. The caller
 * publishes the snapshot first because promise resolution can resume synchronously.
 */
void mal_async_function_await(MalVm *vm, MalHeapHeader *state, MalValue awaited);

/** Resolve the async function's result promise (its body returned `value`). */
void mal_async_function_settle_return(MalVm *vm, MalAsyncFunctionState *state, MalValue value);

/** Reject the async function's result promise (its body threw `reason`). */
void mal_async_function_settle_throw(MalVm *vm, MalAsyncFunctionState *state, MalValue reason);
