#include "profile.h"

#if MAL_PROFILE

#include <errno.h>
#include <math.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <time.h>

#include "gc.h"
#include "function_object.h"
#include "heap.h"
#include "heap_string.h"
#include "monotonic_clock.h"
#include "vm.h"

#define MAL_PROFILE_MAX_RECORDS 262144u
#define MAL_PROFILE_MAX_FRAMES 1048576u
#define MAL_PROFILE_MAX_STACK 256u
#define MAL_PROFILE_DEFAULT_INTERVAL_US 10000u
#define MAL_PROFILE_ALLOCATION_INTERVAL 524288u
#define MAL_PROFILE_INITIAL_RECORDS 1024u
#define MAL_PROFILE_INITIAL_FRAMES 8192u
#define MAL_PROFILE_MAX_ALLOCATION_COUNTERS 16384u
#define MAL_PROFILE_FRAME_COUNT_MASK 0x3fffffffu
#define MAL_PROFILE_FRAME_DEPTH_TRUNCATED 0x80000000u
#define MAL_PROFILE_FRAME_CAPACITY_TRUNCATED 0x40000000u

typedef struct MalProfileRecord {
    u64 timestamp_ns;
    u64 value;
    u64 auxiliary;
    u32 frame_offset;
    u32 frame_count;
    u32 frame_omission;
    u8 kind;
    u8 allocation_storage;
    u8 allocation_family;
    u8 allocation_object_type;
} MalProfileRecord;

typedef struct MalProfileAllocationCounter {
    i32 site_id;
    u64 count;
    u64 requested_bytes;
    u64 charged_bytes;
    u8 storage;
    u8 family;
    u8 object_type;
    bool occupied;
} MalProfileAllocationCounter;

typedef struct MalProfileState {
    MalVm *vm;
    char *output_path;
    MalProfileRecord *records;
    MalProfileFrame *frames;
    u32 record_capacity;
    u32 frame_capacity;
    u32 record_count;
    u32 frame_count;
    u32 dropped_records;
    u32 dropped_frames;
    u32 interval_us;
    u64 start_ns;
    u64 allocation_rng;
    usize allocation_budget;
    u8 capture_identity[32];
    bool finished;
    bool compiler_enabled;
    bool worker_cpu_possible;
    u32 counter_site_count;
    u32 total_site_count;
    u64 *site_counters;
    u64 unattributed_site_counters[MAL_PROFILE_SITE_EVENT_COUNT];
    MalProfileAllocationCounter *allocation_counters;
    u32 allocation_counter_capacity;
    u32 allocation_counter_count;
    MalProfileAllocationCounter allocation_overflow;
    struct sigaction previous_action;
    struct sigaction previous_interrupt_action;
    struct sigaction previous_terminate_action;
    struct itimerval previous_timer;
} MalProfileState;

/* The process timer and its signals have one owner isolate. Only the owner's mutator
 * sees its state; handlers request safepoints on that mutator whichever thread runs
 * them, and other isolates leave pending ticks for the owner. */
static MAL_ISOLATE_LOCAL MalProfileState *g_profile = nullptr;
static _Atomic bool g_profile_claimed = false;
static MalGcPollTarget *_Atomic g_profile_poll_target = nullptr;
static volatile sig_atomic_t g_profile_pending_ticks = 0;
static volatile sig_atomic_t g_profile_first_tick_cpu_seconds = -1;
static volatile sig_atomic_t g_profile_first_tick_cpu_nanoseconds = 0;
static volatile sig_atomic_t g_profile_termination_signal = 0;
// Process CPU ticks include helper threads and every other isolate's mutator.
static _Atomic bool g_worker_cpu_possible_seen = false;
volatile sig_atomic_t mal_profile_poll_requested = 0;

void mal_profile_mark_worker_cpu_possible(void) {
    g_worker_cpu_possible_seen = 1;
    if (g_profile != nullptr) g_profile->worker_cpu_possible = true;
}

static void mal_profile_request_owner_safepoint(void) {
    mal_gc_request_safepoint(
        atomic_load_explicit(&g_profile_poll_target, memory_order_relaxed));
}

static void mal_profile_signal(int signal_number) {
    (void) signal_number;
    int saved_errno = errno;
    if (g_profile_pending_ticks == 0) {
        struct timespec delivered;
        if (clock_gettime(CLOCK_PROCESS_CPUTIME_ID, &delivered) == 0) {
            g_profile_first_tick_cpu_seconds = (sig_atomic_t) delivered.tv_sec;
            g_profile_first_tick_cpu_nanoseconds = (sig_atomic_t) delivered.tv_nsec;
        } else {
            g_profile_first_tick_cpu_seconds = -1;
        }
    }
    if (g_profile_pending_ticks < 0x7fff) g_profile_pending_ticks++;
    mal_profile_poll_requested = 1;
    mal_profile_request_owner_safepoint();
    errno = saved_errno;
}

