#pragma once

#include "vm.h"

/* Install the complete node:fs module for default and dynamic imports. */
void mal_host_install_node_fs(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch
);

/** Host installer for the promise-based filesystem submodule. */
void mal_host_install_node_fs_promises(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch
);

/* fs.ReadStream over a descriptor the stream must not close, as Node reads process.stdin
 * from a file. Like FileHandle's streams it ignores a patched node:fs. */
MalValue mal_node_fs_descriptor_read_stream(MalVm *vm, int fd);
