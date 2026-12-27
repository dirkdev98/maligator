#pragma once

#include "vm.h"

char **mal_process_environ(void);
void mal_process_define_env(MalVm *vm, MalObject *process);