static void mal_profile_terminate_signal(int signal_number) {
    g_profile_termination_signal = signal_number;
    mal_profile_poll_requested = 1;
    mal_profile_request_owner_safepoint();
}

#if !MAL_NATIVE_FRAME_WALK
static i32 mal_profile_position_for(const MalFunction *function, i32 ip) {
    i32 found = -1;
    for (i32 index = 0; index < function->position_count; index++) {
        if (function->positions[index].start_ip > ip) break;
        found = function->positions[index].pos_id;
    }
    return found;
}

static i32 mal_profile_site_for(const MalFunction *function, i32 ip) {
    if (function->profile_site_ids == nullptr || ip < 0 || ip >= function->instruction_count) {
        return -1;
    }
    return function->profile_site_ids[ip];
}

#endif

static i32 mal_profile_current_site(MalVm *vm) {
#if MAL_NATIVE_FRAME_WALK
    MalProfileFrame frame;
    return mal_vm_profile_frames(vm, &frame, 1, nullptr) == 1 ? frame.site_id : -1;
#else
    return vm->profile_current_site_id;
#endif
}

#if MAL_PERF_STATS
void mal_profile_site_event(MalVm *vm, i32 site_id, u8 event, u64 value) {
    MalProfileState *state = g_profile;
    if (state == nullptr || state->vm != vm || state->finished || !state->compiler_enabled ||
        event >= MAL_PROFILE_SITE_EVENT_COUNT) {
        return;
    }
#if MAL_NATIVE_FRAME_WALK
    if (site_id < 0) site_id = mal_profile_current_site(vm);
#endif
    if (site_id < 0 || (u32) site_id >= state->counter_site_count) {
        state->unattributed_site_counters[event] += value;
        return;
    }
    state->site_counters[(usize) event * state->counter_site_count + (u32) site_id] += value;
}

void mal_profile_safepoint_compiler(MalVm *vm) {
    MalProfileState *state = g_profile;
    if (state != nullptr && state->compiler_enabled) {
        mal_profile_site_event(
            vm, mal_profile_current_site(vm), MAL_PROFILE_SITE_SAFEPOINT, 1);
    }
}

void mal_profile_native_call(MalVm *vm, const MalNativeFunctionObject *function) {
    if (g_profile == nullptr || !g_profile->compiler_enabled) return;
    i32 site_id = mal_profile_current_site(vm);
    mal_profile_site_event(vm, site_id, MAL_PROFILE_SITE_RUNTIME_DISPATCH, 1);
    if (function->profile_category != 0) {
        mal_profile_site_event(vm, site_id, function->profile_category, 1);
    }
}
#endif

static bool mal_profile_grow(
    void **items, u32 *capacity, u32 needed, u32 maximum, usize item_size
) {
    if (needed <= *capacity) return true;
    if (needed > maximum) return false;
    u32 next = *capacity == 0 ? 1 : *capacity;
    while (next < needed) {
        u32 grown = next > maximum / 2 ? maximum : next * 2;
        if (grown == next) break;
        next = grown;
    }
    void *resized = realloc(*items, (usize) next * item_size);
    if (resized == nullptr) return false;
    *items = resized;
    *capacity = next;
    return true;
}

typedef struct MalProfileStackCopy {
    u32 count;
    u32 omission;
} MalProfileStackCopy;

