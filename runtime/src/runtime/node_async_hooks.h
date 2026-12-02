#pragma once

#include "vm.h"

MalValue mal_node_async_resource_class(MalVm *vm);

void mal_async_define_resource_class(MalVm *vm, MalValue prototype, const char *name,
                                     i32 arity, MalNativeFunctionCallback construct);

/* The callback in a running tick stands in for its resource until user code observes it. */
MalValue mal_node_tick_resource(MalVm *vm, MalAsyncExecution execution);

/* Native node:async_hooks installer. The compiler references this symbol only
 * when the curated AsyncLocalStorage / AsyncResource exports survive DCE. */
void mal_host_install_node_async_hooks(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch);
