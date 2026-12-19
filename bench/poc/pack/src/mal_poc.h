#pragma once

#include <stdbool.h>
#include <stdint.h>

/*
 * The C ABI (AAPCS64) a prebuilt PoC runtime pack offers to application objects,
 * contract v2. MalValue is the runtime's NaN-boxed word (runtime/src/value.h) and
 * MalVm and MalEnv stay opaque: an application only passes on the pointers the pack
 * hands it. src/compiler/abi.ts mirrors every constant and layout here.
 *
 * Every helper may allocate, collect and run JavaScript unless it says otherwise. A
 * helper that throws leaves the exception pending and returns undefined; the caller
 * tests `mal_poc_exception_pending` before it uses the result. The default image
 * scans native stacks conservatively, so a live heap value must sit in a
 * callee-saved register or in the caller's own stack frame across every helper
 * call, never only in static or malloc'ed memory.
 */
typedef uint64_t MalValue;
typedef struct MalVm MalVm;
typedef struct MalEnv MalEnv;

/* Immediate encodings from runtime/src/value.h that generated code embeds as constants. */
#define MAL_POC_UNDEFINED ((MalValue) 0xFFF9000000000003u)
#define MAL_POC_TRUE ((MalValue) 0xFFF9000000000004u)
#define MAL_POC_FALSE ((MalValue) 0xFFF9000000000005u)
#define MAL_POC_INT32_TAG ((MalValue) 0xFFF8000000000000u)
static inline MalValue mal_poc_int32(int32_t value) {
    return MAL_POC_INT32_TAG | (uint32_t) value;
}

/* Where a capture vector's first slot lives: offsetof(MalEnv, slots). */
#define MAL_POC_CAPTURE_SLOTS_OFFSET 24

/*
 * The runtime function a closure family compiles to. Each closure family's object
 * holds its row in the `__DATA,__mal_poc_defs` section; before the VM starts, the
 * pack turns the section's rows into function definitions 1..n, in link order, so
 * a family needs no index assigned across the program.
 */
typedef struct MalPocDefinition {
    /* A MalCompiledFunction. */
    void *entry;
    /* The function's `length`. */
    int32_t length;
    int32_t parameter_count;
} MalPocDefinition;

typedef enum MalPocBinaryOp {
    MAL_POC_ADD,
    MAL_POC_SUB,
    MAL_POC_MUL,
    MAL_POC_DIV,
    MAL_POC_MOD,
    MAL_POC_LT,
    MAL_POC_LE,
    MAL_POC_GT,
    MAL_POC_GE,
    MAL_POC_EQ,
    MAL_POC_NE,
    MAL_POC_STRICT_EQ,
    MAL_POC_STRICT_NE,
} MalPocBinaryOp;

/** The application's entry, called once after the VM and its host installs are ready. */
MalValue mal_app_main(MalVm *vm);

/** `process.argv[index]` in Node's layout: index 2 is the first user argument. */
MalValue mal_poc_process_argv(MalVm *vm, int32_t index);
/** ToNumber, including ToPrimitive on objects. */
MalValue mal_poc_to_number(MalVm *vm, MalValue value);
/** A binary operator (MalPocBinaryOp) with the complete language semantics. */
MalValue mal_poc_binary(MalVm *vm, int32_t op, MalValue left, MalValue right);
/** Unary `-`. */
MalValue mal_poc_negate(MalVm *vm, MalValue value);
/** ToBoolean. Never runs JavaScript, allocates or throws. */
bool mal_poc_to_boolean(MalVm *vm, MalValue value);
/** `left + right`; kept for C applications written against v1. */
MalValue mal_poc_add(MalVm *vm, MalValue left, MalValue right);
/** `left * right`; kept for C applications written against v1. */
MalValue mal_poc_mul(MalVm *vm, MalValue left, MalValue right);
/** `console.log(...args)`, looked up on the global object like a script would. */
void mal_poc_console_log(MalVm *vm, const MalValue *args, int32_t count);
/** `callee(...args)` with an undefined receiver. */
MalValue mal_poc_call(MalVm *vm, MalValue callee, const MalValue *args, int32_t count);
/** A capture vector of `count` slots, each undefined. */
MalEnv *mal_poc_captures_new(MalVm *vm, int32_t count);
/** Stores into a capture vector slot with the collector's write barrier. Never throws. */
void mal_poc_captures_store(MalVm *vm, MalEnv *captures, int32_t slot, MalValue value);
/** A closure of `definition`, whose code reads `captures` as its environment. */
MalValue mal_poc_closure_new(MalVm *vm, const MalPocDefinition *definition, MalEnv *captures);
/** An array literal of `count` values. */
MalValue mal_poc_array_new(MalVm *vm, const MalValue *values, int32_t count);
/**
 * Array destructuring `[out[0], ..., out[count - 1]] = iterable` through the
 * iterator protocol: missing elements are undefined, and an iterator that is not
 * done afterwards is closed.
 */
void mal_poc_destructure(MalVm *vm, MalValue iterable, MalValue *out, int32_t count);
bool mal_poc_exception_pending(MalVm *vm);