static MalProfileStackCopy mal_profile_copy_stack(MalProfileState *state, MalVm *vm) {
#if MAL_NATIVE_FRAME_WALK
    MalProfileFrame frames[MAL_PROFILE_MAX_STACK];
    u32 total;
    u32 count = (u32) mal_vm_profile_frames(vm, frames, countof(frames), &total);
    u32 omission = total > count ? MAL_PROFILE_FRAME_DEPTH_TRUNCATED : 0;
    u32 available = MAL_PROFILE_MAX_FRAMES - state->frame_count;
    if (count > available) {
        count = available;
        omission |= MAL_PROFILE_FRAME_CAPACITY_TRUNCATED;
    }
    if (!mal_profile_grow(
            (void **) &state->frames, &state->frame_capacity,
            state->frame_count + count, MAL_PROFILE_MAX_FRAMES, sizeof(MalProfileFrame))) {
        count = 0;
        omission |= MAL_PROFILE_FRAME_CAPACITY_TRUNCATED;
    }
    // The recorder stores the retained suffix in outermost-to-innermost order.
    for (u32 index = count; index > 0; index--) {
        state->frames[state->frame_count++] = frames[index - 1];
    }
    u32 omitted = total - count;
    state->dropped_frames += omitted;
    return (MalProfileStackCopy) {
        .count = count,
        .omission = omission | (omitted & MAL_PROFILE_FRAME_COUNT_MASK),
    };
#else
    u32 visible_native = 0;
    for (i32 index = 0; index < vm->native_frame_count; index++) {
        if (!mal_native_frame_hidden(&vm->native_frames[index])) visible_native++;
    }
    u32 total = (u32) vm->frame_count + visible_native;
    u32 target = total > MAL_PROFILE_MAX_STACK ? MAL_PROFILE_MAX_STACK : total;
    u32 omission_flags = total > target ? MAL_PROFILE_FRAME_DEPTH_TRUNCATED : 0;
    u32 available = MAL_PROFILE_MAX_FRAMES - state->frame_count;
    if (target > available) {
        target = available;
        omission_flags |= MAL_PROFILE_FRAME_CAPACITY_TRUNCATED;
    }
    if (!mal_profile_grow(
            (void **) &state->frames, &state->frame_capacity,
            state->frame_count + target, MAL_PROFILE_MAX_FRAMES,
            sizeof(MalProfileFrame))) {
        target = 0;
        omission_flags |= MAL_PROFILE_FRAME_CAPACITY_TRUNCATED;
    }

    u32 start = state->frame_count;
    u32 skip = total - target;
    u32 seen = 0;
    i32 interpreted = 0;
    i32 native = 0;
    while ((interpreted < vm->frame_count || native < vm->native_frame_count) &&
           state->frame_count - start < target) {
        while (native < vm->native_frame_count &&
               mal_native_frame_hidden(&vm->native_frames[native])) native++;
        bool take_interpreted = interpreted < vm->frame_count;
        if (take_interpreted && native < vm->native_frame_count) {
            take_interpreted = native >= vm->frames[interpreted].native_depth;
        }
        i32 function_index;
        i32 position_id;
        i32 site_id;
        if (take_interpreted) {
            MalVmFrame *frame = &vm->frames[interpreted++];
            function_index = frame->function_index;
            i32 ip = frame->instruction_pointer - 1;
            position_id = mal_profile_position_for(frame->function, ip);
            site_id = mal_profile_site_for(frame->function, ip);
        } else {
            MalNativeFrame *frame = &vm->native_frames[native++];
            function_index = frame->function_index;
            position_id = mal_vm_native_frame_pos_id(vm, frame);
            site_id = frame->site_id;
        }
        if (seen++ < skip) continue;
        MalProfileFrame *output = &state->frames[state->frame_count++];
        output->function_index = function_index;
        output->position_id = position_id;
        output->site_id = site_id;
    }
    u32 count = state->frame_count - start;
    u32 omitted = total - count;
    state->dropped_frames += omitted;
    return (MalProfileStackCopy) {
        .count = count,
        .omission = omission_flags | (omitted & MAL_PROFILE_FRAME_COUNT_MASK),
    };
#endif
}

static void mal_profile_record(
    MalProfileState *state, MalVm *vm, u8 kind, u64 value, u64 auxiliary,
    bool stack, u8 allocation_storage, u8 allocation_family,
    u8 allocation_object_type
) {
    if (state == nullptr || state->vm != vm || state->finished) return;
    if (!mal_profile_grow(
            (void **) &state->records, &state->record_capacity,
            state->record_count + 1, MAL_PROFILE_MAX_RECORDS,
            sizeof(MalProfileRecord))) {
        state->dropped_records++;
        return;
    }
    u32 frame_offset = state->frame_count;
    MalProfileStackCopy copied = stack
        ? mal_profile_copy_stack(state, vm)
        : (MalProfileStackCopy) {0};
    state->records[state->record_count++] = (MalProfileRecord) {
        .timestamp_ns = mal_monotonic_now_ns() - state->start_ns,
        .value = value,
        .auxiliary = auxiliary,
        .frame_offset = frame_offset,
        .frame_count = copied.count,
        .frame_omission = copied.omission,
        .kind = kind,
        .allocation_storage = allocation_storage,
        .allocation_family = allocation_family,
        .allocation_object_type = allocation_object_type,
    };
}

static void mal_profile_record_cpu_ticks(
    MalProfileState *state, MalVm *vm, u32 ticks, u64 oldest_delay_ns
) {
    u32 available = MAL_PROFILE_MAX_RECORDS - state->record_count;
    u32 recorded = ticks > available ? available : ticks;
    if (recorded > 0 && !mal_profile_grow(
            (void **) &state->records, &state->record_capacity,
            state->record_count + recorded, MAL_PROFILE_MAX_RECORDS,
            sizeof(MalProfileRecord))) {
        recorded = 0;
    }
    state->dropped_records += ticks - recorded;

    u32 frame_offset = state->frame_count;
    MalProfileStackCopy copied = recorded > 0
        ? mal_profile_copy_stack(state, vm)
        : (MalProfileStackCopy) {0};
    u32 omitted = copied.omission & MAL_PROFILE_FRAME_COUNT_MASK;
    if (recorded > 1 && omitted > 0) {
        state->dropped_frames += omitted * (recorded - 1);
    }
    u64 timestamp_ns = mal_monotonic_now_ns() - state->start_ns;
    for (u32 index = 0; index < recorded; index++) {
        state->records[state->record_count++] = (MalProfileRecord) {
            .timestamp_ns = timestamp_ns,
            .auxiliary = oldest_delay_ns,
            .frame_offset = frame_offset,
            .frame_count = copied.count,
            .frame_omission = copied.omission,
            .kind = MAL_PROFILE_RECORD_CPU,
            .allocation_storage = MAL_PROFILE_ALLOCATION_NONE,
            .allocation_family = MAL_PROFILE_ALLOCATION_FAMILY_UNKNOWN,
            .allocation_object_type = MAL_PROFILE_OBJECT_TYPE_NONE,
        };
    }

}

