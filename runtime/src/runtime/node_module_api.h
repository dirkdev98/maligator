#pragma once

#include "vm.h"

void mal_host_install_node_module(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch);

void mal_host_install_import_meta(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);

MalValue mal_node_module_add_require_resolve(
    MalVm *vm, MalValue require, MalValue directory, MalValue filenames);

/** Resolves an import from a file URL. The caller owns the returned path. */
char *mal_node_resolve_import_path(MalVm *vm, MalString *specifier, MalString *base, MalValue conditions);
