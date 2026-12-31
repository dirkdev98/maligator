#pragma once

#include "value.h"

typedef struct MalVm MalVm;
typedef struct MalEnv MalEnv;
typedef enum MalModuleDataImageKind {
    MAL_MODULE_IMAGE_REPLACE_EXPORTS,
    MAL_MODULE_IMAGE_VALUE,
} MalModuleDataImageKind;

typedef struct MalModuleDataImage {
    const u8 *bytes;
    usize length;
    const void *references;
    u32 reference_count;
    bool relative_references;
    MalModuleDataImageKind kind;
    MalValue (*closure)(MalVm *vm, const struct MalModuleDataImage *image, u32 reference, MalEnv *captures);
} MalModuleDataImage;

/** Instantiates image data in the active realm with its own mutable objects. */
MalValue mal_module_data_materialize(
    MalVm *vm, MalValue source, const MalValue *inputs, u32 input_count);

/** Instantiates a graph whose bytes remain owned by the loaded program image. */
MalValue mal_module_data_image(MalVm *vm, const MalModuleDataImage *image,
    const MalValue *inputs, u32 input_count);

/** Reads a dense literal plan directly into the intrinsic collection after checking its protocol. */
MalValue mal_module_data_collection(MalVm *vm, MalValue source, bool map);