void mal_profile_safepoint_slow(MalVm *vm) {
    MalProfileState *state = g_profile;
    if (state == nullptr || state->vm != vm) return;
    sigset_t blocked;
    sigset_t previous;
    sigemptyset(&blocked);
    sigaddset(&blocked, SIGPROF);
    sigaddset(&blocked, SIGINT);
    sigaddset(&blocked, SIGTERM);
    sigprocmask(SIG_BLOCK, &blocked, &previous);
    sig_atomic_t ticks = g_profile_pending_ticks;
    sig_atomic_t first_seconds = g_profile_first_tick_cpu_seconds;
    sig_atomic_t first_nanoseconds = g_profile_first_tick_cpu_nanoseconds;
    int termination_signal = g_profile_termination_signal;
    g_profile_pending_ticks = 0;
    g_profile_first_tick_cpu_seconds = -1;
    g_profile_termination_signal = 0;
    mal_profile_poll_requested = 0;
    sigprocmask(SIG_SETMASK, &previous, nullptr);
    if (ticks > 0) {
        if (first_seconds < 0 || first_nanoseconds < 0 || first_nanoseconds >= 1000000000) {
            state->dropped_records += (u32) ticks;
        } else {
            u64 first_cpu = (u64) first_seconds * 1000000000u + (u64) first_nanoseconds;
            u64 now_cpu = mal_process_cpu_now_ns();
            mal_profile_record_cpu_ticks(
                state, vm, (u32) ticks, now_cpu > first_cpu ? now_cpu - first_cpu : 0
            );
        }
    }
    if (termination_signal != 0) {
        mal_profile_finish(vm);
        raise(termination_signal);
    }
}

static u64 mal_profile_random(MalProfileState *state) {
    u64 value = state->allocation_rng;
    value ^= value >> 12;
    value ^= value << 25;
    value ^= value >> 27;
    state->allocation_rng = value;
    return value * 2685821657736338717ull;
}

static usize mal_profile_next_allocation_budget(MalProfileState *state) {
    double unit = ((double) (mal_profile_random(state) >> 11) + 1.0)
        / 9007199254740993.0;
    double interval = -log(unit) * (double) MAL_PROFILE_ALLOCATION_INTERVAL;
    if (interval < 1.0) return 1;
    if (interval > (double) SIZE_MAX) return SIZE_MAX;
    return (usize) interval;
}

#if MAL_PERF_STATS
static u32 mal_profile_allocation_hash(
    i32 site_id, u8 storage, u8 family, u8 object_type
) {
    u32 value = (u32) site_id * 0x9e3779b1u;
    value ^= (u32) storage * 0x85ebca6bu;
    value ^= (u32) family * 0xc2b2ae35u;
    value ^= (u32) object_type * 0x27d4eb2fu;
    value ^= value >> 16;
    return value;
}

static void mal_profile_count_allocation(
    MalProfileState *state, i32 site_id, usize requested_size, usize charged_size,
    u8 storage, u8 family, u8 object_type
) {
    if (state->allocation_counter_capacity == 0) return;
    u32 mask = state->allocation_counter_capacity - 1;
    u32 slot = mal_profile_allocation_hash(site_id, storage, family, object_type) & mask;
    for (u32 probe = 0; probe < state->allocation_counter_capacity; probe++) {
        MalProfileAllocationCounter *counter = &state->allocation_counters[slot];
        if (!counter->occupied) {
            if (state->allocation_counter_count >=
                state->allocation_counter_capacity * 3 / 4) {
                break;
            }
            *counter = (MalProfileAllocationCounter) {
                .site_id = site_id,
                .storage = storage,
                .family = family,
                .object_type = object_type,
                .occupied = true,
            };
            state->allocation_counter_count++;
        }
        if (counter->site_id == site_id && counter->storage == storage &&
            counter->family == family && counter->object_type == object_type) {
            counter->count++;
            counter->requested_bytes += requested_size;
            counter->charged_bytes += charged_size;
            return;
        }
        slot = (slot + 1) & mask;
    }
    state->allocation_overflow.occupied = true;
    state->allocation_overflow.site_id = -2;
    state->allocation_overflow.count++;
    state->allocation_overflow.requested_bytes += requested_size;
    state->allocation_overflow.charged_bytes += charged_size;
}
#endif

