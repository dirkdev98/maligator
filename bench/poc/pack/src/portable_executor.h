#pragma once

#include "mal_poc.h"

#include <stddef.h>

typedef struct MalPortablePlan MalPortablePlan;
typedef struct MalPortableBinding MalPortableBinding;

/* Decodes and links an image once. The result owns everything it reads at execution. */
const char *mal_portable_plan_load(const uint8_t *bytes, size_t size, MalPortablePlan **plan);
void mal_portable_plan_release(MalPortablePlan *plan);
bool mal_portable_plan_installer(const MalPortablePlan *plan, uint32_t index);
const uint8_t *mal_portable_plan_assets(const MalPortablePlan *plan);

/* Startup rows are numbered by the pack. The process owns the resulting binding. */
const MalPortableBinding *mal_portable_prepare_startup(MalPortablePlan *plan, MalPocLaunch *launch);

/* A successful registration is a GC root token. Publish it in the requesting VM
 * before a safepoint if the binding will be used later. */
const char *mal_portable_register(
    MalVm *vm, MalPortablePlan *plan, MalPortableBinding **binding, MalValue *registration);
MalValue mal_portable_run(MalVm *vm, const MalPortableBinding *binding);
MalValue mal_portable_run_with_environment(MalVm *vm, const MalPortableBinding *binding,
    const MalValue *args, int32_t count);
