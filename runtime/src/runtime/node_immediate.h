#pragma once

#include "vm.h"

typedef struct MalObject MalObject;

/* Install and tear down the Node setImmediate/clearImmediate global queue. */
void mal_node_immediates_install(MalVm *vm, MalObject *global_this);
void mal_node_immediates_free(MalVm *vm);
/* Schedule a native callback in the Node check phase without publishing globals. */
bool mal_node_schedule_immediate(MalVm *vm, MalValue callback);
MalValue mal_node_schedule_immediate_handle(MalVm *vm, MalValue callback);
void mal_node_clear_immediate_handle(MalVm *vm, MalValue handle);