bool mal_profile_owns_heap(const MalHeap *heap) {
    return g_profile != nullptr && &g_profile->vm->heap == heap;
}

void mal_profile_allocation(
    MalHeap *heap, usize requested_size, usize charged_size,
    MalProfileAllocationStorage storage, MalProfileAllocationFamily family,
    u8 object_type
) {
    if (!mal_profile_owns_heap(heap)) return;
    MalProfileState *state = g_profile;
#if MAL_PERF_STATS
    if (state->compiler_enabled) {
        i32 site_id = mal_profile_current_site(state->vm);
        mal_profile_site_event(
            state->vm, site_id, MAL_PROFILE_SITE_ALLOCATION_COUNT, 1);
        mal_profile_site_event(
            state->vm, site_id, MAL_PROFILE_SITE_ALLOCATION_REQUESTED_BYTES,
            (u64) requested_size);
        mal_profile_site_event(
            state->vm, site_id, MAL_PROFILE_SITE_ALLOCATION_CHARGED_BYTES,
            (u64) charged_size);
        mal_profile_count_allocation(
            state, site_id, requested_size, charged_size,
            (u8) storage, (u8) family, object_type);
    }
#endif
    if (charged_size < state->allocation_budget) {
        state->allocation_budget -= charged_size;
        return;
    }
    state->allocation_budget = mal_profile_next_allocation_budget(state);
    mal_profile_record(
        state, state->vm, MAL_PROFILE_RECORD_ALLOCATION,
        (u64) requested_size, (u64) charged_size, true,
        (u8) storage, (u8) family, object_type);
}

void mal_profile_native_allocation(
    MalHeap *heap, usize size, MalProfileAllocationFamily family
) {
    mal_profile_allocation(
        heap, size, size, MAL_PROFILE_ALLOCATION_NATIVE_BACKING,
        family, MAL_PROFILE_OBJECT_TYPE_NONE);
}

void mal_profile_event(MalVm *vm, u8 kind, u64 value) {
#if MAL_PERF_STATS
    MalProfileState *state = g_profile;
    if (state != nullptr && state->compiler_enabled && kind == MAL_PROFILE_RECORD_GC_BEGIN) {
        mal_profile_site_event(
            vm, mal_profile_current_site(vm), MAL_PROFILE_SITE_GC, 1);
    }
#endif
    mal_profile_record(
        g_profile, vm, kind, value, 0, false,
        MAL_PROFILE_ALLOCATION_NONE, MAL_PROFILE_ALLOCATION_FAMILY_UNKNOWN,
        MAL_PROFILE_OBJECT_TYPE_NONE);
}

void mal_profile_phase(MalVm *vm, u32 phase_id, bool begin) {
    mal_profile_record(
        g_profile, vm,
        begin ? MAL_PROFILE_RECORD_PHASE_BEGIN : MAL_PROFILE_RECORD_PHASE_END,
        phase_id, 0, false,
        MAL_PROFILE_ALLOCATION_NONE, MAL_PROFILE_ALLOCATION_FAMILY_UNKNOWN,
        MAL_PROFILE_OBJECT_TYPE_NONE);
}

static void mal_profile_write_u32(FILE *file, u32 value) {
    u8 bytes[4];
    for (u32 index = 0; index < 4; index++) bytes[index] = (u8) (value >> (index * 8));
    fwrite(bytes, 1, sizeof(bytes), file);
}

static void mal_profile_write_i32(FILE *file, i32 value) {
    mal_profile_write_u32(file, (u32) value);
}

static void mal_profile_write_u64(FILE *file, u64 value) {
    u8 bytes[8];
    for (u32 index = 0; index < 8; index++) bytes[index] = (u8) (value >> (index * 8));
    fwrite(bytes, 1, sizeof(bytes), file);
}

static i32 mal_profile_hex_digit(char value) {
    if (value >= '0' && value <= '9') return value - '0';
    if (value >= 'a' && value <= 'f') return value - 'a' + 10;
    return -1;
}

static bool mal_profile_parse_identity(const char *encoded, u8 output[32]) {
    if (encoded == nullptr || strlen(encoded) != 64) return false;
    u8 parsed[32];
    for (u32 index = 0; index < 32; index++) {
        i32 high = mal_profile_hex_digit(encoded[index * 2]);
        i32 low = mal_profile_hex_digit(encoded[index * 2 + 1]);
        if (high < 0 || low < 0) return false;
        parsed[index] = (u8) ((high << 4) | low);
    }
    memcpy(output, parsed, sizeof(parsed));
    return true;
}

