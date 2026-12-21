#pragma once

#include "vm.h"

/*
 * Lets process.stdin read fd 0 as a Node stream, chosen as Node's getStdin chooses:
 * a pipe or socket reads like a child's stdout, a file or device through
 * fs.ReadStream, a worker gets an empty stream and a terminal keeps the plain
 * emitter. Its own unit, so only programs that can read `stdin` link node:stream,
 * node:fs and the pipe reader.
 */
void mal_host_install_process_stdin(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);
