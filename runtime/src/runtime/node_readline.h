#pragma once

#include "vm.h"

void mal_host_install_node_readline(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch);

/* Node's internal readline Interface, the parent of node:readline's and
 * node:readline/promises's Interfaces without their question(), as FileHandle.readLines()
 * returns it. Undefined with a pending throw when installing it fails. */
MalValue mal_node_readline_interface(MalVm *vm);

void mal_host_install_node_readline_promises(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch);

MalValue mal_node_readline_cursor_to(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue new_target, MalValue callee);
MalValue mal_node_readline_move_cursor(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue new_target, MalValue callee);
MalValue mal_node_readline_clear_line(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue new_target, MalValue callee);
MalValue mal_node_readline_clear_screen_down(MalVm *vm, MalValue self, const MalValue *args,
    i32 argc, MalValue new_target, MalValue callee);