static void mal_profile_publish(MalProfileState *state) {
    FILE *file = fopen(state->output_path, "wb");
    if (file == nullptr) {
        fprintf(stderr, "warning: could not write profile capture %s: %s\n",
                state->output_path, strerror(errno));
        return;
    }
    fwrite("MALPROF6", 1, 8, file);
    mal_profile_write_u32(file, 6);
    mal_profile_write_u32(file, state->record_count);
    mal_profile_write_u32(file, state->frame_count);
    mal_profile_write_u32(file, state->dropped_records);
    mal_profile_write_u32(file, state->dropped_frames);
    mal_profile_write_u32(file, state->interval_us);
    mal_profile_write_u64(file, state->start_ns);
    mal_profile_write_u64(file, MAL_PROFILE_ALLOCATION_INTERVAL);
    fwrite(state->capture_identity, 1, sizeof(state->capture_identity), file);
    mal_profile_write_u32(file, state->worker_cpu_possible ? 1 : 0);
    for (u32 index = 0; index < state->record_count; index++) {
        MalProfileRecord *record = &state->records[index];
        fputc(record->kind, file);
        fputc(record->allocation_storage, file);
        fputc(record->allocation_family, file);
        fputc(record->allocation_object_type, file);
        mal_profile_write_u32(file, record->frame_omission);
        mal_profile_write_u64(file, record->timestamp_ns);
        mal_profile_write_u64(file, record->value);
        mal_profile_write_u64(file, record->auxiliary);
        mal_profile_write_u32(file, record->frame_offset);
        mal_profile_write_u32(file, record->frame_count);
    }
    for (u32 index = 0; index < state->frame_count; index++) {
        mal_profile_write_i32(file, state->frames[index].function_index);
        mal_profile_write_i32(file, state->frames[index].position_id);
        mal_profile_write_i32(file, state->frames[index].site_id);
    }
    if (fclose(file) != 0) {
        fprintf(stderr, "warning: could not finalize profile capture %s\n", state->output_path);
    }
}

static void mal_profile_write_json_char(FILE *file, u16 unit) {
    if (unit == '"' || unit == '\\') fputc('\\', file);
    if (unit < 0x20 || unit >= 0x7f) fprintf(file, "\\u%04x", (unsigned) unit);
    else fputc(unit, file);
}

static void mal_profile_write_json_path(FILE *file, const char *path) {
    if (path == nullptr) {
        fputs("null", file);
        return;
    }
    fputc('"', file);
    for (const unsigned char *cursor = (const unsigned char *) path; *cursor; cursor++) {
        if (*cursor < 0x80) mal_profile_write_json_char(file, *cursor);
        else fputc(*cursor, file);
    }
    fputc('"', file);
}

/* Runtime image IDs may be assigned during loading, so serialize the same tables
 * a stack trace uses while the owner VM and its string pages are still live. */
static void mal_profile_publish_symbols(MalProfileState *state) {
    usize length = strlen(state->output_path);
    char *path = malloc(length + sizeof(".symbols.jsonl"));
    if (path == nullptr) return;
    memcpy(path, state->output_path, length);
    memcpy(path + length, ".symbols.jsonl", sizeof(".symbols.jsonl"));
    FILE *file = fopen(path, "w");
    if (file == nullptr) {
        fprintf(stderr, "warning: could not write profile symbols %s: %s\n", path, strerror(errno));
        free(path);
        return;
    }

    fputs("{\"version\":1,\"captureIdentity\":\"", file);
    for (usize index = 0; index < sizeof(state->capture_identity); index++) {
        fprintf(file, "%02x", (unsigned) state->capture_identity[index]);
    }
    fputs("\"}\n", file);
    MalVm *vm = state->vm;
    const MalRuntimeImage *image = vm->runtime_image;
    for (i32 index = 0; index < image->function_count; index++) {
        const MalFunction *function = &image->functions[index];
        fprintf(file, "{\"function\":%d,\"name\":", index);
        if (function->name_string_index >= 0 && function->name_string_index < image->string_constant_count) {
            const MalString *name = mal_vm_string_constant(vm, function->name_string_index);
            fputc('"', file);
            for (usize unit = 0; unit < mal_string_length(name); unit++) {
                mal_profile_write_json_char(file, mal_string_flat_code_unit_at(name, unit));
            }
            fputc('"', file);
        } else {
            fputs("null", file);
        }
        fputs(",\"file\":", file);
        i32 source = function->file_index;
        mal_profile_write_json_path(file, source >= 0 && source < image->file_count ? image->files[source] : nullptr);
        fputs("}\n", file);
    }
    for (i32 index = 0; index < image->source_position_count; index++) {
        MalSourcePos position;
        if (!mal_image_source_position(image, index, &position)) continue;
        fprintf(file, "{\"position\":%d,\"line\":%d,\"column\":%d}\n",
            index, position.line, position.column);
    }
    if (fclose(file) != 0) fprintf(stderr, "warning: could not finalize profile symbols %s\n", path);
    free(path);
}

