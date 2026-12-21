#pragma once

#include "vm.h"

/*
 * Lets process.stdin read fd 0 as a Node stream, chosen as Node's getStdin chooses:
 * a terminal is a tty.ReadStream, a pipe or socket reads like a child's stdout, a file
 * or device goes through fs.ReadStream and a worker gets an empty stream. Its own
 * unit, so only programs that can read `stdin` link node:stream, node:fs and the
 * descriptor reader.
 */
void mal_host_install_process_stdin(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);
