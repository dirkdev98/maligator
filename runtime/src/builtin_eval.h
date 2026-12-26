#pragma once

#include "vm.h"

/**
 * Runtime `eval` / `new Function` (eval Phase 4).
 *
 * Registers the global `eval` function on globalThis. On first use it splices
 * the baked compiler (eval_component.h) into the running VM, then for each call
 * compiles the source through it, splices the result at the current bases, and
 * runs the entry on the interpreter.
 */
void mal_intrinsics_init_eval(MalVm *vm, MalObject *global_this);

/** Evaluates a lone flagless RegExp literal in the current realm when the caller can compile source. */
bool mal_eval_try_regexp_literal(MalVm *vm, MalValue source, MalValue *result);

/**
 * Compile `source` (a JS string value) in global scope, splice it, run it, and
 * return its completion value. Indirect eval and the `Function` constructor body
 * share this. On a parse/compile/runtime throw, sets vm->completion and returns
 * undefined.
 */
MalValue mal_vm_eval_source(MalVm *vm, MalValue source);

/**
 * Compile `source` as a classic script in global scope without running it, and
 * return its spliced entry, or -1 with a pending throw. The entry may be run any
 * number of times, in any realm, with mal_vm_run_script_entry.
 */
i32 mal_vm_compile_script(MalVm *vm, MalValue source);

/** Run a mal_vm_compile_script entry in the current realm and return its completion value. */
MalValue mal_vm_run_script_entry(MalVm *vm, i32 entry);

/**
 * Which dynamic-function constructor is assembling source. It selects the wrapper
 * keyword, so the body parses in the right context (yield and await allowed).
 */
typedef enum {
    MAL_DYNAMIC_FUNCTION_NORMAL,          // Function          → (function anonymous ...)
    MAL_DYNAMIC_FUNCTION_GENERATOR,       // GeneratorFunction → (function* anonymous ...)
    MAL_DYNAMIC_FUNCTION_ASYNC,           // AsyncFunction     → (async function anonymous ...)
    MAL_DYNAMIC_FUNCTION_ASYNC_GENERATOR, // AsyncGeneratorFunction → (async function* anonymous ...)
} MalDynamicFunctionKind;

/** What a dynamic import resolves against in a script the embedder compiles. */
typedef enum {
    /** Nothing, so every import rejects. */
    MAL_SCRIPT_LOADER_NONE,
    /** The host's built-in modules only: the script has no location to resolve a path from. */
    MAL_SCRIPT_LOADER_HOST,
    /** The script that is running. */
    MAL_SCRIPT_LOADER_CALLER,
} MalScriptLoader;

#if MAL_REALMS
/** The collection interval `MAL_EVAL_GC_STRESS_INTERVAL` sets while the compiler runs, or 0. */
i32 mal_eval_compiler_stress_interval(void);

typedef enum {
    MAL_SHADOW_REALM_EVAL_FAILURE_NONE,
    MAL_SHADOW_REALM_EVAL_FAILURE_CALLER_PARSE,
    MAL_SHADOW_REALM_EVAL_FAILURE_CALLER_POLICY,
    MAL_SHADOW_REALM_EVAL_FAILURE_SANITIZE,
} MalShadowRealmEvalFailure;

/**
 * Compiles source text at run time. A host that links the runtime compiler sets
 * `vm->runtime_source`, and every entry point below then goes through it. The results
 * follow the function each member stands in for.
 */
typedef struct MalRuntimeSourceHooks {
    MalValue (*eval)(MalVm *vm, MalValue source);
    MalCompletion (*script)(MalVm *vm, MalRealm *realm, MalValue source, MalScriptLoader loader);
    /**
     * Compiles a script without running it, so its early errors surface now and in the
     * current realm. False with a pending throw.
     */
    bool (*check_script)(MalVm *vm, MalValue source);
    MalCompletion (*shadow)(MalVm *vm, MalRealm *caller, MalRealm *target, MalValue source,
        MalShadowRealmEvalFailure *failure_out);
    MalValue (*function)(MalVm *vm, const MalValue *args, i32 arg_count,
        MalDynamicFunctionKind kind, MalValue new_target, MalValue constructor,
        MalScriptLoader loader);
    /** The text a dynamic function was compiled from, or undefined. */
    MalValue (*function_source)(MalVm *vm, i32 function);
    /** Releases what the host keeps only for reuse, before the heap is judged over its limit. */
    void (*trim)(MalVm *vm);
} MalRuntimeSourceHooks;

/**
 * Evaluate a script in `realm`, returning its normal or throw completion. The
 * caller's realm is restored before return, and vm->completion matches the
 * returned completion.
 */
MalCompletion mal_realm_eval_script(MalVm *vm, MalRealm *realm, MalValue source);

/**
 * Compile and splice primitive string `source` while `caller_realm` is current,
 * then create and run its entry closure in `target_realm`. Parse/early compiler
 * failures become a fresh caller-realm SyntaxError; a disabled-eval policy error
 * remains the caller-realm EvalError produced by the runtime gate. Other abrupt
 * completions are returned for the ShadowRealm builtin to sanitize. `failure_out`
 * explicitly identifies those cases without inspecting error prototypes. The
 * caller realm is restored and vm->completion matches the result on every exit.
 */
MalCompletion mal_shadow_realm_eval_script(MalVm *vm, MalRealm *caller_realm,
                                           MalRealm *target_realm, MalValue source,
                                           MalShadowRealmEvalFailure *failure_out);
#endif

/** Direct eval retains the caller's ordered records and private syntax context. */
MalValue mal_vm_eval_direct(MalVm *vm, MalValue source, MalValue context, MalValue records,
    bool caller_strict, bool in_field_initializer, MalValue caller_this,
    MalValue caller_new_target, MalValue direct_eval_context);

/**
 * The dynamic-function constructors (`Function`, `GeneratorFunction`,
 * `AsyncFunction`, `AsyncGeneratorFunction` and their `new` forms): ToString the
 * parameter args and body, assemble `(<kind> anonymous(params){body})`, compile
 * + run it, and return the resulting function (created in global scope). On a
 * ToString or compile throw, sets vm->completion and returns undefined.
 */
MalValue mal_vm_construct_function(MalVm *vm, const MalValue *args, i32 arg_count,
                                   MalDynamicFunctionKind kind, MalValue new_target,
                                   MalValue constructor);
