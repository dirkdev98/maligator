#pragma once

#include "portable_executor.h"

#include "builtin_eval.h"

#include <stdio.h>

/* What runtime-compiled code was written as, which selects the compiler's parse goal. */
typedef enum MalRuntimeGoal {
    /* Indirect eval and ShadowRealm evaluation: a Script in the global scope. */
    MAL_RUNTIME_GOAL_EVAL,
    /* Direct eval inside the caller's scope, which its layout describes. */
    MAL_RUNTIME_GOAL_DIRECT_EVAL,
    /* A global Script, whose lexical declarations enter the global environment. */
    MAL_RUNTIME_GOAL_SCRIPT,
    /* A dynamic function of the request's kind. */
    MAL_RUNTIME_GOAL_FUNCTION,
    /* The wrapper of a CommonJS file, which its image names. */
    MAL_RUNTIME_GOAL_COMMONJS,
} MalRuntimeGoal;

/*
 * Everything a runtime compilation reads besides the executable's own policies, which
 * are fixed for the process: the primordials and realms policies, root maps, and the
 * compiler and ABI the component was built with. The compiler receives exactly these
 * fields, so equal requests compile to the same plan. A plan holds no realm, importer
 * or binding value; registration binds those anew.
 */
typedef struct MalRuntimeRequest {
    MalRuntimeGoal goal;
    /* Functions only. */
    MalDynamicFunctionKind kind;
    /* The source, or a function's body. */
    MalValue text;
    /* Functions: the joined parameter list, kept apart from the body. CommonJS: the file's
     * path. Otherwise undefined. */
    MalValue parameters;
    /* Direct eval: the caller's scope layout, which also carries its strictness,
     * syntactic context and private names. Otherwise undefined. */
    MalValue layout;
    /* The code may run where a global name means something else than the built-in it
     * names, although the executable locks its own primordials. */
    bool shadowed_primordials;
} MalRuntimeRequest;

/*
 * The plans an isolate compiled at run time, kept for reuse within that isolate only.
 * Entries and retained bytes are bounded; an entry holds one plan reference and copies
 * of its key's code units, so evicting it never frees a plan a registration still runs.
 * All of it counts toward the isolate's heap budget.
 */
typedef struct MalRuntimePlanCache MalRuntimePlanCache;

/*
 * A cache sized by `MAL_EVAL_PLAN_CACHE` (`off` or a number of plans) and the VM's heap
 * limit, or null when allocation fails. With `MAL_EVAL_PLAN_CACHE_STATS=1` it reports its
 * counters on stderr when freed, or when its thread exits the process first.
 */
MalRuntimePlanCache *mal_runtime_plan_cache_new(MalVm *vm);
void mal_runtime_plan_cache_free(MalRuntimePlanCache *cache);

/* A retained plan for `request`, or null when the caller must compile. Allocates nothing on the heap. */
MalPortablePlan *mal_runtime_plan_cache_find(MalRuntimePlanCache *cache, const MalRuntimeRequest *request);

/* Records a compilation, and keeps its plan when one was produced and fits. */
void mal_runtime_plan_cache_compiled(
    MalRuntimePlanCache *cache, const MalRuntimeRequest *request, MalPortablePlan *plan);

/* Drops every entry, as memory pressure asks before the heap is judged over its limit. */
void mal_runtime_plan_cache_trim(MalRuntimePlanCache *cache);

/* Writes the cache's counters as one line of JSON. */
void mal_runtime_plan_cache_print(const MalRuntimePlanCache *cache, FILE *stream);
