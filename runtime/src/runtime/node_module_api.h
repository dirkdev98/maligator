#pragma once

#include "vm.h"

void mal_host_install_node_module(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch);

void mal_host_install_import_meta(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);

/**
 * Gives `require` its `resolve`, and its `cache` in a program that loads modules from the
 * disk. `parent` is the module object it belongs to, and `from` whom the loader resolves for.
 */
MalValue mal_node_module_add_require_resolve(
    MalVm *vm, MalValue require, MalValue directory, MalValue filenames, MalValue parent, MalValue from);

/** The directories `require` searches from `directory`, nearest first. */
MalValue mal_node_module_paths(MalVm *vm, MalValue directory);

/** The directories every `require` searches after those. */
MalValue mal_node_module_global_paths(MalVm *vm);

/** Throws for a native addon, which a compiled program cannot load. */
void mal_node_module_throw_addon(MalVm *vm, MalValue path);

/** Why a request fails that finds a file on the disk. */
#define MAL_NODE_MODULE_NOT_IN_PROGRAM \
    ": the program does not contain it. Set engine.eval to load modules from the disk while it runs."

/**
 * Throws for a `require` of the module object `parent` that the program has no module for.
 * `resolve` is its `require.resolve`, which tells what the disk has instead.
 */
void mal_node_module_require_miss(MalVm *vm, MalValue id, MalValue resolve, MalValue parent);

/**
 * Throws what the module system reports. Node's own errors show their code in `String(error)`
 * and in the stack. MODULE_NOT_FOUND and ERR_DLOPEN_FAILED come from elsewhere and don't.
 */
void mal_node_module_throw(MalVm *vm, MalIntrinsic prototype, MalString *message, const char *code);

/** Throws for a request no module answers, with the specifier as the program wrote it. */
void mal_node_module_throw_not_found(MalVm *vm, MalString *id, const char *code);

/* Throws for an id under `node:` that Node has no module for; false for any other id. */
bool mal_node_module_throw_unknown_builtin(MalVm *vm, MalString *id);

/** Resolves an import from a file URL. The caller owns the returned path. */
char *mal_node_resolve_import_path(MalVm *vm, MalString *specifier, MalString *base, MalValue conditions);
