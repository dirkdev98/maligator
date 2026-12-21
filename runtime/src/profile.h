#pragma once

#include "defaults.h"

#if MAL_PROFILE
#include <signal.h>
#endif

typedef struct MalVm MalVm;
typedef struct MalHeap MalHeap;
typedef struct MalNativeFunctionObject MalNativeFunctionObject;

enum {
    MAL_PROFILE_RECORD_CPU = 1,
    MAL_PROFILE_RECORD_ALLOCATION = 2,
    MAL_PROFILE_RECORD_GC_BEGIN = 3,
    MAL_PROFILE_RECORD_GC_END = 4,
    MAL_PROFILE_RECORD_PHASE_BEGIN = 5,
    MAL_PROFILE_RECORD_PHASE_END = 6,
};

enum {
    MAL_PROFILE_SITE_EXECUTION = 0,
    MAL_PROFILE_SITE_FALLBACK = 1,
    MAL_PROFILE_SITE_ALLOCATION_COUNT = 2,
    MAL_PROFILE_SITE_ALLOCATION_REQUESTED_BYTES = 3,
    MAL_PROFILE_SITE_ALLOCATION_CHARGED_BYTES = 4,
    MAL_PROFILE_SITE_BOXING = 5,
    MAL_PROFILE_SITE_SAFEPOINT = 6,
    MAL_PROFILE_SITE_GC = 7,
    MAL_PROFILE_SITE_RUNTIME_DISPATCH = 8,
    MAL_PROFILE_SITE_RUNTIME_STRING = 9,
    MAL_PROFILE_SITE_RUNTIME_REGEXP = 10,
    MAL_PROFILE_SITE_RUNTIME_HOST = 11,
    MAL_PROFILE_SITE_EVENT_COUNT = 12,
};

typedef enum MalProfileAllocationStorage : u8 {
    MAL_PROFILE_ALLOCATION_NONE = 0,
    MAL_PROFILE_ALLOCATION_MANAGED_CELL = 1,
    MAL_PROFILE_ALLOCATION_RAW_PAYLOAD = 2,
    MAL_PROFILE_ALLOCATION_NATIVE_BACKING = 3,
} MalProfileAllocationStorage;

/** Stable, deliberately coarse allocation families exposed by profile artifacts. */
typedef enum MalProfileAllocationFamily : u8 {
    MAL_PROFILE_ALLOCATION_FAMILY_UNKNOWN = 0,
    MAL_PROFILE_ALLOCATION_FAMILY_OBJECT = 1,
    MAL_PROFILE_ALLOCATION_FAMILY_STRING = 2,
    MAL_PROFILE_ALLOCATION_FAMILY_ARRAY = 3,
    MAL_PROFILE_ALLOCATION_FAMILY_FUNCTION = 4,
    MAL_PROFILE_ALLOCATION_FAMILY_COLLECTION = 5,
    MAL_PROFILE_ALLOCATION_FAMILY_BUFFER = 6,
    MAL_PROFILE_ALLOCATION_FAMILY_REGEXP = 7,
    MAL_PROFILE_ALLOCATION_FAMILY_PROMISE = 8,
    MAL_PROFILE_ALLOCATION_FAMILY_ITERATOR = 9,
    MAL_PROFILE_ALLOCATION_FAMILY_HOST = 10,
    MAL_PROFILE_ALLOCATION_FAMILY_METADATA = 11,
} MalProfileAllocationFamily;

#define MAL_PROFILE_OBJECT_TYPE_NONE 0xffu

#if MAL_PROFILE
typedef struct MalProfileFrame {
    i32 function_index;
    i32 position_id;
    i32 site_id;
} MalProfileFrame;

/* Walked frames arrive innermost first. A reader that needs the omitted count
 * supplies total; a single-site lookup can stop after its first visible frame. */
usize mal_vm_profile_frames(MalVm *vm, MalProfileFrame *frames, usize capacity, u32 *total);

extern volatile sig_atomic_t mal_profile_poll_requested;
void mal_profile_init(MalVm *vm);
void mal_profile_finish(MalVm *vm);
bool mal_profile_owns_heap(const MalHeap *heap);
void mal_profile_safepoint_slow(MalVm *vm);
void mal_profile_allocation(
    MalHeap *heap, usize requested_size, usize charged_size,
    MalProfileAllocationStorage storage, MalProfileAllocationFamily family,
    u8 object_type);
void mal_profile_native_allocation(
    MalHeap *heap, usize size, MalProfileAllocationFamily family);
void mal_profile_event(MalVm *vm, u8 kind, u64 value);
void mal_profile_phase(MalVm *vm, u32 phase_id, bool begin);
void mal_profile_mark_worker_cpu_possible(void);
#if defined(MAL_PERF_STATS) && MAL_PERF_STATS
void mal_profile_site_event(MalVm *vm, i32 site_id, u8 event, u64 value);
void mal_profile_safepoint_compiler(MalVm *vm);
void mal_profile_native_call(MalVm *vm, const MalNativeFunctionObject *function);
#define MAL_PROFILE_SITE_EVENT(vm, site_id, event, value) \
    mal_profile_site_event((vm), (site_id), (event), (value))
