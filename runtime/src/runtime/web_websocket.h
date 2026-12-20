#pragma once

#include "vm.h"

/*
 * Defines WebSocket, MessageEvent and CloseEvent on the global object, and on
 * `module` unless it is null.
 */
void mal_web_websocket_install(MalVm *vm, MalObject *module);

/* The WebSocket global and its event classes without node:http. */
void mal_host_install_web_websocket(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);
