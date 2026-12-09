#pragma once

#include "vm.h"

/* node:zlib installers over the Rust backend: every codec, all but Zstandard
 * (which links libzstd), the deflate and Brotli decoders, and those decoders
 * with Zstandard's. */
void mal_host_install_node_zlib(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch);
void mal_host_install_node_zlib_without_zstd(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);
void mal_host_install_node_zlib_decoders(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);
void mal_host_install_node_zlib_zstd_decoders(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);