static void mal_profile_publish_site_counters(MalProfileState *state) {
    if (!state->compiler_enabled ||
        (state->counter_site_count > 0 && state->site_counters == nullptr)) return;
    usize output_length = strlen(state->output_path);
    char *path = malloc(output_length + sizeof(".compiler"));
    if (path == nullptr) return;
    memcpy(path, state->output_path, output_length);
    memcpy(path + output_length, ".compiler", sizeof(".compiler"));
    FILE *file = fopen(path, "wb");
    if (file == nullptr) {
        fprintf(stderr, "warning: could not write compiler profile %s: %s\n",
                path, strerror(errno));
        free(path);
        return;
    }
    u32 allocation_entry_count = state->allocation_counter_count
        + (state->allocation_overflow.occupied ? 1 : 0);
    fwrite("MALSITE4", 1, 8, file);
    mal_profile_write_u32(file, 4);
    mal_profile_write_u32(file, state->counter_site_count);
    mal_profile_write_u32(file, state->total_site_count);
    mal_profile_write_u32(file, MAL_PROFILE_SITE_EVENT_COUNT);
    mal_profile_write_u32(file, allocation_entry_count);
    mal_profile_write_u32(file, 0);
    fwrite(state->capture_identity, 1, sizeof(state->capture_identity), file);
    for (u32 event = 0; event < MAL_PROFILE_SITE_EVENT_COUNT; event++) {
        mal_profile_write_u64(file, state->unattributed_site_counters[event]);
    }
    for (u32 event = 0; event < MAL_PROFILE_SITE_EVENT_COUNT; event++) {
        for (u32 site_id = 0; site_id < state->counter_site_count; site_id++) {
            mal_profile_write_u64(
                file, state->site_counters[(usize) event * state->counter_site_count + site_id]);
        }
    }
    for (u32 index = 0; index < state->allocation_counter_capacity; index++) {
        MalProfileAllocationCounter *counter = &state->allocation_counters[index];
        if (!counter->occupied) continue;
        mal_profile_write_i32(file, counter->site_id);
        fputc(counter->storage, file);
        fputc(counter->family, file);
        fputc(counter->object_type, file);
        fputc(0, file);
        mal_profile_write_u64(file, counter->count);
        mal_profile_write_u64(file, counter->requested_bytes);
        mal_profile_write_u64(file, counter->charged_bytes);
    }
    if (state->allocation_overflow.occupied) {
        MalProfileAllocationCounter *counter = &state->allocation_overflow;
        mal_profile_write_i32(file, counter->site_id);
        fputc(0, file);
        fputc(0, file);
        fputc(MAL_PROFILE_OBJECT_TYPE_NONE, file);
        fputc(0, file);
        mal_profile_write_u64(file, counter->count);
        mal_profile_write_u64(file, counter->requested_bytes);
        mal_profile_write_u64(file, counter->charged_bytes);
    }
    if (fclose(file) != 0) {
        fprintf(stderr, "warning: could not finalize compiler profile %s\n", path);
    }
    free(path);
}

