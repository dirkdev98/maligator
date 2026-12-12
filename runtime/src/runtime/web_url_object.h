#pragma once

#include "heap.h"
#include "heap_string.h"
#include "object.h"
#include "value.h"

typedef struct MalUrlSearchParamsObject MalUrlSearchParamsObject;

typedef enum MalUrlSearchParamsIteratorKind : u8 {
    MAL_URL_SEARCH_PARAMS_ITERATOR_ENTRIES,
    MAL_URL_SEARCH_PARAMS_ITERATOR_KEYS,
    MAL_URL_SEARCH_PARAMS_ITERATOR_VALUES,
} MalUrlSearchParamsIteratorKind;

typedef struct MalUrlObject {
    MalObject object;
    MalObjectStorage object_storage;
    void *handle; // ada_url::Url, from mal_url_parse; freed by mal_url_free
    // The URL handle owns the query until the first searchParams read. Both objects
    // then trace each other so either one can keep the live association alive.
    MalUrlSearchParamsObject *search_params;
} MalUrlObject;

typedef struct MalUspPair {
    MalString *name;
    MalString *value;
} MalUspPair;

struct MalUrlSearchParamsObject {
    MalObject object;
    MalObjectStorage object_storage;
    MalUspPair *pairs;
    i32 count;
    i32 cap;
    MalUrlObject *url;
    // The list's serialization until the list next changes; null when not yet built.
    MalString *serialized;
};

typedef struct MalUrlSearchParamsIteratorObject {
    MalObject object;
    MalObjectStorage object_storage;
    MalUrlSearchParamsObject *params;
    u64 index;
    MalUrlSearchParamsIteratorKind kind;
} MalUrlSearchParamsIteratorObject;

typedef struct MalVm MalVm;

/* Serialize the URLSearchParams list without running a user-supplied toString. */
MalValue mal_url_search_params_serialized(MalVm *vm, MalUrlSearchParamsObject *params);

/** Request URL records retain the resolved entry across subsequent revocation. */
MalValue mal_blob_url_resolve(MalVm *vm, MalString *input);
/** Node buffer looks up the opaque pathname, ignoring the query and fragment. */
MalValue mal_blob_url_resolve_node(MalVm *vm, MalString *input);

/* Install URL + URLSearchParams on globalThis (host entry only). */
void mal_url_install(MalVm *vm, MalObject *global_this);
