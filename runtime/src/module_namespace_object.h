#pragma once

#include "./defaults.h"
#include "heap_string.h"
#include "object.h"

typedef struct MalVm MalVm;

/**
 * A namespace export reads a VM global or a cell owned by the native pack.
 * The latter is rooted for the lifetime of the isolate.
 */
typedef struct MalModuleNamespaceExport {
    MalString *name;
    i32 slot;
    const MalValue *cell;
    MalValue value;
    bool hoisted;
} MalModuleNamespaceExport;

MalValue mal_module_namespace_read(MalVm *vm, const MalModuleNamespaceExport *entry);

/**
 * An ES Module Namespace exotic object (`import * as ns`). The base object has
 * a null prototype and is non-extensible (so stores/defines/setPrototypeOf fail
 * through the ordinary machinery); the exports below are served as synthetic,
 * non-configurable, enumerable string properties, plus a @@toStringTag of
 * "Module". Exports are sorted by code unit at creation.
 */
typedef struct MalModuleNamespaceObject {
    MalObject object;
    MalObjectDeferredStorage object_storage;
    MalModuleNamespaceExport *exports;
    i32 export_count;
    MalValue init_fn;
    i32 status_slot;
    i32 error_slot;
    i32 record_slot;
    i32 context_slot;
    bool deferred;
} MalModuleNamespaceObject;

void mal_module_namespace_object_init(
    MalHeap *heap,
    MalModuleNamespaceObject *ns,
    MalModuleNamespaceExport *exports,
    i32 export_count
);

MalModuleNamespaceObject *mal_module_namespace_object_new(
    MalHeap *heap,
    MalModuleNamespaceExport *exports,
    i32 export_count
);

void mal_module_namespace_configure_deferred(
    MalModuleNamespaceObject *ns, MalValue init_fn, i32 status_slot, i32 error_slot,
    i32 record_slot, i32 context_slot);

/*
 * A deferred namespace whose module graph its host walks: GetModuleExportsList
 * calls `evaluate` with no arguments, which performs EvaluateModuleSync, the
 * ReadyForSyncExecution check included, and throws when evaluation is not possible
 * or fails. The host only knows the graph's requests, so the check is its own.
 */
void mal_module_namespace_configure_deferred_evaluator(
    MalVm *vm, MalModuleNamespaceObject *ns, MalValue evaluate);

bool mal_module_namespace_ensure_evaluated(
    MalVm *vm,
    MalModuleNamespaceObject *ns
);

/* Calls JavaScript; native callers must root scratch and release only their own GC suppression. */
MalValue mal_module_evaluate(
    MalVm *vm, MalValue init_fn, i32 status_slot, i32 error_slot,
    i32 record_slot, i32 context_slot, i32 parent_slot);

/* A module record's [[Status]], with evaluating-async apart from evaluating. */
typedef enum MalModuleStatus {
    MAL_MODULE_STATUS_LINKED,
    MAL_MODULE_STATUS_EVALUATING,
    MAL_MODULE_STATUS_EVALUATING_ASYNC,
    MAL_MODULE_STATUS_EVALUATED,
} MalModuleStatus;

/*
 * The evaluation record in `slot`. The records of modules a program loads while it runs
 * follow its globals, whose count is fixed; see module_loader.h.
 */
MalValue mal_module_record(const MalVm *vm, i32 slot);

/* What GatherAsynchronousTransitiveDependencies and ReadyForSyncExecution read of a record. */
typedef struct MalModuleRecordState {
    MalModuleStatus status;
    /* IsModuleSCCEvaluated: the module's strongly connected component finished. */
    bool scc_evaluated;
    /* [[EvaluationError]] is set. */
    bool failed;
} MalModuleRecordState;

/*
 * The state of the record `mal_module_evaluate` keeps in a record slot. A slot it
 * has not filled yet holds a linked module.
 */
MalModuleRecordState mal_module_record_state(MalValue record);
