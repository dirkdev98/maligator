#pragma once

#include "vm.h"

MalValue mal_node_current_directory(MalVm *vm);
void mal_node_invalidate_cwd(void);
