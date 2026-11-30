#pragma once

#include "vm.h"

/* querystring.parse(text) with the default separators and decoder. */
MalValue mal_node_querystring_parse(MalVm *vm, MalValue text);

/* querystring.stringify(object) with the default separators and encoder. */
MalValue mal_node_querystring_stringify(MalVm *vm, MalValue object);

void mal_host_install_node_querystring(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch);
