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
} MalProfileFrame;

/* Walked frames arrive innermost first. `total`
 * counts the visible frames, including those past the capacity. */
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
static inline void mal_profile_safepoint(MalVm *vm) {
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
#endif
