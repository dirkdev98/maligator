#pragma once

#include "./defaults.h"
#include "intrinsics.h"

typedef struct MalVm MalVm;

typedef struct MalDateOperations {
    MalValue (*parse)(MalVm *vm, const MalValue *args, i32 arg_count);
} MalDateOperations;

/**
 * Install the Date constructor, its statics (now/parse/UTC), and
 * Date.prototype on the VM intrinsics + globalThis.
 */
void mal_builtin_date_install(MalVm *vm);

/** Exact locked Date statics after intrinsic-receiver proof. Coercive callers
 * keep every argument value rooted for the duration of parse/UTC. */
MalValue mal_builtin_date_now_known(void);
MalValue mal_builtin_date_parse_known(MalVm *vm, const MalValue *args, i32 arg_count);
MalValue mal_builtin_date_utc_known(MalVm *vm, const MalValue *args, i32 arg_count);

/**
 * Current time in integral milliseconds since the epoch (for Intl.DateTimeFormat
 * format() with no argument).
 */
f64 mal_date_now_ms(void);

/** TimeClip: NaN for a time value past the limits. */
f64 mal_date_time_clip(f64 time_value);

/** Fixed locale-insensitive formatter used when Intl.DateTimeFormat is absent. */
MalValue mal_date_fallback_locale_string(MalVm *vm, f64 time_value, i32 which);
