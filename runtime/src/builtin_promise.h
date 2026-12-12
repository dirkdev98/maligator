#pragma once

#include "./defaults.h"
#include "function_object.h"
#include "value.h"

typedef struct MalVm MalVm;
typedef struct MalGeneratorObject MalGeneratorObject;

/**
 * Install the Promise constructor and prototype. Requires the well-known
 * symbols (@@species, @@toStringTag) and %Function.prototype%.
 */
void mal_builtin_promise_install(MalVm *vm);

/**
 * NewPromiseCapability(C): create a promise via constructor C and capture its
 * resolving functions. For the built-in Promise this allocates directly; for a
 * subclass it constructs C with a capabilities executor. Returns false with a
 * pending throw on failure (C not a constructor, or resolve/reject not
 * callable after construction).
 *
 * Exposed for the async/await driver, which builds a result capability per
 * async function activation.
 */
bool mal_promise_new_capability(
    MalVm *vm,
    MalValue constructor,
    MalValue *out_promise,
    MalValue *out_resolve,
    MalValue *out_reject
);

/**
 * Allocate the compact capability used only by native Promise machinery.
 * `resolve` is the target Promise and `reject` is its intrinsic constructor;
 * reaction jobs recognize that pair and settle the Promise directly.
 */
void mal_promise_new_direct_capability(
    MalVm *vm,
    MalValue *out_promise,
    MalValue *out_resolve,
    MalValue *out_reject
);

MalValue mal_promise_capability_target(MalValue resolve);

/**
 * Create a resolving-function pair (CreateResolvingFunctions) for an existing
 * promise value: the two functions share one [[AlreadyResolved]] guard.
 */
void mal_promise_create_resolving(
    MalVm *vm,
    MalValue promise,
    MalValue *out_resolve,
    MalValue *out_reject
);

/**
 * Settle a bare exact-intrinsic Promise without first materializing its
 * resolving functions. `constructor` is the target realm's %Promise%
 * constructor; direct .then capabilities retain it in their reaction/job
 * payload, while intrinsic statics/await/async results pass the current one.
 */
void mal_promise_settle_direct(
    MalVm *vm,
    MalValue promise,
    MalValue constructor,
    bool is_reject,
    MalValue argument
);

/** Run one guarded Promise combinator element in its original microtask position. */
void mal_promise_combinator_continue(
    MalVm *vm, MalValue state, u32 index, bool is_reject, MalValue argument);

/** Process-wide counters exposed through MAL_PROMISE_STATS. */
u64 mal_promise_direct_capability_count(void);
u64 mal_promise_direct_fallback_pair_count(void);
u64 mal_promise_direct_intrinsic_creation_count(void);
u64 mal_promise_direct_async_result_count(void);

/** Record creation of a bare async-function result Promise. */
void mal_promise_note_direct_async_result(void);

/**
 * PromiseResolve(%Promise%, value): if value is already a native Promise return
 * it, otherwise wrap it in a resolved promise. Returns false with a pending
 * throw on failure. Used by the async/await driver to normalize an awaited
 * value before attaching resumption reactions.
 */
bool mal_promise_resolve_value(MalVm *vm, MalValue value, MalValue *out_promise);

/**
 * A primitive's intrinsic resolved Promise can stay virtual when only an
 * immediate Await consumes it. The protector also rules out constructor getters
 * that Await would otherwise observe on the intermediate Promise.
 */
bool mal_promise_can_elide_await_resolve(
    MalVm *vm, MalNativeFunctionCallback entry, MalValue receiver, MalValue value);

/**
 * Register a typed async-function continuation against an intrinsic Promise.
 * The caller must first normalize the awaited value with
 * mal_promise_resolve_value. Settlement queues a direct await job rather than
 * allocating callable fulfillment/rejection closures.
 */
void mal_promise_perform_await(
    MalVm *vm,
    MalValue promise,
    MalHeapHeader *state
);

/**
 * Settle a Promise that was awaited before it was ever made: a coroutine that
 * awaited it outside any async context and with no Promise hooks, so the
 * Promise had no other observer. A plain resolution queues the coroutine's await
 * job directly; a thenable materializes the Promise, so Resolve reads `then` as
 * usual. `constructor` is the Promise's realm anchor, as for direct settlement.
 */
void mal_promise_settle_awaiter(
    MalVm *vm,
    MalHeapHeader *awaiter,
    MalValue constructor,
    bool is_reject,
    MalValue argument
);

/** Queue a bound for-await's done:false result without materializing the result object. */
bool mal_promise_try_settle_iterator_value(MalVm *vm, MalHeapHeader *awaiter, MalValue value);

/**
 * The Promise a coroutine awaited before it was ever made, as
 * mal_promise_settle_awaiter's: made pending now, in `constructor`'s realm, with
 * the coroutine's await reaction registered as if it had awaited it then.
 */
MalValue mal_promise_new_awaited(MalVm *vm, MalHeapHeader *awaiter, MalValue constructor);

/** Register the typed continuation used by AsyncGeneratorAwaitReturn. */
void mal_promise_perform_async_generator_return(
    MalVm *vm,
    MalValue promise,
    MalGeneratorObject *generator
);

/** Register the typed continuation used by AsyncFromSyncIterator. */
void mal_promise_perform_async_from_sync(
    MalVm *vm,
    MalValue promise,
    MalValue sync_iterator,
    bool done,
    bool close_on_rejection,
    MalValue result_promise,
    MalValue realm_anchor
);

/** Register the value-discarding continuation used by async disposal. */
void mal_promise_perform_async_dispose(
    MalVm *vm,
    MalValue promise,
    MalValue result_promise,
    MalValue realm_anchor
);

/** Register the typed continuation used by DisposeResources. */
void mal_promise_perform_dispose_resources(
    MalVm *vm,
    MalValue promise,
    MalValue stack,
    MalValue result_promise,
    MalValue realm_anchor
);

/**
 * PerformPromiseThen on a Promise value: register on_fulfilled / on_rejected
 * (callables, or undefined for the default pass-through/rethrow) against an
 * optional result capability (pass undefined cap functions for none).
 */
void mal_promise_perform_then(
    MalVm *vm,
    MalValue promise,
    MalValue on_fulfilled,
    MalValue on_rejected,
    MalValue cap_resolve,
    MalValue cap_reject
);

/**
 * Adopt an exact native Promise without invoking captured_then when its
 * constructor/species proof still holds at job execution time. Returns false
 * when the caller must invoke captured_then with materialized callbacks.
 */
bool mal_promise_try_perform_native_adoption(
    MalVm *vm,
    MalValue captured_then,
    MalValue source,
    MalValue target,
    MalValue target_constructor
);
