#pragma once

#include "vm.h"

/* Install node:zlib over the Rust codec backend. */
void mal_host_install_node_zlib(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch);
