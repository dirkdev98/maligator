#pragma once

#include "vm.h"

/* Lets node:http hand a connection to an 'upgrade' or 'connect' listener. Runs before node:http
 * installs, and needs node:net. */
void mal_host_install_node_http_sockets(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);
