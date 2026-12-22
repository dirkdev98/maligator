#pragma once

#include "mal_poc.h"

#include <stddef.h>

typedef struct MalPortablePlan MalPortablePlan;
typedef struct MalPortableBinding MalPortableBinding;

/*
 * Decodes and links an image once. The result owns everything it reads at execution.
 * A plan with an `owner` counts toward that isolate's heap budget until its last
 * reference is released, and registers only there; a null owner leaves a plan the
 * process shares uncharged.
 */
const char *mal_portable_plan_load(
    const uint8_t *bytes, size_t size, MalVm *owner, MalPortablePlan **plan);
void mal_portable_plan_retain(MalPortablePlan *plan);
void mal_portable_plan_release(MalPortablePlan *plan);
/* The memory a loaded plan holds, which its owner is charged. */
size_t mal_portable_plan_bytes(const MalPortablePlan *plan);
bool mal_portable_plan_installer(const MalPortablePlan *plan, uint32_t index);
/* Whether the program links every installer the plan's code needs. */
bool mal_portable_plan_available(const MalPortablePlan *plan);
const uint8_t *mal_portable_plan_assets(const MalPortablePlan *plan);

/* Startup rows are numbered by the pack. The process owns the resulting binding. */
const MalPortableBinding *mal_portable_prepare_startup(MalPortablePlan *plan, MalPocLaunch *launch);

/* A successful registration is a GC root token. Publish it in the requesting VM
 * before a safepoint if the binding will be used later. */
const char *mal_portable_register(
    MalVm *vm, MalPortablePlan *plan, MalPortableBinding **binding, MalValue *registration);
/*
 * Registers a plan whose code may also create module namespaces, which belong to the
 * registration (mal_poc_registered_namespace). Their exports read the registration's
 * module cells, so the caller keeps the registration as long as any of them.
 */
const char *mal_portable_register_module(
    MalVm *vm, MalPortablePlan *plan, MalPortableBinding **binding, MalValue *registration);
/* The row of the plan's entry function, whose file names the entry module. */
const MalPocDefinition *mal_portable_entry_definition(const MalPortableBinding *binding);
MalValue mal_portable_run(MalVm *vm, const MalPortableBinding *binding);
MalValue mal_portable_run_with_environment(MalVm *vm, const MalPortableBinding *binding,
    const MalValue *args, int32_t count);
