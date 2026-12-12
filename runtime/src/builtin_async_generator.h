#pragma once

#include "./defaults.h"
#include "function_object.h"
#include "value.h"
#include "vm.h"

typedef struct MalVm MalVm;
typedef struct MalGeneratorObject MalGeneratorObject;
typedef struct MalAsyncGeneratorRequest MalAsyncGeneratorRequest;

/**
 * Install the async-iteration intrinsic chain: %AsyncIteratorPrototype% →
 * %AsyncGeneratorPrototype% (next/throw/return) → %AsyncGenerator%
 * (=AsyncGeneratorFunction.prototype) → %AsyncGeneratorFunction%. Requires the
 * well-known symbols, %Function.prototype%, and %Promise%.
 */
void mal_builtin_async_generator_install(MalVm *vm);

/**
 * Drive the async generator's request queue: while a request is pending and the
 * body isn't already running, resume it (or settle directly when completed).
 * Called when a request is enqueued and after each yield/return/throw.
 */
void mal_async_generator_resume_next(MalVm *vm, MalGeneratorObject *agen);

/**
 * Run-loop hooks for an async-generator body activation:
 *  - yield: resolve the front request with { value, done: false }.
 *  - return: complete and resolve the front request with { value, done: true }.
 *  - throw_done: complete and reject the front request with the thrown reason.
 * Each then drives the next queued request.
 */
void mal_async_generator_yield(MalVm *vm, MalGeneratorObject *agen);
void mal_async_generator_return(MalVm *vm, MalGeneratorObject *agen, MalValue value);

/**
 * Yield(v) in an async generator is AsyncGeneratorYield(? Await(v)). The body has
 * suspended at its yield with v as the yielded value; this awaits v, and the await
 * job then yields the fulfillment through mal_async_generator_yield_awaited, or
 * resumes the body at the yield with the rejection as a throw. The body is not
 * resumed between the two steps, where nothing would run.
 */
void mal_async_generator_await_yield(MalVm *vm, MalGeneratorObject *agen);
void mal_async_generator_yield_awaited(MalVm *vm, MalGeneratorObject *agen, MalValue value);

/** Detach the sole private request for direct delivery, or return undefined for normal settlement. */
MalValue mal_async_generator_take_bound_yield(MalVm *vm, MalGeneratorObject *agen);
void mal_async_generator_throw_done(MalVm *vm, MalGeneratorObject *agen, MalValue reason);

/** %AsyncGeneratorPrototype%.next. */
MalValue mal_agen_next(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count, MalValue new_target,
    MalValue callee);

/**
 * Whether `next_method` is an intrinsic next() whose for-await form
 * mal_async_iterator_next_awaited has, so compiled for-await skips that call for
 * other iterators.
 */
static inline bool mal_async_iterator_next_may_bind(const MalVm *vm, MalValue next_method) {
    if (!mal_value_is_native_function_object(next_method)) return false;
    MalNativeFunctionCallback callback =
        mal_native_function_object_callback(mal_value_to_native_function_object(next_method));
    return callback == mal_agen_next || callback == vm->readable_stream_iterator_next ||
        callback == vm->node_stream_iterator_next;
}

/** What mal_async_iterator_next_awaited did with a for-await's next(). */
typedef enum MalAwaitedNextKind : u8 {
    /** Nothing: the loop calls next() itself. */
    MAL_AWAITED_NEXT_DECLINED,
    /** Performed next(); the loop awaits `awaitable`. */
    MAL_AWAITED_NEXT_PERFORMED,
    /** next() threw; the throw is in the completion. */
    MAL_AWAITED_NEXT_THREW,
} MalAwaitedNextKind;

/** A struct rather than an out-parameter, so it comes back in registers. */
typedef struct MalAwaitedNext {
    MalAwaitedNextKind kind;
    /** next()'s result, or EMPTY when the request was bound to the awaiter. */
    MalValue awaitable;
} MalAwaitedNext;

/**
 * A for-await's IteratorNext, for `awaiter` to Await the result at once. Declines
 * unless `next_method` is the intrinsic next() of an async generator, a
 * ReadableStream async iterator or a node:stream async iterator, called on one.
 * Otherwise performs next(). A request bound to `awaiter` leaves EMPTY to await:
 * the loop then suspends without awaiting, and the request's settlement queues its
 * resumption. Binding needs the Promise to have no observer: no Promise hooks or
 * async context, and an Await whose PromiseResolve reads only intact intrinsics.
 */
MalAwaitedNext mal_async_iterator_next_awaited(
    MalVm *vm,
    MalValue next_method,
    MalValue iterator,
    MalHeapHeader *awaiter);

/** Complete the front return request after AsyncGeneratorAwaitReturn settles. */
void mal_async_generator_await_return_complete(
    MalVm *vm,
    MalGeneratorObject *agen,
    bool is_reject,
    MalValue value
);

/** Release pending requests and the VM's cleared request-node pool. */
void mal_async_generator_free_requests(MalVm *vm, MalAsyncGeneratorRequest *requests);
void mal_async_generator_free_request_pool(MalVm *vm);

/** Native request-node allocation counters used by benchmark telemetry. */
u64 mal_async_generator_request_allocation_count(void);
u64 mal_async_generator_request_reuse_count(void);
