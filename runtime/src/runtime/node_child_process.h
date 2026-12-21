#pragma once

#include "./defaults.h"

#include "value.h"

typedef struct MalVm MalVm;
typedef struct MalHostInstallSlot MalHostInstallSlot;
typedef struct MalHostLaunchContext MalHostLaunchContext;

void mal_host_install_node_child_process(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch
);

/*
 * process.stdin over the pipe or socket the process inherited on fd 0, built like a
 * child's stdout: a Readable that reads only on demand, stops reading when paused and
 * leaves the descriptor open when it ends or is destroyed. One per isolate.
 */
MalValue mal_node_stdin_pipe_readable(MalVm *vm);
