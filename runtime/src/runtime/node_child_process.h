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
 * A Readable over a descriptor no child owns, such as process.stdin, built like a
 * child's stdout: it reads only on demand, so a program that never consumes it does
 * not hold the process open, and stops reading when paused. An `owned` descriptor is
 * closed when the stream ends or is destroyed, or when building it fails; any other
 * stays open, as libuv never closes stdio. `new_target` is the constructor whose
 * prototype the stream gets, undefined for Readable, and a negative
 * `high_water_mark` keeps Readable's default.
 */
MalValue mal_node_fd_readable(
    MalVm *vm, int fd, bool owned, MalValue new_target, i32 high_water_mark);

/* ref() and unref() of such a stream: whether its pending read keeps the event loop
 * alive. A stream that no longer reads ignores it. */
void mal_node_fd_readable_set_referenced(MalVm *vm, MalValue stream, bool referenced);
