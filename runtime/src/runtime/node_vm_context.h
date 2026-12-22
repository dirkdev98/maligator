#pragma once

#include "vm.h"

#if MAL_REALMS
/** Prepares the isolate for context global objects. Runs before any other thread has one. */
void mal_node_vm_context_register(void);

/**
 * The global object of a node:vm context: `sandbox` answers every access before `global`,
 * the plain global object the context's realm was created with. Neither is copied, so both
 * sides see a change at once.
 */
MalValue mal_node_vm_context_global_new(MalVm *vm, MalValue global, MalValue sandbox);
#endif
