#pragma once

#include "runtime_plan_cache.h"

/*
 * Calls a function the compiler component put on its realm's global object, starting the
 * component when it has not run yet. The caller roots the arguments and may collect here.
 * False leaves an exception of the calling realm pending.
 */
bool mal_poc_call_compiler(
    MalVm *vm, const char *binding, const MalValue *args, i32 count, MalValue *result);

/* A plan for the request, reused or compiled, or null with an exception pending. */
MalPortablePlan *mal_poc_compile(MalVm *vm, const MalRuntimeRequest *request, bool *syntax_error);

/* The global binding of the component's module loader; see runtime-compiler.ts. */
#define MAL_POC_MODULE_LOADER_BINDING "__malModuleLoader"

/* What the component's module loader reads the disk and the program with, a `ModuleHost`. */
MalValue mal_poc_module_host(MalVm *vm);
/* Throws the error the component's module loader reported, or returns false for a result. */
bool mal_poc_throw_load_failure(MalVm *vm, MalValue result);
void mal_poc_install_module_loader(MalVm *vm);
