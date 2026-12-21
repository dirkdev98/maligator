#pragma once

#include "vm.h"

/*
 * Makes tty.ReadStream a Readable over its terminal, read on demand like
 * process.stdin on a pipe. Its own unit, so only programs that can reach
 * tty.ReadStream or process.stdin link the stream machinery; see
 * mal_node_tty_set_reading.
 */
void mal_host_install_node_tty_reading(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);
