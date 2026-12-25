#pragma once

#include "vm.h"

/*
 * Loading modules from the disk while a program runs. A program with the runtime compiler
 * sets `vm->module_loader`; any other holds every module it can load. `from` names who
 * requests: a file the loader read by its URL, a module the program holds by its path, or
 * null or undefined for code that belongs to no module. All of these throw what Node throws.
 */
typedef struct MalModuleLoader {
    /** The exports `require(request)` returns to the module object `parent`. */
    MalValue (*require)(MalVm *vm, MalValue request, MalValue from, MalValue parent);
    /** The namespace `import(request)` evaluates; `type` is the import attribute's. */
    MalValue (*import)(MalVm *vm, MalValue request, MalValue from, const char *type);
    /** The path `require.resolve` returns, searched from the directories `paths` when that is an array. */
    MalValue (*resolve)(MalVm *vm, MalValue request, MalValue from, MalValue paths);
    /** The URL `import.meta.resolve` returns. */
    MalValue (*resolve_url)(MalVm *vm, MalValue specifier, MalValue from);
    /**
     * The module object `require.cache` holds for a module of the program, by its path
     * there. The other names it is cached by count too, and a change to one of them shows
     * by the entry that differs from `current`.
     */
    MalValue (*cached)(MalVm *vm, MalValue path, MalValue current);
    /** Enters such a module before its code runs, or drops it when its code threw. */
    void (*enter)(MalVm *vm, MalValue path, MalValue module);
    void (*drop)(MalVm *vm, MalValue path);
} MalModuleLoader;

typedef enum MalModuleLoaderSlot {
    /* `require.cache`: module objects by path. */
    MAL_MODULE_LOADER_CACHE,
    /* What module objects inherit `require` and `_compile` from. */
    MAL_MODULE_LOADER_PROTOTYPE,
    /* The evaluation records of the modules appended to the program's graph, in its order. */
    MAL_MODULE_LOADER_RECORDS,
    /* The table of the packages the program's modules come from; see ProgramPackages in facts.ts. */
    MAL_MODULE_LOADER_PACKAGES,
    /* The registrations of ES modules, whose cells the graph reads. */
    MAL_MODULE_LOADER_REGISTRATIONS,
    /* The path on disk that led to a module the program holds, by its path in the program. */
    MAL_MODULE_LOADER_FOUND,
    /* What `require` resolved, by the directory of the importer and the request. */
    MAL_MODULE_LOADER_RESOLVED,
    MAL_MODULE_LOADER_SLOTS,
} MalModuleLoaderSlot;

#if MAL_REALMS
static inline MalValue mal_module_loader_value(const MalVm *vm, MalModuleLoaderSlot slot) {
    return mal_value_to_array_object(vm->module_loader_state)->elements[slot];
}
#endif
