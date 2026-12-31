#pragma once

#include "value.h"

typedef struct MalVm MalVm;

/** Instantiates image data in the active realm with its own mutable objects. */
MalValue mal_module_data_materialize(
    MalVm *vm, MalValue source, const MalValue *inputs, u32 input_count);

/** Reads a dense literal plan directly into the intrinsic collection after checking its protocol. */
MalValue mal_module_data_collection(MalVm *vm, MalValue source, bool map);
