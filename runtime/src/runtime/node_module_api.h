#pragma once

#include "vm.h"

void mal_host_install_node_module(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch);

void mal_host_install_import_meta(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);

MalValue mal_node_module_add_require_resolve(
    MalVm *vm, MalValue require, MalValue directory, MalValue filenames);
