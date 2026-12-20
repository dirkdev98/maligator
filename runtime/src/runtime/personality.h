#pragma once

#include "vm.h"

/*
 * The host personalities a compiled image lists first in its install table, so a
 * program links only its own: the web one for web use, the Node and web one, which
 * adds immediates and Node's console and host behaviour, for Node use. Each applies
 * once per isolate: a personality the driver already applied wins, except that the
 * Node one replaces an earlier web one.
 */
void mal_host_install_web_personality(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);
void mal_host_install_node_web_personality(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);
void mal_host_install_node_console_hooks(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);

/** Combine an image's personality with the earlier images' selection. */
MalHostInstaller mal_runtime_image_personality(
    const MalRuntimeImage *program, MalHostInstaller selected);
