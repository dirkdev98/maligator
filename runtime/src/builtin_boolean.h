#pragma once

#include "./defaults.h"

typedef struct MalVm MalVm;

/**
 * Create the Boolean constructor and install the Boolean builtins on
 * %Boolean.prototype%.
 */
void mal_builtin_boolean_install(MalVm *vm);