#define MAL_PROFILE_CURRENT_SITE(vm, site_id) ((vm)->profile_current_site_id = (site_id))
#define MAL_PROFILE_SITE_BOX(vm, site_id, value) \
    (mal_profile_site_event((vm), (site_id), MAL_PROFILE_SITE_BOXING, 1), (value))
#define MAL_PROFILE_FALLBACK_VALUE(vm, site_id, value) \
    (mal_profile_site_event((vm), (site_id), MAL_PROFILE_SITE_FALLBACK, 1), (value))
#define MAL_PROFILE_RUNTIME_VALUE(vm, site_id, event, value) \
    (mal_profile_site_event((vm), (site_id), (event), 1), (value))
#define MAL_PROFILE_NATIVE_CALL(vm, function) \
    mal_profile_native_call((vm), (function))
#else
#define MAL_PROFILE_SITE_EVENT(vm, site_id, event, value) ((void) 0)
#define MAL_PROFILE_CURRENT_SITE(vm, site_id) ((void) 0)
#define MAL_PROFILE_SITE_BOX(vm, site_id, value) (value)
#define MAL_PROFILE_FALLBACK_VALUE(vm, site_id, value) (value)
#define MAL_PROFILE_RUNTIME_VALUE(vm, site_id, event, value) (value)
#define MAL_PROFILE_NATIVE_CALL(vm, function) ((void) 0)
#endif
static inline void mal_profile_safepoint(MalVm *vm) {
#if defined(MAL_PERF_STATS) && MAL_PERF_STATS
    mal_profile_safepoint_compiler(vm);
#endif
    if (__builtin_expect(mal_profile_poll_requested != 0, 0)) {
        mal_profile_safepoint_slow(vm);
    }
}
#else
static inline void mal_profile_init(MalVm *vm) { (void) vm; }
static inline void mal_profile_finish(MalVm *vm) { (void) vm; }
static inline void mal_profile_safepoint(MalVm *vm) { (void) vm; }
static inline void mal_profile_allocation(
    MalHeap *heap, usize requested_size, usize charged_size,
    MalProfileAllocationStorage storage, MalProfileAllocationFamily family,
    u8 object_type) {
    (void) heap;
    (void) requested_size;
    (void) charged_size;
    (void) storage;
    (void) family;
    (void) object_type;
}
static inline void mal_profile_native_allocation(
    MalHeap *heap, usize size, MalProfileAllocationFamily family) {
    (void) heap;
    (void) size;
    (void) family;
}
static inline void mal_profile_event(MalVm *vm, u8 kind, u64 value) {
    (void) vm;
    (void) kind;
    (void) value;
}
static inline void mal_profile_phase(MalVm *vm, u32 phase_id, bool begin) {
    (void) vm;
    (void) phase_id;
    (void) begin;
}
static inline void mal_profile_mark_worker_cpu_possible(void) {}
#define MAL_PROFILE_SITE_EVENT(vm, site_id, event, value) ((void) 0)
#define MAL_PROFILE_CURRENT_SITE(vm, site_id) ((void) 0)
#define MAL_PROFILE_SITE_BOX(vm, site_id, value) (value)
#define MAL_PROFILE_FALLBACK_VALUE(vm, site_id, value) (value)
#define MAL_PROFILE_RUNTIME_VALUE(vm, site_id, event, value) (value)
#define MAL_PROFILE_NATIVE_CALL(vm, function) ((void) 0)
#endif

// Profiled functions emit these at every instruction and before every call that can
// capture the stack, so short lines keep the largest functions within the translation
// unit limit.
#define MAL_FRAME_SITE(vm, site) \
    ((vm)->native_frames[(vm)->native_frame_count - 1].site_id = (site))
#define MAL_PROFILE_SITE(vm, site) \
    (MAL_PROFILE_CURRENT_SITE((vm), (site)), \
     MAL_PROFILE_SITE_EVENT((vm), (site), MAL_PROFILE_SITE_EXECUTION, 1))

#if MAL_PROFILE && MAL_PERF_STATS
#define MAL_PROFILE_PROPERTY_LOAD_HELPER(helper) helper##_profiled
#define MAL_PROFILE_PROPERTY_LOAD_SITE , i32 profile_site_id
#define MAL_PROFILE_PROPERTY_LOAD_ARG(site_id) , (site_id)

static inline void mal_profile_property_lookup(MalVm *vm, i32 *site_id) {
    // A lookup can try a specialized resolution before the general one.
    if (*site_id < 0) return;
    mal_profile_site_event(vm, *site_id, MAL_PROFILE_SITE_FALLBACK, 1);
    *site_id = -1;
}

#define MAL_PROFILE_PROPERTY_LOOKUP(vm, site_id) mal_profile_property_lookup((vm), &(site_id))
#else
#define MAL_PROFILE_PROPERTY_LOAD_HELPER(helper) helper
#define MAL_PROFILE_PROPERTY_LOAD_SITE
#define MAL_PROFILE_PROPERTY_LOAD_ARG(site_id)
#define MAL_PROFILE_PROPERTY_LOOKUP(vm, site_id) ((void) 0)
#endif

#define MAL_PROFILE_PROPERTY_LOAD(helper, site_id, ...) \
    MAL_PROFILE_PROPERTY_LOAD_HELPER(helper)(__VA_ARGS__ MAL_PROFILE_PROPERTY_LOAD_ARG(site_id))
