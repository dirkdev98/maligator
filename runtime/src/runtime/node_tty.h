#pragma once

#include "vm.h"

/* Native node:tty installer. The compiler references this symbol only when a
 * reached host-module export survives DCE. */
void mal_host_install_node_tty(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch);

/*
 * How a tty.ReadStream reads its terminal. node:tty links no stream code: the
 * installer of a program that can reach tty.ReadStream or process.stdin registers
 * this before node:tty installs. Without it a ReadStream is a plain object with the
 * terminal's `fd`, `isTTY`, `isRaw` and setRawMode.
 */
typedef struct MalNodeTtyReading {
    /* What ReadStream.prototype inherits from: Readable.prototype. */
    MalValue (*prototype_parent)(MalVm *vm);
    /* A Readable over terminal `fd`, with the prototype of constructor `new_target`. */
    MalValue (*open)(MalVm *vm, int fd, MalValue new_target);
    /* ref() and unref(): whether the stream's pending read keeps the event loop alive. */
    void (*set_referenced)(MalVm *vm, MalValue stream, bool referenced);
} MalNodeTtyReading;

void mal_node_tty_set_reading(const MalNodeTtyReading *reading);

/* `new tty.ReadStream(fd)` with node:tty's own export, as Node builds process.stdin
 * on a terminal. */
MalValue mal_node_tty_read_stream(MalVm *vm, int fd);

MalValue mal_node_fd_stream_write(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue new_target, MalValue callee);
void mal_node_tty_define_cursor_methods(MalVm *vm, MalObject *stream);