void mal_profile_init(MalVm *vm) {
    const char *output_path = getenv("MAL_PROFILE_CAPTURE");
    if (output_path == nullptr || output_path[0] == '\0' || g_profile != nullptr) return;
    bool unclaimed = false;
    if (!atomic_compare_exchange_strong(&g_profile_claimed, &unclaimed, true)) {
        // Another isolate's mutator shares the profiled process CPU clock.
        g_worker_cpu_possible_seen = 1;
        return;
    }
    MalProfileState *state = calloc(1, sizeof(MalProfileState));
    if (state == nullptr) {
        atomic_store(&g_profile_claimed, false);
        return;
    }
    state->record_capacity = MAL_PROFILE_INITIAL_RECORDS;
    state->frame_capacity = MAL_PROFILE_INITIAL_FRAMES;
    state->records = calloc(state->record_capacity, sizeof(MalProfileRecord));
    state->frames = calloc(state->frame_capacity, sizeof(MalProfileFrame));
    usize output_length = strlen(output_path);
    state->output_path = malloc(output_length + 1);
    if (state->output_path != nullptr) memcpy(state->output_path, output_path, output_length + 1);
    if (state->records == nullptr || state->frames == nullptr || state->output_path == nullptr) {
        free(state->records);
        free(state->frames);
        free(state->output_path);
        free(state);
        atomic_store(&g_profile_claimed, false);
        return;
    }
    state->vm = vm;
    state->interval_us = MAL_PROFILE_DEFAULT_INTERVAL_US;
    const char *interval = getenv("MAL_PROFILE_INTERVAL_US");
    if (interval != nullptr) {
        unsigned long parsed = strtoul(interval, nullptr, 10);
        if (parsed >= 1000 && parsed <= 1000000) state->interval_us = (u32) parsed;
    }
    state->start_ns = mal_monotonic_now_ns();
    state->allocation_rng = state->start_ns ^ (u64) (uptr) state ^ 0x9e3779b97f4a7c15ull;
    if (state->allocation_rng == 0) state->allocation_rng = 1;
    const char *capture_identity = getenv("MAL_PROFILE_IDENTITY");
    if (!mal_profile_parse_identity(capture_identity, state->capture_identity) &&
        capture_identity != nullptr) {
        fprintf(stderr, "warning: MAL_PROFILE_IDENTITY must be 64 lowercase hexadecimal characters\n");
    }
    state->allocation_budget = mal_profile_next_allocation_budget(state);
    state->compiler_enabled = getenv("MAL_PROFILE_COMPILER") != nullptr;
#if MAL_PERF_STATS
    if (state->compiler_enabled) {
        state->total_site_count = vm->runtime_image->source_position_count > 0
            ? (u32) vm->runtime_image->source_position_count
            : 0;
        state->counter_site_count = state->total_site_count;
        state->site_counters = calloc(
            (usize) state->counter_site_count * MAL_PROFILE_SITE_EVENT_COUNT,
            sizeof(u64));
        if (state->counter_site_count > 0 && state->site_counters == nullptr) {
            state->compiler_enabled = false;
        } else {
            u32 desired = state->counter_site_count > MAL_PROFILE_MAX_ALLOCATION_COUNTERS / 2
                ? MAL_PROFILE_MAX_ALLOCATION_COUNTERS
                : state->counter_site_count > 512
                    ? state->counter_site_count * 2 : 1024;
            state->allocation_counter_capacity = 1024;
            while (state->allocation_counter_capacity < desired &&
                   state->allocation_counter_capacity < MAL_PROFILE_MAX_ALLOCATION_COUNTERS) {
                state->allocation_counter_capacity *= 2;
            }
            state->allocation_counters = calloc(
                state->allocation_counter_capacity,
                sizeof(MalProfileAllocationCounter));
            if (state->allocation_counters == nullptr) {
                state->allocation_counter_capacity = 0;
            }
        }
    }
#else
    state->compiler_enabled = false;
#endif
    g_profile_pending_ticks = 0;
    g_profile_first_tick_cpu_seconds = -1;
    state->worker_cpu_possible = g_worker_cpu_possible_seen != 0;
    g_profile = state;
    atomic_store_explicit(&g_profile_poll_target, mal_gc_current_poll_target(),
        memory_order_relaxed);

    struct sigaction action = {0};
    action.sa_handler = mal_profile_signal;
    sigemptyset(&action.sa_mask);
    action.sa_flags = SA_RESTART;
    sigaction(SIGPROF, &action, &state->previous_action);
    struct sigaction termination_action = {0};
    termination_action.sa_handler = mal_profile_terminate_signal;
    sigemptyset(&termination_action.sa_mask);
    termination_action.sa_flags = SA_RESTART;
    sigaction(SIGINT, &termination_action, &state->previous_interrupt_action);
    sigaction(SIGTERM, &termination_action, &state->previous_terminate_action);
    struct itimerval timer = {0};
    timer.it_interval.tv_sec = state->interval_us / 1000000u;
    timer.it_interval.tv_usec = state->interval_us % 1000000u;
    timer.it_value = timer.it_interval;
    getitimer(ITIMER_PROF, &state->previous_timer);
    setitimer(ITIMER_PROF, &timer, nullptr);
}

void mal_profile_finish(MalVm *vm) {
    MalProfileState *state = g_profile;
    if (state == nullptr || state->vm != vm || state->finished) return;
    state->finished = true;
    setitimer(ITIMER_PROF, &state->previous_timer, nullptr);
    // A tick that expired before the timer stopped can still be pending on another
    // thread. Ignoring SIGPROF discards it; restoring the default action first would
    // let that tick terminate the process.
    struct sigaction discard_pending = {0};
    discard_pending.sa_handler = SIG_IGN;
    sigemptyset(&discard_pending.sa_mask);
    sigaction(SIGPROF, &discard_pending, nullptr);
    sigaction(SIGPROF, &state->previous_action, nullptr);
    sigaction(SIGINT, &state->previous_interrupt_action, nullptr);
    sigaction(SIGTERM, &state->previous_terminate_action, nullptr);
    g_profile_pending_ticks = 0;
    g_profile_first_tick_cpu_seconds = -1;
    g_profile_termination_signal = 0;
    mal_profile_poll_requested = 0;
    g_profile = nullptr;
    atomic_store_explicit(&g_profile_poll_target, nullptr, memory_order_relaxed);
    state->worker_cpu_possible = state->worker_cpu_possible || g_worker_cpu_possible_seen != 0;
    mal_profile_publish(state);
    mal_profile_publish_symbols(state);
    mal_profile_publish_site_counters(state);
    free(state->records);
    free(state->frames);
    free(state->site_counters);
    free(state->allocation_counters);
    free(state->output_path);
    free(state);
    atomic_store(&g_profile_claimed, false);
}

#endif
