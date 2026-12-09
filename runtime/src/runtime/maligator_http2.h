#pragma once

#include "vm.h"

/** Install `maligator:internal/http2`, the session layer under `node:http2`. */
void mal_host_install_maligator_internal_http2(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch);
