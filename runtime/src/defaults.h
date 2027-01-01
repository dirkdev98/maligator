#pragma once

// Product builds lock the ECMAScript primordial graph. Compatibility and
// conformance builds opt out explicitly through the generated feature defines.
#ifndef MAL_PRIMORDIALS_LOCKED
#define MAL_PRIMORDIALS_LOCKED 1
#endif

#include <stddef.h>
#include <stdint.h>

// Default types
typedef uint8_t u8;
typedef int8_t i8;
typedef uint16_t c16;
typedef uint16_t u16;
typedef int16_t i16;
typedef int32_t b32;
typedef int32_t i32;
typedef uint32_t u32;
typedef int64_t i64;
typedef uint64_t u64;
// Native 128-bit arithmetic supports checked BigInt fast paths and scalar ABI conversions.
typedef __int128 i128;
typedef unsigned __int128 u128;
typedef float f32;
typedef double f64;
typedef uintptr_t uptr;
typedef char byte;
typedef ptrdiff_t size;
typedef size_t usize;

#define sizeof(x)   ((size)sizeof(x))
#define alignof(x)  ((size) _Alignof(x))
#define countof(a)  (sizeof(a) / sizeof(*(a)))
#define lengthof(s) (countof(s) - 1)

// Storage for state owned by the isolate pinned to the current mutator thread. Each
// VM runs on exactly one native thread for its lifetime, so per-thread storage is
// per-isolate storage. Helper threads see their own unused copies and must reach an
// isolate's state through an explicit pointer (e.g. MalGcState).
#define MAL_ISOLATE_LOCAL _Thread_local

// Whether this build includes the Realm surface (the `Realm` global / callable
// boundary). Default on; the build config sets `-DMAL_REALMS=0` (see
// build-flags.ts) when `engine.realms` is false. Kept in lockstep with the
// build-config `engine.realms` knob so the C archive fingerprint
// (buildConfigCacheSuffix) and the realm installs agree on the axis.
#ifndef MAL_REALMS
#define MAL_REALMS 1
#endif

// For what runs once per program, site, layout or constructor, or only to check or report
// something. Every program has this code, so it's compiled for size and stays out of its callers.
#define MAL_RARELY_RUN __attribute__((cold, noinline, minsize))

// Returns through a tail call that needs no frame, where the compiler may otherwise keep
// one. Apple's Clang before 21 can't compile a forced one in code with a profile.
#if defined(__clang__) && __has_attribute(musttail) && \
    (!defined(__apple_build_version__) || __apple_build_version__ >= 21000000)
#define MAL_TAIL_RETURN __attribute__((musttail)) return
#define MAL_TAIL_RETURN_KEEPS_FRAME 0
#else
#define MAL_TAIL_RETURN return
#define MAL_TAIL_RETURN_KEEPS_FRAME 1
#endif

// What compiled code enters takes the VM in the register that compiled code keeps it in, so
// that a call between two compiled functions neither passes nor saves it. Clang has one for
// that which every C function preserves: x20 on AArch64 and r13 on x86-64.
#if defined(__aarch64__) || defined(__x86_64__)
#define MAL_COMPILED_CALL __attribute__((swiftcall))
#define MAL_COMPILED_VM __attribute__((swift_context))
#else
#define MAL_COMPILED_CALL
#define MAL_COMPILED_VM
#endif

/* Production-faithful source profiler. Profile builds opt in explicitly so
 * ordinary binaries retain identical generated/runtime code and cache identity. */
#ifndef MAL_PROFILE
#define MAL_PROFILE 0
#endif

