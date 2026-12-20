#pragma once

#include "intrinsics.h"

typedef enum MalDisposeKind : u8 {
    MAL_DISPOSE_SYNC,
    MAL_DISPOSE_ASYNC,
    MAL_DISPOSE_ASYNC_FROM_SYNC,
} MalDisposeKind;

typedef struct MalDisposableResource {
    MalValue resource_value;
    MalValue dispose_method;
    MalDisposeKind kind;
} MalDisposableResource;

typedef struct MalDisposableStackObject {
    MalObject object;
    MalObjectDeferredStorage object_storage;
    MalDisposableResource *resources;
    usize resource_count;
    usize resource_capacity;
    bool disposed;
    bool async;
    bool has_async_resource;
    bool async_has_error;
    bool async_needs_await;
    bool async_has_awaited;
    MalValue async_error;
    MalValue async_result_promise;
    MalValue async_realm_anchor;
} MalDisposableStackObject;

void mal_builtin_disposable_stack_install(MalVm *vm);

MalValue mal_dispose_capability_new(MalVm *vm);
MalValue mal_dispose_capability_add(MalVm *vm, MalValue capability, MalValue value, bool async);
MalValue mal_dispose_capability_sync(MalVm *vm, MalValue capability, bool has_error, MalValue error);

/* Returns the next value to await, or Empty after delivering the final completion. */
MalValue mal_dispose_capability_step(MalVm *vm, MalValue capability, bool has_error, MalValue error);

void mal_disposable_stack_async_resume(
    MalVm *vm,
    MalValue stack,
    MalValue result_promise,
    MalValue realm_anchor,
    bool is_reject,
    MalValue argument
);
