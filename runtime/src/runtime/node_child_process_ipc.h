#pragma once

#include "vm.h"

// Opening transfers ownership of fd, including when registration fails.
bool mal_ipc_open(MalVm *vm, MalValue target, int fd, bool *parent_disconnect);
void mal_ipc_inherit(MalVm *vm, MalValue process);
void mal_ipc_process_listeners_changed(MalVm *vm, MalValue process);
void mal_ipc_dispose(MalVm *vm, MalValue target);
// The IPC endpoints share one host drain with ChildProcess when that module is installed.
void mal_ipc_register_child_drain(bool (*drain)(MalVm *vm));
bool mal_ipc_peer_exited(MalVm *vm, MalValue target);
