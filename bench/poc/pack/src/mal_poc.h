#pragma once

#include <stdbool.h>
#include <stdint.h>

/*
 * The C ABI (AAPCS64) a prebuilt PoC runtime pack offers to application objects,
 * contract v1. MalValue is the runtime's NaN-boxed word (runtime/src/value.h) and
 * MalVm stays opaque: an application only passes on the pointer that the pack's
 * `main` hands to `mal_app_main`.
 *
 * Every helper may allocate, collect and run JavaScript. A helper that throws leaves
 * the exception pending and returns undefined; the caller tests
 * `mal_poc_exception_pending` before it uses the result. The default image scans
 * native stacks conservatively, so a live heap value must sit in a callee-saved
 * register or in the caller's own stack frame across every helper call, never only
 * in static or malloc'ed memory.
 */
typedef uint64_t MalValue;
typedef struct MalVm MalVm;

/* Immediate encodings from runtime/src/value.h that generated code embeds as constants. */
#define MAL_POC_UNDEFINED ((MalValue) 0xFFF9000000000003u)
#define MAL_POC_INT32_TAG ((MalValue) 0xFFF8000000000000u)
static inline MalValue mal_poc_int32(int32_t value) {
    return MAL_POC_INT32_TAG | (uint32_t) value;
}

/** The application's entry, called once after the VM and its host installs are ready. */
MalValue mal_app_main(MalVm *vm);

/** `process.argv[index]` in Node's layout: index 2 is the first user argument. */
MalValue mal_poc_process_argv(MalVm *vm, int32_t index);
/** ToNumber, including ToPrimitive on objects. */
MalValue mal_poc_to_number(MalVm *vm, MalValue value);
/** `left + right` with the complete language semantics. */
MalValue mal_poc_add(MalVm *vm, MalValue left, MalValue right);
/** `left * right` with the complete language semantics. */
MalValue mal_poc_mul(MalVm *vm, MalValue left, MalValue right);
/** `console.log(...args)`, looked up on the global object like a script would. */
void mal_poc_console_log(MalVm *vm, const MalValue *args, int32_t count);
bool mal_poc_exception_pending(MalVm *vm);
