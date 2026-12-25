#pragma once

#include "mal_poc.h"
#include "vm.h"

/*
 * What the loader of modules from the disk (module_loader.c) needs of the program's module
 * graph in pack_main.c. All of it runs in the program's initial realm, whose globals hold
 * the graph.
 */

/** A module the loader adds; see `LoadedModule` in module-loader.ts for the graph's encoding. */
typedef struct MalPocAddedModule {
    /* A function, or undefined for a module that runs nothing. */
    MalValue body;
    /* A dense array of the modules it requests. */
    MalValue requests;
} MalPocAddedModule;

/** The number of modules, which is the index of the next one added. */
i32 mal_poc_graph_count(MalVm *vm);
/**
 * Adds a module without exports yet and returns its namespace. The caller fills that
 * before any code can see it.
 */
MalValue mal_poc_graph_add(MalVm *vm, MalPocAddedModule module);
/** The namespace of a module, or its deferred one. */
MalValue mal_poc_graph_namespace(MalVm *vm, i32 module, bool deferred);
/** The namespace of a built-in the program can use, and its module in the graph or -1. */
MalValue mal_poc_graph_builtin(MalVm *vm, MalString *name, i32 *module);
/** The files the program holds, by absolute path: a namespace, or why it did not link. */
MalObject *mal_poc_graph_files(MalVm *vm);
MalValue mal_poc_graph_conditions(MalVm *vm);
/** The path of the program's entry. The caller frees it. */
char *mal_poc_graph_entry_path(MalVm *vm);
/** The module cell that `function`'s code reads at `slot`, which lives as long as that code. */
const MalValue *mal_poc_graph_cell(MalVm *vm, MalValue function, i32 slot);
/** Initializes such a cell. */
void mal_poc_graph_set_cell(MalVm *vm, MalValue function, i32 slot, MalValue value);
/** The module a namespace belongs to, or -1. */
i32 mal_poc_graph_index(MalVm *vm, MalValue namespace);
/** The absolute path, where the program was built, of a file its image names by `id`. */
MalValue mal_poc_graph_path(MalVm *vm, MalValue id);
/** `require` of a module of the graph; `path` names it in errors. */
MalValue mal_poc_graph_require(MalVm *vm, MalValue namespace, MalValue path, MalValue parent);
/** `require` of the program's own module at `path`. False when it holds none there. */
bool mal_poc_graph_require_file(MalVm *vm, MalValue path, MalValue parent, MalValue *exports);
