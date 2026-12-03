#pragma once

#include "vm.h"

void mal_node_queue_warning(MalVm *vm, MalValue message, MalValue name);
MalValue mal_node_new_warning(MalVm *vm, MalValue message, MalValue name);
void mal_node_schedule_warning(MalVm *vm, MalValue warning, bool throw_deprecation);
void mal_node_install_warning_listener(MalVm *vm, MalValue process);
