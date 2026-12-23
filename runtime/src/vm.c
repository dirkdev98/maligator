#include "vm.h"

#include <limits.h>
#include <stdio.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#if defined(__APPLE__) || defined(__linux__)
#include <pthread.h>
#endif

#include "async_function.h"
#include "builtin_async_generator.h"
#include "builtin_finalization_registry.h"
#include "builtin_function.h"
#include "builtin_math.h"
#include "bound_function_object.h"
#include "builtin_object.h"
#include "checked_size.h"
#include "fiber.h"
#include "function_object.h"
#include "gc.h"
#include "generator_object.h"
#include "heap_string.h"
#include "intrinsics.h"
#include "microtask.h"
#include "module_links.h"
#include "object_ops.h"
#include "promise_object.h"
#include "perf_stats.h"
#include "profile.h"
#include "proxy_object.h"
#include "text_buffer.h"
#include "value_ops.h"
#include "vm_load.h"
#include "class_layout.h"

#if MAL_NATIVE_FRAME_WALK && defined(__APPLE__)
#include <dlfcn.h>
#include <mach-o/loader.h>
// Zig's macOS headers lack <mach-o/getsect.h>; libSystem still exports the function.
extern uint8_t *getsectiondata(
    const struct mach_header_64 *mhp, const char *segname, const char *sectname,
    unsigned long *size);
#endif
#include "vm_ops.h"

#define g_coroutine_buffer_requests (mal_isolate_locals()->coroutine_buffer_requests)
#define g_coroutine_buffer_allocations (mal_isolate_locals()->coroutine_buffer_allocations)
#define g_coroutine_buffer_reuses (mal_isolate_locals()->coroutine_buffer_reuses)
#define g_coroutine_buffer_releases (mal_isolate_locals()->coroutine_buffer_releases)
#define g_coroutine_buffer_pooled (mal_isolate_locals()->coroutine_buffer_pooled)
#define g_coroutine_buffer_dropped (mal_isolate_locals()->coroutine_buffer_dropped)
#define g_coroutine_buffer_frees (mal_isolate_locals()->coroutine_buffer_frees)
#define g_coroutine_buffer_peak_retained_bytes \
    (mal_isolate_locals()->coroutine_buffer_peak_retained_bytes)
static MAL_ISOLATE_LOCAL u64 g_loaded_instruction_count = 0;
static MAL_ISOLATE_LOCAL u64 g_loaded_instruction_data_count = 0;

static MalShape **mal_vm_ensure_literal_shape_cache(
    MalVm *vm, i32 function_index
) {
    const MalFunction *function = mal_vm_function(vm, function_index);
    if (function->literal_shape_count > 0
        && vm->literal_shape_cache[function_index] == nullptr) {
        vm->literal_shape_cache[function_index] = calloc(
            (usize) function->literal_shape_count, sizeof(MalShape *));
        MAL_PERF_COUNT(function_literal_cache_allocations);
        MAL_PERF_ADD(
            function_literal_cache_bytes,
            (u64) function->literal_shape_count * sizeof(MalShape *));
    }
    return vm->literal_shape_cache[function_index];
}

static void mal_vm_seed_function_known_own_slot_ics(
    MalVm *vm, const MalFunction *function, MalPropertyCachePool *pool
) {
    if (function->instructions != nullptr) {
        // Interpreted functions retain their ordinary bytecode and side table,
        // so discover the sparse certified sites once without another metadata
        // allocation in every MalFunction row.
        for (i32 ip = 0; ip < function->instruction_count; ip++) {
            const MalInstruction *instruction = &function->instructions[ip];
            i32 data_offset;
            i32 ic_index;
            if (instruction->opcode == MAL_OP_LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT) {
                data_offset =
                    instruction->as.load_property_static_known_own_slot.data_offset;
                ic_index = instruction->as.load_property_static_known_own_slot.ic_index;
            } else if (instruction->opcode == MAL_OP_STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT) {
                data_offset =
                    instruction->as.store_property_static_known_own_slot.data_offset;
                ic_index = instruction->as.store_property_static_known_own_slot.ic_index;
            } else {
                continue;
            }
            if (data_offset < 0 || data_offset > function->instruction_data_count - 2 ||
                ic_index < 0 || ic_index >= function->property_ic_count) {
                continue;
            }
            const i32 *data = &function->instruction_data[data_offset];
            i32 candidate_count = data[1];
            if (data[0] < 0 || data[0] >= vm->runtime_image->string_constant_count ||
                candidate_count <= 0 ||
                candidate_count > (function->instruction_data_count - data_offset - 2) / 3) {
                continue;
            }
            MalValue key = mal_value_from_string(vm->string_constant_atoms[data[0]]);
            mal_vm_seed_known_own_slot_ic(
                vm, &pool->sites[ic_index], key, candidate_count, &data[2]);
        }
        return;
    }

    // Native emission drops compiled bytecode. Its otherwise-unused instruction
    // data pointer carries a compact stream:
    //   seedCount, (icIndex, stringIndex, candidateCount, candidate triples...)*
    // This preserves one-time seeding without widening the hot MalFunction row.
    if (function->compiled == nullptr) return;
    const i32 *data = function->instruction_data;
    i32 count = function->instruction_data_count;
    if (data == nullptr || count < 1 || data[0] < 0) return;
    i32 seed_count = data[0];
    i32 offset = 1;
    for (i32 seed = 0; seed < seed_count; seed++) {
        if (offset > count - 3) return;
        i32 ic_index = data[offset++];
        i32 string_index = data[offset++];
        i32 candidate_count = data[offset++];
        if (string_index < 0 || string_index >= vm->runtime_image->string_constant_count ||
            candidate_count <= 0 || candidate_count > (count - offset) / 3 ||
            ic_index < 0 || ic_index >= function->property_ic_count) {
            return;
        }
        MalValue key = mal_value_from_string(vm->string_constant_atoms[string_index]);
        mal_vm_seed_known_own_slot_ic(
            vm, &pool->sites[ic_index], key, candidate_count, &data[offset]);
        offset += candidate_count * 3;
    }
}

void mal_vm_ensure_function_caches(MalVm *vm, i32 function_index) {
    MalPropertyCachePool *pool = &vm->property_cache[function_index];
    const MalFunction *function = mal_vm_function(vm, function_index);
    i32 property_count = function->property_ic_count;
    bool created_property_cache = false;
    if (property_count > 0 && pool->sites == nullptr) {
        pool->sites = calloc((usize) property_count, sizeof(MalInlineCache));
        created_property_cache = true;
        MAL_PERF_COUNT(function_property_cache_allocations);
        MAL_PERF_ADD(
            function_property_cache_bytes,
            (u64) property_count * sizeof(MalInlineCache));
    }
    mal_vm_ensure_literal_shape_cache(vm, function_index);
    if (!created_property_cache) return;

    // Compiler-certified own-slot sites already name every portable literal
    // shape that can hit. Seed their ordinary IC rows once, when the function's
    // dense cache pool is created, instead of rebuilding the key and checking
    // for an empty row on every dynamic access. Precompiled shape rows exist
    // before any function can execute, both at VM initialization and after a
    // program splice. A later generic fallback may replace the row; the
    // instruction's explicit bounded candidates remain its exact backup guard.
    mal_vm_seed_function_known_own_slot_ics(vm, function, pool);
}

static void mal_vm_materialize_precompiled_literal_shapes(
    MalVm *vm, const MalRuntimeImage *program, i32 function_base, i32 string_base);

#define MAL_COROUTINE_POOL_MAX_BYTES ((usize) 1024 * 1024)
#define MAL_COROUTINE_POOL_MAX_BUFFER_BYTES ((usize) 64 * 1024)
#define MAL_COROUTINE_POOL_POWER_CLASS_COUNT 13

typedef struct MalCoroutineBuffer {
    struct MalCoroutineBuffer *next;
    usize capacity;
    u32 used;
    u32 initialized;
    MalValue values[];
} MalCoroutineBuffer;

static_assert(
    MAL_COROUTINE_POOL_CLASS_COUNT == MAL_COROUTINE_POOL_POWER_CLASS_COUNT + 1,
    "coroutine pool class count mismatch"
);
static_assert(
    MAL_COROUTINE_POOL_CLASS_COUNT * MAL_COROUTINE_POOL_MAX_BUFFER_BYTES <=
        MAL_COROUTINE_POOL_MAX_BYTES,
    "coroutine pool must fit one maximum-size buffer per class"
);
static_assert(
    offsetof(MalCoroutineBuffer, values) + sizeof(MalValue) * 4096 <
        MAL_COROUTINE_POOL_MAX_BUFFER_BYTES,
    "coroutine power classes must fit the per-buffer limit"
);

u64 mal_vm_loaded_instruction_count(void) {
    return g_loaded_instruction_count;
}

u64 mal_vm_loaded_instruction_data_count(void) {
    return g_loaded_instruction_data_count;
}

u64 mal_coroutine_buffer_request_count(void) {
    return g_coroutine_buffer_requests;
}

u64 mal_coroutine_buffer_allocation_count(void) {
    return g_coroutine_buffer_allocations;
}

u64 mal_coroutine_buffer_reuse_count(void) {
    return g_coroutine_buffer_reuses;
}

u64 mal_coroutine_buffer_release_count(void) {
    return g_coroutine_buffer_releases;
}

u64 mal_coroutine_buffer_pooled_count(void) {
    return g_coroutine_buffer_pooled;
}

u64 mal_coroutine_buffer_dropped_count(void) {
    return g_coroutine_buffer_dropped;
}

u64 mal_coroutine_buffer_peak_retained_bytes(void) {
    return g_coroutine_buffer_peak_retained_bytes;
}

static usize mal_coroutine_buffer_bytes(usize capacity) {
    return offsetof(MalCoroutineBuffer, values) + sizeof(MalValue) * capacity;
}

static MalCoroutineBuffer *mal_coroutine_buffer_from_values(MalValue *values) {
    return (MalCoroutineBuffer *) ((byte *) values - offsetof(MalCoroutineBuffer, values));
}

/**
 * Map a requested slot count to one directly-indexed retention class. Power-of-two
 * classes cover the common register/argument buffers; the final exact class uses
 * every slot that still fits the 64 KiB per-buffer policy. An out-of-range return
 * means the allocation remains exact-sized and will not be retained.
 */
static u32 mal_coroutine_buffer_class(usize required, usize *capacity_out) {
    usize capacity = 1;
    for (u32 index = 0; index < MAL_COROUTINE_POOL_POWER_CLASS_COUNT; index++) {
        if (required <= capacity) {
            *capacity_out = capacity;
            return index;
        }
        capacity *= 2;
    }

    usize max_capacity =
        (MAL_COROUTINE_POOL_MAX_BUFFER_BYTES - offsetof(MalCoroutineBuffer, values)) /
        sizeof(MalValue);
    if (required <= max_capacity) {
        *capacity_out = max_capacity;
        return MAL_COROUTINE_POOL_POWER_CLASS_COUNT;
    }
    *capacity_out = required;
    return MAL_COROUTINE_POOL_CLASS_COUNT;
}

MalValue *mal_vm_alloc_coroutine_buffer(MalVm *vm, i32 slot_count) {
    usize required = (usize) slot_count;
    usize capacity;
    u32 class_index = mal_coroutine_buffer_class(required, &capacity);
    MalCoroutineBuffer *buffer = class_index < MAL_COROUTINE_POOL_CLASS_COUNT
        ? vm->coroutine_buffer_pools[class_index]
        : nullptr;
    g_coroutine_buffer_requests++;

    if (buffer != nullptr) {
        usize bytes = mal_coroutine_buffer_bytes(buffer->capacity);
        vm->coroutine_buffer_pools[class_index] = buffer->next;
        vm->coroutine_buffer_pool_class_bytes[class_index] -= bytes;
        vm->coroutine_buffer_pool_bytes -= bytes;
        vm->coroutine_buffer_pool_count--;
        g_coroutine_buffer_reuses++;
    }

    if (buffer == nullptr) {
        buffer = malloc(mal_coroutine_buffer_bytes(capacity));
        buffer->capacity = capacity;
        buffer->initialized = 0;
        g_coroutine_buffer_allocations++;
    }
    buffer->next = nullptr;
    buffer->used = (u32) required;
    // Release leaves every previously exposed slot undefined. Preserve that cleared
    // prefix across smaller/equal reuses and initialize only a newly exposed suffix.
    MAL_PERF_ADD(
        coroutine_buffer_allocation_init_slots,
        required > buffer->initialized ? required - buffer->initialized : 0
    );
    for (usize i = buffer->initialized; i < required; i++) {
        buffer->values[i] = mal_value_new_undefined();
    }
    if (required > buffer->initialized) {
        buffer->initialized = (u32) required;
    }
    return buffer->values;
}

/**
 * Reclaim overrepresented classes only when the global byte cap is contended.
 * Donors remain at or above the incoming class's post-admission byte total, so
 * one class cannot fill the pool and permanently exclude another reusable class.
 */
static bool mal_coroutine_buffer_make_room(MalVm *vm, u32 class_index, usize bytes) {
    usize needed = vm->coroutine_buffer_pool_bytes - (MAL_COROUTINE_POOL_MAX_BYTES - bytes);
    usize target = vm->coroutine_buffer_pool_class_bytes[class_index] + bytes;
    usize available = 0;

    for (u32 index = 0; index < MAL_COROUTINE_POOL_CLASS_COUNT; index++) {
        MalCoroutineBuffer *buffer = vm->coroutine_buffer_pools[index];
        if (index == class_index || buffer == nullptr ||
            vm->coroutine_buffer_pool_class_bytes[index] <= target) {
            continue;
        }
        usize unit = mal_coroutine_buffer_bytes(buffer->capacity);
        available +=
            ((vm->coroutine_buffer_pool_class_bytes[index] - target) / unit) * unit;
    }
    if (available < needed) {
        return false;
    }

    for (u32 index = 0; index < MAL_COROUTINE_POOL_CLASS_COUNT && needed > 0; index++) {
        MalCoroutineBuffer *buffer = vm->coroutine_buffer_pools[index];
        if (index == class_index || buffer == nullptr ||
            vm->coroutine_buffer_pool_class_bytes[index] <= target) {
            continue;
        }
        usize unit = mal_coroutine_buffer_bytes(buffer->capacity);
        usize count = (vm->coroutine_buffer_pool_class_bytes[index] - target) / unit;
        while (count > 0 && needed > 0) {
            buffer = vm->coroutine_buffer_pools[index];
            vm->coroutine_buffer_pools[index] = buffer->next;
            vm->coroutine_buffer_pool_class_bytes[index] -= unit;
            vm->coroutine_buffer_pool_bytes -= unit;
            vm->coroutine_buffer_pool_count--;
            free(buffer);
            g_coroutine_buffer_frees++;
            needed = needed > unit ? needed - unit : 0;
            count--;
        }
    }
    return true;
}

static void mal_vm_release_coroutine_buffer_impl(
    MalVm *vm, MalValue *values, bool record_satb
) {
    if (values == nullptr) {
        return;
    }
    MalCoroutineBuffer *buffer = mal_coroutine_buffer_from_values(values);
    g_coroutine_buffer_releases++;
    MAL_PERF_ADD(coroutine_buffer_release_clear_slots, buffer->used);
    for (usize i = 0; i < buffer->used; i++) {
        if (record_satb) {
            mal_gc_write_barrier(buffer->values[i]);
        }
        buffer->values[i] = mal_value_new_undefined();
    }
    buffer->used = 0;

    usize bytes = mal_coroutine_buffer_bytes(buffer->capacity);
    usize class_capacity;
    u32 class_index = mal_coroutine_buffer_class(buffer->capacity, &class_capacity);
    if (class_index >= MAL_COROUTINE_POOL_CLASS_COUNT ||
        class_capacity != buffer->capacity) {
        g_coroutine_buffer_dropped++;
        free(buffer);
        g_coroutine_buffer_frees++;
        return;
    }
    if (vm->coroutine_buffer_pool_bytes > MAL_COROUTINE_POOL_MAX_BYTES - bytes &&
        !mal_coroutine_buffer_make_room(vm, class_index, bytes)) {
        g_coroutine_buffer_dropped++;
        free(buffer);
        g_coroutine_buffer_frees++;
        return;
    }
    buffer->next = vm->coroutine_buffer_pools[class_index];
    vm->coroutine_buffer_pools[class_index] = buffer;
    vm->coroutine_buffer_pool_class_bytes[class_index] += bytes;
    vm->coroutine_buffer_pool_bytes += bytes;
    vm->coroutine_buffer_pool_count++;
    g_coroutine_buffer_pooled++;
    if (vm->coroutine_buffer_pool_bytes > g_coroutine_buffer_peak_retained_bytes) {
        g_coroutine_buffer_peak_retained_bytes = vm->coroutine_buffer_pool_bytes;
    }
}

void mal_vm_release_coroutine_buffer(MalVm *vm, MalValue *values) {
    mal_vm_release_coroutine_buffer_impl(vm, values, true);
}

void mal_vm_release_shaded_coroutine_buffer(MalVm *vm, MalValue *values) {
    mal_vm_release_coroutine_buffer_impl(vm, values, false);
}

void mal_vm_free_coroutine_buffer_pool(MalVm *vm) {
    for (u32 index = 0; index < MAL_COROUTINE_POOL_CLASS_COUNT; index++) {
        MalCoroutineBuffer *buffer = vm->coroutine_buffer_pools[index];
        while (buffer != nullptr) {
            MalCoroutineBuffer *next = buffer->next;
            free(buffer);
            g_coroutine_buffer_frees++;
            buffer = next;
        }
        vm->coroutine_buffer_pools[index] = nullptr;
        vm->coroutine_buffer_pool_class_bytes[index] = 0;
    }
    vm->coroutine_buffer_pool_bytes = 0;
    vm->coroutine_buffer_pool_count = 0;
    if (getenv("MAL_COROUTINE_STATS") != nullptr) {
        fprintf(stderr,
            "[coroutine-teardown] requests=%llu allocations=%llu reuses=%llu "
            "releases=%llu pooled=%llu dropped=%llu frees=%llu\n",
            (unsigned long long) g_coroutine_buffer_requests,
            (unsigned long long) g_coroutine_buffer_allocations,
            (unsigned long long) g_coroutine_buffer_reuses,
            (unsigned long long) g_coroutine_buffer_releases,
            (unsigned long long) g_coroutine_buffer_pooled,
            (unsigned long long) g_coroutine_buffer_dropped,
            (unsigned long long) g_coroutine_buffer_frees);
    }
}

/**
 * Capacity of the contiguous value stack, in MalValue slots. Recursion deeper
 * than this throws a RangeError, matching engines that cap the call stack. A
 * frame consumes register_count + arg_count slots, so this bounds call depth.
 */
#define MAL_VALUE_STACK_CAPACITY (256 * 1024)

/*
 * The interpreter's frame array is allocated once at this fixed capacity and
 * never reallocated, so a frame pointer (`callable` in the op handlers) stays
 * valid across a re-entrant call that pushes more frames — e.g. a property
 * getter or `valueOf` invoked mid-instruction, which would otherwise move the
 * array out from under the handler's pending register write-back. Call depth is
 * already bounded by the value stack (a RangeError on overflow); this is a
 * second, higher backstop (deep recursion overflows the value stack first for
 * any function with a non-trivial register window). Lazily committed, so the
 * resident cost tracks actual depth, not the reservation.
 */
#define MAL_MAX_CALL_FRAMES (64 * 1024)

// Keep ordinary splices in contiguous storage; overflow pages preserve cell
// addresses when later images exhaust the initial reservation.
#define MAL_INITIAL_STRING_CONSTANT_CAPACITY (128 * 1024)
#define MAL_INITIAL_BIGINT_CONSTANT_CAPACITY (16 * 1024)

static void mal_vm_free_constant_pages(MalConstantPages *pool) {
    for (i32 page = 0; page < pool->count; page++) free(pool->pages[page]);
    free(pool->pages);
}

static MalEnv *mal_env_new_storage(
    MalVm *vm, MalEnv *parent, i32 function_index, i32 count, bool compact_parent, const MalValue *values
) {
    MalEnv *env = mal_heap_alloc_uninitialized(
        &vm->heap, sizeof(MalEnv) + sizeof(MalValue) * (usize) count, MAL_HEAP_ENV
    );
    env->parent = parent;
    env->function_index = function_index;
    env->slot_count = count;
    env->compact_parent = compact_parent;
    env->compact_chain_length = 0;
    if (compact_parent && function_index >= 0) {
        if (parent == nullptr) {
            env->compact_chain_length = 1;
        } else {
            bool terminal = mal_env_is_single_owner(parent);
            MalEnv *scope = terminal ? mal_env_untag_single_owner(parent) : parent;
            u16 length = terminal ? 1 : scope->compact_chain_length;
            if (scope->compact_parent && length > 0 && length < UINT16_MAX &&
                    scope->function_index == function_index - 1) {
                env->compact_chain_length = length + 1;
            }
        }
    } else if (compact_parent && function_index != MAL_ENV_WITH_OBJECT && parent != nullptr) {
        env->compact_chain_length = mal_env_block_chain_length(parent);
    }
    for (i32 i = 0; i < count; i++) {
        MalValue value = values == nullptr ? mal_value_new_undefined() : values[i];
#if defined(__wasi__)
        env->slots[i] = value;
#else
        atomic_init(&env->slots[i], value);
#endif
    }
    if (function_index >= 0) MAL_PERF_COUNT(capture_environments);
    else MAL_PERF_COUNT(scope_environments);
    if (values != nullptr) {
        MAL_PERF_COUNT(deferred_capture_environments);
        // A cell allocated black during marking is old and may now hold young values.
        mal_gc_remember_if_old(&env->header);
    }
    return env;
}

static bool mal_env_inherits_compact_parent(MalVm *vm, MalEnv *parent, i32 function_index) {
    return function_index >= 0
        ? function_index < vm->runtime_image->function_count &&
            mal_vm_function(vm, function_index)->closure_captures != nullptr
        : parent != nullptr && (mal_env_is_single_owner(parent) || parent->compact_parent ||
            mal_env_is_capture_display(parent));
}

MalEnv *mal_env_new(MalVm *vm, MalEnv *parent, i32 function_index, i32 count) {
    return mal_env_new_storage(
        vm, parent, function_index, count,
        mal_env_inherits_compact_parent(vm, parent, function_index), nullptr);
}

MalEnv *mal_env_new_compact(MalVm *vm, MalEnv *parent, i32 function_index, i32 count) {
    return mal_env_new_storage(vm, parent, function_index, count, true, nullptr);
}

MalEnv *mal_env_new_from_frame(
    MalVm *vm, MalEnv *parent, i32 function_index, i32 count, bool compact, const MalValue *values
) {
    return mal_env_new_storage(
        vm, parent, function_index, count,
        compact || mal_env_inherits_compact_parent(vm, parent, function_index), values);
}

MalEnv *mal_env_new_with_object(MalVm *vm, MalEnv *parent, MalValue object,
    i32 function_index, i32 scope_index, i32 record_kind) {
    MalEnv *env = mal_env_new(vm, parent, MAL_ENV_WITH_OBJECT, MAL_ENV_RECORD_SLOTS);
    env->slots[MAL_ENV_RECORD_OBJECT] = object;
    env->slots[MAL_ENV_RECORD_KIND] = mal_value_from_i32(record_kind);
    env->slots[MAL_ENV_RECORD_OWNER] = mal_value_from_i32(function_index);
    env->slots[MAL_ENV_RECORD_SCOPE] = mal_value_from_i32(scope_index);
    return env;
}

// Bytes of C stack kept in reserve below the limit: a single compiled frame (its
// MalValue registers) plus the runtime helpers it may call before the next
// compiled-entry check. Generous — the stack is megabytes, so reserving this much
// costs nothing but prevents the deepest single level from overrunning.
#define MAL_NATIVE_STACK_MARGIN (512u * 1024u)

/**
 * The lowest C-stack address a compiled-function entry may sit at before recursion is
 * refused (see MalVm.stack_limit). Queries the current thread's stack bounds; returns
 * 0 (check disabled, the depth counter is the only guard) if they are unavailable.
 * The stack grows down, so the limit is the stack's low end plus the safety margin.
 */
static uptr mal_vm_compute_stack_limit(void) {
#if defined(__APPLE__)
    pthread_t self = pthread_self();
    void *top = pthread_get_stackaddr_np(self); // highest address (stack base)
    size_t size = pthread_get_stacksize_np(self);
    if (top == nullptr || size == 0) {
        return 0;
    }
    return (uptr) top - (uptr) size + MAL_NATIVE_STACK_MARGIN;
#elif defined(__linux__)
    pthread_attr_t attr;
    if (pthread_getattr_np(pthread_self(), &attr) != 0) {
        return 0;
    }
    void *low = nullptr;
    size_t size = 0;
    int ok = pthread_attr_getstack(&attr, &low, &size);
    pthread_attr_destroy(&attr);
    if (ok != 0 || low == nullptr || size == 0) {
        return 0;
    }
    return (uptr) low + MAL_NATIVE_STACK_MARGIN; // getstack returns the low end
#else
    return 0;
#endif
}

static uptr mal_vm_compute_stack_top(void) {
#if defined(__APPLE__)
    return (uptr) pthread_get_stackaddr_np(pthread_self());
#elif defined(__linux__)
    pthread_attr_t attr;
    if (pthread_getattr_np(pthread_self(), &attr) != 0) {
        return 0;
    }
    void *low = nullptr;
    size_t size = 0;
    int ok = pthread_attr_getstack(&attr, &low, &size);
    pthread_attr_destroy(&attr);
    return ok != 0 || low == nullptr ? 0 : (uptr) low + size;
#else
    return 0;
#endif
}

/** Phase 1: establish allocation-safe engine state before adopting a program. */
static void mal_vm_init_engine_state(MalVm *vm) {
    vm->compiled_state = nullptr;
    vm->dynamic_functions = nullptr;
    vm->dynamic_function_count = 0;
    vm->dynamic_function_capacity = 0;
    vm->literal_cache_count = 0;
    vm->literal_cache_cursor = 0;
    vm->data_view_accessor_hint = 0;
#if !MAL_REALMS
    memset(vm->known_primordial_values, 0, sizeof(vm->known_primordial_values));
    memset(vm->known_math_operations, 0, sizeof(vm->known_math_operations));
#endif
    vm->error_stack_marker = mal_value_new_undefined();
    vm->error_callsite_marker = mal_value_new_undefined();
    vm->blob_url_store = mal_value_new_undefined();
    vm->node_http_headers_marker = mal_value_new_undefined();
    vm->node_net_timeout_marker = mal_value_new_undefined();
    vm->node_body_chunk_converter = nullptr;
    vm->mark_resource_timing = nullptr;
    vm->allocation_error = mal_value_new_undefined();
    vm->tiny_string_cache = nullptr;
    memset(vm->regexp_protocol_methods, 0, sizeof(vm->regexp_protocol_methods));
    vm->small_uint_string_cache = nullptr;
    vm->small_uint_string_cache_scan_limit = 0;
    vm->small_bigint_cache = nullptr;
    vm->async_function_state_pool_count = 0;
    memset(vm->async_function_state_pool, 0, sizeof(vm->async_function_state_pool));
    vm->array_join_frames = nullptr;
    memset(vm->private_append_cache, 0, sizeof(vm->private_append_cache));
    memset(vm->has_cache, 0, sizeof(vm->has_cache));
    vm->key_atom_cache.string = nullptr;
    mal_module_link_registry_init(&vm->module_links);
    vm->semantic_epochs = (MalSemanticEpochs) {
        .activity = MAL_SEMANTIC_EPOCH_INITIAL,
        .array_elements = MAL_SEMANTIC_EPOCH_INITIAL,
        .watched_objects = MAL_SEMANTIC_EPOCH_INITIAL,
        .watched_methods = MAL_SEMANTIC_EPOCH_INITIAL,
        .iterator_lookups = MAL_SEMANTIC_EPOCH_INITIAL,
        .array_iteration = MAL_SEMANTIC_EPOCH_INITIAL,
        .string_iteration = MAL_SEMANTIC_EPOCH_INITIAL,
        .collection_iteration = MAL_SEMANTIC_EPOCH_INITIAL,
        .generator_protocol = MAL_SEMANTIC_EPOCH_INITIAL,
        .primordial_bindings = MAL_SEMANTIC_EPOCH_INITIAL,
    };
	mal_gc_init(vm);
}

static MalFunction mal_vm_expand_native_function(const MalNativeFunction *row) {
    return (MalFunction) {
        .mapped_argument_slots = row->mapped_argument_slots,
        .closure_captures = row->closure_captures,
        .instruction_data = row->instruction_data,
        .compiled = row->compiled,
        .native_positions = row->positions,
        .name_string_index = row->name_string_index,
        .kind = row->kind,
        .parameter_count = row->parameter_count,
        .mapped_argument_count = row->mapped_argument_count,
        .length = row->length,
        .register_count = row->register_count,
        .captured_count = row->captured_count,
        .closure_capture_owner_count = row->closure_capture_owner_count,
        .argument_retention_limit = row->argument_retention_limit,
        .property_ic_count = row->property_ic_count,
        .literal_shape_count = row->literal_shape_count,
        .instruction_data_count = row->instruction_data_count,
        .file_index = row->file_index,
        .position_count = -row->position_count,
        .strict = row->strict,
        .needs_arguments = row->needs_arguments,
        .mapped_arguments = row->mapped_arguments,
        .is_derived_constructor = row->is_derived_constructor,
        .is_class_constructor = row->is_class_constructor,
        .constructor_slot_reserve = row->constructor_slot_reserve,
        .has_prototype = row->has_prototype,
    };
}

/** Phase 2: adopt immutable input tables into VM-owned, spliceable storage. */
static void mal_vm_adopt_program_image(MalVm *vm, const MalRuntimeImage *program) {
	if (program->initialize_generated_data != nullptr) {
        program->initialize_generated_data();
    }

    vm->live_runtime_image = *program;
    // Realm initialization reads the policy, so it is fixed before any intrinsic exists.
    vm->engine_policy = program->engine_policy;
    // Links describe one image; the merged program spliced from them has none.
    vm->live_runtime_image.module_import_count = 0;
    vm->live_runtime_image.module_imports = nullptr;
    vm->live_runtime_image.module_export_count = 0;
    vm->live_runtime_image.module_exports = nullptr;
    vm->runtime_image = &vm->live_runtime_image;

    i32 function_count = program->function_count;
    vm->function_capacity = function_count > 0 ? function_count : 1;
    MalFunction *functions = malloc(sizeof(MalFunction) * (usize) vm->function_capacity);
    if (program->native_function_rows) {
        for (i32 i = 0; i < function_count; i++) {
            functions[i] = mal_vm_expand_native_function(&program->native_functions[i]);
        }
    } else if (function_count > 0) {
        memcpy(functions, program->functions, sizeof(MalFunction) * (usize) function_count);
    }
    vm->live_runtime_image.functions = functions;
    vm->live_runtime_image.native_function_rows = false;
    for (i32 i = 0; i < function_count; i++) {
        g_loaded_instruction_count += (u64) functions[i].instruction_count;
        g_loaded_instruction_data_count += (u64) functions[i].instruction_data_count;
    }

    i32 string_count = program->string_constant_count;
    vm->initial_string_constants = program->string_constants;
    vm->initial_string_constant_count = string_count;
    vm->string_primary_capacity = string_count > MAL_INITIAL_STRING_CONSTANT_CAPACITY ? string_count : MAL_INITIAL_STRING_CONSTANT_CAPACITY;
    MalString *strings = malloc(sizeof(MalString) * (usize) vm->string_primary_capacity);
    if (string_count > 0) {
        memcpy(strings, program->string_constants, sizeof(MalString) * (usize) string_count);
    }
    vm->live_runtime_image.string_constants = strings;
    vm->string_constant_pages = (MalConstantPages) {0};
    vm->string_atom_capacity = vm->string_primary_capacity;
    vm->string_constant_atoms =
        calloc((usize) vm->string_atom_capacity, sizeof(MalString *));

    i32 bigint_count = program->bigint_constant_count;
    vm->bigint_primary_capacity = bigint_count > MAL_INITIAL_BIGINT_CONSTANT_CAPACITY ? bigint_count : MAL_INITIAL_BIGINT_CONSTANT_CAPACITY;
    MalBigInt *bigints = malloc(sizeof(MalBigInt) * (usize) vm->bigint_primary_capacity);
    if (bigint_count > 0) {
        memcpy(bigints, program->bigint_constants, sizeof(MalBigInt) * (usize) bigint_count);
    }
    vm->live_runtime_image.bigint_constants = bigints;
    vm->bigint_constant_pages = (MalConstantPages) {0};

    i32 literal_template_count = program->literal_template_data_count;
    vm->literal_template_capacity = literal_template_count > 0 ? literal_template_count : 1;
    u32 *literal_templates = malloc(sizeof(u32) * (usize) vm->literal_template_capacity);
    if (literal_template_count > 0) {
        memcpy(literal_templates, program->literal_template_data,
               sizeof(u32) * (usize) literal_template_count);
    }
    vm->live_runtime_image.literal_template_data = literal_templates;

    i32 cjs_module_count = program->cjs_module_count;
    vm->cjs_module_capacity = cjs_module_count > 0 ? cjs_module_count : 1;
    i32 *cjs_module_function_indices =
        malloc(sizeof(i32) * (usize) vm->cjs_module_capacity);
    if (cjs_module_count > 0) {
        memcpy(
            cjs_module_function_indices,
            program->cjs_module_function_indices,
            sizeof(i32) * (usize) cjs_module_count);
    }
    vm->live_runtime_image.cjs_module_function_indices =
        cjs_module_function_indices;
    MalSourceBuiltinProvider *providers = program->source_builtin_provider_count == 0 ? nullptr
        : malloc(sizeof(*providers) * (usize) program->source_builtin_provider_count);
    if (program->source_builtin_provider_count > 0)
        memcpy(providers, program->source_builtin_providers,
               sizeof(*providers) * (usize) program->source_builtin_provider_count);
    for (i32 i = 0; i < program->source_builtin_provider_count; i++) {
        MalHostInstallSlot *state = providers[i].state_count == 0 ? nullptr
            : malloc(sizeof(*state) * (usize) providers[i].state_count);
        if (providers[i].state_count > 0)
            memcpy(state, providers[i].state, sizeof(*state) * (usize) providers[i].state_count);
        providers[i].state = state;
        MalSourceBuiltinImport *imports = providers[i].import_count == 0 ? nullptr
            : malloc(sizeof(*imports) * (usize) providers[i].import_count);
        if (providers[i].import_count > 0)
            memcpy(imports, providers[i].imports, sizeof(*imports) * (usize) providers[i].import_count);
        providers[i].imports = imports;
    }
    vm->live_runtime_image.source_builtin_providers = providers;
    i32 file_count = program->file_count;
    vm->file_capacity = file_count > 0 ? file_count : 1;
    const char **files = malloc(sizeof(char *) * (usize) vm->file_capacity);
    if (file_count > 0) {
        memcpy(files, program->files, sizeof(char *) * (usize) file_count);
    }
    vm->live_runtime_image.files = files;
    vm->file_string_atoms = calloc(
        (usize) vm->file_capacity, sizeof(MalString *));

    vm->source_position_capacity = 0;
    if (!program->compact_source_position_rows) {
        i32 source_position_count = program->source_position_count;
        vm->source_position_capacity = source_position_count > 0 ? source_position_count : 1;
        MalSourcePos *source_positions = malloc(
            sizeof(MalSourcePos) * (usize) vm->source_position_capacity);
        if (source_position_count > 0) {
            memcpy(source_positions, program->source_positions,
                   sizeof(MalSourcePos) * (usize) source_position_count);
        }
        vm->live_runtime_image.source_positions = source_positions;
    }
	vm->function_cjs_module_bases =
		calloc((usize) vm->function_capacity, sizeof(i32));
    vm->cjs_module_bases_vary = false;
    vm->call_entries = calloc((usize) vm->function_capacity, sizeof(MalCompiledFunction));
    for (i32 i = 0; i < function_count; i++) mal_vm_refresh_call_entry(vm, i);
}

void mal_closure_metadata_pool_free(MalClosureMetadataPool *pool) {
    for (usize i = 0; i < pool->page_count; i++) {
        MalClosureMetadata *page = pool->pages[i];
        if (page == nullptr) continue;
        for (usize j = 0; j < MAL_CLOSURE_METADATA_PAGE_SIZE; j++) free(page[j].named);
        free(page);
    }
    free(pool->pages);
}

/** Phase 3: allocate execution stacks, caches, queues, and host-neutral state. */
static void mal_vm_init_execution_state(MalVm *vm, const MalRuntimeImage *program) {
	vm->property_cache =
        calloc((usize) vm->function_capacity, sizeof(MalPropertyCachePool));
    vm->literal_shape_cache =
        calloc((usize) vm->function_capacity, sizeof(MalShape **));
#if !MAL_REALMS
    vm->closure_metadata = (MalClosureMetadataPool) {0};
#endif
    mal_vm_class_cells_init(vm, program);
    vm->property_stub = nullptr;
    vm->inherited_property_stub = nullptr;
    vm->builtin_missing_rows = nullptr;
    vm->launch = (MalHostLaunchContext) {0};
    vm->iterator_result_shape = nullptr;
    vm->read_result_shape = nullptr;
    memset(vm->arguments_shapes, 0, sizeof(vm->arguments_shapes));
    vm->uint8_set_from_result_shape = nullptr;
    vm->proxy_revocable_result_shape = nullptr;
    vm->data_descriptor_shape = nullptr;
    vm->accessor_descriptor_shape = nullptr;
    vm->regexp_instance_shape = nullptr;
    vm->regexp_result_shape = nullptr;
    vm->regexp_result_indices_shape = nullptr;
    vm->regexp_indices_shape = nullptr;
    memset(vm->shape_copy_cache, 0, sizeof(vm->shape_copy_cache));
    vm->node_http_socket_append_plan = (MalShapeAppendPlan) {0};
    vm->node_http_incoming_message_source_append_plan = (MalShapeAppendPlan) {0};
    vm->node_http_incoming_message_dispatch_append_plan = (MalShapeAppendPlan) {0};
    vm->node_http_object_prototype_shape = nullptr;
    vm->node_http_event_emitter_prototype_shape = nullptr;
    vm->node_http_stream_prototype_shape = nullptr;
    vm->node_http_readable_prototype_shape = nullptr;
    vm->node_http_incoming_message_prototype_shape = nullptr;
    vm->node_http_server_response_prototype_shape = nullptr;
    vm->node_http_object_prototype_properties = 0;
    vm->node_http_event_emitter_prototype_properties = 0;
    vm->node_http_stream_prototype_properties = 0;
    vm->node_http_readable_prototype_properties = 0;
    vm->node_http_incoming_message_prototype_properties = 0;
    vm->node_http_server_response_prototype_properties = 0;
    vm->node_http_server_response_constructor_append_plan = (MalShapeAppendPlan) {0};
    vm->node_http_server_response_dispatch_append_plan = (MalShapeAppendPlan) {0};
    vm->node_http_server_response_constructed_dispatch_append_plan = (MalShapeAppendPlan) {0};
    vm->node_path_parse_shape = nullptr;
    vm->node_url_instance_shape = nullptr;
    vm->node_fs_stats_shape = nullptr;
    vm->node_string_decoder_state_shape = nullptr;
    vm->node_string_decoder_shape = nullptr;
    vm->node_sqlite_run_result_shape = nullptr;
    vm->ffi = nullptr;
    vm->ffi_callbacks_shutdown = nullptr;
    vm->interp_call_cache = nullptr;
    vm->global_property_cache = nullptr;
    vm->exact_script_call = nullptr;
    vm->global_capacity = program->global_count > 0 ? program->global_count : 1;
#if !MAL_REALMS
    vm->global_environment = (MalGlobalEnvironment) {0};
    vm->globals = malloc(sizeof(MalValue) * (usize) vm->global_capacity);
#endif
    // Fixed-capacity, never reallocated (see MAL_MAX_CALL_FRAMES): keeps every
    // live frame pointer stable across re-entrant calls.
    vm->frame_capacity = MAL_MAX_CALL_FRAMES;
    vm->frames = malloc(mal_vm_frame_storage_bytes(vm->frame_capacity));
    vm->frame_count = 0;

    vm->value_stack_capacity = MAL_VALUE_STACK_CAPACITY;
    vm->value_stack = malloc(sizeof(MalValue) * (usize) vm->value_stack_capacity);
    vm->value_stack_size = 0;
    vm->service_epoch = 0;
    vm->proxy_dispatch_depth = 0;
    vm->stack_limit = mal_vm_compute_stack_limit();
    vm->native_stack_top = mal_vm_compute_stack_top();
    mal_vm_sync_entry_stack_limit(vm);
    vm->gc_native_frames = 0;
    // Fibers: the main fiber is created at the end of init (once every exec field
    // it adopts is finalized). Null the list heads first so init_main can link on.
    vm->current_fiber = nullptr;
    vm->fibers_head = nullptr;
    // Host context (reactor/timers) is attached by the host layer, not the engine.
    vm->host = nullptr;
    vm->host_personality = MAL_HOST_PERSONALITY_NONE;
    vm->host_node = (vm->engine_policy & MAL_ENGINE_POLICY_NODE_HOST) != 0;
    vm->web_groups_published = 0;
    vm->console_node_hooks = nullptr;
    vm->prepared_values = nullptr;
    vm->runtime_cleanups = nullptr;
    vm->runtime_cleanup_count = 0;
    vm->runtime_cleanup_capacity = 0;
    vm->active_job = nullptr;
    vm->kept_objects = nullptr;
    vm->kept_count = 0;
    vm->kept_capacity = 0;

    vm->compiler_fn = mal_value_new_undefined();
    vm->compiler_installed = false;
    vm->loaded_images = nullptr;
    vm->loaded_image_count = 0;
    vm->loaded_image_capacity = 0;

    vm->native_frames = nullptr;
    vm->native_frame_count = 0;
    vm->native_frame_capacity = 0;
    vm->root_frame_head = nullptr;
#if MAL_PROFILE
    vm->profile_current_site_id = -1;
#endif
    vm->frame_seq = 0;
    vm->captured_traces = nullptr;
    vm->captured_trace_free_next = nullptr;
    vm->captured_trace_count = 0;
    vm->captured_trace_capacity = 0;
    vm->captured_trace_free_head = -1;
    vm->captured_trace_live_count = 0;

    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    vm->async_context = nullptr;
    vm->async_execution = (MalAsyncExecution) {.resource = MAL_VALUE_UNDEFINED};
    vm->async_hook_flags = 0;
    vm->async_next_id = 2;
    vm->async_resource_key = MAL_VALUE_UNDEFINED;
    vm->async_hook_emit = nullptr;
    vm->node_v8_expose_gc = false;
    vm->node_builtin_loader = nullptr;
    vm->linked_source_builtin = nullptr;

    vm->microtasks = (MalJobQueue) {};
    vm->next_ticks = (MalJobQueue) {};
    vm->job_blocks = nullptr;
    vm->job_active_block = nullptr;
    vm->job_spare_blocks = nullptr;
    vm->job_idle_block_count = 0;
    for (u32 i = 0; i < MAL_COROUTINE_POOL_CLASS_COUNT; i++) {
        vm->coroutine_buffer_pools[i] = nullptr;
        vm->coroutine_buffer_pool_class_bytes[i] = 0;
    }
    vm->coroutine_buffer_pool_bytes = 0;
    vm->coroutine_buffer_pool_count = 0;
    vm->async_generator_request_pool = nullptr;
    vm->async_generator_request_pool_count = 0;
    vm->async_generator_awaited_next = nullptr;
    vm->finalization_registry_cell_pool = nullptr;
    vm->finalization_registry_cell_pool_count = 0;
    vm->unhandled_rejections = (MalRejectionQueue) {};
    vm->late_handled_rejections = (MalRejectionQueue) {};
    vm->next_rejection_id = 0;
    vm->notify_rejection = nullptr;
    vm->handle_uncaught = nullptr;
    vm->rejection_error = nullptr;
	vm->entry_async_promise = mal_value_new_undefined();
	vm->worker_module_function = 0;
    vm->errors_forwarded = false;
    vm->worker_rejections_fatal = false;
    vm->rejection_reasons_forwarded = false;
    vm->uncaught_reported = false;
    vm->resumed_async = nullptr;
}

/** Phase 4: create language heap roots, intrinsics, module state, and the main fiber. */
static void mal_vm_init_language_state(MalVm *vm, const MalRuntimeImage *program) {
    vm->symbol_registry = (MalSymbolRegistry) {0};
    vm->atoms = (MalAtomStore) {0};
    vm->native_source_cache = (MalNativeSourceCache) {0};
	mal_heap_init(&vm->heap, 0);
    mal_gc_configure_heap(vm);
    // Interned so closures, natives, and program constants share one transition key;
    // a private copy made every closure creation compare these names by content.
    vm->heap.native_function_length_key =
        mal_atom_store_intern(&vm->atoms, mal_string_new_ascii(&vm->heap, "length", 6));
    vm->heap.native_function_name_key =
        mal_atom_store_intern(&vm->atoms, mal_string_new_ascii(&vm->heap, "name", 4));
#if MAL_REALMS
    // global_capacity is already established above, so the initial realm can own
    // both its absolute globals array and intrinsics before intrinsic initialization.
    // mal_realm_new links only after all active root slots are safe to scan.
    vm->runtime_source = nullptr;
    vm->runtime_compiler_realm = nullptr;
    vm->runtime_plan_cache = nullptr;
    vm->realms = nullptr;
    vm->initial_realm = mal_realm_new(vm);
    // Enter the initial realm: sets both VM aliases and primes heap.current_realm.
    mal_realm_switch(vm, vm->initial_realm);
#else
    for (i32 i = 0; i < program->global_count; i++) {
        vm->globals[i] = mal_value_new_undefined();
    }
#endif
    for (i32 i = 0; i < MAL_INTRINSIC_COUNT; i++) {
        vm->intrinsics[i] = mal_value_new_undefined();
    }
    // Emitted rows carry their content hash, so interning every image constant
    // here costs one probe each in a table sized once.
    mal_atom_store_reserve(&vm->atoms, (u32) program->string_constant_count);
    for (i32 i = 0; i < program->string_constant_count; i++) {
        vm->string_constant_atoms[i] = mal_atom_store_intern(
            &vm->atoms, (MalString *) mal_vm_string_constant(vm, i));
    }
    // A guarded own-slot load may execute before its source allocation site.
    // Build only those named literal shapes now, after their canonical atoms
    // exist, so both compiled and interpreted guards can hit on first use.
    mal_vm_materialize_precompiled_literal_shapes(vm, program, 0, 0);
    for (u32 i = 0; i < MAL_HOT_KEY_COUNT; i++) {
        vm->hot_intrinsic_keys[i] = nullptr;
    }
    vm->closure_metadata_shape = nullptr;
    for (u32 i = 0; i < MAL_ASCII_ATOM_CACHE_CAPACITY; i++) {
        vm->ascii_atom_cache[i] = (MalAsciiAtomCacheEntry) {0};
    }
    memset(vm->string_case_cache, 0, sizeof(vm->string_case_cache));
    for (u32 i = 0; i < MAL_STATIC_SLOT_CACHE_CAPACITY; i++) {
        vm->static_slot_cache[i] = (MalStaticSlotCacheEntry) {0};
    }
    vm->regexp_templates = nullptr;
    vm->static_load_sites = nullptr;
    vm->node_stream_caches = nullptr;
    vm->node_emit_loads = nullptr;
    vm->literal_template_shapes = nullptr;
    vm->json_key_cache = nullptr;
    vm->json_plan_cache = nullptr;
    for (u32 i = 0; i < MAL_WATCHED_LOOKUP_CACHE_CAPACITY; i++) {
        vm->watched_lookup_cache[i] = (MalWatchedLookupEntry) {0};
    }
    for (u32 i = 0; i < MAL_TO_STRING_TAG_CACHE_CAPACITY; i++) {
        vm->to_string_tag_cache[i] = (MalToStringTagEntry) {0};
    }
    for (u32 i = 0; i < 256; i++) {
        vm->code_unit_strings[i] = nullptr;
    }

    memset(vm->wide_code_unit_strings, 0, sizeof(vm->wide_code_unit_strings));
    memset(vm->builtin_instance_prototypes, 0, sizeof(vm->builtin_instance_prototypes));
    mal_intrinsics_init(vm);

    // Build the emergency exception while allocation is healthy, without normal
    // stack capture. Its throw path later only copies this rooted value.
    vm->allocation_error = mal_vm_create_allocation_error(vm);

    // CommonJS module registry: one lazily-loaded slot per CJS module.
    if (program->cjs_module_count > 0) {
        vm->cjs_registry = malloc(sizeof(MalCjsModuleSlot) * (usize) program->cjs_module_count);
        for (i32 i = 0; i < program->cjs_module_count; i++) {
            vm->cjs_registry[i] = (MalCjsModuleSlot) {
                .module_object = mal_value_new_undefined(),
                .loaded = false,
                .alias = -1,
            };
        }
    } else {
        vm->cjs_registry = nullptr;
    }

    // Main fiber: adopts the OS stack and the VM's now-finalized exec buffers, and
    // becomes the running fiber. Every subsequent spawned fiber gets its own stack
    // + exec slice, swapped in/out of these same MalVm fields on a context switch.
	MalFiber *main_fiber = malloc(sizeof(MalFiber));
	mal_fiber_init_main(main_fiber, vm);
	mal_profile_init(vm);
}

void mal_vm_init(MalVm *vm, const MalRuntimeImage *program) {
	mal_isolate_claim_sole();
	vm->isolate = &mal_isolate;
	mal_vm_init_engine_state(vm);
	mal_vm_adopt_program_image(vm, program);
	mal_vm_init_execution_state(vm, program);
	mal_vm_init_language_state(vm, program);
	// The first image of a relocatable program links nothing in; it only publishes.
	mal_vm_publish_module_exports(vm, program, nullptr, 0);
	if (program->initialize_isolate != nullptr) program->initialize_isolate(vm);
}

MalValue mal_vm_cjs_require(MalVm *vm, i32 id) {
    return mal_vm_cjs_require_wrapper(vm, id, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED,
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, false);
}

static bool mal_vm_cjs_add_child(MalVm *vm, MalValue parent, MalValue child, bool cached) {
    if (mal_value_is_undefined(parent)) return true;
    MalValue children;
    if (!mal_vm_get_property(vm, parent, mal_intrinsic_string_key(vm, "children"), &children)) return false;
    if (!mal_value_is_truthy(children)) return true;

    MalRootSpan root;
    mal_gc_root(&root, &children, 1);
    MalValue already_listed = cached
        ? mal_known_native_mal_builtin_array_includes(vm, children, &child, 1,
            MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED)
        : MAL_VALUE_FALSE;
    if (vm->completion.kind != MAL_COMPLETION_THROW && already_listed != MAL_VALUE_TRUE)
        (void) mal_known_native_mal_builtin_array_push(vm, children, &child, 1,
            MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED);
    mal_gc_unroot(&root);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

static void mal_vm_cjs_remove_child(MalVm *vm, MalValue parent, MalValue child) {
    if (mal_value_is_undefined(parent)) return;
    MalValue roots[] = {vm->completion.value, MAL_VALUE_UNDEFINED};
    MalCompletion pending = vm->completion;
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    vm->completion = (MalCompletion) {MAL_COMPLETION_NORMAL, MAL_VALUE_UNDEFINED};
    if (mal_vm_get_property(vm, parent, mal_intrinsic_string_key(vm, "children"), &roots[1])
        && mal_value_is_array_object(roots[1])) {
        MalValue index = mal_known_native_mal_builtin_array_index_of(vm, roots[1], &child, 1,
            MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED);
        if (vm->completion.kind != MAL_COMPLETION_THROW && index != mal_value_from_i32(-1)) {
            MalValue args[] = {index, mal_value_from_i32(1)};
            (void) mal_known_native_mal_builtin_array_splice(vm, roots[1], args, countof(args),
                MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED);
        }
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) vm->completion = pending;
    mal_gc_unroot(&root);
}

MalValue mal_vm_cjs_require_wrapper(MalVm *vm, i32 id, MalValue wrapper, MalValue filename,
    MalValue dirname, MalValue parent, bool main) {
    if (vm->cjs_module_bases_vary) {
        i32 caller_function_index = mal_vm_innermost_function(vm);
        if (caller_function_index >= 0) id += vm->function_cjs_module_bases[caller_function_index];
    }
    if (id < 0 || id >= vm->runtime_image->cjs_module_count) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "invalid CommonJS module id");
        return mal_value_new_undefined();
    }
    if (vm->cjs_registry[id].alias >= 0) id = vm->cjs_registry[id].alias;

    MalCjsModuleSlot *slot = &vm->cjs_registry[id];
    MalKey exports_key = mal_intrinsic_string_key(vm, (const byte *) "exports");

    // Already loaded (or mid-load, for a circular require): hand back the live
    // module.exports.
    if (slot->loaded) {
        MalValue module = slot->module_object;
        if (!mal_vm_cjs_add_child(vm, parent, module, true)) return MAL_VALUE_UNDEFINED;
        MalValue exports = MAL_VALUE_UNDEFINED;
        mal_vm_get_property(vm, module, exports_key, &exports);
        return exports;
    }

    // Publish the module before executing the wrapper so cycles see its partial exports.
    enum { Exports = 0, Require, Module };
    MalValue args[5] = {
        [Exports] = MAL_VALUE_UNDEFINED,
        [Require] = vm->intrinsics[MAL_INTRINSIC_CJS_REQUIRE],
        [Module] = MAL_VALUE_UNDEFINED,
        filename,
        dirname,
    };
    MalRootSpan args_span;
    mal_gc_root(&args_span, args, countof(args));
    args[Exports] = mal_value_from_object(mal_intrinsic_new_object(vm));
    args[Module] = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalObject *module = mal_value_to_object(args[Module]);
    MalPropertyFlags visible = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
    bool has_path = !mal_value_is_undefined(filename);
    if (has_path) {
        MalValue module_id = main ? mal_value_from_string(mal_intrinsic_ascii(vm, ".")) : filename;
        mal_intrinsic_define_data(vm, module, "id", module_id, visible);
        mal_intrinsic_define_data(vm, module, "path", dirname, visible);
    }
    mal_object_set(module, exports_key, args[Exports]);
    if (has_path) {
        mal_intrinsic_define_data(vm, module, "filename", filename, visible);
        mal_intrinsic_define_data(vm, module, "loaded", MAL_VALUE_FALSE, visible);
        mal_intrinsic_define_data(vm, module, "parent", main ? MAL_VALUE_NULL : parent,
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
        MalValue children = mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0));
        mal_intrinsic_define_data(vm, module, "children", children, visible);
    }
    if (!mal_vm_cjs_add_child(vm, parent, args[Module], false)) {
        mal_gc_unroot(&args_span);
        return MAL_VALUE_UNDEFINED;
    }
    // Reading a user-defined parent.children can run code and grow the registry.
    slot = &vm->cjs_registry[id];
    slot->module_object = args[Module];
    slot->loaded = true;

    i32 function_index = vm->runtime_image->cjs_module_function_indices[id];
    const MalFunction *function = mal_vm_function(vm, function_index);
    if (function->compiled != nullptr) {
        mal_vm_ensure_function_caches(vm, function_index);
        function->compiled(
            vm, args[Exports], args, 5, mal_value_new_undefined(), nullptr,
            wrapper, nullptr
        );
    } else {
        mal_vm_interpret_function(
            vm, function_index, mal_value_new_undefined(), args[Exports], args, 5,
            mal_value_new_undefined(), nullptr
        );
    }
    if (has_path && vm->completion.kind != MAL_COMPLETION_THROW) {
        MalKey loaded_key = mal_intrinsic_string_key(vm, "loaded");
        if (!mal_vm_set_property(vm, args[Module], loaded_key, MAL_VALUE_TRUE, args[Module])
            && vm->completion.kind != MAL_COMPLETION_THROW)
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot assign to module.loaded");
    }
    // The body may splice in another image, which reallocates the registry.
    slot = &vm->cjs_registry[id];
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        // Node removes a module whose evaluation failed. A later require must run
        // a fresh module object rather than return this attempt's partial exports.
        slot->module_object = mal_value_new_undefined();
        slot->loaded = false;
        mal_vm_cjs_remove_child(vm, parent, args[Module]);
        mal_gc_unroot(&args_span);
        return MAL_VALUE_UNDEFINED;
    }

    MalValue exports = MAL_VALUE_UNDEFINED;
    mal_vm_get_property(vm, args[Module], exports_key, &exports);
    mal_gc_unroot(&args_span);
    return exports;
}

void mal_vm_add_kept_object(MalVm *vm, MalValue value) {
    if (vm->kept_count > 0 && vm->kept_objects[vm->kept_count - 1] == value) {
        return;
    }
    if (vm->kept_count == vm->kept_capacity) {
        vm->kept_capacity = vm->kept_capacity == 0 ? 8 : vm->kept_capacity * 2;
        vm->kept_objects = realloc(vm->kept_objects, sizeof(MalValue) * (usize) vm->kept_capacity);
    }
    vm->kept_objects[vm->kept_count++] = value;
}

void mal_vm_clear_kept_objects(MalVm *vm) {
    vm->kept_count = 0;
}

bool mal_vm_register_runtime_cleanup(MalVm *vm, MalRuntimeCleanup cleanup) {
    if (cleanup == nullptr) return false;
    for (usize i = 0; i < vm->runtime_cleanup_count; i++) {
        if (vm->runtime_cleanups[i] == cleanup) return true;
    }
    if (vm->runtime_cleanup_count == vm->runtime_cleanup_capacity) {
        usize capacity;
        if (!mal_checked_size_growth(vm->runtime_cleanup_capacity, vm->runtime_cleanup_count + 1,
                16, SIZE_MAX / sizeof(*vm->runtime_cleanups), &capacity)) return false;
        MalRuntimeCleanup *cleanups = realloc(vm->runtime_cleanups, capacity * sizeof(*cleanups));
        if (cleanups == nullptr) return false;
        vm->runtime_cleanups = cleanups;
        vm->runtime_cleanup_capacity = capacity;
    }
    vm->runtime_cleanups[vm->runtime_cleanup_count++] = cleanup;
    return true;
}

void mal_vm_run_runtime_cleanups(MalVm *vm) {
    mal_gc_begin_teardown(vm);
    while (vm->runtime_cleanup_count > 0) {
        MalRuntimeCleanup cleanup = vm->runtime_cleanups[--vm->runtime_cleanup_count];
        cleanup(vm);
    }
    free(vm->runtime_cleanups);
    vm->runtime_cleanups = nullptr;
    vm->runtime_cleanup_capacity = 0;
}

void mal_vm_free(MalVm *vm) {
    mal_gc_begin_teardown(vm);
    while (vm->prepared_values != nullptr) {
        MalPreparedValue *entry = vm->prepared_values;
        vm->prepared_values = entry->next;
        free(entry->identity);
        free(entry->data);
        free(entry);
    }
	mal_profile_finish(vm);
    mal_vm_run_runtime_cleanups(vm);
    // Tear down fibers. Spawned fibers own their stack + exec buffers (freed by
    // mal_fiber_destroy); the main fiber adopted vm->value_stack / vm->frames, so
    // it only gets unlinked here and its struct freed — those buffers are released
    // below with the rest of the VM. At normal teardown only the main fiber is left
    // (workers were reaped by the scheduler), but reap defensively.
    MalFiber *main_fiber = nullptr;
    MalFiber *fiber = vm->fibers_head;
    while (fiber != nullptr) {
        MalFiber *next = fiber->next;
        if (fiber->is_main) {
            main_fiber = fiber;
        } else {
            mal_fiber_destroy(vm, fiber);
        }
        fiber = next;
    }
    if (main_fiber != nullptr) {
        mal_fiber_destroy(vm, main_fiber); // unlink only (is_main: no buffer/struct free)
        free(main_fiber);
    }
    vm->fibers_head = nullptr;
    vm->current_fiber = nullptr;
    // The host context (reactor/timers) is torn down by the host layer
    // (mal_host_detach), before mal_vm_free — not here.

    free(vm->kept_objects);

    // Definitions spliced at runtime for eval: their arenas back the spliced
    // functions' instruction data, so they are released only now, at teardown.
    for (i32 i = 0; i < vm->loaded_image_count; i++) {
        mal_loaded_runtime_image_free(vm->loaded_images[i]);
    }
    free(vm->loaded_images);
    if (vm->property_cache != nullptr) {
        for (i32 i = 0; i < vm->runtime_image->function_count; i++) {
            MalPropertyCachePool *pool = &vm->property_cache[i];
            if (pool->sites != nullptr) {
                for (i32 j = 0; j < mal_vm_function(vm, i)->property_ic_count; j++) {
                    mal_object_unregister_prototype_cache(&pool->sites[j]);
                }
            }
            free(pool->sites);
        }
        free(vm->property_cache);
    }
    if (vm->literal_shape_cache != nullptr) {
        for (i32 i = 0; i < vm->runtime_image->function_count; i++) {
            free(vm->literal_shape_cache[i]);
        }
        free(vm->literal_shape_cache);
    }
    mal_vm_class_cells_free(vm);
    free(vm->property_stub);
    if (vm->inherited_property_stub != nullptr) {
        for (usize i = 0; i < MAL_INHERITED_STUB_CACHE_ROW_COUNT; i++) {
            MalInlineCache *stub = &vm->inherited_property_stub[i];
            if (stub->key != 0) {
                mal_object_unregister_prototype_cache(stub);
            }
        }
        free(vm->inherited_property_stub);
    }
    free(vm->builtin_missing_rows);
    free(vm->interp_call_cache);
    free(vm->global_property_cache);
    // Only heap-resident (generator/async) leftover frames own their buffers;
    // value-stack frames live in vm->value_stack, freed below.
    for (i32 i = 0; i < vm->frame_count; i++) {
        if (vm->frames[i].stack_base < 0) {
            mal_vm_release_coroutine_buffer(vm, vm->frames[i].registers);
            mal_vm_release_coroutine_buffer(vm, vm->frames[i].arguments);
        }
    }

    free(vm->frames);
    free(vm->value_stack);
#if !MAL_REALMS
    free(vm->global_environment.bindings);
    free(vm->globals);
#endif
    free(vm->cjs_registry);
    free(vm->function_cjs_module_bases);
    free(vm->call_entries);
    mal_module_link_registry_free(&vm->module_links);

    // The VM-owned constant/template tables (the instruction/code-unit data their
    // rows point at is owned elsewhere — static, or the caller's loaded runtime image).
    free((MalFunction *) vm->live_runtime_image.functions);
    free(vm->string_constant_atoms);
    free((MalString *) vm->live_runtime_image.string_constants);
    free((MalBigInt *) vm->live_runtime_image.bigint_constants);
    mal_vm_free_constant_pages(&vm->string_constant_pages);
    mal_vm_free_constant_pages(&vm->bigint_constant_pages);
    free((u32 *) vm->live_runtime_image.literal_template_data);
    free((i32 *) vm->live_runtime_image.cjs_module_function_indices);
    for (i32 i = 0; i < vm->live_runtime_image.source_builtin_provider_count; i++) {
        free((MalSourceBuiltinImport *) vm->live_runtime_image.source_builtin_providers[i].imports);
        free((MalHostInstallSlot *) vm->live_runtime_image.source_builtin_providers[i].state);
    }
    free((MalSourceBuiltinProvider *) vm->live_runtime_image.source_builtin_providers);
    free(vm->file_string_atoms);
    free((char **) vm->live_runtime_image.files);
    if (!vm->live_runtime_image.compact_source_position_rows)
        free((MalSourcePos *) vm->live_runtime_image.source_positions);

    // Free any microtasks left queued (e.g. the program exited with pending
    // jobs). The MalValues they hold live in the heap, freed below.
    // Jobs are slab-owned; the block teardown below releases queued and pooled
    // nodes together after their heap values no longer need tracing.
    vm->microtasks = (MalJobQueue) {};
    vm->next_ticks = (MalJobQueue) {};

    free(vm->unhandled_rejections.values);
    free(vm->late_handled_rejections.values);
    vm->unhandled_rejections = (MalRejectionQueue) {};
    vm->late_handled_rejections = (MalRejectionQueue) {};
    vm->next_rejection_id = 0;
    vm->notify_rejection = nullptr;
    vm->handle_uncaught = nullptr;
    vm->rejection_error = nullptr;

    free(vm->native_frames);
    vm->native_frames = nullptr;
    vm->native_frame_count = 0;
    vm->native_frame_capacity = 0;

    for (i32 i = 0; i < vm->captured_trace_count; i++) {
        mal_vm_free_stack_trace(vm->captured_traces[i]);
    }
    free(vm->captured_traces);
    free(vm->captured_trace_free_next);
    vm->captured_traces = nullptr;
    vm->captured_trace_free_next = nullptr;
    vm->captured_trace_count = 0;
    vm->captured_trace_capacity = 0;
    vm->captured_trace_free_head = -1;
    vm->captured_trace_live_count = 0;

    // Store RAW buffers must be released while the owning heap is still live.
    mal_symbol_registry_free(&vm->symbol_registry);
    mal_atom_store_free(&vm->atoms);
    mal_native_source_cache_free(&vm->native_source_cache);
    // Free every live cell's owned side allocations before releasing the heap,
    // so a teardown leaves no shutdown leak (mal_heap_free only munmaps the
    // chunks + frees LOS records; it does not run per-cell finalizers).
    mal_gc_finalize_all(vm);
    free(vm->dynamic_functions);
#if !MAL_REALMS
    mal_closure_metadata_pool_free(&vm->closure_metadata);
#endif
    // Other VMs on this thread may still own dependency rows; release only after all of ours are detached.
    mal_object_release_idle_prototype_dependencies();
    mal_vm_free_job_pool(vm);
    mal_vm_free_coroutine_buffer_pool(vm);
    mal_async_generator_free_request_pool(vm);
    mal_finalization_registry_free_cell_pool(vm);
    free(vm->tiny_string_cache);
    vm->tiny_string_cache = nullptr;
    free(vm->small_uint_string_cache);
    vm->small_uint_string_cache = nullptr;
    vm->small_uint_string_cache_scan_limit = 0;
    free(vm->small_bigint_cache);
    vm->small_bigint_cache = nullptr;
    // Snapshot allocation statistics while the heap counters are still intact.
    mal_gc_state_free(vm);
    mal_heap_free(&vm->heap);

#if MAL_REALMS
    // Realm globals and metadata are malloc-owned. Free the list now that the
    // collector is gone, then null the pointers that aliased its current member.
    mal_realm_free_all(vm);
    vm->initial_realm = nullptr;
    vm->current_realm = nullptr;
    vm->intrinsics = nullptr;
#endif

    vm->runtime_image = nullptr;
    vm->globals = nullptr;
    vm->value_stack = nullptr;
    vm->value_stack_size = 0;
    vm->value_stack_capacity = 0;
    vm->frames = nullptr;
    vm->frame_count = 0;
    vm->frame_capacity = 0;
    mal_vm_detach_entry_stack_limit(vm);
}

// Rebase a spliced instruction's references into the merged tables. Function
// indices, global slots, and string/bigint constant indices shift by the base
// table sizes; register operands and IP-relative fields are function-local and
// untouched. Side data lives in the loaded arena (mutable); static runtime images
// never pass through this splice path. Mirrors the reference list in
// src/compiler/target/program-image-codec.ts.
static i32 mal_vm_rebase_value_operand(i32 operand, i32 string_base) {
    if (operand >= 0) return operand;
    if (operand > MAL_VALUE_OPERAND_STRING_BASE || operand < MAL_VALUE_OPERAND_STRING_MIN) {
        return operand;
    }
    i32 index = MAL_VALUE_OPERAND_STRING_BASE - operand;
    return MAL_VALUE_OPERAND_STRING_BASE - (index + string_base);
}

static bool mal_vm_rebased_operand_fits(i32 operand, i32 string_base) {
    if (operand > MAL_VALUE_OPERAND_STRING_BASE || operand < MAL_VALUE_OPERAND_STRING_MIN)
        return true;
    return (i64) MAL_VALUE_OPERAND_STRING_BASE - operand + string_base <=
        MAL_VALUE_OPERAND_MAX_PAYLOAD;
}

static bool mal_vm_constant_operands_fit(
    const MalRuntimeImage *loaded, i32 string_base, i32 new_strings
) {
    if ((u32) new_strings <= (UINT32_MAX >> 6) + 1) return true;
    for (i32 f = 0; f < loaded->function_count; f++) {
        const MalFunction *fn = &loaded->functions[f];
        for (i32 k = 0; k < fn->instruction_count; k++) {
            const MalInstruction *in = &fn->instructions[k];
            const i32 *arguments = nullptr;
            i32 count = 0;
            switch (in->opcode) {
                case MAL_OP_PREPARED_STRING_COMPARE:
                    if ((i64) (in->as.prepared_string_compare.locale_options >> 6) +
                            string_base > (UINT32_MAX >> 6)) return false;
                    break;
                case MAL_OP_CALL: {
                    if (!mal_vm_rebased_operand_fits(in->as.call.callee, string_base) ||
                        !mal_vm_rebased_operand_fits(in->as.call.this_value, string_base)) return false;
                    const i32 *data = fn->instruction_data + in->as.call.data_offset;
                    arguments = data + 3 + data[2];
                    count = data[0];
                    break;
                }
                case MAL_OP_CALL_KNOWN: {
                    if (!mal_vm_rebased_operand_fits(in->as.call_known.this_value, string_base)) return false;
                    const i32 *data = fn->instruction_data + in->as.call_known.data_offset;
                    arguments = data + 1;
                    count = data[0];
                    break;
                }
                case MAL_OP_CONSTRUCT: {
                    if (!mal_vm_rebased_operand_fits(in->as.construct.callee, string_base)) return false;
                    const i32 *data = fn->instruction_data + in->as.construct.data_offset;
                    arguments = data + 3;
                    count = data[0];
                    break;
                }
                default: break;
            }
            for (i32 argument = 0; argument < count; argument++)
                if (!mal_vm_rebased_operand_fits(arguments[argument], string_base)) return false;
        }
    }
    return true;
}

static void mal_vm_rebase_instruction(
    MalInstruction *in, i32 *instruction_data, i32 fn_base, const i32 *global_remap,
    i32 string_base, i32 bigint_base, i32 template_base
) {
    switch (in->opcode) {
        case MAL_OP_WITH_ENTER:
            in->as.with_enter.function_index += fn_base;
            break;
        case MAL_OP_WITH_CAPTURE_OBJECT:
            in->as.with_capture_object.function_index += fn_base;
            break;
        case MAL_OP_CREATE_FUNCTION:
            in->as.create_function.function_index += fn_base;
            break;
        case MAL_OP_GUARD_FUNCTION_INDEX:
            in->as.guard_function_index.function_index += fn_base;
            break;
        case MAL_OP_GUARD_CLOSURE_ENVIRONMENT:
            in->as.guard_closure_environment.function_index += fn_base;
            // Negative owners are per-iteration scope ids, as for LOAD_CAPTURED below.
            if (in->as.guard_closure_environment.owner_function_index >= 0) {
                in->as.guard_closure_environment.owner_function_index += fn_base;
            }
            break;
        case MAL_OP_GUARD_BASE_CONSTRUCTOR_LAYOUT: {
            in->as.guard_base_constructor_layout.function_index += fn_base;
            i32 *data = &instruction_data[
                in->as.guard_base_constructor_layout.data_offset];
            if (data[2] >= 0) data[2] += string_base;
            if (data[3] >= 0) data[3] += fn_base;
            for (i32 index = 0; index < data[0]; index++) data[4 + index] += string_base;
            break;
        }
        // owner_function_index is either a real function index (>= 0, rebased
        // like every other) or a synthetic per-iteration loop-scope id (< 0,
        // assigned by nextLoopScopeId--). The negative ids are matched within a
        // single module's env chain (closures never cross module boundaries), so
        // they are stable across a splice and must NOT be shifted — adding
        // fn_base would desync them from their ENV_PUSH/COPY envs (whose scopeId
        // is likewise left untouched).
        case MAL_OP_LOAD_CAPTURED:
            if (in->as.load_captured.owner_function_index >= 0) {
                in->as.load_captured.owner_function_index += fn_base;
            }
            break;
        case MAL_OP_STORE_CAPTURED:
            if (in->as.store_captured.owner_function_index >= 0) {
                in->as.store_captured.owner_function_index += fn_base;
            }
            break;
        case MAL_OP_CREATE_PRIVATE_NAMES:
            if (in->as.create_private_names.owner_function_index >= 0) {
                in->as.create_private_names.owner_function_index += fn_base;
            }
            break;
        case MAL_OP_LOAD_GLOBAL_INDEX:
            in->as.load_global_index.index = global_remap[in->as.load_global_index.index];
            break;
        case MAL_OP_LOAD_GLOBAL:
            in->as.load_global.index = global_remap[in->as.load_global.index];
            break;
        case MAL_OP_STORE_GLOBAL:
            in->as.store_global.index = global_remap[in->as.store_global.index];
            break;
        case MAL_OP_CREATE_STRING:
            in->as.create_string.string_index += string_base;
            break;
        case MAL_OP_PREPARED_STRING_COMPARE: {
            u32 plan = in->as.prepared_string_compare.locale_options;
            in->as.prepared_string_compare.locale_options =
                (((plan >> 6) + (u32) string_base) << 6) | (plan & 63);
            break;
        }
        case MAL_OP_LOAD_PROPERTY_STATIC:
        case MAL_OP_LOAD_PROPERTY_STATIC_OWN_TRIPLE:
        case MAL_OP_LOAD_PROPERTY_STATIC_ARRAY_LENGTH:
            in->as.load_property_static.string_index += string_base;
            break;
        case MAL_OP_LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT: {
            i32 *data = instruction_data +
                in->as.load_property_static_known_own_slot.data_offset;
            data[0] += string_base;
            i32 candidate_count = data[1];
            for (i32 index = 0; index < candidate_count; index++) {
                data[2 + index * 3] += fn_base;
            }
            break;
        }
        case MAL_OP_STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT: {
            i32 *data = instruction_data +
                in->as.store_property_static_known_own_slot.data_offset;
            data[0] += string_base;
            i32 candidate_count = data[1];
            for (i32 index = 0; index < candidate_count; index++) {
                data[2 + index * 3] += fn_base;
            }
            break;
        }
        case MAL_OP_SELECT_SHAPE_CASE: {
            i32 *data = instruction_data + in->as.select_shape_case.data_offset;
            for (i32 index = 0; index < in->as.select_shape_case.candidate_count; index++) {
                data[index * 2] += fn_base;
            }
            break;
        }
        case MAL_OP_LOAD_PROPERTY_STATIC_SHAPE_CASE: {
            i32 *data = instruction_data +
                in->as.load_property_static_shape_case.data_offset;
            data[0] += string_base;
            break;
        }
        case MAL_OP_PROBE_READ: {
            i32 *data = instruction_data + in->as.probe_read.data_offset;
            if (mal_vm_probe_read_kind_named((u8) data[1])) data[2] += string_base;
            break;
        }
        case MAL_OP_STORE_PROPERTY_STATIC:
            in->as.store_property_static.string_index += string_base;
            break;
        case MAL_OP_CREATE_BIGINT:
            in->as.create_bigint.bigint_index += bigint_base;
            break;
        case MAL_OP_INSTANTIATE_LITERAL_TEMPLATE:
            in->as.instantiate_literal_template.template_offset += template_base;
            if (in->as.instantiate_literal_template.cache_slot >= 0)
                in->as.instantiate_literal_template.cache_slot =
                    global_remap[in->as.instantiate_literal_template.cache_slot];
            break;
        case MAL_OP_QUERY_STATIC_DATA:
            instruction_data[in->as.query_static_data.data_offset] += template_base;
            break;
        case MAL_OP_LOAD_UNDECLARED:
            in->as.load_undeclared.name_string_index += string_base;
            break;
        case MAL_OP_LOAD_GLOBAL_PROPERTY:
            in->as.load_global_property.name_string_index += string_base;
            break;
        case MAL_OP_STORE_GLOBAL_PROPERTY:
            in->as.store_global_property.name_string_index += string_base;
            break;
        case MAL_OP_DECLARE_GLOBAL_LEXICAL:
            in->as.declare_global_lexical.name_string_index += string_base;
            in->as.declare_global_lexical.index = global_remap[in->as.declare_global_lexical.index];
            break;
        case MAL_OP_GLOBAL_BINDING_QUERY:
            in->as.global_binding_query.name_string_index += string_base;
            break;
        case MAL_OP_INIT_GLOBAL_VARS: {
            i32 *data = instruction_data + in->as.init_global_vars.data_offset;
            for (i32 i = 0; i < data[0]; i++) {
                data[i + 1] += string_base;
            }
            break;
        }
        case MAL_OP_THROW_IF_TDZ:
            in->as.throw_if_tdz.name_string_index += string_base;
            break;
        case MAL_OP_WITH_GET:
            in->as.with_get.name_string_index += string_base;
            break;
        case MAL_OP_WITH_RESOLVE_BASE:
            in->as.with_resolve_base.name_string_index += string_base;
            break;
        case MAL_OP_WITH_SET:
            in->as.with_set.name_string_index += string_base;
            break;
        case MAL_OP_CREATE_OBJECT_SHAPED: {
            i32 *data = instruction_data + in->as.create_object_shaped.data_offset;
            i32 count = data[0];
            i32 *keys = &data[1];
            for (i32 i = 0; i < count; i++) {
                if (keys[i] >= 0) keys[i] += string_base;
            }
            break;
        }
        case MAL_OP_CREATE_TEMPLATE_OBJECT: {
            in->as.create_template_object.cache_slot = global_remap[in->as.create_template_object.cache_slot];
            i32 *data = instruction_data + in->as.create_template_object.data_offset;
            i32 count = data[0];
            i32 *cooked = &data[1];
            i32 *raw = &data[1 + count];
            for (i32 i = 0; i < count; i++) {
                if (cooked[i] >= 0) { // -1 = undefined cooked (invalid escape)
                    cooked[i] += string_base;
                }
                raw[i] += string_base;
            }
            break;
        }
        case MAL_OP_CREATE_MODULE_NAMESPACE: {
            if (in->as.create_module_namespace.cache_slot >= 0)
                in->as.create_module_namespace.cache_slot =
                    global_remap[in->as.create_module_namespace.cache_slot];
            i32 *data = instruction_data + in->as.create_module_namespace.data_offset;
            i32 count = data[0];
            i32 *names = &data[1];
            i32 *slots = &data[1 + count];
            for (i32 i = 0; i < count; i++) {
                names[i] += string_base;
                slots[i] = global_remap[slots[i]];
            }
            break;
        }
        case MAL_OP_CALL: {
            in->as.call.callee = mal_vm_rebase_value_operand(in->as.call.callee, string_base);
            in->as.call.this_value = mal_vm_rebase_value_operand(in->as.call.this_value, string_base);
            i32 *data = instruction_data + in->as.call.data_offset;
            if (data[1] >= 0) {
                data[1] += fn_base;
            }
            for (i32 i = 0; i < data[2]; i++) {
                data[i + 3] += fn_base;
            }
            for (i32 i = 0; i < data[0]; i++) {
                i32 operand = i + 3 + data[2];
                data[operand] = mal_vm_rebase_value_operand(data[operand], string_base);
            }
            break;
        }
        case MAL_OP_CALL_KNOWN: {
            in->as.call_known.this_value = mal_vm_rebase_value_operand(
                in->as.call_known.this_value, string_base);
            i32 *data = instruction_data + in->as.call_known.data_offset;
            for (i32 i = 0; i < data[0]; i++) {
                data[i + 1] = mal_vm_rebase_value_operand(data[i + 1], string_base);
            }
            break;
        }
        case MAL_OP_CONSTRUCT: {
            in->as.construct.callee = mal_vm_rebase_value_operand(in->as.construct.callee, string_base);
            i32 *data = instruction_data + in->as.construct.data_offset;
            if (data[1] >= 0) {
                data[1] += fn_base;
            }
            for (i32 i = 0; i < data[0]; i++) {
                data[i + 3] = mal_vm_rebase_value_operand(data[i + 3], string_base);
            }
            break;
        }
        default:
            break;
    }
}

static bool mal_vm_rebase_literal_templates(
    u32 *data, i32 count, i32 string_base, i32 bigint_base
) {
    i32 pos = 0;
    while (pos < count) {
        u32 tag = data[pos++];
        switch ((MalLiteralTemplateTag) tag) {
            case MAL_LITERAL_UNDEFINED:
            case MAL_LITERAL_NULL:
            case MAL_LITERAL_FALSE:
            case MAL_LITERAL_TRUE:
            case MAL_LITERAL_HOLE:
                break;
            case MAL_LITERAL_I32:
            case MAL_LITERAL_ARRAY:
            case MAL_LITERAL_OBJECT:
            case MAL_LITERAL_INDEX_KEY:
                if (pos >= count) return false;
                pos++;
                break;
            case MAL_LITERAL_F64:
                if (pos + 1 >= count) return false;
                pos += 2;
                break;
            case MAL_LITERAL_STRING:
            case MAL_LITERAL_KEY:
                if (pos >= count) return false;
                data[pos++] += (u32) string_base;
                break;
            case MAL_LITERAL_BIGINT:
                if (pos >= count) return false;
                data[pos++] += (u32) bigint_base;
                break;
            default:
                return false;
        }
    }
    return true;
}

/** Grow geometrically so splicing many images stays linear in their total size. */
static i32 mal_vm_grown_capacity(i32 capacity, i32 needed) {
    i64 grown = (i64) capacity * 2;
    if (grown < needed) grown = needed;
    return grown > INT32_MAX ? needed : (i32) grown;
}

static bool mal_vm_reserve_constant_pages(
    MalConstantPages *pool, i32 primary_capacity, i32 needed, usize cell_size
) {
    if (needed <= primary_capacity) return true;
    i32 pages = (i32) (((i64) needed - primary_capacity + MAL_CONSTANT_PAGE_SIZE - 1) >>
                      MAL_CONSTANT_PAGE_BITS);
    if (pages > pool->capacity) {
        i32 capacity = mal_vm_grown_capacity(pool->capacity, pages);
        void **directory = realloc(pool->pages, (usize) capacity * sizeof(void *));
        if (directory == nullptr) return false;
        pool->pages = directory;
        pool->capacity = capacity;
    }
    while (pool->count < pages) {
        void *cells = malloc(MAL_CONSTANT_PAGE_SIZE * cell_size);
        if (cells == nullptr) return false;
        pool->pages[pool->count++] = cells;
    }
    return true;
}

static bool mal_vm_materialize_source_positions(MalVm *vm) {
    MalRuntimeImage *image = &vm->live_runtime_image;
    if (!image->compact_source_position_rows) return true;
    i32 count = image->source_position_count;
    MalSourcePos *positions = malloc(sizeof(*positions) * (usize) count);
    if (positions == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    for (i32 i = 0; i < count; i++) {
        (void) mal_image_source_position(image, i, &positions[i]);
    }
    image->source_positions = positions;
    image->compact_source_position_rows = false;
    vm->source_position_capacity = count;
    return true;
}

bool mal_vm_publish_dynamic_code(MalVm *vm, MalDynamicCode *code) {
    i32 width = code->image.function_count;
    if (width <= 0 || code->first != 0) abort();
    i32 start = 0;
    for (i32 slot = 0; slot < vm->dynamic_function_count && slot - start < width;) {
        MalDynamicCode *existing = vm->dynamic_functions[slot];
        if (existing == nullptr) {
            slot++;
        } else {
            i32 used = existing->image.function_count;
            if (existing->first != MAL_DYNAMIC_FUNCTION_BASE + slot ||
                used <= 0 || used > vm->dynamic_function_count - slot) abort();
            slot += used;
            start = slot;
        }
    }
    if (width > MAL_DYNAMIC_FUNCTION_BASE - start) return false;
    i32 end = start + width;
    if (end > vm->dynamic_function_capacity) {
        i32 capacity = mal_vm_grown_capacity(vm->dynamic_function_capacity, end);
        MalDynamicCode **slots = realloc(vm->dynamic_functions, (usize) capacity * sizeof(*slots));
        if (slots == nullptr) return false;
        vm->dynamic_functions = slots;
        vm->dynamic_function_capacity = capacity;
    }
    code->first = MAL_DYNAMIC_FUNCTION_BASE + start;
    for (i32 i = start; i < end; i++) vm->dynamic_functions[i] = code;
    if (end > vm->dynamic_function_count) vm->dynamic_function_count = end;
    return true;
}

void mal_vm_reclaim_dynamic_code(MalVm *vm, MalDynamicCode *code) {
    if (code->first >= MAL_DYNAMIC_FUNCTION_BASE) {
        i32 start = code->first - MAL_DYNAMIC_FUNCTION_BASE;
        i32 width = code->image.function_count;
        if (width <= 0 || width > vm->dynamic_function_count - start) abort();
        for (i32 i = start; i < start + width; i++) {
            if (vm->dynamic_functions[i] != code) abort();
            vm->dynamic_functions[i] = nullptr;
        }
        while (vm->dynamic_function_count > 0 &&
            vm->dynamic_functions[vm->dynamic_function_count - 1] == nullptr)
            vm->dynamic_function_count--;
        if (vm->dynamic_function_count == 0) {
            free(vm->dynamic_functions);
            vm->dynamic_functions = nullptr;
            vm->dynamic_function_capacity = 0;
        }
    }
    if (code->release != nullptr) code->release(code);
}

i32 mal_vm_splice_runtime_image(MalVm *vm, const MalRuntimeImage *loaded) {
    if (loaded->native_function_rows) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "Cannot splice a native-only runtime image");
        return -1;
    }
    MalRuntimeImage *live = &vm->live_runtime_image;
    i32 fn_base = live->function_count;
    i32 global_base = live->global_count;
    i32 string_base = live->string_constant_count;
    i32 bigint_base = live->bigint_constant_count;
    i32 template_base = live->literal_template_data_count;
    i32 cjs_module_base = live->cjs_module_count;
    i32 file_base = live->file_count;
    i32 source_position_base = live->source_position_count;

    i64 strings = (i64) string_base + loaded->string_constant_count;
    i64 bigints = (i64) bigint_base + loaded->bigint_constant_count;
    if (loaded->string_constant_count < 0 || loaded->bigint_constant_count < 0 ||
        strings > INT32_MAX || bigints > INT32_MAX ||
        !mal_vm_constant_operands_fit(loaded, string_base, (i32) strings)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                           "runtime image constant indices exceed their representation");
        return -1;
    }
    if (!mal_vm_materialize_source_positions(vm)) return -1;
    i32 new_strings = (i32) strings;
    i32 new_bigints = (i32) bigints;
    if (!mal_vm_reserve_constant_pages(&vm->string_constant_pages,
            vm->string_primary_capacity, new_strings, sizeof(MalString)) ||
        !mal_vm_reserve_constant_pages(&vm->bigint_constant_pages,
            vm->bigint_primary_capacity, new_bigints, sizeof(MalBigInt))) {
        mal_vm_throw_allocation_error(vm);
        return -1;
    }
    if (new_strings > vm->string_atom_capacity) {
        i32 capacity = mal_vm_grown_capacity(vm->string_atom_capacity, new_strings);
        if ((usize) capacity > SIZE_MAX / sizeof(MalString *)) {
            mal_vm_throw_allocation_error(vm);
            return -1;
        }
        MalString **atoms = realloc(vm->string_constant_atoms, (usize) capacity * sizeof(MalString *));
        if (atoms == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return -1;
        }
        vm->string_constant_atoms = atoms;
        vm->string_atom_capacity = capacity;
    }
    i32 linked_namespace_slots = 0;
    if (!mal_vm_resolve_module_imports(vm, loaded, global_base, &linked_namespace_slots)) {
        return -1;
    }
    // Each image-local global slot's absolute slot: imports alias earlier images'.
    i32 *global_remap = malloc(sizeof(i32) * (usize) (loaded->global_count > 0 ? loaded->global_count : 1));
    if (global_remap == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return -1;
    }
    for (i32 i = 0; i < loaded->global_count; i++) global_remap[i] = global_base + i;
    // The same builtin can be retained by independent images. Its private cells
    // must follow the public exports when one image instantiates and another evaluates.
    for (i32 provider = 0; provider < loaded->source_builtin_provider_count; provider++) {
        const MalSourceBuiltinProvider *candidate = &loaded->source_builtin_providers[provider];
        for (i32 existing = 0; existing < live->source_builtin_provider_count; existing++) {
            const MalSourceBuiltinProvider *owner = &live->source_builtin_providers[existing];
            if (strcmp(candidate->id, owner->id) != 0) continue;
            if (candidate->state_count != owner->state_count) {
                free(global_remap);
                mal_vm_throw_error(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, "source builtin state differs between images");
                return -1;
            }
            for (i32 cell = 0; cell < candidate->state_count; cell++) {
                const MalHostInstallSlot *target = nullptr;
                for (i32 slot = 0; slot < owner->state_count; slot++)
                    if (strcmp(candidate->state[cell].name, owner->state[slot].name) == 0) { target = &owner->state[slot]; break; }
                if (target == nullptr) {
                    free(global_remap);
                    mal_vm_throw_error(vm, MAL_INTRINSIC_SYNTAX_ERROR_PROTOTYPE, "source builtin state differs between images");
                    return -1;
                }
                global_remap[candidate->state[cell].slot] = target->slot;
            }
            break;
        }
    }
    i32 cjs_import_count = 0;
    for (i32 i = 0; i < loaded->module_import_count; i++) {
        const MalModuleLink *link = &loaded->module_imports[i];
        if (link->kind == MAL_MODULE_LINK_CJS) cjs_import_count++;
        else global_remap[link->slot] = link->target;
    }

    // Copy by storage span so the common contiguous append stays one memcpy.
    for (i32 copied = 0; copied < loaded->string_constant_count;) {
        i32 index = string_base + copied;
        i32 available = index < vm->string_primary_capacity
            ? vm->string_primary_capacity - index
            : MAL_CONSTANT_PAGE_SIZE - ((index - vm->string_primary_capacity) & (MAL_CONSTANT_PAGE_SIZE - 1));
        i32 remaining = loaded->string_constant_count - copied;
        i32 count = remaining < available ? remaining : available;
        memcpy(mal_vm_string_constant(vm, index), loaded->string_constants + copied,
               sizeof(MalString) * (usize) count);
        copied += count;
    }
    mal_atom_store_reserve(&vm->atoms, (u32) loaded->string_constant_count);
    for (i32 i = string_base; i < new_strings; i++) {
        vm->string_constant_atoms[i] = mal_property_atomize_string(vm, mal_vm_string_constant(vm, i));
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            free(global_remap);
            return -1;
        }
    }
    live->string_constant_count = new_strings;

    for (i32 copied = 0; copied < loaded->bigint_constant_count;) {
        i32 index = bigint_base + copied;
        i32 available = index < vm->bigint_primary_capacity
            ? vm->bigint_primary_capacity - index
            : MAL_CONSTANT_PAGE_SIZE - ((index - vm->bigint_primary_capacity) & (MAL_CONSTANT_PAGE_SIZE - 1));
        i32 remaining = loaded->bigint_constant_count - copied;
        i32 count = remaining < available ? remaining : available;
        memcpy(mal_vm_bigint_constant(vm, index), loaded->bigint_constants + copied,
               sizeof(MalBigInt) * (usize) count);
        copied += count;
    }
    live->bigint_constant_count = new_bigints;

    // Literal templates are index-addressed immutable words. Append a rebased
    // copy so spliced instructions can use one merged program table.
    i32 new_template_count = template_base + loaded->literal_template_data_count;
    if (new_template_count > vm->literal_template_capacity) {
        vm->literal_template_capacity = mal_vm_grown_capacity(vm->literal_template_capacity, new_template_count);
        live->literal_template_data = realloc(
            (u32 *) live->literal_template_data,
            sizeof(u32) * (usize) vm->literal_template_capacity);
    }
    u32 *templates = (u32 *) live->literal_template_data;
    if (loaded->literal_template_data_count > 0) {
        memcpy(templates + template_base, loaded->literal_template_data,
               sizeof(u32) * (usize) loaded->literal_template_data_count);
        if (!mal_vm_rebase_literal_templates(
                templates + template_base, loaded->literal_template_data_count,
                string_base, bigint_base)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                               "eval: invalid literal template");
            free(global_remap);
            return -1;
        }
    }
    live->literal_template_data_count = new_template_count;

    // Globals: grow and undefined-initialize the same absolute range in every realm,
    // including the namespace slots first created by this image's imports.
    i32 new_globals = global_base + loaded->global_count + linked_namespace_slots;
#if MAL_REALMS
    if (new_globals > vm->global_capacity) {
        vm->global_capacity = mal_vm_grown_capacity(vm->global_capacity, new_globals);
        for (MalRealm *realm = vm->realms; realm != nullptr; realm = realm->next) {
            realm->globals = realloc(realm->globals, sizeof(MalValue) * (usize) vm->global_capacity);
        }
    }
    for (MalRealm *realm = vm->realms; realm != nullptr; realm = realm->next) {
        for (i32 i = global_base; i < new_globals; i++) {
            realm->globals[i] = mal_value_new_undefined();
        }
    }
    vm->globals = vm->current_realm->globals;
#else
    if (new_globals > vm->global_capacity) {
        vm->global_capacity = mal_vm_grown_capacity(vm->global_capacity, new_globals);
        vm->globals = realloc(vm->globals, sizeof(MalValue) * (usize) vm->global_capacity);
    }
    for (i32 i = global_base; i < new_globals; i++) {
        vm->globals[i] = mal_value_new_undefined();
    }
#endif
    live->global_count = new_globals;

    // Portable host exports are program-local global slots. Rebase their
    // loader-owned slot tables so the embedding can install them after splice.
    for (i32 i = 0; i < loaded->host_install_count; i++) {
        MalHostInstall *install = (MalHostInstall *) &loaded->host_installs[i];
        MalHostInstallSlot *slots = (MalHostInstallSlot *) install->slots;
        for (i32 slot = 0; slot < install->slot_count; slot++) {
            slots[slot].slot = global_remap[slots[slot].slot];
        }
    }

    // Debug tables: append program-local paths and source positions. Inline
    // chains refer to function/source-position indices and must be rebased just
    // like bytecode operands.
    i32 new_file_count = file_base + loaded->file_count;
    if (new_file_count > vm->file_capacity) {
        i32 old_capacity = vm->file_capacity;
        vm->file_capacity = mal_vm_grown_capacity(vm->file_capacity, new_file_count);
        live->files = realloc(
            (char **) live->files, sizeof(char *) * (usize) vm->file_capacity);
        vm->file_string_atoms = realloc(
            vm->file_string_atoms,
            sizeof(MalString *) * (usize) vm->file_capacity);
        memset(
            vm->file_string_atoms + old_capacity, 0,
            sizeof(MalString *) * (usize) (vm->file_capacity - old_capacity));
    }
    const char **files = (const char **) live->files;
    for (i32 i = 0; i < loaded->file_count; i++) {
        files[file_base + i] = loaded->files[i];
    }
    live->file_count = new_file_count;

    i32 new_source_position_count =
        source_position_base + loaded->source_position_count;
    if (new_source_position_count > vm->source_position_capacity) {
        vm->source_position_capacity =
            mal_vm_grown_capacity(vm->source_position_capacity, new_source_position_count);
        live->source_positions = realloc(
            (MalSourcePos *) live->source_positions,
            sizeof(MalSourcePos) * (usize) vm->source_position_capacity);
    }
    MalSourcePos *source_positions = (MalSourcePos *) live->source_positions;
    for (i32 i = 0; i < loaded->source_position_count; i++) {
        MalSourcePos position;
        (void) mal_image_source_position(loaded, i, &position);
        if (position.inlined_function_index >= 0) {
            position.inlined_function_index += fn_base;
        }
        if (position.caller_pos_id >= 0) {
            position.caller_pos_id += source_position_base;
        }
        source_positions[source_position_base + i] = position;
    }
    live->source_position_count = new_source_position_count;

    // Functions: append rebased copies. Instruction/handler/position runs remain
    // owned by the loaded arena and are safely mutated once during this splice.
    i32 new_functions = fn_base + loaded->function_count;
    i32 previous_function_capacity = vm->function_capacity;
    if (new_functions > vm->function_capacity) {
        vm->function_capacity = mal_vm_grown_capacity(vm->function_capacity, new_functions);
        live->functions = realloc(
            (MalFunction *) live->functions, sizeof(MalFunction) * (usize) vm->function_capacity);
    }
    MalFunction *functions = (MalFunction *) live->functions;
    for (i32 f = 0; f < loaded->function_count; f++) {
        MalFunction fn = loaded->functions[f];
        g_loaded_instruction_count += (u64) fn.instruction_count;
        g_loaded_instruction_data_count += (u64) fn.instruction_data_count;
        fn.compiled = nullptr;
        if (fn.position_count > 0) {
            fn.file_index += file_base;
            MalLineEntry *positions = (MalLineEntry *) fn.positions;
            for (i32 p = 0; p < fn.position_count; p++) {
                positions[p].pos_id += source_position_base;
            }
        }
        if (fn.name_string_index >= 0) {
            fn.name_string_index += string_base;
        }
        for (i32 k = 0; k < fn.instruction_count; k++) {
            mal_vm_rebase_instruction(
                (MalInstruction *) &fn.instructions[k], (i32 *) fn.instruction_data,
                fn_base, global_remap, string_base, bigint_base, template_base);
        }
        functions[fn_base + f] = fn;
    }
    live->function_count = new_functions;
    if (loaded->interpret != nullptr) live->interpret = loaded->interpret;
    for (i32 provider = 0; provider < loaded->source_builtin_provider_count; provider++) {
        const MalSourceBuiltinProvider *candidate = &loaded->source_builtin_providers[provider];
        bool existing = false;
        for (i32 i = 0; i < live->source_builtin_provider_count; i++) {
            if (strcmp(live->source_builtin_providers[i].id, candidate->id) == 0) {
                existing = true;
                break;
            }
        }
        if (existing) continue;
        i32 count = live->source_builtin_provider_count;
        MalSourceBuiltinProvider *providers = realloc(
            (MalSourceBuiltinProvider *) live->source_builtin_providers,
            sizeof(*providers) * (usize) (count + 1));
        MalHostInstallSlot *state = candidate->state_count == 0 ? nullptr
            : malloc(sizeof(*state) * (usize) candidate->state_count);
        for (i32 i = 0; i < candidate->state_count; i++) {
            state[i] = candidate->state[i];
            state[i].slot = global_remap[state[i].slot];
        }
        MalSourceBuiltinImport *imports = candidate->import_count == 0 ? nullptr
            : malloc(sizeof(*imports) * (usize) candidate->import_count);
        for (i32 i = 0; i < candidate->import_count; i++) {
            imports[i] = candidate->imports[i];
            imports[i].slot = global_remap[imports[i].slot];
        }
        providers[count] = (MalSourceBuiltinProvider) {
            .id = candidate->id, .function_index = candidate->function_index + fn_base,
            .state_count = candidate->state_count, .state = state,
            .import_count = candidate->import_count, .imports = imports,
        };
        live->source_builtin_providers = providers;
        live->source_builtin_provider_count = count + 1;
    }

    // CommonJS module ids are program-local numeric values. Append the
    // module-to-function rows here; the caller function's segment base is
    // applied by mal_vm_cjs_require so no instruction data needs rewriting.
    // Imported modules follow the image's own and alias the owning image's entry.
    i32 own_cjs_module_count = cjs_module_base + loaded->cjs_module_count;
    i32 new_cjs_module_count = own_cjs_module_count + cjs_import_count;
    if (new_cjs_module_count > vm->cjs_module_capacity) {
        vm->cjs_module_capacity = mal_vm_grown_capacity(vm->cjs_module_capacity, new_cjs_module_count);
        live->cjs_module_function_indices = realloc(
            (i32 *) live->cjs_module_function_indices,
            sizeof(i32) * (usize) vm->cjs_module_capacity);
    }
    i32 *cjs_module_function_indices =
        (i32 *) live->cjs_module_function_indices;
    for (i32 i = 0; i < loaded->cjs_module_count; i++) {
        cjs_module_function_indices[cjs_module_base + i] =
            loaded->cjs_module_function_indices[i] + fn_base;
    }
    if (new_cjs_module_count > cjs_module_base) {
        vm->cjs_registry = realloc(
            vm->cjs_registry,
            sizeof(MalCjsModuleSlot) * (usize) vm->cjs_module_capacity);
        for (i32 i = cjs_module_base; i < new_cjs_module_count; i++) {
            vm->cjs_registry[i] = (MalCjsModuleSlot) {
                .module_object = mal_value_new_undefined(),
                .loaded = false,
                .alias = -1,
            };
        }
    }
    for (i32 i = 0; i < loaded->module_import_count; i++) {
        const MalModuleLink *link = &loaded->module_imports[i];
        if (link->kind != MAL_MODULE_LINK_CJS) continue;
        cjs_module_function_indices[cjs_module_base + link->slot] = -1;
        vm->cjs_registry[cjs_module_base + link->slot].alias = link->target;
    }
    live->cjs_module_count = new_cjs_module_count;

    // The realloc above may have moved the function table out from under any
    // frame that is live across this splice. Re-resolve every running and saved
    // fiber frame before later splice work can collect; the current fiber's saved
    // slice is stale while its live slice resides in the VM.
    for (i32 i = 0; i < vm->frame_count; i++) {
        vm->frames[i].function = mal_vm_function(vm, vm->frames[i].function_index);
    }
    for (MalFiber *fiber = vm->fibers_head; fiber != nullptr; fiber = fiber->next) {
        if (fiber == vm->current_fiber || fiber->state == MAL_FIBER_FINISHED) {
            continue;
        }
        for (i32 i = 0; i < fiber->exec.frame_count; i++) {
            MalVmFrame *frame = &fiber->exec.frames[i];
            frame->function = mal_vm_function(vm, frame->function_index);
        }
    }

    // Per-function caches grow with the function table.
    if (vm->function_capacity != previous_function_capacity) {
        usize capacity = (usize) vm->function_capacity;
        vm->property_cache =
            realloc(vm->property_cache, sizeof(MalPropertyCachePool) * capacity);
        vm->literal_shape_cache =
            realloc(vm->literal_shape_cache, sizeof(MalShape **) * capacity);
        vm->function_cjs_module_bases =
            realloc(vm->function_cjs_module_bases, sizeof(i32) * capacity);
        vm->call_entries = realloc(vm->call_entries, sizeof(MalCompiledFunction) * capacity);
        // Compiled sites bound their dispatch by capacity, so unused rows stay null.
        for (usize i = (usize) previous_function_capacity; i < capacity; i++) {
            vm->call_entries[i] = nullptr;
        }
    }
    for (i32 i = fn_base; i < new_functions; i++) {
        vm->property_cache[i] = (MalPropertyCachePool){0};
        vm->literal_shape_cache[i] = nullptr;
        vm->function_cjs_module_bases[i] = cjs_module_base;
        vm->call_entries[i] = nullptr;
    }
    if (cjs_module_base != 0 && new_functions > fn_base) vm->cjs_module_bases_vary = true;

    // Spliced functions may execute guarded loads before their own literal
    // origins. Their strings and function rows are now fully rebased and live.
    mal_vm_materialize_precompiled_literal_shapes(vm, loaded, fn_base, string_base);

    bool published = mal_vm_publish_module_exports(vm, loaded, global_remap, cjs_module_base);
    free(global_remap);
    return published ? fn_base : -1;
}

void mal_vm_retain_loaded_runtime_image(MalVm *vm, MalLoadedRuntimeImage *loaded) {
    if (vm->loaded_image_count == vm->loaded_image_capacity) {
        vm->loaded_image_capacity =
            vm->loaded_image_capacity == 0 ? 4 : vm->loaded_image_capacity * 2;
        vm->loaded_images = realloc(
            vm->loaded_images,
            sizeof(MalLoadedRuntimeImage *) * (usize) vm->loaded_image_capacity);
    }
    vm->loaded_images[vm->loaded_image_count++] = loaded;
}

MalCallable *mal_vm_create_callable(MalVm *vm, i32 function_index) {
    MalCallable *callable = malloc(sizeof(MalCallable));

    callable->vm = vm;
    callable->function = mal_vm_function(vm, function_index);
    callable->function_index = function_index;
    // mal_vm_run pushes a fresh activation; this handle only carries the
    // function pointer, so it needs no register/argument storage of its own.
    callable->registers = nullptr;
    callable->env = nullptr;
    callable->arguments = nullptr;
    callable->argument_count = 0;
    callable->stack_base = -1;
    callable->this_value = mal_value_new_undefined();
    callable->arguments_object = mal_value_new_undefined();
    callable->callee = mal_value_new_undefined();
    callable->generator = nullptr;
    callable->is_construct = false;
    callable->is_compiled = false;
    callable->instruction_pointer = 0;
    callable->gc_safepoint_ip = -1;
    callable->return_register = -1;
    callable->caller_frame_index = -1;
    return callable;
}

void mal_vm_free_callable(MalCallable *callable) {
    free(callable->registers);
    free(callable->arguments);
    free(callable);
}

/**
 * Release a frame's register/argument storage. A value-stack frame pops its
 * window by restoring the bump pointer; a heap-resident activation frees its
 * owned buffers. When unwinding several frames, apply this top-down: heap frames
 * carve no value-stack space, so popping the stack frames lands the bump pointer
 * at the correct level regardless of how the two kinds interleave. Generator
 * suspension does NOT use this — it transfers the heap buffers to the generator.
 */
static void mal_vm_pop_frame_storage(MalVm *vm, MalVmFrame *frame) {
    // SATB: a heap-resident (coroutine) activation frees its register/argument/with
    // buffers here — they leave both the heap trace (a COMPLETED coroutine's frame
    // is skipped) and the root set (frame pop), so shade the live edges first. A
    // value-stack frame keeps its window on the (root, re-scanned) value stack, so
    // it needs no shade. Folds out off-cycle.
    if (mal_gc_marking_active && frame->stack_base < 0) {
        mal_gc_satb_shade_frame(frame);
    }
    if (frame->stack_base >= 0) {
        vm->value_stack_size = frame->stack_base;
    } else {
        mal_vm_release_shaded_coroutine_buffer(vm, frame->registers);
        mal_vm_release_shaded_coroutine_buffer(vm, frame->arguments);
    }
}

#if MAL_REALMS
/** Restore the realm of the frame exposed by a pop, or the enclosing C seam. */
static void mal_vm_restore_surviving_realm(MalVm *vm, MalRealm *outer_realm) {
    MalRealm *realm = vm->frame_count > 0
        ? vm->frames[vm->frame_count - 1].realm
        : outer_realm;
    mal_vm_realm_switch_to(vm, realm);
}
#endif

/**
 * The `this` value a callee actually sees. A non-strict (sloppy) function called
 * with `undefined`/`null` this substitutes the global object (OrdinaryCallBindThis
 * step 5). Strict functions, and any object/primitive this, pass through.
 * Primitive-this boxing (ToObject) is not done yet — there are no wrapper objects.
 */
MalValue mal_vm_callee_this(MalVm *vm, const MalFunction *function, MalValue this_value) {
    if (function->strict) {
        return this_value;
    }
    // OrdinaryCallBindThis (sloppy): undefined/null this becomes globalThis; a
    // primitive this is boxed via ToObject; an object this is used as-is.
    if (mal_value_is_undefined(this_value) || mal_value_is_null(this_value)) {
        return vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS];
    }
    if (!mal_value_is_object(this_value)) {
        return mal_builtin_object_box_primitive(vm, this_value);
    }
    return this_value;
}

#if MAL_REALMS
bool mal_vm_owns_realm(const MalVm *vm, const MalRealm *realm) {
    if (realm == nullptr) return false;
    if (realm == vm->initial_realm) return true;
    for (const MalRealm *owned = vm->realms; owned != nullptr; owned = owned->next) {
        if (owned == realm) return true;
    }
    return false;
}

MalRealm *mal_vm_callee_realm(MalVm *vm, MalValue callee) {
    if (mal_value_is_function_object(callee)) {
        MalRealm *realm = mal_value_to_function_object(callee)->realm;
        return realm != nullptr ? realm : vm->current_realm;
    }
    if (mal_value_is_native_function_object(callee)) {
        MalRealm *realm = mal_value_to_native_function_object(callee)->realm;
        return realm != nullptr ? realm : vm->current_realm;
    }
    return vm->current_realm;
}

bool mal_vm_get_function_realm(MalVm *vm, MalValue callable, MalRealm **realm_out) {
    while (true) {
        if (mal_value_is_function_object(callable)) {
            MalRealm *realm = mal_value_to_function_object(callable)->realm;
            *realm_out = realm != nullptr ? realm : vm->current_realm;
            return true;
        }
        if (mal_value_is_native_function_object(callable)) {
            MalRealm *realm = mal_value_to_native_function_object(callable)->realm;
            *realm_out = realm != nullptr ? realm : vm->current_realm;
            return true;
        }
        if (mal_value_is_bound_function_object(callable)) {
            callable = mal_value_to_bound_function_object(callable)->target;
            continue;
        }
        if (mal_value_is_proxy_object(callable)) {
            MalProxyObject *proxy = mal_value_to_proxy_object(callable);
            if (proxy->revoked || mal_value_is_null(proxy->handler)) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                    "Cannot get the realm of a revoked proxy");
                return false;
            }
            callable = proxy->target;
            continue;
        }

        *realm_out = vm->current_realm;
        return true;
    }
}
#endif

bool mal_vm_constructor_prototype_data(MalVm *vm, const MalObject *constructor, MalValue *out) {
    MalString *atom = vm->hot_intrinsic_keys[MAL_HOT_KEY_PROTOTYPE];
    if (atom == nullptr) return false;
    MalHeap *heap = &vm->heap;
    const MalShape *shape = constructor->shape;
    MalTable *table = mal_object_overflow(constructor);
    if (shape->inline_count != 0) {
        if (mal_vm_try_constructor_prototype_shape(vm, constructor, out)) return true;
    } else if (table != nullptr) {
        for (usize i = 0; i < countof(heap->constructor_prototype_rows); i++) {
            u8 flags;
            if (mal_table_named_hint_read(table, heap->constructor_prototype_rows[i],
                    mal_value_from_string(atom), out, &flags)) {
                if (flags & MAL_PROPERTY_ACCESSOR) return false;
                MAL_PERF_COUNT(constructor_prototype_hits);
                return true;
            }
        }
    }
    MalKey key = {.kind = MAL_KEY_STRING, .value = mal_value_from_string(atom)};
    i32 index = mal_shape_find(shape, key, MAL_SHAPE_FIND_GET_OWN);
    if (index >= 0) {
        if (shape->props[index].attrs & MAL_PROPERTY_ACCESSOR) return false;
        u32 slot = shape->props[index].slot;
        usize next = heap->constructor_prototype_shape_next++ %
            countof(heap->constructor_prototype_shapes);
        heap->constructor_prototype_shapes[next].shape = shape;
        heap->constructor_prototype_shapes[next].slot = slot;
        *out = mal_object_field_load(constructor, slot);
        return true;
    }
    if (table == nullptr || constructor->overflow_private_only) return false;
    MalPropertyLookup own = mal_property_lookup(table, key);
    if (!own.present || (own.desc.flags & MAL_PROPERTY_ACCESSOR)) return false;
    // A shaped function with an overflow tail reads its shape first, so only a
    // dictionary function's row is worth remembering.
    if (shape->inline_count == 0) {
        usize next = heap->constructor_prototype_row_next++ %
            countof(heap->constructor_prototype_rows);
        heap->constructor_prototype_rows[next] = own.entry;
    }
    *out = own.desc.value;
    return true;
}

bool mal_vm_lacks_own_has_instance_slow(MalVm *vm, const MalObject *callable) {
    MalTable *table = mal_object_overflow(callable);
    MalHeap *heap = &vm->heap;
    // A class with a static @@hasInstance reaches here on every default-instanceof
    // attempt, such as a leaf entry's, before its own method answers.
    MalValue symbol = vm->intrinsics[MAL_INTRINSIC_SYMBOL_HAS_INSTANCE];
    for (usize i = 0; i < countof(heap->has_instance_rows); i++) {
        MalValue value;
        u8 flags;
        if (mal_table_named_hint_read(table, heap->has_instance_rows[i], symbol, &value, &flags))
            return false;
    }
    MalTableLookup own = mal_table_lookup(table, (MalKey) {.kind = MAL_KEY_SYMBOL, .value = symbol});
    if (own.present) {
        usize next = heap->has_instance_row_next++ % countof(heap->has_instance_rows);
        heap->has_instance_rows[next] = own.entry;
        return false;
    }
    usize next = heap->has_instance_free_next++ % countof(heap->has_instance_free_tables);
    heap->has_instance_free_tables[next].table = table;
    heap->has_instance_free_tables[next].handle_epoch = table->handle_epoch;
    heap->has_instance_free_tables[next].entry_count = table->entry_count;
    heap->has_instance_free_tables[next].heap_epoch = heap->epoch;
    return true;
}

bool mal_vm_own_has_instance_data(MalVm *vm, const MalObject *callable, MalValue *out) {
    MalTable *table = mal_object_overflow(callable);
    if (table == nullptr || callable->overflow_private_only) return false;
    MalHeap *heap = &vm->heap;
    MalValue symbol = vm->intrinsics[MAL_INTRINSIC_SYMBOL_HAS_INSTANCE];
    for (usize i = 0; i < countof(heap->has_instance_rows); i++) {
        u8 flags;
        if (mal_table_named_hint_read(table, heap->has_instance_rows[i], symbol, out, &flags)) {
            return !(flags & MAL_PROPERTY_ACCESSOR);
        }
    }
    if (mal_vm_lacks_own_has_instance(vm, callable)) return false;
    MalPropertyLookup own = mal_property_lookup(table, (MalKey) {.kind = MAL_KEY_SYMBOL, .value = symbol});
    if (!own.present || (own.desc.flags & MAL_PROPERTY_ACCESSOR)) return false;
    usize next = heap->has_instance_row_next++ % countof(heap->has_instance_rows);
    heap->has_instance_rows[next] = own.entry;
    *out = own.desc.value;
    return true;
}

// Dozens of native constructors call this. Inlined into each, it grew the runtime
// text by 5.7 KB in Express, while construct sites already inline the shape check.
__attribute__((noinline)) bool mal_vm_get_prototype_from_constructor(
    MalVm *vm,
    MalValue constructor,
    MalIntrinsic intrinsic_default_proto,
    MalObject **prototype_out
) {
    MalValue prototype;
    // An own data property is what [[Get]] returns; a script function creates its
    // `prototype` lazily and a native one may lack it, so only an absent one needs
    // the generic path.
    bool own_data = (mal_value_is_function_object(constructor) ||
        mal_value_is_native_function_object(constructor)) &&
        mal_vm_constructor_prototype_data(vm, mal_value_to_object(constructor), &prototype);
    if (!own_data && !mal_vm_get_property(
            vm, constructor, mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_PROTOTYPE), &prototype)) {
        return false;
    }
    if (mal_value_is_object(prototype)) {
        *prototype_out = mal_value_to_object(prototype);
        return true;
    }

#if MAL_REALMS
    MalRealm *realm;
    if (!mal_vm_get_function_realm(vm, constructor, &realm)) {
        return false;
    }
    *prototype_out = mal_value_to_object(realm->intrinsics[intrinsic_default_proto]);
#else
    *prototype_out = mal_value_to_object(vm->intrinsics[intrinsic_default_proto]);
#endif
    return true;
}

static void mal_vm_execute_argument_snapshot_plan(
    MalVm *vm,
    const MalFunction *function,
    i32 argument_base,
    i32 argument_count,
    MalValue *registers,
    bool aliases_arguments
) {
    MalValue scratch = mal_value_new_undefined();
    MAL_PERF_ADD(argument_snapshot_logical_values, function->argument_snapshot_count);
    for (i32 i = 0; i < function->argument_snapshot_plan_count; i++) {
        const MalArgumentSnapshotMove *move = &function->argument_snapshot_plan[i];
        if (move->destination < 0) {
            scratch = move->source < argument_count
                ? vm->value_stack[argument_base + move->source]
                : mal_value_new_undefined();
            MAL_PERF_COUNT(argument_snapshot_temporary_copies);
            continue;
        }

        MalValue value;
        if (move->source == MAL_ARGUMENT_SNAPSHOT_SOURCE_COUNT) {
            value = mal_value_from_i32(argument_count);
        } else if (move->source == MAL_ARGUMENT_SNAPSHOT_SOURCE_SCRATCH) {
            value = scratch;
        } else if (move->source < argument_count) {
            // A present aliased self-move is already in its final register.
            if (aliases_arguments && move->source == move->destination) {
                continue;
            }
            value = vm->value_stack[argument_base + move->source];
        } else {
            value = mal_value_new_undefined();
        }
        registers[move->destination] = value;
        MAL_PERF_COUNT(argument_snapshot_destination_writes);
    }
}

static inline void mal_vm_init_function_frame(
    MalVmFrame *frame, MalVm *vm, const MalFunction *function, i32 function_index,
    MalEnv *env, MalValue this_value, MalValue callee, MalValue *registers,
    MalValue *arguments, i32 arg_count, i32 stack_base, i32 return_register,
    i32 caller_frame_index, bool is_inline_interp_call
) {
    frame->vm = vm;
    frame->function = function;
    frame->function_index = function_index;
    frame->env = env;
    frame->registers = registers;
    frame->arguments = arguments;
    frame->argument_count = arg_count;
    frame->stack_base = stack_base;
    frame->this_value = is_inline_interp_call ? this_value : mal_vm_callee_this(vm, function, this_value);
    frame->arguments_object = MAL_VALUE_UNDEFINED;
    frame->callee = callee;
    frame->generator = nullptr;
    frame->is_construct = false;
    frame->new_target = MAL_VALUE_UNDEFINED;
    frame->is_compiled = false;
    frame->instruction_pointer = function->argument_snapshot_count;
    frame->gc_safepoint_ip = -1;
    frame->return_register = return_register;
    frame->caller_frame_index = caller_frame_index;
    frame->enter_seq = vm->frame_seq++;
#if MAL_REALMS
    frame->realm = vm->current_realm;
#endif
}

bool mal_vm_push_function_frame(
    MalVm *vm,
    i32 function_index,
    MalEnv *creation_env,
    MalValue this_value,
    i32 arg_count,
    i32 return_register,
    i32 caller_frame_index
) {
    const MalFunction *function = mal_vm_function(vm, function_index);
    i32 register_count = function->register_count;
    i32 param_count = function->parameter_count;
    bool wants_args = arg_count > 0 && arg_count <= function->argument_retention_limit;

    // The frame array is fixed-capacity (never moves); refuse to overflow it
    // before mutating any value-stack state, so the bail is clean. In practice
    // the value-stack window check below trips first for any real call depth.
    if (vm->frame_count >= vm->frame_capacity) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Maximum call stack size exceeded");
        return false;
    }

    // Calling convention: the caller has placed the arguments in the top
    // arg_count slots of the value stack, so the callee can adopt that region
    // as the base of its register window — parameters need no copy in the
    // common case. base points at the first argument.
    i32 base = vm->value_stack_size - arg_count;
    i32 params_present = param_count < arg_count ? param_count : arg_count;

    i32 argument_snapshot_count = function->argument_snapshot_count;

    // Generators (and async, later) keep their activation on the heap: it
    // outlives the synchronous call stack across suspends. Everything else
    // carves a window from the value stack.
    bool heap_resident = function->kind != MAL_FUNCTION_KIND_NORMAL;

    // Allocate the captured-slot env now, while the incoming arguments are still
    // on the value stack (so a collection mal_env_new may trigger finds them as
    // roots). The heap-resident path below releases that marshaling area before
    // the frame is published, so the env must be built first. Functions without
    // captured slots pass the creation chain through so grandchild closures still
    // find their owners. (creation_env is rooted via the callee function object.)
    MalEnv *env = creation_env;
    if (function->captured_count > 0) {
        env = mal_env_new(vm, creation_env, function_index, function->captured_count);
    }

    MalValue *registers;
    MalValue *arguments;
    i32 stack_base;

    if (heap_resident) {
        // Copy parameters (and arguments, if read) out of the marshaling area
        // into owned heap storage, then release the area.
        registers = mal_vm_alloc_coroutine_buffer(vm, register_count);
        arguments = (wants_args && arg_count > 0)
            ? mal_vm_alloc_coroutine_buffer(vm, arg_count)
            : nullptr;
        for (i32 i = 0; i < params_present; i++) {
            registers[i] = vm->value_stack[base + i];
        }
        for (i32 i = 0; wants_args && i < arg_count; i++) {
            arguments[i] = vm->value_stack[base + i];
        }
        mal_vm_execute_argument_snapshot_plan(
            vm, function, base, arg_count, registers, false);
        vm->value_stack_size = base;
        stack_base = -1;
    } else if (wants_args) {
        // Keep the marshaling area as the arguments slice; the register window
        // sits above it with parameters copied down.
        i32 register_base = vm->value_stack_size;
        if (register_base + register_count > vm->value_stack_capacity) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Maximum call stack size exceeded");
            return false;
        }
        arguments = &vm->value_stack[base];
        registers = &vm->value_stack[register_base];
        for (i32 i = 0; i < register_count; i++) {
            registers[i] = mal_value_new_undefined();
        }
        for (i32 i = 0; i < params_present; i++) {
            registers[i] = arguments[i];
        }
        mal_vm_execute_argument_snapshot_plan(
            vm, function, base, arg_count, registers, false);
        vm->value_stack_size = register_base + register_count;
        stack_base = base;
    } else {
        // Common case: the register window IS the marshaling area, so the
        // parameters already hold the arguments. Only the rest of the window
        // (unfilled parameters and locals) needs clearing.
        if (base + register_count > vm->value_stack_capacity) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Maximum call stack size exceeded");
            return false;
        }
        registers = &vm->value_stack[base];
        arguments = nullptr;
        // Execute before clearing locals: extra marshaled arguments can overlap
        // snapshot destinations, including cycles. The persisted plan preserves
        // those sources with one scalar scratch only when required.
        mal_vm_execute_argument_snapshot_plan(
            vm, function, base, arg_count, registers, true);
        for (i32 i = params_present; i < param_count; i++) {
            registers[i] = mal_value_new_undefined();
        }
        for (i32 i = param_count + argument_snapshot_count; i < register_count; i++) {
            registers[i] = mal_value_new_undefined();
        }
        vm->value_stack_size = base + register_count;
        stack_base = base;
    }

    // Capacity was checked up front; the frame array never moves, so existing
    // frame pointers held by re-entrant op handlers stay valid.
    i32 frame_index = vm->frame_count++;
    MalVmFrame *frame = &vm->frames[frame_index];
    mal_vm_init_function_frame(
        frame, vm, function, function_index, env, this_value, MAL_VALUE_UNDEFINED,
        registers, arguments, arg_count, stack_base, return_register, caller_frame_index, false);
    mal_vm_frame_mark_native_position(vm, frame_index);

    return true;
}

/**
 * Find the innermost handler covering the current instruction in the topmost
 * frame that has one, popping all frames above it.
 *
 * Only frames pushed within the current run loop (index >= target_frame_count)
 * are considered: frames below belong to an outer run loop, which performs its
 * own unwinding once the throw completion propagates to it.
 */
static bool mal_vm_unwind_to_handler(MalVm *vm, i32 target_frame_count) {
    // A terminating isolate's throw is uncatchable; no catch or finally runs.
    if (mal_gc_terminating()) return false;
    for (i32 frame_index = vm->frame_count - 1; frame_index >= target_frame_count; frame_index--) {
        MalVmFrame *frame = &vm->frames[frame_index];
        // The instruction pointer was already advanced past the faulting
        // instruction (or past the call instruction for caller frames).
        i32 faulting_ip = frame->instruction_pointer - 1;

        const MalExceptionHandler *innermost = nullptr;
        for (i32 i = 0; i < frame->function->handler_count; i++) {
            const MalExceptionHandler *handler = &frame->function->handlers[i];
            if (faulting_ip < handler->start_ip || faulting_ip >= handler->end_ip) {
                continue;
            }

            if (innermost == nullptr ||
                handler->end_ip - handler->start_ip < innermost->end_ip - innermost->start_ip) {
                innermost = handler;
            }
        }

        if (innermost == nullptr) {
            // An async body's uncaught throw rejects its promise; its callers'
            // handlers never see it, even before the first await.
            if (mal_coroutine_is_async(frame->coroutine)) return false;
            continue;
        }

        for (i32 i = vm->frame_count - 1; i > frame_index; i--) {
            mal_vm_pop_frame_storage(vm, &vm->frames[i]);
        }

        vm->frame_count = frame_index + 1;
        frame->instruction_pointer = innermost->handler_ip;
        frame->gc_safepoint_ip = -1;
#if MAL_REALMS
        // The handler can belong to a caller realm after the frames above it were
        // discarded. Enter it before the catch body performs any work.
        mal_vm_realm_switch_to(vm, frame->realm);
#endif
        return true;
    }

    return false;
}

typedef struct MalVmInterpreterActivation {
    MalFiber *fiber;
    i32 frame_index;
    u64 enter_seq;
#if MAL_REALMS
    MalRealm *realm;
#endif
} MalVmInterpreterActivation;

static MalVmInterpreterActivation mal_vm_interpreter_activation(
    MalVm *vm,
    const MalVmFrame *frame
) {
    return (MalVmInterpreterActivation) {
        .fiber = vm->current_fiber,
        .frame_index = vm->frame_count - 1,
        .enter_seq = frame->enter_seq,
#if MAL_REALMS
        .realm = frame->realm,
#endif
    };
}

static bool mal_vm_interpreter_activation_is_current(
    const MalVm *vm,
    MalVmInterpreterActivation activation
) {
    return vm->completion.kind == MAL_COMPLETION_NORMAL &&
        vm->current_fiber == activation.fiber &&
        vm->frame_count == activation.frame_index + 1 &&
        vm->frames[activation.frame_index].enter_seq == activation.enter_seq
#if MAL_REALMS
        && vm->current_realm == activation.realm
        && vm->frames[activation.frame_index].realm == activation.realm
#endif
        ;
}

// Exact maps omit noncollecting operations, whose stale registers cannot be scanned.
static bool mal_vm_prepare_interpreter_safepoint_except(
    MalVmFrame *frame,
    i32 instruction_ip,
    i32 preserved_register
) {
    const MalFunction *function = frame->function;
    if (!function->gc_safepoints_trusted) return true;
    const i32 *row = mal_function_gc_safepoint_row(function, instruction_ip);
    if (row == nullptr) return false;
    row += 1 + row[0];
    i32 clear_count = *row++;
    for (i32 clear = 0; clear < clear_count; clear++) {
        if (row[clear] != preserved_register) {
            frame->registers[row[clear]] = mal_value_new_undefined();
        }
    }
    return true;
}

static bool mal_vm_prepare_interpreter_safepoint(MalVmFrame *frame, i32 instruction_ip) {
    return mal_vm_prepare_interpreter_safepoint_except(frame, instruction_ip, -1);
}

// Direct leaves write through the frame's published register buffer, so only the
// shadow instruction pointer needs publishing before a helper, throw, or GC seam.
#define MAL_VM_INTERPRETER_DIRECT_LEAF() \
    MAL_PERF_COUNT(interpreter_direct_leaf_executions)

#if MAL_PROFILE && MAL_PERF_STATS
#define MAL_VM_INTERPRETER_ATTRIBUTE_FUSED_LEAF(fused_instruction) \
    do { \
        i32 fused_profile_site_id = frame->function->profile_site_ids == nullptr \
            ? -1 \
            : frame->function->profile_site_ids[(fused_instruction) - instructions]; \
        vm->profile_current_site_id = fused_profile_site_id; \
        MAL_PROFILE_SITE_EVENT( \
            vm, fused_profile_site_id, MAL_PROFILE_SITE_EXECUTION, 1); \
        MAL_VM_INTERPRETER_DIRECT_LEAF(); \
    } while (0)
#else
#define MAL_VM_INTERPRETER_ATTRIBUTE_FUSED_LEAF(fused_instruction) \
    do { \
        (void) (fused_instruction); \
        MAL_VM_INTERPRETER_DIRECT_LEAF(); \
    } while (0)
#endif

#define MAL_VM_INTERPRETER_ACTIVATION_BOUNDARY(call) \
    do { \
        i32 resume_ip = next_instruction - instructions; \
        mal_vm_prepare_interpreter_safepoint(frame, resume_ip - 1); \
        frame->instruction_pointer = resume_ip; \
        frame->gc_safepoint_ip = resume_ip - 1; \
        MAL_PERF_COUNT(interpreter_state_syncs); \
        MAL_PERF_COUNT(interpreter_boundary_dispatches); \
        call; \
    } while (0)

#define MAL_VM_INTERPRETER_RELOAD_AND_CONTINUE(activation) \
    do { \
        frame = &vm->frames[(activation).frame_index]; \
        instructions = frame->function->instructions; \
        registers = frame->registers; \
        next_instruction = instructions + frame->instruction_pointer; \
        MAL_PERF_COUNT(interpreter_normal_helper_continuations); \
        goto mal_vm_interpreter_dispatch; \
    } while (0)

#define MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(call) \
    do { \
        MalVmInterpreterActivation activation = mal_vm_interpreter_activation(vm, frame); \
        i32 resume_ip = next_instruction - instructions; \
        mal_vm_prepare_interpreter_safepoint(frame, resume_ip - 1); \
        frame->instruction_pointer = resume_ip; \
        frame->gc_safepoint_ip = resume_ip - 1; \
        MAL_PERF_COUNT(interpreter_state_syncs); \
        MAL_PERF_COUNT(interpreter_boundary_dispatches); \
        call; \
        if (mal_vm_interpreter_activation_is_current(vm, activation)) { \
            MAL_VM_INTERPRETER_RELOAD_AND_CONTINUE(activation); \
        } \
    } while (0)

// Calls and iterator callbacks are safepoints after a synchronous return. Recheck
// the activation after polling because a fiber switch may have swapped VM state.
#define MAL_VM_INTERPRETER_SYNCHRONIZED_CALL(call) \
    do { \
        MalVmInterpreterActivation activation = mal_vm_interpreter_activation(vm, frame); \
        i32 resume_ip = next_instruction - instructions; \
        bool can_poll = mal_vm_prepare_interpreter_safepoint(frame, resume_ip - 1); \
        frame->instruction_pointer = resume_ip; \
        frame->gc_safepoint_ip = resume_ip - 1; \
        MAL_PERF_COUNT(interpreter_state_syncs); \
        MAL_PERF_COUNT(interpreter_boundary_dispatches); \
        call; \
        if (can_poll && mal_vm_interpreter_activation_is_current(vm, activation) && mal_vm_gc_poll_requested(vm)) { \
            mal_gc_safepoint(vm); \
        } \
        if (mal_vm_interpreter_activation_is_current(vm, activation)) { \
            MAL_VM_INTERPRETER_RELOAD_AND_CONTINUE(activation); \
        } \
    } while (0)

#define MAL_VM_INTERPRETER_SYNC_AT(safepoint_ip) \
    do { \
        mal_vm_prepare_interpreter_safepoint(frame, (safepoint_ip)); \
        frame->instruction_pointer = next_instruction - instructions; \
        frame->gc_safepoint_ip = (safepoint_ip); \
        MAL_PERF_COUNT(interpreter_state_syncs); \
    } while (0)

#define MAL_VM_INTERPRETER_SYNC() \
    MAL_VM_INTERPRETER_SYNC_AT(next_instruction - instructions - 1)

static_assert(
    MAL_DIRECT_BUILTIN_SET_DELETE - MAL_DIRECT_BUILTIN_MAP_GET == 6,
    "exact collection builtin opcodes must stay contiguous"
);

// Each handler also carries a label, so GNU C builds can dispatch through a table of
// handler addresses. That drops the switch's range check and lets the compiler copy
// the small dispatch block into every handler, giving each one its own indirect
// branch to predict. Wasm has no indirect jumps and keeps the switch.
#if (defined(__GNUC__) || defined(__clang__)) && !defined(__wasm__)
#define MAL_VM_THREADED_DISPATCH 1
#else
#define MAL_VM_THREADED_DISPATCH 0
#endif
#define MAL_VM_CASE(name) case MAL_OP_##name: mal_vm_op_##name:

enum { MAL_INLINE_INTERPRETER_CALLER = -2 };

void mal_vm_interpret(
    MalVm *vm,
    i32 target_frame_count
#if MAL_REALMS
    , MalRealm *outer_realm
#endif
) {
#if MAL_VM_THREADED_DISPATCH
    static const void *const mal_vm_dispatch_table[] = {
#define BYTECODE_OPERATION(name) [MAL_OP_##name] = &&mal_vm_op_##name,
#include "generated/bytecode_operations.inc"
#undef BYTECODE_OPERATION
#define MAL_VM_QUICK_BINARY_TARGET(name) [MAL_OP_BINARY_##name] = &&mal_vm_op_BINARY_##name,
        MAL_VM_QUICK_BINARY_TARGET(ADD)
        MAL_VM_QUICK_BINARY_TARGET(SUB)
        MAL_VM_QUICK_BINARY_TARGET(MUL)
        MAL_VM_QUICK_BINARY_TARGET(DIV)
        MAL_VM_QUICK_BINARY_TARGET(REM)
        MAL_VM_QUICK_BINARY_TARGET(BIT_AND)
        MAL_VM_QUICK_BINARY_TARGET(BIT_OR)
        MAL_VM_QUICK_BINARY_TARGET(BIT_XOR)
        MAL_VM_QUICK_BINARY_TARGET(SHL)
        MAL_VM_QUICK_BINARY_TARGET(SHR)
        MAL_VM_QUICK_BINARY_TARGET(USHR)
        MAL_VM_QUICK_BINARY_TARGET(LT)
        MAL_VM_QUICK_BINARY_TARGET(LTE)
        MAL_VM_QUICK_BINARY_TARGET(GT)
        MAL_VM_QUICK_BINARY_TARGET(GTE)
        MAL_VM_QUICK_BINARY_TARGET(EQ)
        MAL_VM_QUICK_BINARY_TARGET(NEQ)
        MAL_VM_QUICK_BINARY_TARGET(STRICT_EQ)
        MAL_VM_QUICK_BINARY_TARGET(STRICT_NEQ)
        MAL_VM_QUICK_BINARY_TARGET(IN)
        MAL_VM_QUICK_BINARY_TARGET(LT_BRANCH)
        MAL_VM_QUICK_BINARY_TARGET(LTE_BRANCH)
        MAL_VM_QUICK_BINARY_TARGET(GT_BRANCH)
        MAL_VM_QUICK_BINARY_TARGET(GTE_BRANCH)
        MAL_VM_QUICK_BINARY_TARGET(EQ_BRANCH)
        MAL_VM_QUICK_BINARY_TARGET(NEQ_BRANCH)
        MAL_VM_QUICK_BINARY_TARGET(STRICT_EQ_BRANCH)
        MAL_VM_QUICK_BINARY_TARGET(STRICT_NEQ_BRANCH)
        MAL_VM_QUICK_BINARY_TARGET(IN_BRANCH)
#undef MAL_VM_QUICK_BINARY_TARGET
        [MAL_OP_BINARY_ADD_ADD] = &&mal_vm_op_BINARY_ADD_ADD,
        [MAL_OP_LOAD_PROPERTY_STATIC_OWN_TRIPLE] = &&mal_vm_op_LOAD_PROPERTY_STATIC_OWN_TRIPLE,
    };
#endif
    while (vm->frame_count > target_frame_count) {
        MalVmFrame *frame = &vm->frames[vm->frame_count - 1];
        const MalInstruction *instructions = frame->function->instructions;
        MalValue *registers = frame->registers;
        const MalInstruction *next_instruction = instructions + frame->instruction_pointer;
        MAL_PERF_COUNT(interpreter_state_reloads);

        while (true) {
        mal_vm_interpreter_dispatch:
#if MAL_PROFILE && MAL_PERF_STATS
            i32 profile_site_id = frame->function->profile_site_ids == nullptr
                ? -1
                : frame->function->profile_site_ids[next_instruction - instructions];
            vm->profile_current_site_id = profile_site_id;
            MAL_PROFILE_SITE_EVENT(
                vm, profile_site_id, MAL_PROFILE_SITE_EXECUTION, 1);
#endif
            const MalInstruction *instruction = next_instruction++;
#if MAL_VM_THREADED_DISPATCH
            goto *mal_vm_dispatch_table[instruction->opcode];
#endif

        switch (instruction->opcode) {
            MAL_VM_CASE(UNREACHABLE_METHOD)
                fputs("Maligator internal error: entered an unreachable class method\n", stderr);
                abort();

            MAL_VM_CASE(MOVE)
                registers[instruction->as.move.dst] = registers[instruction->as.move.src];
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;

            MAL_VM_CASE(BASE_CONSTRUCT_RESULT) {
                MalValue value = registers[instruction->as.base_construct_result.value];
                registers[instruction->as.base_construct_result.dst] =
                    mal_value_is_object(value)
                    ? value
                    : registers[instruction->as.base_construct_result.receiver];
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            }

            MAL_VM_CASE(CREATE_NUMBER)
                registers[instruction->as.create_number.dst] =
                    mal_value_from_i32(instruction->as.create_number.value);
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            MAL_VM_CASE(CREATE_F64) {
                u64 bits = (u64) instruction->as.create_f64.bits_low |
                    ((u64) instruction->as.create_f64.bits_high << 32);
                f64 value;
                memcpy(&value, &bits, sizeof(value));
                registers[instruction->as.create_f64.dst] = mal_value_from_f64_convert_nan(value);
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            }
            MAL_VM_CASE(CREATE_BOOLEAN)
                registers[instruction->as.create_boolean.dst] =
                    mal_value_new_boolean(instruction->as.create_boolean.value != 0);
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            MAL_VM_CASE(CREATE_STRING)
                registers[instruction->as.create_string.dst] = mal_value_from_string(
                    mal_vm_string_constant(vm, instruction->as.create_string.string_index));
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            MAL_VM_CASE(CREATE_BIGINT)
                registers[instruction->as.create_bigint.dst] = mal_value_from_bigint(
                    mal_vm_bigint_constant(vm, instruction->as.create_bigint.bigint_index));
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            MAL_VM_CASE(CREATE_OBJECT)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_create_object(frame, instruction));
                break;
            MAL_VM_CASE(CREATE_BASE_CONSTRUCT_RECEIVER)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(
                    mal_op_create_base_construct_receiver(frame, instruction));
                break;
            MAL_VM_CASE(CREATE_OBJECT_SHAPED)
                // Successful creation cannot collect or replace this activation.
                mal_op_create_object_shaped(frame, instruction);
                if (vm->completion.kind == MAL_COMPLETION_THROW) {
                    MAL_VM_INTERPRETER_SYNC();
                    break;
                }
                if (next_instruction < instructions + frame->function->instruction_count) {
                    const MalInstruction *jump = next_instruction;
                    if (jump->opcode == MAL_OP_JUMP &&
                        instructions + jump->as.jump.target_ip > next_instruction) {
                        MAL_VM_INTERPRETER_ATTRIBUTE_FUSED_LEAF(next_instruction);
                        next_instruction = instructions + jump->as.jump.target_ip;
                        MAL_PERF_COUNT(interpreter_create_object_shaped_jump_fusions);
                    }
                }
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            MAL_VM_CASE(CREATE_ARRAY)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_create_array(frame, instruction));
                break;
            MAL_VM_CASE(INSTANTIATE_LITERAL_TEMPLATE)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_instantiate_literal_template(frame, instruction));
                break;
            MAL_VM_CASE(GET_OWN_DESCRIPTOR_VALUE)
                MAL_VM_INTERPRETER_SYNCHRONIZED_CALL(
                    frame->registers[instruction->as.get_own_descriptor_value.dst] =
                        mal_builtin_object_get_own_descriptor_value(
                            vm, frame->registers[instruction->as.get_own_descriptor_value.object],
                            frame->registers[instruction->as.get_own_descriptor_value.key],
                            instruction->as.get_own_descriptor_value.optional));
                break;
            MAL_VM_CASE(QUERY_STATIC_DATA)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_query_static_data(frame, instruction));
                break;
            MAL_VM_CASE(CREATE_MODULE_NAMESPACE)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_create_module_namespace(frame, instruction));
                break;
            MAL_VM_CASE(CREATE_TEMPLATE_OBJECT)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_create_template_object(frame, instruction));
                break;
            MAL_VM_CASE(WITH_ENTER)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_with_enter(frame, instruction));
                break;
            MAL_VM_CASE(WITH_CAPTURE_OBJECT)
                registers[instruction->as.with_capture_object.dst] = mal_vm_op_with_capture_object(
                    frame->env, instruction->as.with_capture_object.function_index,
                    instruction->as.with_capture_object.scope_index,
                    instruction->as.with_capture_object.record_kind);
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            MAL_VM_CASE(WITH_EXIT)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_with_exit(frame, instruction));
                break;
            MAL_VM_CASE(WITH_GET)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_with_get(frame, instruction));
                break;
            MAL_VM_CASE(WITH_RESOLVE_BASE)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_with_resolve_base(frame, instruction));
                break;
            MAL_VM_CASE(WITH_SET)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_with_set(frame, instruction));
                break;
            MAL_VM_CASE(IS_EMPTY)
                registers[instruction->as.is_empty.dst] = mal_value_new_boolean(
                    mal_value_is_empty(registers[instruction->as.is_empty.src]));
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            MAL_VM_CASE(CREATE_UNDEFINED)
                registers[instruction->as.create_undefined.dst] = mal_value_new_undefined();
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            MAL_VM_CASE(CREATE_EMPTY)
                registers[instruction->as.create_empty.dst] = mal_value_new_empty();
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            MAL_VM_CASE(CREATE_NULL)
                registers[instruction->as.create_null.dst] = mal_value_new_null();
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            MAL_VM_CASE(CREATE_FUNCTION)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_create_function(frame, instruction));
                break;
            MAL_VM_CASE(CREATE_ARGUMENTS_OBJECT)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_create_arguments_object(frame, instruction));
                break;
            MAL_VM_CASE(LOAD_ARGUMENT_COUNT)
                registers[instruction->as.load_argument_count.dst] =
                    mal_value_from_i32(frame->argument_count);
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            MAL_VM_CASE(LOAD_ARGUMENT) {
                i32 index = instruction->as.load_argument.index;
                registers[instruction->as.load_argument.dst] =
                    index >= 0 && index < frame->argument_count
                    ? frame->arguments[index]
                    : mal_value_new_undefined();
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            }
            MAL_VM_CASE(LOAD_DYNAMIC_ARGUMENT)
                registers[instruction->as.load_dynamic_argument.dst] =
                    mal_vm_load_dynamic_argument(frame->arguments, frame->argument_count,
                        registers[instruction->as.load_dynamic_argument.key]);
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            MAL_VM_CASE(LOAD_STATIC_ARGUMENT) {
                i32 index = instruction->as.load_static_argument.index;
                if (index < frame->argument_count) {
                    i32 direct = instruction->as.load_static_argument.direct;
                    registers[instruction->as.load_static_argument.dst] = direct >= 0
                        ? registers[direct]
                        : frame->arguments[index];
                    MAL_VM_INTERPRETER_DIRECT_LEAF();
                    continue;
                }
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(
                    mal_op_load_static_argument(frame, instruction)
                );
                break;
            }
            MAL_VM_CASE(LOAD_THIS)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_load_this(frame, instruction));
                break;
            MAL_VM_CASE(LOAD_CALLEE)
                registers[instruction->as.load_callee.dst] = frame->callee;
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            MAL_VM_CASE(LOAD_NEW_TARGET)
                registers[instruction->as.load_new_target.dst] = frame->new_target;
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            MAL_VM_CASE(BINARY_ADD_ADD) {
                MalValue result;
                if (!mal_vm_try_binary_number_fast(
                        MAL_BIN_ADD, registers[instruction->as.binary.left],
                        registers[instruction->as.binary.right], &result)) {
                    goto mal_vm_interpreter_binary_slow;
                }
                registers[instruction->as.binary.dst] = result;
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                // Coercion on the second ADD must use its ordinary safepoint.
                const MalInstruction *second = next_instruction;
                if (mal_vm_try_binary_number_fast(
                        MAL_BIN_ADD, registers[second->as.binary.left],
                        registers[second->as.binary.right], &result)) {
                    MAL_PERF_COUNT(interpreter_add_add_fusions);
                    MAL_VM_INTERPRETER_ATTRIBUTE_FUSED_LEAF(second);
                    registers[second->as.binary.dst] = result;
                    next_instruction++;
                }
                continue;
            }
            MAL_VM_CASE(BINARY) {
                MalValue left = registers[instruction->as.binary.left];
                MalValue right = registers[instruction->as.binary.right];
                MalValue result;
                if (!mal_vm_try_binary_number_fast(instruction->as.binary.op, left, right, &result) &&
                    !mal_vm_try_binary_equality_fast(instruction->as.binary.op, left, right, &result)) {
                    goto mal_vm_interpreter_binary_slow;
                }
                registers[instruction->as.binary.dst] = result;
                if (next_instruction < instructions + frame->function->instruction_count) {
                    const MalInstruction *branch = next_instruction;
                    if (branch->opcode == MAL_OP_JUMP_IF &&
                        branch->as.jump_if.cond == instruction->as.binary.dst &&
                        instructions + branch->as.jump_if.target_ip > next_instruction) {
                        bool truthy = mal_value_is_boolean(result)
                            ? mal_value_to_boolean(result)
                            : mal_value_is_truthy(result);
                        MAL_VM_INTERPRETER_ATTRIBUTE_FUSED_LEAF(next_instruction);
                        next_instruction++;
                        if (truthy != (branch->as.jump_if.negate != 0)) {
                            next_instruction = instructions + branch->as.jump_if.target_ip;
                        }
                        MAL_PERF_COUNT(interpreter_binary_branch_fusions);
                    }
                }
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            }
            // Every BINARY form leaves through here when its operands need the generic
            // operation. A _BRANCH form resumes at its JUMP_IF, which reads the result.
            mal_vm_interpreter_binary_slow: {
                MalBinaryOp op = instruction->as.binary.op;
                MalValue left = registers[instruction->as.binary.left];
                MalValue right = registers[instruction->as.binary.right];
                mal_perf_binary_number_fallback(op);
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(
                    frame->registers[instruction->as.binary.dst] =
                        mal_vm_binary_op(frame->vm, op, left, right));
                break;
            }
// A constant operator lets the shared fast paths fold to this operator's checks.
#define MAL_VM_QUICK_BINARY(OPERATOR) \
            MAL_VM_CASE(BINARY_##OPERATOR) { \
                MalValue result; \
                if (!mal_vm_try_binary_leaf( \
                        vm, MAL_BIN_##OPERATOR, registers[instruction->as.binary.left], \
                        registers[instruction->as.binary.right], &result)) { \
                    goto mal_vm_interpreter_binary_slow; \
                } \
                registers[instruction->as.binary.dst] = result; \
                MAL_VM_INTERPRETER_DIRECT_LEAF(); \
                continue; \
            }
// Comparisons and `in` produce a Boolean, so the fused JUMP_IF tests it without truthiness.
#define MAL_VM_QUICK_COMPARE_BRANCH(OPERATOR) \
            MAL_VM_CASE(BINARY_##OPERATOR##_BRANCH) { \
                MalValue result; \
                if (!mal_vm_try_binary_leaf( \
                        vm, MAL_BIN_##OPERATOR, registers[instruction->as.binary.left], \
                        registers[instruction->as.binary.right], &result)) { \
                    goto mal_vm_interpreter_binary_slow; \
                } \
                registers[instruction->as.binary.dst] = result; \
                MAL_VM_INTERPRETER_ATTRIBUTE_FUSED_LEAF(next_instruction); \
                MAL_PERF_COUNT(interpreter_binary_branch_fusions); \
                next_instruction = \
                    (result == MAL_VALUE_TRUE) != \
                        (next_instruction->as.jump_if.negate != 0) \
                    ? instructions + next_instruction->as.jump_if.target_ip \
                    : next_instruction + 1; \
                MAL_VM_INTERPRETER_DIRECT_LEAF(); \
                continue; \
            }
            MAL_VM_QUICK_BINARY(ADD)
            MAL_VM_QUICK_BINARY(SUB)
            MAL_VM_QUICK_BINARY(MUL)
            MAL_VM_QUICK_BINARY(DIV)
            MAL_VM_QUICK_BINARY(REM)
            MAL_VM_QUICK_BINARY(BIT_AND)
            MAL_VM_QUICK_BINARY(BIT_OR)
            MAL_VM_QUICK_BINARY(BIT_XOR)
            MAL_VM_QUICK_BINARY(SHL)
            MAL_VM_QUICK_BINARY(SHR)
            MAL_VM_QUICK_BINARY(USHR)
            MAL_VM_QUICK_BINARY(LT)
            MAL_VM_QUICK_BINARY(LTE)
            MAL_VM_QUICK_BINARY(GT)
            MAL_VM_QUICK_BINARY(GTE)
            MAL_VM_QUICK_BINARY(EQ)
            MAL_VM_QUICK_BINARY(NEQ)
            MAL_VM_QUICK_BINARY(STRICT_EQ)
            MAL_VM_QUICK_BINARY(STRICT_NEQ)
            MAL_VM_QUICK_BINARY(IN)
            MAL_VM_QUICK_COMPARE_BRANCH(LT)
            MAL_VM_QUICK_COMPARE_BRANCH(LTE)
            MAL_VM_QUICK_COMPARE_BRANCH(GT)
            MAL_VM_QUICK_COMPARE_BRANCH(GTE)
            MAL_VM_QUICK_COMPARE_BRANCH(EQ)
            MAL_VM_QUICK_COMPARE_BRANCH(NEQ)
            MAL_VM_QUICK_COMPARE_BRANCH(STRICT_EQ)
            MAL_VM_QUICK_COMPARE_BRANCH(STRICT_NEQ)
            MAL_VM_QUICK_COMPARE_BRANCH(IN)
#undef MAL_VM_QUICK_BINARY
#undef MAL_VM_QUICK_COMPARE_BRANCH
            MAL_VM_CASE(UNARY) {
                MalUnaryOp op = instruction->as.unary.op;
                MalValue value = registers[instruction->as.unary.src];
                if (op == MAL_UNARY_NOT) {
                    registers[instruction->as.unary.dst] = mal_value_new_boolean(
                        !mal_value_is_truthy(value));
                    MAL_VM_INTERPRETER_DIRECT_LEAF();
                    continue;
                }
                // A Number operand converts nothing, so these match `mal_vm_unary_op`
                // without the helper boundary.
                if (mal_ops_is_number(value)) {
                    MalValue result;
                    i32 integer = mal_value_to_i32(value);
                    switch (op) {
                        case MAL_UNARY_TO_NUMERIC:
                        case MAL_UNARY_PLUS:
                            result = value;
                            break;
                        case MAL_UNARY_INCREMENT:
                        case MAL_UNARY_DECREMENT: {
                            i32 unit = op == MAL_UNARY_INCREMENT ? 1 : -1;
                            i32 sum;
                            result = mal_value_is_int32(value) &&
                                    !__builtin_add_overflow(integer, unit, &sum)
                                ? mal_value_from_i32(sum)
                                : mal_ops_number_value(mal_ops_number_as_f64(value) + unit);
                            break;
                        }
                        case MAL_UNARY_NEGATE:
                            // Zero and INT32_MIN negate through f64 to keep -0 and 2^31 exact.
                            result = mal_value_is_int32(value) && integer != 0 &&
                                    integer != INT32_MIN
                                ? mal_value_from_i32(-integer)
                                : mal_value_from_f64_convert_nan(-mal_ops_number_as_f64(value));
                            break;
                        case MAL_UNARY_BIT_NOT:
                            result = mal_value_from_i32(~mal_ops_number_value_to_i32(value));
                            break;
                        default:
                            goto mal_vm_interpreter_unary_slow;
                    }
                    registers[instruction->as.unary.dst] = result;
                    MAL_PERF_COUNT(interpreter_number_unary_hits);
                    MAL_VM_INTERPRETER_DIRECT_LEAF();
                    continue;
                }
            mal_vm_interpreter_unary_slow:
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_unary(frame, instruction));
                break;
            }
            MAL_VM_CASE(MATH_UNARY_NUMBER) {
                MalValue value = registers[instruction->as.math_unary_number.src];
                registers[instruction->as.math_unary_number.dst] = mal_ops_number_value(
                    mal_builtin_math_unary_number_known(
                        (MalMathUnaryOp) instruction->as.math_unary_number.operation,
                        mal_ops_number_as_f64(value)));
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            }
            MAL_VM_CASE(MATH_BINARY_NUMBER) {
                MalValue left = registers[instruction->as.math_binary_number.left];
                MalValue right = registers[instruction->as.math_binary_number.right];
                registers[instruction->as.math_binary_number.dst] = mal_ops_number_value(
                    mal_builtin_math_binary_number_known(
                        (MalMathBinaryOp) instruction->as.math_binary_number.operation,
                        mal_ops_number_as_f64(left),
                        mal_ops_number_as_f64(right)));
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            }
            MAL_VM_CASE(TYPEOF_COMPARE) {
                bool result = mal_vm_typeof_compare(
                    registers[instruction->as.typeof_compare.src],
                    instruction->as.typeof_compare.expected);
                registers[instruction->as.typeof_compare.dst] = mal_value_new_boolean(
                    instruction->as.typeof_compare.negated ? !result : result);
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            }

            MAL_VM_CASE(STORE_GLOBAL)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_store_global(frame, instruction));
                break;
            MAL_VM_CASE(LOAD_GLOBAL_INDEX)
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                registers[instruction->as.load_global_index.dst] = mal_value_from_i32(instruction->as.load_global_index.index);
                continue;
            MAL_VM_CASE(LOAD_GLOBAL) {
                i32 dst = instruction->as.load_global.dst;
                MalValue value = vm->globals[instruction->as.load_global.index];
                registers[dst] = value;
                if (!mal_value_is_empty(value) &&
                    next_instruction < instructions + frame->function->instruction_count) {
                    const MalInstruction *tdz_check = next_instruction;
                    if (tdz_check->opcode == MAL_OP_THROW_IF_TDZ &&
                        tdz_check->as.throw_if_tdz.src == dst) {
                        MAL_VM_INTERPRETER_ATTRIBUTE_FUSED_LEAF(next_instruction);
                        next_instruction++;
                        MAL_PERF_COUNT(interpreter_global_tdz_fusions);
                    }
                }
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            }
            MAL_VM_CASE(LOAD_PRIMORDIAL)
                MAL_VM_INTERPRETER_SYNCHRONIZED_CALL(mal_op_load_primordial(frame, instruction));
                break;
            MAL_VM_CASE(LOAD_INTRINSIC)
                registers[instruction->as.load_intrinsic.dst] =
                    vm->intrinsics[instruction->as.load_intrinsic.intrinsic];
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            MAL_VM_CASE(LOAD_PROPERTY) {
                MalValue object = registers[instruction->as.load_property.object];
                MalValue key = registers[instruction->as.load_property.key];
                MalValue result;
                if (mal_ops_is_number(key)) {
                    f64 index = mal_ops_number_as_f64(key);
                    if (mal_value_is_heap_type(object, MAL_HEAP_ARRAY_OBJECT)
                            ? mal_vm_array_try_get_index(
                                (const MalArrayObject *) mal_value_to_heap(object), index, &result)
                            : mal_vm_typed_array_try_get_index(object, index, &result)) {
                        registers[instruction->as.load_property.dst] = result;
                        MAL_VM_INTERPRETER_DIRECT_LEAF();
                        continue;
                    }
                }
                MalInlineCache *ic = mal_vm_property_ic_at(
                    frame, instruction->as.load_property.ic_index);
                MalObject *plain_object = mal_vm_as_object(object);
                bool cache_hit = plain_object != nullptr &&
                    mal_vm_object_try_load(plain_object, key, ic, &result);
                if (!cache_hit) {
                    cache_hit = mal_vm_property_try_load(vm, object, key, ic, &result);
                }
                if (cache_hit) {
                    registers[instruction->as.load_property.dst] = result;
                    MAL_PERF_COUNT(interpreter_local_load_ic_hits);
                    MAL_VM_INTERPRETER_DIRECT_LEAF();
                    continue;
                }
                MAL_PERF_COUNT(interpreter_load_ic_sync_fallbacks);
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_load_property(frame, instruction));
                break;
            }
            MAL_VM_CASE(LOAD_PROPERTY_STATIC_OWN_TRIPLE)
            MAL_VM_CASE(LOAD_PROPERTY_STATIC) {
                MalValue object = registers[instruction->as.load_property_static.object];
                MalValue result;
                MalInlineCache *ic = mal_vm_property_ic_at(
                    frame, instruction->as.load_property_static.ic_index);
                // This one dispatch site serves every static name, so it keeps the
                // monomorphic own-slot and prototype-method rows inline ahead of the
                // length rows, which are recorded only for `length` sites.
                const MalObject *plain_object = mal_vm_as_object(object);
                if (plain_object != nullptr && ic->mode == MAL_IC_MODE_SHAPE &&
                    plain_object->shape == ic->shape) {
                    mal_perf_ic_load_mono_hit();
                    registers[instruction->as.load_property_static.dst] =
                        mal_object_field_load_shaped(plain_object, ic->slot);
                    MAL_PERF_COUNT(interpreter_local_load_ic_hits);
                    MAL_VM_INTERPRETER_DIRECT_LEAF();
                    if (instruction->opcode == MAL_OP_LOAD_PROPERTY_STATIC_OWN_TRIPLE) {
                        // The loader proved the first two writes leave the receiver register intact.
                        const MalInstruction *second = next_instruction;
                        const MalInstruction *third = next_instruction + 1;
                        const MalInlineCache *sites =
                            ic - instruction->as.load_property_static.ic_index;
                        const MalInlineCache *second_site =
                            &sites[second->as.load_property_static.ic_index];
                        const MalInlineCache *third_site =
                            &sites[third->as.load_property_static.ic_index];
                        if (second_site->mode == MAL_IC_MODE_SHAPE &&
                            second_site->shape == ic->shape &&
                            third_site->mode == MAL_IC_MODE_SHAPE &&
                            third_site->shape == ic->shape) {
                            MAL_PERF_COUNT(interpreter_own_slot_triple_fusions);
                            const MalValue *fields = mal_object_fields_nonempty(plain_object);
                            MAL_VM_INTERPRETER_ATTRIBUTE_FUSED_LEAF(second);
                            registers[second->as.load_property_static.dst] = fields[second_site->slot];
                            mal_perf_ic_load_mono_hit();
                            MAL_PERF_COUNT(interpreter_local_load_ic_hits);

                            MAL_VM_INTERPRETER_ATTRIBUTE_FUSED_LEAF(third);
                            registers[third->as.load_property_static.dst] = fields[third_site->slot];
                            mal_perf_ic_load_mono_hit();
                            MAL_PERF_COUNT(interpreter_local_load_ic_hits);
                            next_instruction = third + 1;
                        }
                    }
                    continue;
                }
                bool cache_hit = (ic->mode == MAL_IC_MODE_INHERITED_VALUE &&
                        mal_vm_inherited_value_try_load(vm, object, ic, &result)) ||
                    mal_vm_typed_array_length_try_load(vm, object, ic, &result, true) ||
                    (__builtin_expect(ic->mode == MAL_IC_MODE_FUNCTION_METADATA, 0) &&
                     mal_vm_function_metadata_try_load(object, ic, &result)) ||
                    mal_vm_property_try_load_length_static(vm, object, ic, &result);
                if (cache_hit) {
                    registers[instruction->as.load_property_static.dst] = result;
                    MAL_PERF_COUNT(interpreter_local_load_ic_hits);
                    MAL_VM_INTERPRETER_DIRECT_LEAF();
                    continue;
                }
                MAL_PERF_COUNT(interpreter_load_ic_sync_fallbacks);
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_load_property_static(frame, instruction));
                break;
            }
            MAL_VM_CASE(LOAD_PROPERTY_STATIC_ARRAY_LENGTH) {
                MalValue object = registers[instruction->as.load_property_static.object];
                if (mal_value_is_heap_type(object, MAL_HEAP_ARRAY_OBJECT)) {
                    const MalArrayObject *array =
                        (const MalArrayObject *) mal_value_to_heap(object);
                    registers[instruction->as.load_property_static.dst] =
                        mal_value_from_u32(mal_array_object_length(array));
                    MAL_VM_INTERPRETER_DIRECT_LEAF();
                    continue;
                }
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(
                    mal_op_load_property_static(frame, instruction));
                break;
            }
            MAL_VM_CASE(LOAD_PROPERTY_STATIC_KNOWN_OWN_SLOT) {
                const i32 *data = frame->function->instruction_data +
                    instruction->as.load_property_static_known_own_slot.data_offset;
                MalValue object = registers[
                    instruction->as.load_property_static_known_own_slot.object];
                MalValue result;
                MalInlineCache *ic = mal_vm_property_ic_at(
                    frame, instruction->as.load_property_static_known_own_slot.ic_index);
                if (mal_vm_try_load_known_own_slots(
                        vm, object, ic, data[1], &data[2], &result)) {
                    registers[instruction->as.load_property_static_known_own_slot.dst] = result;
                    MAL_VM_INTERPRETER_DIRECT_LEAF();
                    continue;
                }
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(
                    mal_op_load_property_static_known_own_slot_fallback(frame, instruction));
                break;
            }
            MAL_VM_CASE(SELECT_SHAPE_CASE) {
                const i32 *data = frame->function->instruction_data +
                    instruction->as.select_shape_case.data_offset;
                MalValue object = registers[instruction->as.select_shape_case.object];
                i32 shape_case = mal_vm_select_shape_case(
                    vm,
                    object,
                    instruction->as.select_shape_case.candidate_count,
                    data);
                registers[instruction->as.select_shape_case.dst] =
                    mal_value_from_i32(shape_case);
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            }
            MAL_VM_CASE(LOAD_PROPERTY_STATIC_SHAPE_CASE) {
                const i32 *data = frame->function->instruction_data +
                    instruction->as.load_property_static_shape_case.data_offset;
                MalValue object = registers[
                    instruction->as.load_property_static_shape_case.object];
                MalValue encoded_case = registers[
                    instruction->as.load_property_static_shape_case.shape_case];
                i32 shape_case = mal_value_is_int32(encoded_case)
                    ? mal_value_to_i32(encoded_case)
                    : -1;
                MalValue result;
                if (mal_vm_try_load_shape_case(
                        object, shape_case, data[2], &data[3], &result)) {
                    registers[instruction->as.load_property_static_shape_case.dst] = result;
                    MAL_VM_INTERPRETER_DIRECT_LEAF();
                    continue;
                }
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(
                    mal_op_load_property_static_shape_case_fallback(frame, instruction));
                break;
            }
            MAL_VM_CASE(STORE_PROPERTY) {
                MalValue object = registers[instruction->as.store_property.object];
                MalValue key = registers[instruction->as.store_property.key];
                MalValue value = registers[instruction->as.store_property.value];
                if (mal_ops_is_number(key)) {
                    f64 index = mal_ops_number_as_f64(key);
                    if (mal_value_is_heap_type(object, MAL_HEAP_ARRAY_OBJECT)
                            ? mal_vm_array_try_store(
                                (MalArrayObject *) mal_value_to_heap(object), index, value)
                            : mal_vm_typed_array_try_set_index(object, index, value)) {
                        MAL_VM_INTERPRETER_DIRECT_LEAF();
                        continue;
                    }
                }
                MalInlineCache *ic = mal_vm_property_ic_at(
                    frame, instruction->as.store_property.ic_index);
                if (mal_vm_property_try_store(object, key, value, ic)) {
                    MAL_PERF_COUNT(interpreter_local_store_ic_hits);
                    MAL_VM_INTERPRETER_DIRECT_LEAF();
                    continue;
                }
                MAL_PERF_COUNT(interpreter_store_ic_sync_fallbacks);
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_store_property(frame, instruction));
                break;
            }
            MAL_VM_CASE(STORE_PROPERTY_STATIC) {
                MalValue object = registers[instruction->as.store_property_static.object];
                MalValue value = registers[instruction->as.store_property_static.value];
                MalInlineCache *ic = mal_vm_property_ic_at(
                    frame, instruction->as.store_property_static.ic_index);
                if (mal_vm_property_try_store_static(vm, object, value, ic)) {
                    MAL_PERF_COUNT(interpreter_local_store_ic_hits);
                    MAL_VM_INTERPRETER_DIRECT_LEAF();
                    continue;
                }
                MAL_PERF_COUNT(interpreter_store_ic_sync_fallbacks);
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_store_property_static(frame, instruction));
                break;
            }
            MAL_VM_CASE(STORE_PROPERTY_STATIC_KNOWN_OWN_SLOT) {
                const i32 *data = frame->function->instruction_data +
                    instruction->as.store_property_static_known_own_slot.data_offset;
                MalValue object = registers[
                    instruction->as.store_property_static_known_own_slot.object];
                MalValue value = registers[
                    instruction->as.store_property_static_known_own_slot.value];
                MalInlineCache *ic = mal_vm_property_ic_at(
                    frame, instruction->as.store_property_static_known_own_slot.ic_index);
                if (mal_vm_try_store_known_own_slots(
                        vm, object, value, ic, data[1], &data[2])) {
                    MAL_VM_INTERPRETER_DIRECT_LEAF();
                    continue;
                }
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(
                    mal_op_store_property_static_known_own_slot_fallback(
                        frame, instruction));
                break;
            }
            MAL_VM_CASE(TO_PROPERTY_KEY)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_to_property_key(frame, instruction));
                break;
            MAL_VM_CASE(CALL_SPREAD) {
                MAL_VM_INTERPRETER_SYNCHRONIZED_CALL(mal_op_call_spread(frame, instruction));
                break;
            }
            MAL_VM_CASE(CALL_REST_ARGUMENTS) {
                MAL_VM_INTERPRETER_SYNCHRONIZED_CALL(mal_op_call_rest_arguments(frame, instruction));
                break;
            }
            MAL_VM_CASE(CONSTRUCT_REST_ARGUMENTS) {
                MAL_VM_INTERPRETER_SYNCHRONIZED_CALL(mal_op_call_rest_arguments(frame, instruction));
                break;
            }
            MAL_VM_CASE(CALL_SPREAD_ITERABLE) {
                MAL_VM_INTERPRETER_SYNCHRONIZED_CALL(
                    mal_op_call_spread_iterable(frame, instruction));
                break;
            }
            MAL_VM_CASE(CONSTRUCT_SPREAD) {
                MAL_VM_INTERPRETER_SYNCHRONIZED_CALL(mal_op_construct_spread(frame, instruction));
                break;
            }
            MAL_VM_CASE(CONSTRUCT_SPREAD_ITERABLE) {
                MAL_VM_INTERPRETER_SYNCHRONIZED_CALL(
                    mal_op_construct_spread_iterable(frame, instruction));
                break;
            }
            MAL_VM_CASE(CONSTRUCT_SUPER) {
                MAL_VM_INTERPRETER_SYNCHRONIZED_CALL(mal_op_construct_super(frame, instruction));
                break;
            }
            MAL_VM_CASE(CONSTRUCT_SUPER_FORWARD) {
                MAL_VM_INTERPRETER_SYNCHRONIZED_CALL(mal_op_construct_super_forward(frame, instruction));
                break;
            }
            MAL_VM_CASE(CONSTRUCT_SUPER_SPREAD) {
                MAL_VM_INTERPRETER_SYNCHRONIZED_CALL(mal_op_construct_super_spread(frame, instruction));
                break;
            }
            MAL_VM_CASE(CONSTRUCT_SUPER_EXPLICIT) {
                MAL_VM_INTERPRETER_SYNCHRONIZED_CALL(mal_op_construct_super_explicit(frame, instruction));
                break;
            }
            MAL_VM_CASE(SET_THIS)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_set_this(frame, instruction));
                break;
            MAL_VM_CASE(STORE_SUPER_PROPERTY)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_store_super_property(frame, instruction));
                break;
            MAL_VM_CASE(LOAD_SUPER_PROPERTY)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_load_super_property(frame, instruction));
                break;
            MAL_VM_CASE(LOAD_PROTOTYPE)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_load_prototype(frame, instruction));
                break;
            MAL_VM_CASE(MERGE_DATA_PROPERTIES)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_merge_data_properties(frame, instruction));
                break;
            MAL_VM_CASE(GET_ITERATOR)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_get_iterator(frame, instruction));
                break;
            MAL_VM_CASE(GET_ASYNC_ITERATOR)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_get_async_iterator(frame, instruction));
                break;
            MAL_VM_CASE(ITERATOR_NEXT)
                MAL_VM_INTERPRETER_SYNCHRONIZED_CALL(mal_op_iterator_next(frame, instruction));
                break;
            MAL_VM_CASE(ITERATOR_STEP) {
                MalIteratorRecord record = {
                    .iterator = registers[instruction->as.iterator_step.iterator],
                    .next_method = registers[instruction->as.iterator_step.next],
                };
                MalValue value;
                bool done;
                if (mal_vm_iterator_try_dense_array_step(&record, &value, &done)) {
                    registers[instruction->as.iterator_step.value_dst] = value;
                    registers[instruction->as.iterator_step.done_dst] = mal_value_new_boolean(done);
                    MAL_PERF_COUNT(interpreter_iterator_dense_hits);
                    MAL_VM_INTERPRETER_DIRECT_LEAF();
                    continue;
                }
                MAL_PERF_COUNT(interpreter_iterator_sync_fallbacks);
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_iterator_step(frame, instruction));
                break;
            }
            MAL_VM_CASE(ITERATOR_CLOSE)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_iterator_close(frame, instruction));
                break;
            MAL_VM_CASE(FOR_IN_KEYS)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_for_in_keys(frame, instruction));
                break;
            MAL_VM_CASE(FOR_IN_HAS)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_for_in_has(frame, instruction));
                break;

            MAL_VM_CASE(GENERATOR_START) {
                MAL_VM_INTERPRETER_SYNC();
                MAL_PERF_COUNT(interpreter_boundary_dispatches);
                // The parameter prologue has run; capture this activation into a
                // generator object, suspend it, and hand the generator back to
                // the caller like a return. The instance inherits the generator
                // function's own .prototype (which inherits %GeneratorPrototype%
                // or %AsyncGeneratorPrototype%).
                bool start_is_async_generator = frame->function->kind == MAL_FUNCTION_KIND_ASYNC_GENERATOR;
                MalObject *generator_prototype =
                    mal_vm_generator_instance_prototype(
                        vm, frame->callee, start_is_async_generator);

                MalGeneratorObject *generator = start_is_async_generator
                    ? mal_generator_object_new_async(
                        &vm->heap, generator_prototype, 0)
                    : mal_generator_object_new(&vm->heap, generator_prototype, 0);

                i32 return_register = frame->return_register;
                i32 caller_frame_index = frame->caller_frame_index;

                generator->activation.frame = *frame;
                mal_generator_note_owned_storage(generator);
                generator->activation.frame.generator = generator;
                generator->activation.frame.return_register = -1;
                generator->activation.frame.caller_frame_index = -1;
                generator->activation.state = MAL_GENERATOR_SUSPENDED_START;
                // The generator now owns a frame of (possibly young) register values;
                // if it is old, remember it so a minor collection traces that frame.
                mal_gc_remember_if_old(&generator->object.header);

                // Pop without freeing: the storage now belongs to the generator.
                vm->frame_count--;
#if MAL_REALMS
                mal_vm_restore_surviving_realm(vm, outer_realm);
#endif

                MalValue generator_value = mal_value_from_object((MalObject *) generator);
                if (caller_frame_index >= 0) {
                    vm->frames[caller_frame_index].registers[return_register] = generator_value;
                }
                vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = generator_value};
                break;
            }

            MAL_VM_CASE(YIELD) {
                MalGeneratorObject *generator = frame->generator;
                // Wire frames lack trusted liveness; capture before clearing aliased resume outputs.
                MalValue transfer_roots[] = {
                    mal_value_from_object((MalObject *) generator),
                    frame->registers[instruction->as.yield.yielded_src],
                };
                MalRootSpan transfer_root_span;
                mal_gc_root(&transfer_root_span, transfer_roots, 2);
                MAL_VM_INTERPRETER_SYNC();
                MAL_PERF_COUNT(interpreter_boundary_dispatches);
                // SATB: yielded_value + frame.env are traced heap fields overwritten
                // here; shade the previous contents (a re-suspend replaces the env
                // from the last suspend). The register buffer is mutated in place
                // (root state until this suspend), so its slots need no shade.
                mal_gc_write_barrier(generator->activation.yielded_value);
                generator->activation.yielded_value = transfer_roots[1];
                generator->activation.yielded_result = instruction->as.yield.delegated_result;
                frame->registers[instruction->as.yield.value_dst] = mal_value_new_undefined();
                frame->registers[instruction->as.yield.mode_dst] = mal_value_new_undefined();
                generator->activation.resume_value_register = instruction->as.yield.value_dst;
                generator->activation.resume_mode_register = instruction->as.yield.mode_dst;
                generator->activation.state = MAL_GENERATOR_SUSPENDED_YIELD;

                if (generator->activation.frame.env != nullptr) {
                    mal_gc_write_barrier_env(generator->activation.frame.env);
                }
                generator->activation.frame = *frame;
                mal_generator_note_owned_storage(generator);
                // Re-suspend: an old generator re-acquires its frame + yielded value,
                // both potentially holding young objects produced since it last ran.
                mal_gc_remember_if_old(&generator->object.header);

                // Pop without freeing: the storage belongs to the generator.
                vm->frame_count--;
                vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};

                // An async generator's yield settles the front request promise
                // with { value, done: false } and drives the next request; a plain
                // `yield v` first awaits v, and its await job settles instead.
                if (instruction->as.yield.await_operand) {
                    mal_async_generator_await_yield(vm, generator);
                } else if (generator->activation.is_async_generator) {
                    mal_async_generator_yield(vm, generator);
                }
                mal_gc_unroot(&transfer_root_span);
#if MAL_REALMS
                // Yield settlement and any queued-request drain are part of the
                // suspended generator execution; leave its realm only afterwards.
                mal_vm_restore_surviving_realm(vm, outer_realm);
#endif
                break;
            }

            MAL_VM_CASE(TERMINAL_YIELD) {
                MAL_VM_INTERPRETER_SYNC();
                MAL_PERF_COUNT(interpreter_boundary_dispatches);
                MalGeneratorObject *generator = frame->generator;
                mal_gc_write_barrier(generator->activation.yielded_value);
                generator->activation.yielded_value = frame->registers[instruction->as.terminal_yield.yielded_src];
                generator->activation.state = MAL_GENERATOR_COMPLETED;
                generator->activation.terminal_yield_pending = true;
                generator->activation.frame = *frame;
                mal_generator_note_owned_storage(generator);
                mal_gc_remember_if_old(&generator->object.header);

                // The result remains { done: false }, but no later call can resume
                // this activation. Pop before returning its storage to the pool.
                vm->frame_count--;
                mal_generator_release_frame(vm, generator);
                vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
#if MAL_REALMS
                mal_vm_restore_surviving_realm(vm, outer_realm);
#endif
                break;
            }

            MAL_VM_CASE(ASYNC_START) {
                // Set up the async function's result promise + hidden state and
                // hand the promise to the caller, then keep running this frame
                // synchronously until its first await / return / throw.
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_async_function_start(vm, frame));
                break;
            }

            MAL_VM_CASE(AWAIT) {
                MalHeapHeader *state = frame->coroutine;
                MalCoroutineActivation *activation = mal_coroutine_activation(state);
                // PromiseResolve can collect after an aliased operand has left the frame.
                MalValue transfer_roots[] = {
                    mal_value_from_heap(state),
                    frame->registers[instruction->as.await.awaited_src],
                };
                MalRootSpan transfer_root_span;
                mal_gc_root(&transfer_root_span, transfer_roots, 2);
                MAL_VM_INTERPRETER_SYNC();
                MAL_PERF_COUNT(interpreter_boundary_dispatches);
                frame->registers[instruction->as.await.value_dst] = mal_value_new_undefined();
                frame->registers[instruction->as.await.mode_dst] = mal_value_new_undefined();
                activation->resume_value_register = instruction->as.await.value_dst;
                activation->resume_mode_register = instruction->as.await.mode_dst;
                activation->state = MAL_GENERATOR_SUSPENDED_YIELD;

                // SATB: frame.env is a traced heap field overwritten by the re-suspend.
                if (activation->frame.env != nullptr) {
                    mal_gc_write_barrier_env(activation->frame.env);
                }
                activation->frame = *frame;
                if (state->type == MAL_HEAP_ASYNC_FUNCTION_STATE) {
                    mal_async_function_note_owned_storage((MalAsyncFunctionState *) state);
                } else {
                    mal_generator_note_owned_storage((MalGeneratorObject *) state);
                }
                // Re-suspend at await: old async state re-acquires its frame.
                mal_gc_remember_if_old(state);

                vm->frame_count--;
                vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
                mal_async_function_await(vm, state, transfer_roots[1]);
                mal_gc_unroot(&transfer_root_span);
#if MAL_REALMS
                // PromiseResolve and the await reactions belong to the suspended
                // async execution; restore the resumer only after they are installed.
                mal_vm_restore_surviving_realm(vm, outer_realm);
#endif
                break;
            }
            MAL_VM_CASE(DELETE_PROPERTY)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_delete_property(frame, instruction));
                break;
            MAL_VM_CASE(DEFINE_ACCESSOR)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_define_accessor(frame, instruction));
                break;
            MAL_VM_CASE(DEFINE_PROPERTY)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_define_property(frame, instruction));
                break;
            MAL_VM_CASE(SET_FUNCTION_NAME)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_set_function_name(frame, instruction));
                break;
            MAL_VM_CASE(CREATE_PRIVATE_NAME)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_create_private_name(frame, instruction));
                break;
            MAL_VM_CASE(CREATE_PRIVATE_NAMES)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_create_private_names(frame, instruction));
                break;
            MAL_VM_CASE(DEFINE_PRIVATE)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_define_private(frame, instruction));
                break;
            MAL_VM_CASE(INIT_PRIVATE_FIELDS)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_init_private_fields(frame, instruction));
                break;
            MAL_VM_CASE(LOAD_PRIVATE)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_load_private(frame, instruction));
                break;
            MAL_VM_CASE(GUARD_SERVICE_EPOCH)
                registers[instruction->as.guard_service_epoch.dst] = mal_value_new_boolean(mal_vm_guard_service_epoch(vm, mal_ops_number_as_f64(registers[instruction->as.guard_service_epoch.epoch])));
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            MAL_VM_CASE(READ_SERVICE_EPOCH)
                registers[instruction->as.read_service_epoch.dst] = mal_ops_number_value(mal_vm_read_service_epoch(vm));
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            MAL_VM_CASE(GUARD_CLOSURE_ENVIRONMENT)
                registers[instruction->as.guard_closure_environment.dst] = mal_value_new_boolean(
                    mal_vm_guard_closure_environment(
                        vm,
                        registers[instruction->as.guard_closure_environment.callee],
                        instruction->as.guard_closure_environment.function_index,
                        instruction->as.guard_closure_environment.owner_function_index,
                        mal_vm_capture_owner(
                            frame->env,
                            instruction->as.guard_closure_environment.owner_function_index)));
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            MAL_VM_CASE(GUARD_BOUND_FUNCTION)
                registers[instruction->as.guard_bound_function.dst] = mal_value_new_boolean(
                    mal_vm_guard_bound_function(
                        registers[instruction->as.guard_bound_function.callee],
                        instruction->as.guard_bound_function.bound_argument_count));
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            MAL_VM_CASE(LOAD_BOUND_FUNCTION_SLOT)
                registers[instruction->as.load_bound_function_slot.dst] =
                    mal_vm_load_bound_function_slot(
                        registers[instruction->as.load_bound_function_slot.callee],
                        instruction->as.load_bound_function_slot.slot);
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            MAL_VM_CASE(GUARD_SEMANTIC_EPOCH)
                registers[instruction->as.guard_semantic_epoch.dst] = mal_value_new_boolean(mal_vm_guard_semantic_epoch(vm, instruction->as.guard_semantic_epoch.dependencies));
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            MAL_VM_CASE(CHECKED_INT32_ADD) {
                MalValue left = registers[instruction->as.checked_int32_add.left];
                MalValue right = registers[instruction->as.checked_int32_add.right];
                i32 result = 0;
                bool success = mal_value_is_int32(left) && mal_value_is_int32(right) &&
                    !__builtin_add_overflow(mal_value_to_i32(left), mal_value_to_i32(right), &result);
                registers[instruction->as.checked_int32_add.dst] = mal_value_from_i32(result);
                registers[instruction->as.checked_int32_add.success] = mal_value_new_boolean(success);
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            }
            MAL_VM_CASE(PROBE_READ) {
                const i32 *data = frame->function->instruction_data + instruction->as.probe_read.data_offset;
                MalValue value;
                bool success = mal_vm_probe_read(vm,
                    registers[instruction->as.probe_read.object],
                    registers[data[0]], (u8) data[1], data[2],
                    mal_vm_probe_read_kind_named((u8) data[1]) ? mal_vm_property_ic_at(frame, data[3]) : nullptr,
                    &value);
                registers[instruction->as.probe_read.dst] = value;
                registers[instruction->as.probe_read.success] = success ? MAL_VALUE_TRUE : MAL_VALUE_FALSE;
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            }
            MAL_VM_CASE(STORE_PRIVATE)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_store_private(frame, instruction));
                break;
            MAL_VM_CASE(HAS_PRIVATE)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_has_private(frame, instruction));
                break;
            MAL_VM_CASE(SET_PROTOTYPE)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_set_prototype(frame, instruction));
                break;
            MAL_VM_CASE(LOAD_UNDECLARED)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_load_undeclared(frame, instruction));
                break;
            MAL_VM_CASE(LOAD_GLOBAL_PROPERTY)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_load_global_property(frame, instruction));
                break;
            MAL_VM_CASE(STORE_GLOBAL_PROPERTY)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_store_global_property(frame, instruction));
                break;
            MAL_VM_CASE(DECLARE_GLOBAL_LEXICAL)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_declare_global_lexical(frame, instruction));
                break;
            MAL_VM_CASE(GLOBAL_BINDING_QUERY)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_global_binding_query(frame, instruction));
                break;
            MAL_VM_CASE(INIT_GLOBAL_VARS)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_init_global_vars(frame, instruction));
                break;
            MAL_VM_CASE(THROW_IF_TDZ)
                if (!mal_value_is_empty(
                        registers[instruction->as.throw_if_tdz.src])) {
                    MAL_VM_INTERPRETER_DIRECT_LEAF();
                    continue;
                }
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_throw_if_tdz(frame, instruction));
                break;
            MAL_VM_CASE(REQUIRE_COERCIBLE)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_require_coercible(frame, instruction));
                break;
            MAL_VM_CASE(BUILTIN_ERROR)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_builtin_error(frame, instruction));
                break;
            MAL_VM_CASE(PREPARED_STRING_COMPARE)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_prepared_string_compare(frame, instruction));
                break;
            MAL_VM_CASE(PRECISE_NUMBER_SUM)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_precise_number_sum(frame, instruction));
                break;
            MAL_VM_CASE(STRING_CONCAT_LENGTH)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_string_concat_length(frame, instruction));
                break;
            MAL_VM_CASE(CONCAT_STRINGS)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_concat_strings(frame, instruction));
                break;
            MAL_VM_CASE(CHECK_SUPER_CLASS)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_check_super_class(frame, instruction));
                break;
            MAL_VM_CASE(CREATE_REST_ARGUMENTS)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_create_rest_arguments(frame, instruction));
                break;
            MAL_VM_CASE(ARRAY_REST)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_array_rest(frame, instruction));
                break;
            MAL_VM_CASE(CREATE_ARRAY_FROM_ITERABLE)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_create_array_from_iterable(frame, instruction));
                break;
            MAL_VM_CASE(COPY_DATA_PROPERTIES)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_copy_data_properties(frame, instruction));
                break;

            MAL_VM_CASE(LOAD_CAPTURED)
                registers[instruction->as.load_captured.dst] = mal_vm_load_captured(
                    frame->env,
                    instruction->as.load_captured.owner_function_index,
                    instruction->as.load_captured.index);
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            MAL_VM_CASE(GUARD_FUNCTION_INDEX) {
                bool matches = mal_vm_callee_has_index(
                    vm,
                    registers[instruction->as.guard_function_index.callee],
                    instruction->as.guard_function_index.function_index);
                registers[instruction->as.guard_function_index.dst] =
                    mal_value_new_boolean(matches);
                if (next_instruction < instructions + frame->function->instruction_count) {
                    const MalInstruction *branch = next_instruction;
                    if (branch->opcode == MAL_OP_JUMP_IF &&
                        branch->as.jump_if.cond == instruction->as.guard_function_index.dst &&
                        instructions + branch->as.jump_if.target_ip > next_instruction) {
                        MAL_VM_INTERPRETER_ATTRIBUTE_FUSED_LEAF(next_instruction);
                        next_instruction++;
                        if (matches != (branch->as.jump_if.negate != 0)) {
                            next_instruction = instructions + branch->as.jump_if.target_ip;
                        }
                        MAL_PERF_COUNT(interpreter_guard_branch_fusions);
                    }
                }
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            }
            MAL_VM_CASE(GUARD_BASE_CONSTRUCTOR_LAYOUT) {
                const i32 *data = &frame->function->instruction_data[
                    instruction->as.guard_base_constructor_layout.data_offset];
                bool matches = mal_vm_guard_base_constructor_layout(
                    vm,
                    registers[instruction->as.guard_base_constructor_layout.callee],
                    instruction->as.guard_base_constructor_layout.function_index,
                    data[0], &data[4], data[2], data[3],
                    mal_vm_property_ic_at(frame, data[1]));
                registers[instruction->as.guard_base_constructor_layout.dst] =
                    mal_value_new_boolean(matches);
                if (next_instruction < instructions + frame->function->instruction_count) {
                    const MalInstruction *branch = next_instruction;
                    if (branch->opcode == MAL_OP_JUMP_IF &&
                        branch->as.jump_if.cond ==
                            instruction->as.guard_base_constructor_layout.dst &&
                        instructions + branch->as.jump_if.target_ip > next_instruction) {
                        MAL_VM_INTERPRETER_ATTRIBUTE_FUSED_LEAF(next_instruction);
                        next_instruction++;
                        if (matches != (branch->as.jump_if.negate != 0)) {
                            next_instruction = instructions + branch->as.jump_if.target_ip;
                        }
                        MAL_PERF_COUNT(interpreter_guard_branch_fusions);
                    }
                }
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            }
            MAL_VM_CASE(STORE_CAPTURED)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_store_captured(frame, instruction));
                break;
            MAL_VM_CASE(ENV_PUSH)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_env_push(frame, instruction));
                break;
            MAL_VM_CASE(ENV_COPY)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_env_copy(frame, instruction));
                break;
            MAL_VM_CASE(ENV_POP)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_env_pop(frame));
                break;
            MAL_VM_CASE(ENV_SAVE)
                registers[instruction->as.env_save.dst] = mal_vm_env_save(frame->env);
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;
            MAL_VM_CASE(ENV_RESTORE)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_env_restore(frame, instruction));
                break;

            MAL_VM_CASE(CALL) {
                const i32 *call_data = frame->function->instruction_data +
                    instruction->as.call.data_offset;
                i32 guarded_tag = call_data[3 + call_data[2] + call_data[0]];
                if ((guarded_tag < 0 ||
                     (guarded_tag > 0 && guarded_tag <= MAL_MATH_UNARY_ROUND)) &&
                    mal_op_call_guarded_math(frame, instruction)) {
                    MAL_VM_INTERPRETER_DIRECT_LEAF();
                    continue;
                }
                if (guarded_tag > MAL_MATH_UNARY_ROUND &&
                    mal_op_call_guarded_builtin(frame, instruction)) {
                    MAL_VM_INTERPRETER_DIRECT_LEAF();
                    if (!mal_vm_gc_poll_requested(vm)) continue;
                    MalVmInterpreterActivation activation =
                        mal_vm_interpreter_activation(vm, frame);
                    i32 resume_ip = next_instruction - instructions;
                    if (!mal_vm_prepare_interpreter_safepoint_except(
                        frame, resume_ip - 1, instruction->as.call.dst)) continue;
                    frame->instruction_pointer = resume_ip;
                    frame->gc_safepoint_ip = resume_ip - 1;
                    MAL_PERF_COUNT(interpreter_state_syncs);
                    MAL_PERF_COUNT(interpreter_boundary_dispatches);
                    mal_gc_safepoint(vm);
                    if (mal_vm_interpreter_activation_is_current(vm, activation)) {
                        MAL_VM_INTERPRETER_RELOAD_AND_CONTINUE(activation);
                    }
                    break;
                }
                // Only a DataView receiver pays for identifying the callee.
                i32 receiver = instruction->as.call.this_value;
                if (receiver >= 0 &&
                    mal_value_is_heap_type(registers[receiver], MAL_HEAP_DATA_VIEW_OBJECT) &&
                    mal_op_call_data_view(frame, instruction, call_data, registers[receiver])) {
                    MAL_VM_INTERPRETER_DIRECT_LEAF();
                    continue;
                }
                MalValue callee = mal_op_value_operand(frame, instruction->as.call.callee);
                MalHeapType callee_type = (callee & MAL_VALUE_CLASS_MASK) == MAL_VALUE_CALLABLE
                    ? mal_value_heap_type(callee) : MAL_HEAP_TYPE_COUNT;
#if !MAL_PROFILE
                if (callee_type != MAL_HEAP_FUNCTION_OBJECT) {
                    goto mal_vm_interpreter_call_slow;
                }

                MalFunctionObject *closure = mal_value_to_function_object(callee);
                i32 function_index = mal_function_object_function_index(closure);
                const MalFunction *function = mal_vm_function(vm, function_index);
                i32 base = vm->value_stack_size;
                i32 available = vm->value_stack_capacity - base;
                i32 arg_count = call_data[0];
                i32 frame_index = vm->frame_count;
                if (!function->inline_interp_call || function->compiled != nullptr ||
#if MAL_REALMS
                    (closure->realm != nullptr && closure->realm != vm->current_realm) ||
#endif
                    frame_index >= vm->frame_capacity || arg_count > available ||
                    function->register_count > available) {
                    goto mal_vm_interpreter_call_slow;
                }
                MalValue this_value = mal_op_value_operand(frame, receiver);
                if (!function->strict) {
                    if (mal_value_is_undefined(this_value) || mal_value_is_null(this_value)) {
                        this_value = vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS];
                    } else if (!mal_value_is_object(this_value)) {
                        goto mal_vm_interpreter_call_slow;
                    }
                }

                i32 resume_ip = next_instruction - instructions;
                if (frame->function->gc_safepoints_trusted) {
                    mal_vm_prepare_interpreter_safepoint(frame, resume_ip - 1);
                }
                frame->instruction_pointer = resume_ip;
                frame->gc_safepoint_ip = resume_ip - 1;
                MAL_PERF_COUNT(interpreter_state_syncs);
                MAL_PERF_COUNT(interpreter_boundary_dispatches);
                const i32 *operands = &call_data[3 + call_data[2]];
                MalValue *callee_registers = &vm->value_stack[base];
                i32 present = arg_count < function->parameter_count
                    ? arg_count : function->parameter_count;
                for (i32 arg = 0; arg < present; arg++) {
                    callee_registers[arg] = mal_op_value_operand(frame, operands[arg]);
                }
                for (i32 reg = present; reg < function->register_count; reg++) {
                    callee_registers[reg] = MAL_VALUE_UNDEFINED;
                }
                frame = &vm->frames[frame_index];
                mal_vm_init_function_frame(
                    frame, vm, function, function_index, closure->creation_env, this_value,
                    callee, callee_registers, nullptr, arg_count, base,
                    instruction->as.call.dst, MAL_INLINE_INTERPRETER_CALLER, true);
#if MAL_NATIVE_FRAME_WALK
                // Older compiled frames lie above this loop. Any compiled calls
                // made by the new interpreted frame will lie below it.
                mal_vm_frame_native_positions(vm)[frame_index] = (uptr) __builtin_frame_address(0);
#else
                mal_vm_frame_mark_native_position(vm, frame_index);
#endif
                vm->value_stack_size = base + function->register_count;
                vm->frame_count = frame_index + 1;
                instructions = function->instructions;
                registers = callee_registers;
                next_instruction = instructions;
                MAL_PERF_COUNT(interpreter_inline_call_entries);
                MAL_PERF_COUNT(interpreter_state_reloads);
                continue;

            mal_vm_interpreter_call_slow:
#endif
                MAL_VM_INTERPRETER_SYNCHRONIZED_CALL(
                    mal_op_call(frame, instruction, call_data, callee, callee_type));
                break;
            }
            MAL_VM_CASE(CALL_KNOWN)
#if !MAL_REALMS
                if (mal_op_call_known_math(frame, instruction)) {
                    MAL_PERF_COUNT(interpreter_known_math_hits);
                    MAL_VM_INTERPRETER_DIRECT_LEAF();
                    continue;
                }
#endif
                MAL_VM_INTERPRETER_SYNCHRONIZED_CALL(mal_op_call_known(frame, instruction));
                break;
            MAL_VM_CASE(CONSTRUCT) {
                MAL_VM_INTERPRETER_SYNCHRONIZED_CALL(mal_op_construct(frame, instruction));
                break;
            }

            MAL_VM_CASE(THROW)
                MAL_VM_INTERPRETER_ACTIVATION_BOUNDARY(mal_op_throw(frame, instruction));
                break;
            MAL_VM_CASE(CATCH)
                MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER(mal_op_catch(frame, instruction));
                break;
            MAL_VM_CASE(TRY_BEGIN)
            MAL_VM_CASE(TRY_END)
                // Markers only; protected ranges live in the handler table.
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                continue;

            MAL_VM_CASE(JUMP) {
                const MalInstruction *target = instructions + instruction->as.jump.target_ip;
                bool backedge = target < next_instruction;
                next_instruction = target;
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                if (backedge && mal_vm_gc_poll_requested(vm)) {
                    MAL_VM_INTERPRETER_SYNC_AT(instruction - instructions);
                    mal_gc_safepoint(vm);
                    frame = &vm->frames[vm->frame_count - 1];
                    instructions = frame->function->instructions;
                    registers = frame->registers;
                    next_instruction = instructions + frame->instruction_pointer;
                    MAL_PERF_COUNT(interpreter_state_reloads);
                    if (mal_gc_poll_termination(vm)) break;
                }
                continue;
            }
            MAL_VM_CASE(JUMP_IF) {
                MalValue condition = registers[instruction->as.jump_if.cond];
                bool truthy = mal_value_is_boolean(condition)
                    ? mal_value_to_boolean(condition)
                    : mal_value_is_truthy(condition);
                bool taken = truthy != (instruction->as.jump_if.negate != 0);
                bool backedge = taken &&
                    instructions + instruction->as.jump_if.target_ip < next_instruction;
                if (taken) {
                    next_instruction = instructions + instruction->as.jump_if.target_ip;
                }
                MAL_VM_INTERPRETER_DIRECT_LEAF();
                if (backedge && mal_vm_gc_poll_requested(vm)) {
                    MAL_VM_INTERPRETER_SYNC_AT(instruction - instructions);
                    mal_gc_safepoint(vm);
                    frame = &vm->frames[vm->frame_count - 1];
                    instructions = frame->function->instructions;
                    registers = frame->registers;
                    next_instruction = instructions + frame->instruction_pointer;
                    MAL_PERF_COUNT(interpreter_state_reloads);
                    if (mal_gc_poll_termination(vm)) break;
                }
                continue;
            }

            MAL_VM_CASE(RETURN) {
#if !MAL_PROFILE
                if (frame->caller_frame_index == MAL_INLINE_INTERPRETER_CALLER) {
                    MalValue return_value = registers[instruction->as.ret.value];
                    i32 return_register = frame->return_register;
                    vm->value_stack_size = frame->stack_base;
                    vm->frame_count--;
                    frame--;
                    frame->registers[return_register] = return_value;
                    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = return_value};
                    MAL_PERF_COUNT(interpreter_inline_call_returns);
                    MAL_PERF_COUNT(interpreter_boundary_dispatches);
                    if (mal_vm_gc_poll_requested(vm)) {
                        mal_gc_safepoint(vm);
                        break;
                    }
                    instructions = frame->function->instructions;
                    registers = frame->registers;
                    next_instruction = instructions + frame->instruction_pointer;
                    MAL_PERF_COUNT(interpreter_state_reloads);
                    continue;
                }
#endif
                MAL_VM_INTERPRETER_SYNC();
                MAL_PERF_COUNT(interpreter_boundary_dispatches);
                MalValue return_value = frame->registers[instruction->as.ret.value];
                if (frame->is_construct && !mal_value_is_object(return_value)) {
                    // ECMA-262 [[Construct]] step 13: a return statement whose value
                    // is not an Object is governed by the constructor kind.
                    if (frame->function->is_derived_constructor) {
                        // Derived: a non-undefined value is a TypeError (13.c); an
                        // undefined value falls through to GetThisBinding (15), which
                        // is a ReferenceError if super() has not bound `this`.
                        MalIntrinsic error_prototype = MAL_INTRINSIC_COUNT;
                        const byte *error_message = nullptr;
                        if (!mal_value_is_undefined(return_value)) {
                            error_prototype = MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE;
                            error_message = "Derived constructors may only return an object or undefined";
                        } else if (mal_value_is_empty(frame->this_value)) {
                            error_prototype = MAL_INTRINSIC_REFERENCE_ERROR_PROTOTYPE;
                            error_message = "Must call super constructor in derived class before returning from derived constructor";
                        }
                        if (error_message != nullptr) {
#if MAL_REALMS
                            // [[Construct]] performs these checks after removing the
                            // constructor execution context. Allocate the error from
                            // the surviving caller/C-seam realm, then restore the
                            // frame realm for the existing unwind path.
                            MalRealm *frame_realm = vm->current_realm;
                            MalRealm *error_realm = frame->caller_frame_index >= 0
                                ? vm->frames[frame->caller_frame_index].realm
                                : outer_realm;
                            mal_vm_realm_switch_to(vm, error_realm);
#endif
                            mal_vm_throw_error(vm, error_prototype, error_message);
#if MAL_REALMS
                            mal_vm_realm_switch_to(vm, frame_realm);
#endif
                            break;
                        }
                    }
                    // Base (13.b) or derived-returning-undefined: substitute `this`.
                    return_value = frame->this_value;
                }
                if (frame->is_construct) {
                    mal_vm_construct_learn_receiver(
                        mal_vm_construct_slack(frame->new_target),
                        frame->this_value, return_value);
                }

                // A generator/async body returning completes the activation. Its
                // storage is freed here; for a plain generator the value travels
                // to the resume caller via the NORMAL completion below (the frame
                // was reattached with no caller register).
                MalHeapHeader *coroutine = frame->coroutine;
                if (coroutine != nullptr) {
                    mal_coroutine_activation(coroutine)->state = MAL_GENERATOR_COMPLETED;
                }

                i32 return_register = frame->return_register;
                i32 caller_frame_index = frame->caller_frame_index;

                mal_vm_pop_frame_storage(vm, frame);
                vm->frame_count--;

                if (coroutine != nullptr && coroutine->type == MAL_HEAP_ASYNC_FUNCTION_STATE) {
                    mal_async_function_settle_return(
                        vm, (MalAsyncFunctionState *) coroutine, return_value);
#if MAL_REALMS
                    mal_vm_restore_surviving_realm(vm, outer_realm);
#endif
                } else if (coroutine != nullptr && ((MalGeneratorObject *) coroutine)->activation.is_async_generator) {
                    // An async generator's return completes it and settles the
                    // front request with { value, done: true }.
                    mal_async_generator_return(vm, (MalGeneratorObject *) coroutine, return_value);
#if MAL_REALMS
                    mal_vm_restore_surviving_realm(vm, outer_realm);
#endif
                } else {
#if MAL_REALMS
                    // Ordinary returns expose the caller before writing its register.
                    mal_vm_restore_surviving_realm(vm, outer_realm);
#endif
                    if (caller_frame_index >= 0) {
                        vm->frames[caller_frame_index].registers[return_register] = return_value;
                        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = return_value};
                    } else {
                        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = return_value};
                    }
                }
                if (vm->completion.kind == MAL_COMPLETION_NORMAL && mal_vm_gc_poll_requested(vm)) {
                    mal_gc_safepoint(vm);
                }
                break;
            }
        }

        if (vm->completion.kind == MAL_COMPLETION_THROW && !mal_vm_unwind_to_handler(vm, target_frame_count)) {
            // An async function frame catches an otherwise-uncaught throw as a
            // rejection of its result promise, stopping propagation there (its
            // synchronous callees above it are unwound first). This is the async
            // body's implicit try/catch.
            i32 async_index = -1;
            for (i32 i = vm->frame_count - 1; i >= target_frame_count; i--) {
                if (mal_coroutine_is_async(vm->frames[i].coroutine)) {
                    async_index = i;
                    break;
                }
            }

            if (async_index >= 0) {
                MalValue reason = vm->completion.value;
                MalHeapHeader *state = vm->frames[async_index].coroutine;
#if MAL_REALMS
                MalRealm *async_realm = vm->frames[async_index].realm;
#endif
                for (i32 i = vm->frame_count - 1; i >= async_index; i--) {
                    mal_vm_pop_frame_storage(vm, &vm->frames[i]);
                }
                vm->frame_count = async_index;
#if MAL_REALMS
                // A synchronous callee may have thrown from another realm. Reject in
                // the completing async execution's realm, matching compiled bodies.
                mal_vm_realm_switch_to(vm, async_realm);
#endif
                vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
                if (state->type == MAL_HEAP_GENERATOR_OBJECT) {
                    // An uncaught throw completes the async generator and rejects
                    // the front request.
                    mal_async_generator_throw_done(vm, (MalGeneratorObject *) state, reason);
                } else {
                    ((MalAsyncFunctionState *) state)->activation.state = MAL_GENERATOR_COMPLETED;
                    mal_async_function_settle_throw(vm, (MalAsyncFunctionState *) state, reason);
                }
#if MAL_REALMS
                mal_vm_restore_surviving_realm(vm, outer_realm);
#endif
                break;
            }

            // No handler within this run loop; eagerly pop the frames it owns
            // and let the throw completion propagate to the caller.
            for (i32 i = vm->frame_count - 1; i >= target_frame_count; i--) {
                mal_vm_pop_frame_storage(vm, &vm->frames[i]);
            }

            vm->frame_count = target_frame_count;
#if MAL_REALMS
            mal_vm_restore_surviving_realm(vm, outer_realm);
#endif
            return;
        }
        break;
        }
    }
#if MAL_REALMS
    // Also cover a normal loop exit at a C seam with no surviving interpreter frame.
    mal_vm_restore_surviving_realm(vm, outer_realm);
#endif
}

#undef MAL_VM_INTERPRETER_SYNC
#undef MAL_VM_INTERPRETER_SYNC_AT
#undef MAL_VM_INTERPRETER_SYNCHRONIZED_CALL
#undef MAL_VM_INTERPRETER_SYNCHRONIZED_HELPER
#undef MAL_VM_INTERPRETER_RELOAD_AND_CONTINUE
#undef MAL_VM_INTERPRETER_ACTIVATION_BOUNDARY
#undef MAL_VM_INTERPRETER_ATTRIBUTE_FUSED_LEAF
#undef MAL_VM_INTERPRETER_DIRECT_LEAF

static inline void mal_vm_dispatch_bytecode(
    MalVm *vm,
    i32 target_frame_count
#if MAL_REALMS
    , MalRealm *outer_realm
#endif
) {
    if (vm->runtime_image->interpret == nullptr) {
        fputs("Maligator internal error: bytecode entered without an interpreter\n", stderr);
        abort();
    }
    vm->runtime_image->interpret(
        vm,
        target_frame_count
#if MAL_REALMS
        , outer_realm
#endif
    );
}

MalValue mal_vm_unreachable_native_entry(
    MalVm *vm, MalValue this_value, const MalValue *args, i32 arg_count,
    MalValue new_target, MalEnv *env, MalValue callee, void *entry_state
) {
    (void) vm;
    (void) this_value;
    (void) args;
    (void) arg_count;
    (void) new_target;
    (void) env;
    (void) callee;
    (void) entry_state;
    fputs("Maligator internal error: entered an unreachable native function\n", stderr);
    abort();
}

/**
 * Print strings as display text instead of the quoted debug representation.
 */
static void mal_vm_print_display(FILE *stream, MalValue value) {
    if (!mal_value_is_string(value)) {
        // The debug printer writes to stdout; only strings need streams here.
        mal_value_debug(value);
        return;
    }

    MalString *string = mal_value_to_string(value);
    const c16 *code_units = mal_string_code_units(string);
    for (usize i = 0; i < mal_string_length(string); i++) {
        c16 code_unit = code_units[i];
        if (code_unit <= 0x7F) {
            fputc((char) code_unit, stream);
        } else {
            fprintf(stream, "\\u%04x", code_unit);
        }
    }
}

/**
 * Print a thrown/rejected value to stderr after `prefix`, preferring the
 * value's own toString (so Error objects render "Name: message").
 */
static void mal_vm_print_thrown(MalVm *vm, MalValue value, const byte *prefix) {
    fprintf(stderr, "%s", prefix);

    if (mal_value_is_object(value)) {
        // Invoke the thrown value's own toString (Error.prototype.toString
        // yields "Name: message"; the test262 harness's Test262Error has a
        // custom toString but no `name` property, so the previous name/message
        // path fell back to the useless "[object Object]"). The mal_ops string
        // coercion can't run a method, so call it directly. Clear the pending
        // throw first or the sticky-throw guard poisons the call; restore after.
        MalCompletion saved = vm->completion;
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};

        MalValue stack;
        if (mal_vm_get_property(vm, value,
                mal_intrinsic_string_key(vm, "stack"), &stack) &&
            mal_value_is_string(stack)) {
            vm->completion = saved;
            mal_vm_print_display(stderr, stack);
            fprintf(stderr, "\n");
            return;
        }

        MalValue to_string;
        if (mal_vm_get_property(vm, value, mal_intrinsic_string_key(vm, "toString"), &to_string) &&
            mal_value_is_callable(to_string)) {
            MalCompletion result = mal_vm_call_value(vm, to_string, value, nullptr, 0);
            if (result.kind == MAL_COMPLETION_NORMAL && mal_value_is_string(result.value)) {
                vm->completion = saved;
                mal_vm_print_display(stderr, result.value);
                fprintf(stderr, "\n");
                return;
            }
        }
        vm->completion = saved;
    }

    MalCompletion saved = vm->completion;
    MalValue roots[] = {value, saved.value};
    MalRootSpan span;
    mal_gc_root(&span, roots, countof(roots));
    MalString *string = mal_ops_to_string(&vm->heap, value);
    if (string != nullptr) {
        mal_vm_print_display(stderr, mal_value_from_string(string));
    } else {
        fprintf(stderr, "<value formatting failed>");
    }
    vm->completion = saved;
    mal_gc_unroot(&span);
    fprintf(stderr, "\n");
}

/* Hands `error` to the handler with no throw pending; false leaves `error` (or the
 * handler's own throw) pending. */
bool mal_vm_offer_uncaught(MalVm *vm, MalValue error, bool from_rejection) {
    // A terminating isolate's throw is uncatchable, so no listener sees it.
    if (vm->handle_uncaught == nullptr || mal_gc_terminating()) {
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = error};
        return false;
    }
    MalRootSpan root;
    mal_gc_root(&root, &error, 1);
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    bool handled = vm->handle_uncaught(vm, error, from_rejection);
    if (vm->completion.kind == MAL_COMPLETION_THROW) handled = false;
    else if (!handled) vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = error};
    mal_gc_unroot(&root);
    return handled;
}

bool mal_vm_report_uncaught(MalVm *vm, bool from_rejection) {
    if (mal_vm_offer_uncaught(vm, vm->completion.value, from_rejection)) {
        return true;
    }
    if (!vm->errors_forwarded) mal_vm_print_thrown(vm, vm->completion.value, "Uncaught ");
    vm->uncaught_reported = true;
    return false;
}

static void mal_rejection_enqueue(MalRejectionQueue *queue, MalValue promise) {
    if (queue->count == queue->capacity) {
        usize capacity;
        if (!mal_checked_size_growth((usize) queue->capacity, (usize) queue->count + 1,
                8, INT32_MAX, &capacity) || capacity > SIZE_MAX / sizeof(*queue->values)) abort();
        MalValue *values = realloc(queue->values, sizeof(MalValue) * capacity);
        if (!values) abort();
        queue->values = values;
        queue->capacity = (i32) capacity;
    }
    queue->values[queue->count++] = promise;
}

void mal_vm_note_unhandled_rejection(MalVm *vm, MalValue promise) {
    mal_value_to_promise_object(promise)->rejection_id = ++vm->next_rejection_id;
    mal_rejection_enqueue(&vm->unhandled_rejections, promise);
}

void mal_vm_queue_late_handled(MalVm *vm, MalPromiseObject *promise) {
    mal_rejection_enqueue(&vm->late_handled_rejections, mal_value_from_promise_object(promise));
}

void mal_vm_report_unhandled_rejections(MalVm *vm) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    // Node drains already-reported rejections that gained a handler before new rejections.
    for (i32 i = 0; i < vm->late_handled_rejections.count; i++) {
        vm->notify_rejection(vm, vm->late_handled_rejections.values[i], true);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            if (!mal_vm_report_uncaught(vm, false)) return;
        }
    }
    vm->late_handled_rejections.count = 0;
    // A listener can reject another promise and queue a handler for it in this turn.
    i32 batch_count = vm->unhandled_rejections.count;
    for (i32 i = 0; i < batch_count; i++) {
        MalValue promise_value = vm->unhandled_rejections.values[i];
        if (!mal_value_is_promise_object(promise_value)) {
            continue;
        }
        MalPromiseObject *promise = mal_value_to_promise_object(promise_value);
        // A handler attached between rejection and the checkpoint clears it.
        if (promise->state == MAL_PROMISE_REJECTED && !promise->is_handled) {
            bool forwarded = vm->errors_forwarded && (vm->host_node || vm->worker_rejections_fatal);
            if (!forwarded && !vm->host_node && (vm->errors_forwarded || vm->handle_uncaught == nullptr)) {
                mal_vm_print_thrown(vm, promise->result, "Uncaught (in promise) ");
                continue;
            }
            // Node's default --unhandled-rejections=throw: an unconsumed rejection is fatal.
            if (vm->notify_rejection != nullptr) {
                // A listener can attach the first handler during unhandledRejection itself.
                promise->rejection_reported = true;
                if (vm->notify_rejection(vm, promise_value, false)) continue;
                if (vm->completion.kind == MAL_COMPLETION_THROW) {
                    if (mal_vm_report_uncaught(vm, false)) continue;
                    break;
                }
            }
            MalValue error = vm->rejection_error == nullptr ? promise->result :
                vm->rejection_error(vm, promise->result);
            if (vm->completion.kind != MAL_COMPLETION_THROW && mal_vm_offer_uncaught(vm, error, true)) continue;
            // A listener's own throw replaces the rejection; anything else is still `error`.
            if (forwarded && vm->rejection_reasons_forwarded && vm->completion.value == error)
                vm->completion.value = promise->result;
            if (!forwarded) mal_vm_print_thrown(vm, vm->completion.value, "Uncaught (in promise) ");
            vm->uncaught_reported = true;
            break;
        }
    }
    vm->unhandled_rejections.count -= batch_count;
    if (vm->unhandled_rejections.count > 0) {
        memmove(vm->unhandled_rejections.values, vm->unhandled_rejections.values + batch_count,
            sizeof(MalValue) * (usize) vm->unhandled_rejections.count);
    }
}

void mal_vm_run(MalVm *vm, MalCallable *callable) {
    mal_vm_run_image_entry(vm, callable, vm->runtime_image->module_entry);
}

static void mal_vm_throw_entry_reason(MalVm *vm, void *data, MalValue reason, bool rejected) {
    (void) data;
    (void) rejected;
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = reason};
}

static void mal_vm_call_image_entry(MalVm *vm, MalCallable *callable);

void mal_vm_run_image_entry(MalVm *vm, MalCallable *callable, bool module_entry) {
    if (module_entry) {
        mal_vm_call_image_entry(vm, callable);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            // A module's evaluation is a promise, so its throw is a rejection: the host
            // learns of it after the jobs the module queued.
            MalValue reason = vm->completion.value;
            vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
            mal_vm_enqueue_host_job(vm, mal_vm_throw_entry_reason, nullptr, true, reason);
        }
    } else {
        mal_vm_evaluate_image_entry(vm, callable);
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    if (module_entry) mal_vm_finish_module_microtasks(vm);
    mal_vm_drain_microtasks(vm);
    if (vm->completion.kind != MAL_COMPLETION_THROW) mal_vm_check_entry_evaluation(vm);
}

static void mal_vm_call_image_entry(MalVm *vm, MalCallable *callable) {
    i32 entry_index = callable->function_index;
    const MalFunction *entry = mal_vm_function(vm, entry_index);
    if (entry->compiled != nullptr) {
        mal_vm_ensure_function_caches(vm, entry_index);
        // Native-backend entry: invoke directly (no interpreter frame). It returns
        // the module completion value; a throw surfaces via vm->completion. Calls
        // it makes to interpreted functions push their own frames, so the value
        // stack needs no entry activation. The entry takes no args and no creation
        // environment; `this` is OrdinaryCallBindThis'd like the interpreter frame
        // (mal_vm_callee_this in push_function_frame) — globalThis for a sloppy
        // script, undefined for a strict script / module — so LOAD_THIS in the entry
        // (e.g. a `this` inside a `with`, which lowers to LOAD_THIS not GLOBAL_THIS)
        // sees the same value as the interpreter.
        MalValue entry_this = mal_vm_callee_this(vm, entry, mal_value_new_undefined());
        vm->completion =
            (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        {
            MalValue value = entry->compiled(
                vm, entry_this, nullptr, 0, mal_value_new_undefined(), nullptr,
                mal_value_new_undefined(), nullptr
            );
            // Runtime eval can splice functions into the live program and move
            // its function table. The index is stable; a pointer cached across the
            // compiled call is not.
            entry = mal_vm_function(vm, entry_index);
            // A compiled async entry (a top-level-await module) returns its result
            // promise; record it so a rejected module evaluation fails the run,
            // mirroring mal_async_function_start's caller-less branch.
            if (entry->kind == MAL_FUNCTION_KIND_ASYNC) {
                vm->entry_async_promise = value;
            }
        }
    } else {
        // The entry function takes no arguments, so the marshaling region is empty.
        mal_vm_push_function_frame(vm, entry_index, nullptr, mal_value_new_undefined(), 0, -1, -1);
        mal_vm_dispatch_bytecode(
            vm,
            0
#if MAL_REALMS
            , vm->current_realm
#endif
        );
    }

    if (vm->completion.kind == MAL_COMPLETION_THROW) return;
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    if (vm->errors_forwarded && mal_value_is_promise_object(vm->entry_async_promise)) {
        mal_promise_mark_handled(vm, mal_value_to_promise_object(vm->entry_async_promise));
    }
}

void mal_vm_evaluate_image_entry(MalVm *vm, MalCallable *callable) {
    mal_vm_call_image_entry(vm, callable);
    // A synchronous throw reaches the host before any callbacks queued by the script.
    if (vm->completion.kind == MAL_COMPLETION_THROW) mal_vm_report_uncaught(vm, false);
}

bool mal_vm_check_entry_evaluation(MalVm *vm) {
    if (mal_value_is_promise_object(vm->entry_async_promise)) {
        MalPromiseObject *result = mal_value_to_promise_object(vm->entry_async_promise);
        if (result->state == MAL_PROMISE_REJECTED) {
            vm->completion =
                (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = result->result};
            return false;
        }
    }
    return true;
}

static void mal_vm_run_coroutine(MalVm *vm, MalHeapHeader *owner, MalValue sent_value, i32 resume_mode) {
    MalCoroutineActivation *activation = mal_coroutine_activation(owner);
    MalVmFrame *suspended = &activation->frame;
    // Re-resolve in case a runtime-eval splice moved the function table while
    // this coroutine was suspended (function_index is the source of truth).
    const MalFunction *function = mal_vm_function(vm, suspended->function_index);

    // SATB resume seam (concurrent cycle): a suspended coroutine's frame is heap
    // state; resuming migrates it to root state.
    // Shade its current register/arg values into the snapshot BEFORE the resume
    // delivers the sent value / runs the body, or a value published from a
    // coroutine register into an already-black object would be lost (the
    // root-migration window). Mirrors the tracer: null-check the frame
    // function before re-resolving (splice-safe) so register_count is read fresh.
    if (vm->isolate->gc_marking_active && suspended->function != nullptr) {
        suspended->function = function;
        mal_gc_satb_shade_frame(suspended);
    }

#if MAL_REALMS
    // A resume has no caller seam to cross into the coroutine's realm, so enter it
    // here from the frame's stamped realm. The compiled body never passes through the
    // interpreter's per-dispatch realm re-entry, and the interpreted path must still
    // restore the resumer's realm once the body suspends or completes. Every early
    // return/throw below restores `saved_realm`, so control returns to the driver
    // (a .next() caller, an awaiting microtask) in the realm it drove from.
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, suspended->realm);
#endif

    if (function->compiled != nullptr) {
        suspended->function = function;
        activation->state = MAL_GENERATOR_EXECUTING;
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        function->compiled(vm, suspended->this_value, nullptr, resume_mode,
            sent_value, suspended->env, suspended->callee, owner);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            // Termination can bypass async settlement. Release the compiled snapshot
            // before marking the activation completed, which ends its finalizer ownership.
            if (owner->type == MAL_HEAP_ASYNC_FUNCTION_STATE) {
                mal_async_function_release_frame(vm, (MalAsyncFunctionState *) owner);
                mal_heap_cell_owns_nothing(owner);
            }
            activation->state = MAL_GENERATOR_COMPLETED;
        }
#if MAL_REALMS
        mal_vm_realm_switch_to(vm, saved_realm);
#endif
        return;
    }

    if (vm->frame_count >= vm->frame_capacity) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Maximum call stack size exceeded");
#if MAL_REALMS
        mal_vm_realm_switch_to(vm, saved_realm);
#endif
        return;
    }

    i32 target_frame_count = vm->frame_count;
    MalVmFrame *frame = &vm->frames[vm->frame_count++];
    *frame = *suspended;
    frame->vm = vm;
    frame->function = function;
    frame->coroutine = owner;
    frame->return_register = -1;
    frame->caller_frame_index = -1;
    // A resumption is a fresh entry on the logical call stack, so it sorts above
    // whatever drove the resume (a microtask, .next() caller) in a capture.
    frame->enter_seq = vm->frame_seq++;
    mal_vm_frame_mark_native_position(vm, target_frame_count);

    // Deliver the sent value and resume mode to the suspended yield expression,
    // which the compiler-emitted dispatch following the yield consults. (A
    // suspended-start resume has no recorded registers and ignores both.)
    if (activation->resume_value_register >= 0) {
        frame->registers[activation->resume_value_register] = sent_value;
    }
    if (activation->resume_mode_register >= 0) {
        frame->registers[activation->resume_mode_register] = mal_value_from_i32(resume_mode);
    }

    activation->state = MAL_GENERATOR_EXECUTING;
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};

    mal_vm_dispatch_bytecode(
        vm,
        target_frame_count
#if MAL_REALMS
        , saved_realm
#endif
    );

    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        // The body threw past its own handlers; the run loop already popped and
        // freed the frame, so the generator is finished.
        activation->state = MAL_GENERATOR_COMPLETED;
    }
#if MAL_REALMS
    mal_vm_realm_switch_to(vm, saved_realm);
#endif
}

void mal_vm_resume_coroutine(MalVm *vm, MalHeapHeader *owner, MalValue sent_value, i32 resume_mode) {
    // A body resumed inside another one still has that one's frames below it, so the
    // outermost is the one whose awaiters are missing from the stack.
    MalHeapHeader *outer = vm->resumed_async;
    if (outer == nullptr && mal_coroutine_is_async(owner)) vm->resumed_async = owner;
    mal_vm_run_coroutine(vm, owner, sent_value, resume_mode);
    vm->resumed_async = outer;
}

#if UINTPTR_MAX != UINT64_MAX || (!defined(__aarch64__) && !defined(__x86_64__))
__attribute__((noinline)) uptr mal_vm_native_stack_address(void) {
    // The fallback frame is below the caller even when its frame pointer is not.
    return (uptr) __builtin_frame_address(0);
}
#endif

__attribute__((cold, noinline)) void mal_vm_throw_stack_overflow(MalVm *vm) {
    mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Maximum call stack size exceeded");
}

void mal_vm_sync_entry_stack_limit(MalVm *vm) {
#if !defined(__wasi__)
    bool poll_entries = vm->runtime_image != nullptr &&
        (vm->runtime_image->compiled_entry_polls || vm->runtime_image->conservative_stack_roots);
    atomic_store_explicit(
        &vm->isolate->entry_stack_limit, poll_entries ? &vm->entry_stack_limit : nullptr,
        memory_order_release);
    atomic_store_explicit(&vm->entry_stack_limit, vm->stack_limit, memory_order_relaxed);
    // Stored after the real limit, so a request between the two is not lost.
    if (poll_entries && mal_vm_gc_poll_requested(vm)) {
        atomic_store_explicit(&vm->entry_stack_limit, UINTPTR_MAX, memory_order_relaxed);
    }
#else
    vm->entry_stack_limit = vm->stack_limit;
#endif
}

void mal_vm_detach_entry_stack_limit(MalVm *vm) {
#if !defined(__wasi__)
    MalIsolateLocals *isolate = vm->isolate;
    _Atomic(uptr) *expected = &vm->entry_stack_limit;
    if (!atomic_compare_exchange_strong(&isolate->entry_stack_limit, &expected, nullptr)) return;
    // A request from another thread may still hold the word; it is a few instructions long.
    while (atomic_load(&isolate->entry_stack_limit_requests) != 0) {
    }
#else
    (void) vm;
#endif
}

__attribute__((cold, noinline)) bool mal_vm_leave_compiled_limit(MalVm *vm) {
    mal_vm_sync_entry_stack_limit(vm);
    if (!mal_vm_gc_poll_requested(vm) || !mal_gc_entry_poll_due()) return true;
    mal_gc_safepoint(vm);
    if (mal_gc_poll_termination(vm)) return false;
    // A gated or stressed collection leaves the request pending for the next poll.
    if (mal_vm_gc_poll_requested(vm)) mal_vm_sync_entry_stack_limit(vm);
    return true;
}

__attribute__((cold, noinline)) bool mal_vm_enter_compiled_limit(MalVm *vm) {
    if (mal_vm_native_stack_address() < vm->stack_limit) {
        mal_vm_throw_stack_overflow(vm);
        return false;
    }
    return mal_vm_leave_compiled_limit(vm);
}

#if MAL_NATIVE_FRAME_WALK
__attribute__((cold, noinline)) bool mal_vm_enter_compiled_frame_limit(
    MalVm *vm, const MalNativeFrame *record
) {
    // An opaque use, so interprocedural optimization cannot mark the record unescaped.
    __asm__ volatile("" : : "r"(record) : "memory");
    return mal_vm_enter_compiled_limit(vm);
}
#endif

__attribute__((cold, noinline)) MalNativeFrame *mal_vm_enter_compiled_slow(
    MalVm *vm, i32 function_index
) {
    i32 count = vm->native_frame_count;
    if (count >= MAL_NATIVE_CALL_DEPTH_LIMIT) {
        mal_vm_throw_stack_overflow(vm);
        return nullptr;
    }
    if (mal_vm_native_stack_address() < mal_vm_entry_stack_limit(vm) &&
            !mal_vm_enter_compiled_limit(vm)) {
        return nullptr;
    }
    if (vm->native_frames == nullptr) {
        // Untouched rows stay uncommitted; full capacity keeps every live row in place.
        vm->native_frames = calloc(MAL_NATIVE_CALL_DEPTH_LIMIT, sizeof(MalNativeFrame));
        if (vm->native_frames == nullptr) {
            mal_vm_throw_stack_overflow(vm);
            return nullptr;
        }
        vm->native_frame_capacity = MAL_NATIVE_CALL_DEPTH_LIMIT;
    }
    return mal_vm_push_native_frame(vm, count, function_index);
}

/** Source position id for an instruction pointer in a function, or -1. */
static i32 mal_vm_position_for(const MalFunction *function, i32 instruction_pointer) {
    i32 found = -1;
    for (i32 i = 0; i < function->position_count; i++) {
        if (function->positions[i].start_ip <= instruction_pointer) {
            found = function->positions[i].pos_id;
        } else {
            break;
        }
    }
    return found;
}

static MalStackTrace *mal_vm_stack_trace_new(MalVm *vm, usize frame_capacity) {
    usize frame_bytes;
    usize bytes;
    if (!mal_checked_size_multiply(
            sizeof(MalStackFrameRecord), frame_capacity, SIZE_MAX, &frame_bytes) ||
        !mal_checked_size_add(sizeof(MalStackTrace), frame_bytes, SIZE_MAX, &bytes)) {
        mal_vm_throw_allocation_error(vm);
        return nullptr;
    }
    MalStackTrace *trace = malloc(bytes);
    if (trace == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return nullptr;
    }
    trace->frame_count = 0;
    trace->async_parent = nullptr;
    trace->frame_skip = 0;
    trace->frame_limit = 0;
    return trace;
}

#if MAL_NATIVE_FRAME_WALK
/* Every frame descriptor in the executable, sorted by code address on the first walk.
 * Walks learn record offsets as they go, so one lock serves both. */
static pthread_mutex_t g_compiled_frames_lock = PTHREAD_MUTEX_INITIALIZER;
static MalCompiledFrameDesc **g_compiled_frames;
static usize g_compiled_frame_count;
static bool g_compiled_frames_loaded;
static uptr g_compiled_text_start;
static uptr g_compiled_text_end;

#if !defined(__APPLE__)
extern const char __start_mal_js_text[] __attribute__((weak));
extern const char __stop_mal_js_text[] __attribute__((weak));
extern MalCompiledFrameDesc __start_mal_js_frames[] __attribute__((weak));
extern MalCompiledFrameDesc __stop_mal_js_frames[] __attribute__((weak));
#endif

static int mal_compiled_frame_compare(const void *left, const void *right) {
    uptr a = (uptr) (*(MalCompiledFrameDesc *const *) left)->code;
    uptr b = (uptr) (*(MalCompiledFrameDesc *const *) right)->code;
    return a < b ? -1 : a > b;
}

/* Generated code links into the runtime's executable, so its sections bound every
 * frame-owning function. Without them a walk finds no compiled frames. */
static void mal_compiled_frames_load(void) {
    g_compiled_frames_loaded = true;
    MalCompiledFrameDesc *descs = nullptr;
    usize count = 0;
#if defined(__APPLE__)
    Dl_info info;
    if (dladdr((const void *) mal_compiled_frames_load, &info) == 0 || info.dli_fbase == nullptr) return;
    const struct mach_header_64 *header = (const struct mach_header_64 *) info.dli_fbase;
    unsigned long size = 0;
    const u8 *text = getsectiondata(header, "__TEXT", "__mal_js", &size);
    if (text != nullptr) {
        g_compiled_text_start = (uptr) text;
        g_compiled_text_end = (uptr) text + size;
    }
    descs = (MalCompiledFrameDesc *) getsectiondata(header, "__DATA", "__mal_frames", &size);
    count = descs == nullptr ? 0 : size / sizeof *descs;
#else
    // A linker may merge the compiled section into standard text, so missing bounds
    // stay unknown and leave the descriptor lookup as the only filter.
    g_compiled_text_start = (uptr) __start_mal_js_text;
    g_compiled_text_end = (uptr) __stop_mal_js_text;
    descs = __start_mal_js_frames;
    count = descs == nullptr ? 0 : (usize) (__stop_mal_js_frames - __start_mal_js_frames);
#endif
    if (count == 0) return;
    MalCompiledFrameDesc **frames = malloc(count * sizeof *frames);
    if (frames == nullptr) return;
    for (usize index = 0; index < count; index++) frames[index] = &descs[index];
    qsort(frames, count, sizeof *frames, mal_compiled_frame_compare);
    g_compiled_frames = frames;
    g_compiled_frame_count = count;
}

static MalCompiledFrameDesc *mal_compiled_frame_containing(uptr address) {
    // Unknown bounds leave the record's descriptor check as the only filter.
    if (g_compiled_text_end != 0 &&
            (address < g_compiled_text_start || address >= g_compiled_text_end)) {
        return nullptr;
    }
    usize low = 0;
    usize high = g_compiled_frame_count;
    while (low < high) {
        usize middle = low + (high - low) / 2;
        if ((uptr) g_compiled_frames[middle]->code <= address) low = middle + 1;
        else high = middle;
    }
    return low == 0 ? nullptr : g_compiled_frames[low - 1];
}

static uptr mal_vm_running_stack_top(const MalVm *vm) {
    const MalFiber *fiber = vm->current_fiber;
    if (fiber != nullptr && fiber->stack_base != nullptr) {
        return (uptr) fiber->stack_base + fiber->stack_size;
    }
    return vm->native_stack_top != 0 ? vm->native_stack_top : UINTPTR_MAX;
}

typedef struct MalWalkedFrame {
    /** The compiled function's frame pointer, which orders it against interpreted frames. */
    uptr frame;
    /** The record as of the walk, with the function index its descriptor may hold. */
    MalNativeFrame row;
} MalWalkedFrame;

/*
 * The live record of `desc`'s function in the frame at `caller`, whose callee's frame
 * is at `frame`, or nullptr while the function has none. The record lies between the
 * callee's frame record and the function's own; the first walk to find it there
 * learns its offset, which is fixed for the function's code. Only a record naming
 * this frame counts, so stale records of earlier activations and spilled copies of
 * the descriptor never match.
 */
static __attribute__((no_sanitize("address", "thread"))) const MalNativeFrame *mal_compiled_frame_record(
    MalCompiledFrameDesc *desc, uptr frame, uptr caller
) {
    if (desc->frame_offset != 0) {
        const MalNativeFrame *record = (const MalNativeFrame *) (caller + (uptr) (intptr_t) desc->frame_offset);
        if ((uptr) record <= frame) return nullptr;
        return record->desc == desc && record->frame == caller ? record : nullptr;
    }
    for (uptr slot = frame + 2 * sizeof(uptr); slot + sizeof(MalNativeFrame) <= caller;
         slot += sizeof(uptr)) {
        const MalNativeFrame *record = (const MalNativeFrame *) slot;
        if (record->desc == desc && record->frame == caller) {
            desc->frame_offset = (i32) ((intptr_t) slot - (intptr_t) caller);
            return record;
        }
    }
    return nullptr;
}

/* A walk over the running stack's compiled frames that its reader resumes chunk by
 * chunk, so a reader that needs the innermost few never visits the rest. */
typedef struct MalCompiledFrameWalk {
    /** The frame whose caller the walk examines next; zero before the first chunk. */
    uptr frame;
    uptr top;
    bool ended;
} MalCompiledFrameWalk;

static MalCompiledFrameWalk mal_compiled_frame_walk_start(const MalVm *vm) {
    return (MalCompiledFrameWalk) {.top = mal_vm_running_stack_top(vm)};
}

/* The next compiled frames outwards, at most `capacity`. The walk ends at the first
 * frame record that does not lie above the previous one. A resumed walk starts from a
 * frame of the reader's callers, which stay live while the reader runs. Like the
 * conservative root scan, it reads other functions' frames, which sanitizers poison. */
static __attribute__((noinline, no_sanitize("address", "thread"))) usize mal_vm_walk_compiled_frames(
    MalCompiledFrameWalk *walk, MalWalkedFrame *out, usize capacity
) {
    if (walk->ended) return 0;
    uptr frame = walk->frame != 0 ? walk->frame : (uptr) __builtin_frame_address(0);
    usize count = 0;
    pthread_mutex_lock(&g_compiled_frames_lock);
    if (!g_compiled_frames_loaded) mal_compiled_frames_load();
    while (count < capacity) {
        const uptr *link = (const uptr *) frame;
        uptr caller = link[0];
        uptr return_address = link[1];
        if (caller <= frame || caller >= walk->top || (caller & (sizeof(uptr) - 1)) != 0) {
            walk->ended = true;
            break;
        }
        // A call that ends its function returns to the first byte of the next one.
        MalCompiledFrameDesc *desc = mal_compiled_frame_containing(return_address - 1);
        const MalNativeFrame *record = desc == nullptr ? nullptr : mal_compiled_frame_record(desc, frame, caller);
#if MAL_REALMS
        // Code compiled at run time is interpreted by a function with a descriptor of
        // its own, whose code no more has a known start than the program's.
        for (usize index = 0; record == nullptr && index < g_compiled_frame_count; index++) {
            desc = g_compiled_frames[index];
            record = mal_compiled_frame_record(desc, frame, caller);
        }
#endif
        if (record != nullptr) {
            i32 function_index = desc->record_index ? record->function_index
                : desc->function_index_slot != nullptr ? *desc->function_index_slot
                : desc->function_index;
            out[count++] = (MalWalkedFrame) {
                .frame = caller,
                .row = {.function_index = function_index, .position_entry = record->position_entry},
            };
        }
        frame = caller;
    }
    pthread_mutex_unlock(&g_compiled_frames_lock);
    walk->frame = frame;
    return count;
}

#if MAL_PROFILE
usize mal_vm_profile_frames(MalVm *vm, MalProfileFrame *frames, usize capacity, u32 *total) {
    i32 interpreted = vm->frame_count - 1;
    MalCompiledFrameWalk walk = mal_compiled_frame_walk_start(vm);
    MalWalkedFrame native[32];
    usize count = 0;
    usize next_native = 0;
    usize native_count = 0;
    u32 visible = 0;
    while (total != nullptr || count < capacity) {
        if (next_native == native_count && !walk.ended) {
            usize wanted = total != nullptr ? countof(native) : capacity - count;
            if (wanted > countof(native)) wanted = countof(native);
            native_count = mal_vm_walk_compiled_frames(&walk, native, wanted);
            next_native = 0;
        }
        bool have_native = next_native < native_count;
        MalProfileFrame row;
        if (interpreted >= 0 && (!have_native ||
                mal_vm_frame_native_positions(vm)[interpreted] <= native[next_native].frame)) {
            const MalVmFrame *frame = &vm->frames[interpreted--];
            i32 ip = frame->instruction_pointer - 1;
            i32 site = frame->function->profile_site_ids != nullptr && ip >= 0 &&
                ip < frame->function->instruction_count ? frame->function->profile_site_ids[ip] : -1;
            row = (MalProfileFrame) {
                .function_index = frame->function_index,
                .position_id = mal_vm_position_for(frame->function, ip),
                .site_id = site,
            };
        } else if (have_native) {
            const MalNativeFrame *frame = &native[next_native++].row;
            if (mal_native_frame_hidden(frame)) continue;
            i32 position = mal_vm_native_frame_pos_id(vm, frame);
            row = (MalProfileFrame) {
                .function_index = frame->function_index,
                .position_id = position,
                .site_id = position,
            };
        } else {
            break;
        }
        if (count < capacity) frames[count++] = row;
        visible++;
    }
    if (total != nullptr) *total = visible;
    return count;
}
#endif
#endif

i32 mal_vm_innermost_compiled_function(MalVm *vm) {
#if MAL_NATIVE_FRAME_WALK
    MalWalkedFrame frames[16];
    MalCompiledFrameWalk walk = mal_compiled_frame_walk_start(vm);
    usize count = mal_vm_walk_compiled_frames(&walk, frames, sizeof frames / sizeof frames[0]);
    for (usize index = 0; index < count; index++) {
        if (!mal_native_frame_hidden(&frames[index].row)) return frames[index].row.function_index;
    }
#else
    for (i32 index = vm->native_frame_count - 1; index >= 0; index--) {
        if (!mal_native_frame_hidden(&vm->native_frames[index])) return vm->native_frames[index].function_index;
    }
#endif
    return -1;
}

i32 mal_vm_innermost_function(MalVm *vm) {
    // Orders the two frame stacks the way mal_vm_capture_stack merges them. A hidden
    // compiled record stands for an interpreted frame, which the fallback returns.
    i32 interpreted = vm->frame_count - 1;
#if MAL_NATIVE_FRAME_WALK
    MalWalkedFrame frames[16];
    MalCompiledFrameWalk walk = mal_compiled_frame_walk_start(vm);
    usize count = mal_vm_walk_compiled_frames(&walk, frames, sizeof frames / sizeof frames[0]);
    for (usize index = 0; index < count; index++) {
        if (interpreted >= 0 && mal_vm_frame_native_positions(vm)[interpreted] <= frames[index].frame) break;
        if (!mal_native_frame_hidden(&frames[index].row)) return frames[index].row.function_index;
    }
#else
    for (i32 native = vm->native_frame_count - 1; native >= 0; native--) {
        if (interpreted >= 0 && native < vm->frames[interpreted].native_depth) break;
        if (!mal_native_frame_hidden(&vm->native_frames[native])) return vm->native_frames[native].function_index;
    }
#endif
    return interpreted >= 0 ? vm->frames[interpreted].function_index : -1;
}

/* A capture in progress: the synchronous records it keeps and the logical frames they show. */
typedef struct MalStackCapture {
    MalVm *vm;
    MalStackTrace *trace;
    i32 capacity;
    i32 limit;
    /** The function whose innermost logical frame ends the skip, or -1 once none is pending. */
    i32 skip_until;
    i32 shown;
} MalStackCapture;

/* Frames before the skip ends show nothing, so a capture is full only once it shows the limit. */
static bool mal_stack_capture_full(const MalStackCapture *capture) {
    return capture->shown >= capture->limit;
}

/*
 * The logical frames a record shows once the capture's skip is applied: its inline
 * chain, innermost inlined function first, as mal_vm_format_stack_frames expands it.
 * The record that ends the skip shows only the frames after the skip target's, and
 * `skipped` receives how many precede them.
 */
static i32 mal_stack_capture_shown(MalStackCapture *capture, i32 function_index, i32 pos_id, i32 *skipped) {
    const MalRuntimeImage *image = mal_vm_function_image(capture->vm, function_index);
    i32 logical = 0;
    i32 through_skip = 0;
    for (i32 guard = 0; guard < 100000; guard++) {
        MalSourcePos position;
        bool inlined = mal_image_source_position(image, pos_id, &position) &&
            position.inlined_function_index >= 0 &&
            position.inlined_function_index < image->function_count;
        logical++;
        if (capture->skip_until >= 0 && through_skip == 0 &&
                (inlined ? position.inlined_function_index : function_index) == capture->skip_until) {
            through_skip = logical;
        }
        if (!inlined) break;
        pos_id = position.caller_pos_id;
    }
    *skipped = 0;
    if (capture->skip_until < 0) return logical;
    if (through_skip == 0) return 0;
    capture->skip_until = -1;
    *skipped = through_skip;
    return logical - through_skip;
}

/* The trace's head carries the skip, which only the first record that shows frames can end. */
static void mal_stack_capture_count(MalStackCapture *capture, i32 shown, i32 skipped) {
    if (skipped > 0) capture->trace->frame_skip = skipped;
    capture->shown += shown;
}

static bool mal_stack_capture_record(MalStackCapture *capture, i32 function_index, i32 pos_id) {
    i32 skipped;
    i32 shown = mal_stack_capture_shown(capture, function_index, pos_id, &skipped);
    if (shown == 0) return true;
    MalStackTrace *trace = capture->trace;
    if (trace->frame_count == capture->capacity) {
        // Every kept record shows a frame, so the limit bounds the records too.
        usize capacity;
        usize frame_bytes;
        usize bytes;
        if (!mal_checked_size_growth(
                (usize) capture->capacity, (usize) capture->capacity + 1, 1, (usize) capture->limit, &capacity) ||
            !mal_checked_size_multiply(sizeof(MalStackFrameRecord), capacity, SIZE_MAX, &frame_bytes) ||
            !mal_checked_size_add(sizeof(MalStackTrace), frame_bytes, SIZE_MAX, &bytes) ||
            (trace = realloc(trace, bytes)) == nullptr) {
            mal_vm_throw_allocation_error(capture->vm);
            return false;
        }
        capture->trace = trace;
        capture->capacity = (i32) capacity;
    }
    trace->frames[trace->frame_count++] = (MalStackFrameRecord) {
        .function_index = function_index,
        .pos_id = pos_id,
    };
    mal_stack_capture_count(capture, shown, skipped);
    return true;
}

static bool mal_stack_capture_interpreted(MalStackCapture *capture, const MalVmFrame *frame) {
    // The instruction pointer was advanced past the executing/call
    // instruction, so ip - 1 is the responsible site (as in unwinding).
    return mal_stack_capture_record(
        capture, frame->function_index, mal_vm_position_for(frame->function, frame->instruction_pointer - 1));
}

static bool mal_stack_capture_native(MalStackCapture *capture, const MalNativeFrame *frame) {
    if (mal_native_frame_hidden(frame)) return true;
    return mal_stack_capture_record(capture, frame->function_index, mal_vm_native_frame_pos_id(capture->vm, frame));
}

/* Both live-frame stacks are ordered newest first, so the capture merges them from
 * their newest ends, walking compiled frames only as far as it keeps frames. */
static bool mal_stack_capture_synchronous(MalStackCapture *capture) {
    MalVm *vm = capture->vm;
    i32 interpreted = vm->frame_count - 1;
#if MAL_NATIVE_FRAME_WALK
    MalWalkedFrame native[32];
    MalCompiledFrameWalk walk = mal_compiled_frame_walk_start(vm);
    usize native_count = 0;
    usize next_native = 0;
    while (!mal_stack_capture_full(capture)) {
        if (next_native == native_count && !walk.ended) {
            // A pending skip may pass any number of frames; otherwise every shown
            // record is at least one frame, so a chunk never needs more than remain.
            usize wanted = countof(native);
            usize remaining = (usize) (capture->limit - capture->shown);
            if (capture->skip_until < 0 && remaining < wanted) wanted = remaining;
            native_count = mal_vm_walk_compiled_frames(&walk, native, wanted);
            next_native = 0;
        }
        bool have_native = next_native < native_count;
        // A compiled frame is newer than an interpreted one exactly when it lies below it.
        if (interpreted >= 0 && (!have_native ||
                mal_vm_frame_native_positions(vm)[interpreted] <= native[next_native].frame)) {
            if (!mal_stack_capture_interpreted(capture, &vm->frames[interpreted--])) return false;
        } else if (have_native) {
            if (!mal_stack_capture_native(capture, &native[next_native++].row)) return false;
        } else {
            break;
        }
    }
#else
    i32 native = vm->native_frame_count - 1;
    while (!mal_stack_capture_full(capture) && (interpreted >= 0 || native >= 0)) {
        if (interpreted >= 0 && (native < 0 || native < vm->frames[interpreted].native_depth)) {
            if (!mal_stack_capture_interpreted(capture, &vm->frames[interpreted--])) return false;
        } else if (!mal_stack_capture_native(capture, &vm->native_frames[native--])) {
            return false;
        }
    }
#endif
    return true;
}

/*
 * Async stack stitching: if execution is inside a resumed async function, follow
 * the awaited_by chain to splice the awaiting ancestors' suspended frames in as
 * async-parent segments. They are suspended and so absent from the live stack.
 */
static bool mal_stack_capture_async(MalStackCapture *capture) {
    if (mal_stack_capture_full(capture)) return true;
    MalVm *vm = capture->vm;
    MalHeapHeader *async_state = vm->resumed_async;
    MalStackTrace **link = &capture->trace->async_parent;
    i32 guard = 0;
    while (!mal_stack_capture_full(capture) && async_state != nullptr &&
           mal_coroutine_awaited_by(async_state) != nullptr && guard++ < 100000) {
        MalHeapHeader *parent = mal_coroutine_awaited_by(async_state);
        async_state = parent;
        MalVmFrame *parent_frame = &mal_coroutine_activation(parent)->frame;
        // Runtime eval can move the function table while the awaiter is suspended.
        const MalFunction *function =
            mal_vm_function(vm, parent_frame->function_index);
        // The awaiter is suspended at its `await`; ip - 1 is that await's site.
        MalStackFrameRecord record = {
            .function_index = parent_frame->function_index,
            .pos_id = parent_frame->is_compiled
                ? mal_function_position_entry_id(
                      function, parent_frame->compiled_suspend_position_entry - 1)
                : mal_vm_position_for(function, parent_frame->instruction_pointer - 1),
        };
        i32 skipped;
        i32 shown = mal_stack_capture_shown(capture, record.function_index, record.pos_id, &skipped);
        if (shown == 0) continue;
        MalStackTrace *segment = mal_vm_stack_trace_new(vm, 1);
        if (segment == nullptr) return false;
        segment->frame_count = 1;
        segment->frames[0] = record;
        *link = segment;
        link = &segment->async_parent;
        mal_stack_capture_count(capture, shown, skipped);
    }
    return true;
}

MalStackTrace *mal_vm_capture_stack(MalVm *vm, i32 frame_limit, i32 skip_until) {
    MalStackCapture capture = {
        .vm = vm,
        .limit = frame_limit < 0 ? 0 : frame_limit,
        .skip_until = skip_until < 0 ? -1 : skip_until,
    };
    capture.capacity = capture.limit < 16 ? capture.limit : 16;
    capture.trace = mal_vm_stack_trace_new(vm, (usize) capture.capacity);
    if (capture.trace == nullptr) return nullptr;
    capture.trace->frame_limit = capture.limit;
    if (!mal_stack_capture_synchronous(&capture) || !mal_stack_capture_async(&capture)) {
        mal_vm_free_stack_trace(capture.trace);
        return nullptr;
    }
    return capture.trace;
}

void mal_vm_free_stack_trace(MalStackTrace *trace) {
    while (trace != nullptr) {
        MalStackTrace *parent = trace->async_parent;
        free(trace);
        trace = parent;
    }
}

i32 mal_vm_store_stack_trace(MalVm *vm, MalStackTrace *trace) {
    i32 id;
    if (vm->captured_trace_free_head >= 0) {
        id = vm->captured_trace_free_head;
        vm->captured_trace_free_head = vm->captured_trace_free_next[id];
    } else {
        if (vm->captured_trace_count == vm->captured_trace_capacity) {
            usize required;
            usize new_capacity;
            usize trace_bytes;
            usize free_bytes;
            if (!mal_checked_size_add(
                    (usize) vm->captured_trace_count, 1, INT_MAX, &required) ||
                !mal_checked_size_growth(
                    (usize) vm->captured_trace_capacity,
                    required,
                    16,
                    INT_MAX,
                    &new_capacity) ||
                !mal_checked_size_multiply(
                    sizeof(MalStackTrace *), new_capacity, SIZE_MAX, &trace_bytes) ||
                !mal_checked_size_multiply(
                    sizeof(i32), new_capacity, SIZE_MAX, &free_bytes)) {
                mal_vm_throw_allocation_error(vm);
                return -1;
            }
            MalStackTrace **grown_traces = malloc(trace_bytes);
            i32 *grown_free_next = malloc(free_bytes);
            if (grown_traces == nullptr || grown_free_next == nullptr) {
                free(grown_traces);
                free(grown_free_next);
                mal_vm_throw_allocation_error(vm);
                return -1;
            }
            if (vm->captured_trace_count > 0) {
                memcpy(
                    grown_traces,
                    vm->captured_traces,
                    sizeof(MalStackTrace *) * (usize) vm->captured_trace_count);
                memcpy(
                    grown_free_next,
                    vm->captured_trace_free_next,
                    sizeof(i32) * (usize) vm->captured_trace_count);
            }
            free(vm->captured_traces);
            free(vm->captured_trace_free_next);
            vm->captured_traces = grown_traces;
            vm->captured_trace_free_next = grown_free_next;
            vm->captured_trace_capacity = (i32) new_capacity;
        }
        id = vm->captured_trace_count++;
    }
    vm->captured_traces[id] = trace;
    vm->captured_trace_free_next[id] = -1;
    vm->captured_trace_live_count++;
    MAL_PERF_COUNT(error_stack_trace_stores);
    if (mal_perf_stats_enabled
        && (u64) vm->captured_trace_live_count
            > mal_perf_stats.error_stack_trace_peak_live) {
        mal_perf_stats.error_stack_trace_peak_live =
            (u64) vm->captured_trace_live_count;
    }
    return id;
}

MalStackTrace *mal_vm_stored_stack_trace(MalVm *vm, i32 id) {
    if (id < 0 || id >= vm->captured_trace_count) {
        return nullptr;
    }
    return vm->captured_traces[id];
}

void mal_vm_release_stack_trace(MalVm *vm, i32 id) {
    if (id < 0 || id >= vm->captured_trace_count
        || vm->captured_traces[id] == nullptr) {
        return;
    }
    mal_vm_free_stack_trace(vm->captured_traces[id]);
    vm->captured_traces[id] = nullptr;
    vm->captured_trace_free_next[id] = vm->captured_trace_free_head;
    vm->captured_trace_free_head = id;
    vm->captured_trace_live_count--;
    MAL_PERF_COUNT(error_stack_trace_releases);
}

typedef MalTextBuffer MalStackBuf;

static void mal_stack_buf_require(MalTextBufferStatus status) {
    // Stack formatting has no completion channel; preserve its infallible contract.
    if (status != MAL_TEXT_BUFFER_OK) {
        abort();
    }
}

static void mal_stack_buf_push_ascii(MalStackBuf *buf, const char *text) {
    mal_stack_buf_require(mal_text_buffer_append_ascii(buf, (const byte *) text));
}

static void mal_stack_buf_push_string(MalStackBuf *buf, const MalString *string) {
    mal_stack_buf_require(mal_text_buffer_append_string(buf, string));
}

static void mal_stack_buf_push_i32(MalStackBuf *buf, i32 value) {
    mal_stack_buf_require(mal_text_buffer_append_i32(buf, value));
}

MalString *mal_vm_format_stack_frames(MalVm *vm, const MalStackTrace *trace) {
    MalStackBuf buf = {0};
    i32 logical_index = 0;
    i32 emitted = 0;

    for (const MalStackTrace *segment = trace; segment != nullptr; segment = segment->async_parent) {
        for (i32 i = 0; i < segment->frame_count; i++) {
            const MalStackFrameRecord *record = &segment->frames[i];

            // Expand the inline chain: a position copied in by the inliner carries
            // the inlined function's identity and the caller position where it was
            // inlined, so one physical frame prints as several logical frames
            // (innermost inlined function first, physical function last). A
            // physical position (inlined_function_index < 0) prints exactly one.
            i32 pos_id = record->pos_id;
            i32 guard = 0;
            while (guard++ < 100000) {
                MalSourcePos position;
                const MalRuntimeImage *image = mal_vm_function_image(vm, record->function_index);
                bool have_pos = mal_image_source_position(image, pos_id, &position);
                const MalSourcePos *pos = have_pos ? &position : nullptr;
                bool inlined = pos != nullptr && pos->inlined_function_index >= 0 &&
                    pos->inlined_function_index < image->function_count;
                i32 function_index = inlined ? pos->inlined_function_index : record->function_index;
                const MalFunction *function = mal_vm_function(vm, function_index);

                if (logical_index++ < trace->frame_skip) {
                    if (!inlined) {
                        break;
                    }
                    pos_id = pos->caller_pos_id;
                    continue;
                }
                if (emitted >= trace->frame_limit) {
                    goto done;
                }
                emitted++;

                mal_stack_buf_push_ascii(&buf, segment == trace ? "\n    at " : "\n    at async ");

                const MalString *name = mal_vm_is_dynamic_function(function_index)
                    ? mal_vm_dynamic_function_name(vm, function_index)
                    : function->name_string_index >= 0 &&
                        function->name_string_index < vm->runtime_image->string_constant_count
                    ? mal_vm_string_constant(vm, function->name_string_index)
                    : nullptr;
                if (name != nullptr && mal_string_length(name) > 0) {
                    mal_stack_buf_push_string(&buf, name);
                } else {
                    mal_stack_buf_push_ascii(&buf, "<anonymous>");
                }

                bool have_file = function->file_index >= 0 && function->file_index < image->file_count;
                if (have_file || have_pos) {
                    mal_stack_buf_push_ascii(&buf, " (");
                    if (have_file) {
                        mal_stack_buf_push_ascii(&buf, image->files[function->file_index]);
                    }
                    if (have_pos) {
                        mal_stack_buf_push_ascii(&buf, ":");
                        mal_stack_buf_push_i32(&buf, pos->line);
                        mal_stack_buf_push_ascii(&buf, ":");
                        // Meriyah columns are 0-based; stack traces report 1-based.
                        mal_stack_buf_push_i32(&buf, pos->column + 1);
                    }
                    mal_stack_buf_push_ascii(&buf, ")");
                }

                if (!inlined) {
                    break;
                }
                pos_id = pos->caller_pos_id;
            }
        }
    }

done:

    return mal_text_buffer_finish(&vm->heap, &buf);
}

MalValue mal_vm_interpret_function(
    MalVm *vm,
    i32 function_index,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count,
    MalValue new_target,
    MalEnv *env
) {
    if (vm->value_stack_size + arg_count > vm->value_stack_capacity) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Maximum call stack size exceeded");
        return mal_value_new_undefined();
    }

    // Marshal the arguments onto the top of the value stack: push adopts that
    // region as the callee's incoming window. `args` may alias the caller's
    // window lower on the stack (the in-VM call dispatch passes it from there),
    // but never the region being written, so this copy is safe.
    i32 base = vm->value_stack_size;
    for (i32 i = 0; i < arg_count; i++) {
        vm->value_stack[base + i] = args[i];
    }
    vm->value_stack_size = base + arg_count;

    // An async function's result is the promise its ASYNC_START prologue builds,
    // not its body completion. With no caller frame to receive it (this is a
    // native -> JS call), the prologue stashes that promise in entry_async_promise
    // (the same slot a top-level-await entry uses). Capture and restore it so the
    // promise — not the body's undefined — is returned, and the real entry promise
    // is preserved across the call.
    const MalFunction *function = mal_vm_function(vm, function_index);
    bool returns_promise = function->kind == MAL_FUNCTION_KIND_ASYNC;
    MalValue saved_entry_async_promise = vm->entry_async_promise;
    MalRootSpan entry_promise_root;
    // ASYNC_START temporarily replaces the VM slot while this call can collect.
    if (returns_promise) mal_gc_root(&entry_promise_root, &saved_entry_async_promise, 1);

#if MAL_REALMS
    // Re-entrant / native->JS entry: this run loop has no caller frame to restore
    // from, so bracket the callee's realm at this outer C seam. Entering before the
    // push stamps the frame with the callee realm; restoring after the nested loop
    // drains covers both the normal return and a throw that propagated out of it.
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, callee));
#endif
    i32 target_frame_count = vm->frame_count;
    if (mal_vm_push_function_frame(vm, function_index, env, this_value, arg_count, -1, -1)) {
        MalVmFrame *frame = &vm->frames[vm->frame_count - 1];
        frame->callee = callee;
        // A construct bail allocates `this` and passes new_target through; the
        // RETURN handler then substitutes `this` for a non-object result.
        if (mal_value_is_object(new_target)) {
            frame->is_construct = true;
            frame->new_target = new_target;
        }
        mal_vm_dispatch_bytecode(
            vm,
            target_frame_count
#if MAL_REALMS
            , saved_realm
#endif
        );
    } else {
        vm->value_stack_size = base;
    }
#if MAL_REALMS
    mal_vm_realm_switch_to(vm, saved_realm);
#endif

    if (returns_promise) {
        MalValue result_promise = vm->entry_async_promise;
        vm->entry_async_promise = saved_entry_async_promise;
        mal_gc_unroot(&entry_promise_root);
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            // Callers read the result through vm->completion (mal_vm_call_value's
            // interpreted branch ignores this function's return value), so the
            // promise must land there too — the async body left it undefined.
            vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = result_promise};
            return result_promise;
        }
    }
    return vm->completion.value;
}

MalValue mal_vm_run_entry_with_scope(MalVm *vm, i32 function_index, MalValue context,
    MalValue records, MalValue this_value, MalValue new_target) {
    i32 baseline = vm->frame_count;
    i32 argument_base = vm->value_stack_size;
    if (argument_base >= vm->value_stack_capacity) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Maximum call stack size exceeded");
        return mal_value_new_undefined();
    }
    vm->value_stack[vm->value_stack_size++] = context;
    if (!mal_vm_push_function_frame(vm, function_index, nullptr, this_value, 1, -1, -1)) {
        vm->value_stack_size = argument_base;
        return mal_value_new_undefined();
    }
    MalVmFrame *frame = &vm->frames[vm->frame_count - 1];
    frame->this_value = this_value;
    frame->new_target = new_target;
    MalEnv *outer = frame->env;
    MalEnv *tail = nullptr;
    // Keep the old outer chain reachable while appending records in lookup order.
    while (!mal_value_is_undefined(records)) {
        MalValue kind, object, next;
        if (!mal_value_is_array_object(records)) goto invalid;
        MalArrayObject *record = mal_value_to_array_object(records);
        if (!mal_array_object_dense_get(record, 0, &kind) ||
            !mal_array_object_dense_get(record, 1, &object) ||
            !mal_array_object_dense_get(record, 2, &next) || !mal_value_is_int32(kind)) goto invalid;
        i32 record_kind = mal_value_to_i32(kind);
        if (record_kind < MAL_RECORD_WITH || record_kind > MAL_RECORD_VAR) goto invalid;
        if (mal_value_is_object(object)) {
            MalEnv *entry = mal_env_new_with_object(vm, outer, object, -1, -1, record_kind);
            if (tail == nullptr) frame->env = entry;
            else tail->parent = entry;
            tail = entry;
        } else if (record_kind != MAL_RECORD_VAR || !mal_value_is_undefined(object)) goto invalid;
        records = next;
    }
    mal_vm_dispatch_bytecode(vm, baseline
#if MAL_REALMS
        , vm->current_realm
#endif
    );
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : vm->completion.value;
invalid:
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid eval environment transport");
    mal_vm_pop_frame_storage(vm, frame);
    vm->frame_count--;
    return mal_value_new_undefined();
}

/**
 * ECMAScript class constructors have [[Construct]] but no [[Call]]. Keep this at
 * the shared script-function entry seam so generic dispatch and compiler-proven
 * runtime calls reject the body before it can run. Ordinary-call caches refuse
 * to admit classes at fill time, leaving their hit paths unchanged. Callers
 * invoke this after entering (or proving they are already in) the callee Realm,
 * which gives the TypeError the same intrinsic provenance as every other
 * script-call failure.
 */
bool mal_vm_require_ordinary_call_target(
    MalVm *vm,
    const MalFunction *function
) {
    if (!function->is_class_constructor) {
        return true;
    }
    mal_vm_throw_error(
        vm,
        MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "Class constructor cannot be invoked without 'new'");
    return false;
}

static __attribute__((noinline)) MalCompletion mal_vm_call_value_general(
    MalVm *vm,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
);

static inline __attribute__((always_inline)) MalValue mal_vm_call_native_value(
    MalVm *vm, MalValue callee, MalValue this_value, const MalValue *args, i32 arg_count);

static MalValue mal_vm_call_bound_value(
    MalVm *vm, MalValue callee, MalValue this_value, const MalValue *args, i32 arg_count);

// Out of line so its callee roots stay out of the compiled front's frame.
__attribute__((noinline)) MalCompletion mal_vm_call_native_prepared(
    MalVm *vm, MalValue callee, MalValue this_value, const MalValue *args, i32 arg_count
) {
    MalValue value = mal_vm_call_native_value(vm, callee, this_value, args, arg_count);
    return vm->completion.kind == MAL_COMPLETION_THROW
        ? vm->completion
        : (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = value};
}

__attribute__((noinline)) MalValue mal_vm_call_native_result(
    MalVm *vm, MalValue callee, MalValue this_value, const MalValue *args, i32 arg_count
) {
    MalValue value = mal_vm_call_native_value(vm, callee, this_value, args, arg_count);
    return vm->completion.kind == MAL_COMPLETION_THROW ? MAL_VALUE_UNDEFINED : value;
}

__attribute__((noinline)) MalCompletion mal_vm_call_value(
    MalVm *vm,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        // A pending throw poisons further calls, so iterating natives without
        // explicit bail-outs cannot clobber the original error.
        return vm->completion;
    }

#if !(MAL_PROFILE && MAL_PERF_STATS)
    // Accessors and builtin callbacks mostly call plain compiled functions, which
    // need no bound resolution, realm switch, receiver boxing or frame growth. This
    // front stays apart from the general body so these calls skip its larger frame
    // and stack-protected argument buffer.
    if (mal_value_is_function_object(callee)) {
        MalFunctionObject *function_object = mal_value_to_function_object(callee);
        i32 function_index = mal_function_object_function_index(function_object);
        if (function_index >= 0 && function_index < vm->runtime_image->function_count) {
            const MalFunction *function = mal_vm_function(vm, function_index);
            if (function->compiled != nullptr && !function->is_class_constructor &&
                (function->strict || mal_value_is_object(this_value))
#if MAL_REALMS
                && (function_object->realm == nullptr ||
                    function_object->realm == vm->current_realm)
#endif
            ) {
#if MAL_REALMS
                MalRealm *saved_realm = vm->current_realm;
#endif
                MalValue value = function->compiled(
                    vm, this_value, args, arg_count, mal_value_new_undefined(),
                    function_object->creation_env, callee, nullptr);
#if MAL_REALMS
                mal_vm_realm_switch_to(vm, saved_realm);
#endif
                return vm->completion.kind == MAL_COMPLETION_THROW
                    ? vm->completion
                    : (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = value};
            }
        }
    }
    // Native accessors, such as C library struct fields, need no bound resolution either.
    if (mal_value_is_native_function_object(callee))
        return mal_vm_call_native_prepared(vm, callee, this_value, args, arg_count);
    // A bound callback, such as `method.bind(receiver)` handed to a builtin, takes the
    // cached dispatch's bound tier, which merges a short prefix on the stack and enters
    // the target without the generic resolution.
    if (mal_value_is_bound_function_object(callee)) {
        MalValue value = mal_vm_call_bound_value(vm, callee, this_value, args, arg_count);
        return vm->completion.kind == MAL_COMPLETION_THROW
            ? vm->completion
            : (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = value};
    }
#endif
    return mal_vm_call_value_general(vm, callee, this_value, args, arg_count);
}

static __attribute__((noinline)) MalCompletion mal_vm_call_value_general(
    MalVm *vm,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
) {
#if MAL_PROFILE && MAL_PERF_STATS
    i32 saved_profile_site = vm->profile_current_site_id;
#endif
    // A callable proxy routes [[Call]] through its apply trap.
    if (mal_value_is_proxy_object(callee)) {
        MalCompletion proxy_completion =
            mal_proxy_traps.apply(vm, mal_value_to_proxy_object(callee), this_value, args, arg_count);
#if MAL_PROFILE && MAL_PERF_STATS
        vm->profile_current_site_id = saved_profile_site;
#endif
        return proxy_completion;
    }

    MalValue inline_args[MAL_BOUND_INLINE_ARGS];
    MalBoundResolution resolution = mal_bound_function_object_resolve(
        callee, this_value, args, arg_count, true,
        inline_args, countof(inline_args));
    // A bound function's target can be a callable proxy, which only its apply trap calls.
    if (mal_value_is_proxy_object(resolution.callee)) {
        MalCompletion proxy_completion = mal_proxy_traps.apply(
            vm, mal_value_to_proxy_object(resolution.callee), resolution.this_value,
            resolution.args, resolution.arg_count);
        free(resolution.owned_args);
#if MAL_PROFILE && MAL_PERF_STATS
        vm->profile_current_site_id = saved_profile_site;
#endif
        return proxy_completion;
    }
    MalCompletion completion = {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};

#if MAL_REALMS
    // Enter the resolved callee's realm for the whole body invocation — the native
    // callback, the compiled body, or the nested interpreter loop below — and restore
    // it before returning on both normal completion and a pending throw. Bound
    // resolution above ran in the caller's realm (the proxy path returned earlier, so
    // a proxy stays in the caller realm until its trap runs). Same-realm calls skip
    // the switch entirely.
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, resolution.callee));
#endif

    if (mal_value_is_native_function_object(resolution.callee)) {
        MalNativeFunctionObject *native_function =
            mal_value_to_native_function_object(resolution.callee);
        MAL_PROFILE_NATIVE_CALL(vm, native_function);
        MalNativeFunctionCallback callback = mal_native_function_object_callback(native_function);
        // A native builtin holds its MalValue scratch (receiver, partial results)
        // in C locals the root scan cannot see, and many re-enter JS for callbacks
        // (where a safepoint could otherwise collect). Count it as a live C frame
        // so the collector stays off until it returns. A builtin that has rooted
        // its scratch lifts that suppression itself; the receiver/args/new.target
        // are rooted here so they survive such a collection.
        MalCalleeRoots ncr;
        mal_gc_callee_roots_begin(vm, &ncr, resolution.this_value, mal_value_new_undefined(),
                                  resolution.callee, resolution.args, resolution.arg_count);
        vm->gc_native_frames++;
        MalValue value = callback(vm, resolution.this_value, resolution.args, resolution.arg_count, mal_value_new_undefined(), resolution.callee);
        vm->gc_native_frames--;
        mal_gc_callee_roots_end(vm, &ncr);
        completion = vm->completion.kind == MAL_COMPLETION_THROW
            ? vm->completion
            : (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = value};
    } else if (mal_value_is_function_object(resolution.callee)) {
        i32 function_index = mal_function_object_function_index(mal_value_to_function_object(resolution.callee));
        const MalFunction *function = mal_vm_function(vm, function_index);
        MalEnv *env = mal_value_to_function_object(resolution.callee)->creation_env;

        if (!mal_vm_require_ordinary_call_target(vm, function)) {
            completion = vm->completion;
        } else if (function->compiled != nullptr) {
            // Native-backend function: invoke directly (no stack marshaling). The
            // C stack, not the value stack, bounds this recursion.
            MalValue this_value = mal_vm_callee_this(vm, function, resolution.this_value);
            MalValue value = function->compiled(vm, this_value, resolution.args, resolution.arg_count, mal_value_new_undefined(), env, resolution.callee, nullptr);
            completion = vm->completion.kind == MAL_COMPLETION_THROW
                ? vm->completion
                : (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = value};
        } else {
            // Interpreted function: marshal args, push a bytecode frame, run.
            mal_vm_interpret_function(
                vm,
                function_index,
                resolution.callee,
                resolution.this_value,
                resolution.args,
                resolution.arg_count,
                mal_value_new_undefined(),
                env
            );
            completion = vm->completion;
        }
    } else {
        // A non-callable callee is a TypeError. Internal callers pre-check
        // IsCallable, but the native backend dispatches user calls straight
        // through here, so the throw must live in this shared entry point too
        // (mirroring mal_vm_call_dispatch).
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Value is not a function");
        completion = vm->completion;
    }

#if MAL_REALMS
    mal_vm_realm_switch_to(vm, saved_realm);
#endif
    free(resolution.owned_args);
#if MAL_PROFILE && MAL_PERF_STATS
    vm->profile_current_site_id = saved_profile_site;
#endif
    return completion;
}

// Capture the callback before publishing roots so the compiler can reuse the dispatch check.
static inline __attribute__((always_inline)) MalValue mal_vm_invoke_native(
    MalVm *vm, MalValue callee, MalValue this_value, const MalValue *args, i32 arg_count,
    MalNativeFunctionCallback callback
) {
    MalNativeFunctionObject *native_function = mal_value_to_native_function_object(callee);
    MAL_PROFILE_NATIVE_CALL(vm, native_function);
    if (mal_perf_stats_enabled) {
        MalString *native_name = mal_native_function_object_name(native_function);
        if (native_name != nullptr) mal_perf_native_call_name(native_name);
    }
#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, callee));
#endif
    vm->gc_native_frames++;
#if MAL_PROFILE && MAL_PERF_STATS
    i32 saved_profile_site = vm->profile_current_site_id;
#endif
    MalValue value = callback(vm, this_value, args, arg_count, mal_value_new_undefined(), callee);
#if MAL_PROFILE && MAL_PERF_STATS
    vm->profile_current_site_id = saved_profile_site;
#endif
    vm->gc_native_frames--;
#if MAL_REALMS
    mal_vm_realm_switch_to(vm, saved_realm);
#endif
    return value;
}

static inline __attribute__((always_inline)) MalValue mal_vm_call_native_value(
    MalVm *vm, MalValue callee, MalValue this_value, const MalValue *args, i32 arg_count
) {
    MalNativeFunctionCallback callback = mal_native_function_object_callback(
        mal_value_to_native_function_object(callee));
    MalCalleeRoots roots;
    mal_gc_callee_roots_begin(vm, &roots, this_value, MAL_VALUE_UNDEFINED, callee, args, arg_count);
    MalValue value = mal_vm_invoke_native(vm, callee, this_value, args, arg_count, callback);
    mal_gc_callee_roots_end(vm, &roots);
    return value;
}

// Native callee roots stay out of the compiled-call frame used by recursive JS middleware.
__attribute__((noinline)) static MalCompletion mal_vm_call_cached_fallback(
    MalVm *vm,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
) {
    // %Function.prototype.call% only forwards to its receiver, so `f.call(x, ...)` enters f
    // directly; a non-callable receiver still reaches the builtin and its TypeError.
    if (callee == vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE_CALL] &&
        mal_value_is_callable(this_value)) {
        MAL_PERF_COUNT(call_cache_function_call_forwards);
        MalValue value = mal_vm_call_cached_value(
            vm, this_value, arg_count > 0 ? args[0] : mal_value_new_undefined(),
            arg_count > 1 ? args + 1 : nullptr, arg_count > 1 ? arg_count - 1 : 0);
        return vm->completion.kind == MAL_COMPLETION_THROW
            ? vm->completion
            : (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = value};
    }
    // %Function.prototype.apply% likewise only spreads its list into a call of its receiver,
    // which can then take the compiled or native dispatch below instead of generic [[Call]].
    if (mal_value_is_native_function_object(callee) &&
        mal_native_function_object_callback(mal_value_to_native_function_object(callee)) ==
            mal_builtin_function_prototype_apply &&
#if MAL_REALMS
        mal_vm_callee_realm(vm, callee) == vm->current_realm &&
#endif
        mal_value_is_callable(this_value)) {
        MAL_PERF_COUNT(call_cache_function_apply_forwards);
        MalValue list = arg_count > 1 ? args[1] : mal_value_new_undefined();
        MalValue inline_args[8];
        MalValue *call_args = inline_args;
        i32 call_arg_count = 0;
        if (!mal_value_is_nil(list)) {
            // Its getters may run JavaScript; collection stays off until the list is rooted.
            vm->gc_native_frames++;
            bool listed = mal_vm_create_list_from_array_like(
                vm, list, inline_args, countof(inline_args), &call_args, &call_arg_count);
            vm->gc_native_frames--;
            if (!listed) return vm->completion;
        }
        MalRootSpan args_span;
        mal_gc_root(&args_span, call_args, call_arg_count);
        MalValue value = mal_vm_call_cached_value(
            vm, this_value, arg_count > 0 ? args[0] : mal_value_new_undefined(),
            call_arg_count > 0 ? call_args : nullptr, call_arg_count);
        mal_gc_unroot(&args_span);
        if (call_args != inline_args) free(call_args);
        return vm->completion.kind == MAL_COMPLETION_THROW
            ? vm->completion
            : (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = value};
    }
    // A plain native needs none of the generic call's bound or proxy resolution.
    if (mal_value_is_native_function_object(callee)) {
        MAL_PERF_COUNT(call_cache_native_dispatches);
        MalValue value = mal_vm_call_native_value(vm, callee, this_value, args, arg_count);
        return vm->completion.kind == MAL_COMPLETION_THROW
            ? vm->completion
            : (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = value};
    }

    MAL_PERF_COUNT(call_cache_dispatch_misses);
    return mal_vm_call_value(vm, callee, this_value, args, arg_count);
}

static inline __attribute__((always_inline)) MalValue mal_vm_dispatch_cached_value(
    MalVm *vm, MalValue callee, MalValue this_value, const MalValue *args, i32 arg_count);

// Clang otherwise turns short variable-length copy loops into library memcpy calls.
#if defined(__clang__)
#define MAL_SCALAR_COPIES __attribute__((no_builtin("memcpy"), no_builtin("memmove")))
#else
#define MAL_SCALAR_COPIES
#endif

/**
 * Bound prefixes and call arguments are a few values, so they merge with scalar copies:
 * a library memcpy call per merge costs more than the values it moves.
 */
__attribute__((noinline)) MAL_SCALAR_COPIES static MalValue mal_vm_call_bound_value_merged(
    MalVm *vm,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
) {
    MalValue inline_args[MAL_BOUND_INLINE_ARGS];
    MalBoundFunctionObject *bound = mal_value_to_bound_function_object(callee);
    i32 bound_count = bound->bound_count;
    if (!mal_value_is_bound_function_object(bound->target) &&
        bound_count <= (i32) countof(inline_args) - arg_count) {
        const MalValue *bound_args = mal_bound_function_object_args(bound);
        for (i32 i = 0; i < bound_count; i++) inline_args[i] = bound_args[i];
        for (i32 i = 0; i < arg_count; i++) inline_args[bound_count + i] = args[i];
        return mal_vm_dispatch_cached_value(
            vm, bound->target, bound->bound_this, inline_args, bound_count + arg_count);
    }
    MalBoundResolution resolution = mal_bound_function_object_resolve(
        callee, this_value, args, arg_count, true, inline_args, countof(inline_args));
    MalValue value = mal_vm_dispatch_cached_value(
        vm, resolution.callee, resolution.this_value, resolution.args, resolution.arg_count);
    free(resolution.owned_args);
    return value;
}

/**
 * The bound call's probe stands for its target's dispatch. Without bound arguments, as
 * in `method.bind(receiver)`, the call only replaces its callee and receiver, so it
 * reaches the target without the merge tier's argument buffer and stack guard.
 */
__attribute__((noinline)) static MalValue mal_vm_call_bound_value(
    MalVm *vm,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
) {
    MAL_PERF_COUNT(bound_function_calls);
    const MalBoundFunctionObject *bound = mal_value_to_bound_function_object(callee);
    if (bound->bound_count == 0 && !mal_value_is_bound_function_object(bound->target))
        return mal_vm_dispatch_cached_value(vm, bound->target, bound->bound_this, args, arg_count);
    return mal_vm_call_bound_value_merged(vm, callee, this_value, args, arg_count);
}

__attribute__((noinline)) static MalValue mal_vm_call_cached_value_fallback(
    MalVm *vm,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
) {
    MalCompletion completion =
        mal_vm_call_cached_fallback(vm, callee, this_value, args, arg_count);
    if (completion.kind != MAL_COMPLETION_THROW) return completion.value;
    vm->completion = completion;
    return MAL_VALUE_UNDEFINED;
}

// Keep the native root frame out of the compiled-call dispatcher.
__attribute__((noinline)) static MalValue mal_vm_call_cached_native(
    MalVm *vm, MalValue callee, MalValue receiver, const MalValue *args, i32 arg_count
) {
    MalNativeFunctionCallback callback = mal_native_function_object_callback(
        mal_value_to_native_function_object(callee));
    if (callee == vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE_CALL] ||
        callback == mal_builtin_function_prototype_apply)
        return mal_vm_call_cached_value_fallback(vm, callee, receiver, args, arg_count);

    MAL_PERF_COUNT(call_cache_native_dispatches);
    MalValue value = mal_vm_call_native_value(vm, callee, receiver, args, arg_count);
    return vm->completion.kind == MAL_COMPLETION_THROW ? MAL_VALUE_UNDEFINED : value;
}

/** A sloppy callee's primitive or nullish receiver needs OrdinaryCallBindThis first. */
__attribute__((noinline)) static MalValue mal_vm_call_compiled_bound_this(
    MalVm *vm,
    const MalFunction *function,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
) {
    return function->compiled(
        vm, mal_vm_callee_this(vm, function, this_value), args, arg_count,
        mal_value_new_undefined(), mal_value_to_function_object(callee)->creation_env, callee,
        nullptr);
}

void mal_vm_refresh_call_entry(MalVm *vm, i32 function_index) {
    const MalFunction *function = mal_vm_function(vm, function_index);
    vm->call_entries[function_index] = function->strict && !function->is_class_constructor
        ? function->compiled : nullptr;
}

#if !MAL_REALMS && !(MAL_PROFILE && MAL_PERF_STATS)
static MalValue mal_vm_call_interpreted(
    MalVm *vm, i32 index, const MalFunction *function, MalValue callee, MalEnv *env,
    MalValue receiver, const MalValue *args, i32 count
) {
    i32 base = vm->value_stack_size;
    i32 available = vm->value_stack_capacity - base;
    i32 frame_index = vm->frame_count;
    // The bytecode loader proves this register window needs neither argument
    // snapshots nor a new capture environment. Extra arguments are unobservable.
    if (!function->inline_interp_call || frame_index >= vm->frame_capacity ||
        count > available || function->register_count > available ||
        (!function->strict && !mal_value_is_nil(receiver) && !mal_value_is_object(receiver))) {
        return mal_vm_interpret_function(vm, index, callee, receiver, args, count,
            MAL_VALUE_UNDEFINED, env);
    }
    if (!function->strict && mal_value_is_nil(receiver))
        receiver = vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS];
    MalValue *registers = vm->value_stack + base;
    i32 present = count < function->parameter_count ? count : function->parameter_count;
    for (i32 i = 0; i < present; i++) registers[i] = args[i];
    for (i32 i = present; i < function->register_count; i++) registers[i] = MAL_VALUE_UNDEFINED;
    mal_vm_init_function_frame(&vm->frames[frame_index], vm, function, index, env,
        receiver, callee, registers, nullptr, count, base, -1, -1, true);
    mal_vm_frame_mark_native_position(vm, frame_index);
    vm->value_stack_size = base + function->register_count;
    vm->frame_count = frame_index + 1;
    mal_vm_dispatch_bytecode(vm, frame_index);
    return vm->completion.value;
}
#endif

MalValue mal_vm_call_cached_value(
    MalVm *vm,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return MAL_VALUE_UNDEFINED;
    }
    MAL_PERF_COUNT(call_cache_probes);
    return mal_vm_dispatch_cached_value(vm, callee, this_value, args, arg_count);
}

static inline __attribute__((always_inline)) MalValue mal_vm_dispatch_cached_value(
    MalVm *vm,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
) {
    if (mal_value_is_native_function_object(callee))
        return mal_vm_call_cached_native(vm, callee, this_value, args, arg_count);
    if (mal_value_is_function_object(callee)) {
        MalFunctionObject *function_object = mal_value_to_function_object(callee);
        i32 function_index = mal_function_object_function_index(function_object);
#if MAL_REALMS || (MAL_PROFILE && MAL_PERF_STATS)
        if (function_index >= 0 && function_index < vm->runtime_image->function_count) {
            const MalFunction *function = mal_vm_function(vm, function_index);
            if (function->compiled != nullptr && !function->is_class_constructor) {
                MAL_PERF_COUNT(call_cache_compiled_dispatches);
#if MAL_PROFILE && MAL_PERF_STATS
                i32 saved_profile_site = vm->profile_current_site_id;
#endif
#if MAL_REALMS
                MalRealm *saved_realm = vm->current_realm;
                mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, callee));
#endif
                MalValue value = function->compiled(
                    vm, mal_vm_callee_this(vm, function, this_value), args, arg_count,
                    mal_value_new_undefined(), function_object->creation_env, callee, nullptr);
#if MAL_REALMS
                mal_vm_realm_switch_to(vm, saved_realm);
#endif
#if MAL_PROFILE && MAL_PERF_STATS
                vm->profile_current_site_id = saved_profile_site;
#endif
                return value;
            }
        }
#else
        if ((u32) function_index < (u32) vm->runtime_image->function_count) {
            // Every path is a tail call, so the dispatch keeps no frame of its own.
            MalCompiledFunction strict_entry = vm->call_entries[function_index];
            if (strict_entry != nullptr) {
                MAL_PERF_COUNT(call_cache_compiled_dispatches);
                return strict_entry(
                    vm, this_value, args, arg_count, mal_value_new_undefined(),
                    function_object->creation_env, callee, nullptr);
            }
            const MalFunction *function = mal_vm_function(vm, function_index);
            if (function->compiled == nullptr && !function->is_class_constructor) {
                MalValue value = mal_vm_call_interpreted(vm, function_index, function, callee,
                    function_object->creation_env, this_value, args, arg_count);
                return vm->completion.kind == MAL_COMPLETION_THROW ? MAL_VALUE_UNDEFINED : value;
            }
            if (function->compiled != nullptr && !function->is_class_constructor) {
                MAL_PERF_COUNT(call_cache_compiled_dispatches);
                if (!function->strict && !mal_value_is_object(this_value))
                    return mal_vm_call_compiled_bound_this(
                        vm, function, callee, this_value, args, arg_count);
                return function->compiled(
                    vm, this_value, args, arg_count, mal_value_new_undefined(),
                    function_object->creation_env, callee, nullptr);
            }
        }
#endif
    }
    if (mal_value_is_bound_function_object(callee))
        return mal_vm_call_bound_value(vm, callee, this_value, args, arg_count);
    return mal_vm_call_cached_value_fallback(vm, callee, this_value, args, arg_count);
}

bool mal_vm_prepare_builtin_callback(MalVm *vm, MalValue callback, MalExactScriptCall *exact) {
    if (!mal_value_is_function_object(callback)) return false;
    MalFunctionObject *closure = mal_value_to_function_object(callback);
    i32 index = mal_function_object_function_index(closure);
    if (index < 0 || index >= vm->runtime_image->function_count) return false;
#if MAL_REALMS
    // A realm stamp must share this VM's function-index space, not merely be callable.
    if (!mal_vm_owns_realm(vm, closure->realm)) return false;
#endif
    const MalFunction *function = mal_vm_function(vm, index);
    if (function->kind != MAL_FUNCTION_KIND_NORMAL ||
        function->is_class_constructor || function->compiled == nullptr) return false;
    *exact = (MalExactScriptCall) {
        .previous = vm->exact_script_call,
        .callee = callback,
        .function_index = index,
        .compiled_callback = function->compiled,
        .numeric_sort_comparator = nullptr,
        .numeric_sort_kernel = nullptr,
        .env = closure->creation_env,
    };
#if MAL_REALMS
    if (closure->realm != vm->current_realm) {
        MAL_PERF_COUNT(builtin_callback_foreign_realm_nominations);
    }
#endif
    return true;
}

void mal_vm_prepare_callback(
    MalVm *vm, MalValue callback, MalValue this_value, i32 arg_count, MalPreparedCallback *out
) {
    MalValue target = callback;
    MalValue receiver = this_value;
    // Each level calls the next with its own receiver, so the innermost one reaches the target.
    while (mal_value_is_bound_function_object(target)) {
        const MalBoundFunctionObject *bound = mal_value_to_bound_function_object(target);
        if (bound->bound_count != 0) break;
        receiver = bound->bound_this;
        target = bound->target;
    }
    out->entry = nullptr;
    out->numbers = nullptr;
    out->callee = callback;
    out->this_value = this_value;
    out->arg_count = arg_count;
    i32 index = mal_vm_compiled_call_index(vm, target);
    if (index >= 0 && index < vm->runtime_image->function_count) {
        const MalFunction *function = mal_vm_function(vm, index);
        MalFunctionObject *closure = mal_value_to_function_object(target);
        // A function that binds its receiver on the way in, or runs in another realm,
        // needs the ordinary call around each entry.
        if (function->compiled != nullptr && function->kind == MAL_FUNCTION_KIND_NORMAL &&
            function->strict && !function->is_class_constructor
#if MAL_REALMS
            && closure->realm == vm->current_realm
#endif
        ) {
            out->entry = function->compiled;
            out->env = closure->creation_env;
            out->callee = target;
            out->this_value = receiver;
            // A parameter without an argument is `undefined`, which is no Number.
            if (function->parameter_count <= arg_count &&
                function->parameter_count <= MAL_COMPILED_REGISTER_ARGUMENTS)
                out->numbers = function->numbers;
            if (function->takes_register_arguments) {
                if (function->ignores_further_arguments &&
                    function->parameter_count <= MAL_COMPILED_REGISTER_ARGUMENTS &&
                    arg_count > MAL_COMPILED_REGISTER_ARGUMENTS) {
                    out->arg_count = ~MAL_COMPILED_REGISTER_ARGUMENTS;
                } else if (arg_count <= MAL_COMPILED_REGISTER_ARGUMENTS) {
                    out->arg_count = ~arg_count;
                }
            }
        }
    }
    if (out->arg_count < 0) return;
    for (i32 argument = 0; argument < MAL_PREPARED_ARGUMENTS; argument++)
        out->args[argument] = MAL_VALUE_UNDEFINED;
    mal_gc_root(&out->span, out->args, MAL_PREPARED_ARGUMENTS);
}

MalCompletion mal_vm_call_exact_script(
    MalVm *vm,
    i32 function_index,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return vm->completion;
    }
    MalFunctionObject *function_object = mal_value_to_function_object(callee);
    const MalFunction *function = mal_vm_function(vm, function_index);
    MalEnv *env = function_object->creation_env;
    MalCompletion completion;

#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, callee));
#endif

    if (!mal_vm_require_ordinary_call_target(vm, function)) {
        completion = vm->completion;
    } else if (function->compiled != nullptr) {
        MalValue callee_this = mal_vm_callee_this(vm, function, this_value);
        MalValue value = function->compiled(
            vm, callee_this, args, arg_count, mal_value_new_undefined(),
            env, callee, nullptr);
        completion = vm->completion.kind == MAL_COMPLETION_THROW
            ? vm->completion
            : (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = value};
    } else {
        mal_vm_interpret_function(
            vm, function_index, callee, this_value, args, arg_count,
            mal_value_new_undefined(), env);
        completion = vm->completion;
    }

#if MAL_REALMS
    mal_vm_realm_switch_to(vm, saved_realm);
#endif
    return completion;
}

MalCompletion mal_vm_call_exact_native(
    MalVm *vm,
    MalNativeFunctionCallback callback,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
) {
#if MAL_PROFILE && MAL_PERF_STATS
    i32 saved_profile_site = vm->profile_current_site_id;
#endif
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return vm->completion;
    }

#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, callee));
#endif

    MalNativeFunctionObject *native_function =
        mal_value_to_native_function_object(callee);
    MAL_PROFILE_NATIVE_CALL(vm, native_function);
    if (mal_perf_stats_enabled) {
        MalString *native_name = mal_native_function_object_name(native_function);
        if (native_name != nullptr) {
            mal_perf_native_call_name(
                native_name);
        }
    }
    MalCalleeRoots roots;
    mal_gc_callee_roots_begin(vm,
        &roots, this_value, mal_value_new_undefined(), callee, args, arg_count);
    vm->gc_native_frames++;
    MalValue value = callback(
        vm, this_value, args, arg_count, mal_value_new_undefined(), callee);
    vm->gc_native_frames--;
    mal_gc_callee_roots_end(vm, &roots);

#if MAL_REALMS
    mal_vm_realm_switch_to(vm, saved_realm);
#endif
#if MAL_PROFILE && MAL_PERF_STATS
    vm->profile_current_site_id = saved_profile_site;
#endif
    return vm->completion.kind == MAL_COMPLETION_THROW
        ? vm->completion
        : (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = value};
}

MalCompletion mal_vm_call_direct(
    MalVm *vm,
    i32 expected_function_index,
    MalValue callee,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count
) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return vm->completion;
    }
    if (!mal_value_is_function_object(callee) ||
        expected_function_index < 0 ||
        expected_function_index >= vm->runtime_image->function_count) {
        return mal_vm_call_cached_checked(
            vm, callee, this_value, args, arg_count);
    }

    MalFunctionObject *function_object = mal_value_to_function_object(callee);
    if (mal_function_object_function_index(function_object) != expected_function_index) {
        return mal_vm_call_cached_checked(
            vm, callee, this_value, args, arg_count);
    }
    return mal_vm_call_exact_script(
        vm, expected_function_index, callee, this_value, args, arg_count);
}

MalCompletion mal_vm_call_function_call_direct(
    MalVm *vm,
    i32 expected_function_index,
    MalValue call_method,
    MalValue target,
    const MalValue *args,
    i32 arg_count
) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return vm->completion;
    }
    if (call_method != vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE_CALL] ||
        !mal_value_is_native_function_object(call_method)) {
        return mal_vm_call_cached_checked(
            vm, call_method, target, args, arg_count);
    }

    MalValue this_value = arg_count > 0 ? args[0] : mal_value_new_undefined();
    const MalValue *target_args = arg_count > 1 ? args + 1 : nullptr;
    i32 target_arg_count = arg_count > 1 ? arg_count - 1 : 0;
    if (expected_function_index >= 0) {
        return mal_vm_call_direct(
            vm, expected_function_index, target, this_value,
            target_args, target_arg_count);
    }
    return mal_vm_call_cached_checked(
        vm, target, this_value, target_args, target_arg_count);
}

MalCompletion mal_vm_construct_value(MalVm *vm, MalValue callee, const MalValue *args, i32 arg_count) {
    return mal_vm_construct_value_with_target(vm, callee, args, arg_count, callee);
}

static inline u8 construct_receiver_capacity(
    const MalVm *vm, MalValue callee, MalValue new_target, const MalConstructSlack *slack,
    u8 capacity
) {
    capacity = mal_vm_construct_receiver_reserve(slack, capacity);
    // super() forwards the most derived constructor. Reflect.construct can instead
    // supply an unrelated target, so the base constructor's own reserve still matters.
    if (new_target == callee || !mal_value_is_function_object(new_target)) return capacity;
    i32 index = mal_function_object_function_index(mal_value_to_function_object(new_target));
    u8 target_capacity = mal_vm_function(vm, index)->constructor_slot_reserve;
    return target_capacity > capacity ? target_capacity : capacity;
}

static MalCompletion mal_vm_construct_general(
    MalVm *vm, MalValue callee, const MalValue *args, i32 arg_count, MalValue new_target,
    MalNativeFunctionCallback exact_callback);

MalCompletion mal_vm_construct_direct_with_target(
    MalVm *vm,
    i32 expected_function_index,
    MalValue callee,
    const MalValue *args,
    i32 arg_count,
    MalValue new_target
) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return vm->completion;
    }
    // The generic construct path sends every script function back here with its own
    // index, so this must accept each index a function object can hold, including a
    // registered plan's; the identity check below then proves that row is live.
    if (!mal_value_is_function_object(callee) ||
        expected_function_index < 0 ||
        (expected_function_index >= vm->runtime_image->function_count &&
            !mal_vm_is_dynamic_function(expected_function_index))) {
        return mal_vm_construct_value_with_target(vm, callee, args, arg_count, new_target);
    }

    MalFunctionObject *function_object = mal_value_to_function_object(callee);
    i32 function_index = mal_function_object_function_index(function_object);
    if (function_index != expected_function_index) {
        return mal_vm_construct_value_with_target(vm, callee, args, arg_count, new_target);
    }

    const MalFunction *function = mal_vm_function(vm, function_index);
    if (function->kind != MAL_FUNCTION_KIND_NORMAL || !function->has_prototype) {
        return mal_vm_construct_general(vm, callee, args, arg_count, new_target, nullptr);
    }

#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, callee));
#endif

    MalConstructSlack *slack = new_target == callee
        ? &function_object->construct_slack : mal_vm_construct_slack(new_target);
    MalValue this_value;
    if (function->is_derived_constructor) {
        this_value = mal_value_new_empty();
    } else {
        u8 capacity = construct_receiver_capacity(vm, callee, new_target, slack,
                                                  function->constructor_slot_reserve);
        this_value = mal_vm_op_create_base_construct_receiver(vm, new_target, capacity);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
#if MAL_REALMS
            mal_vm_realm_switch_to(vm, saved_realm);
#endif
            return vm->completion;
        }
    }

    MalEnv *env = function_object->creation_env;
    MalCompletion completion;
    if (function->compiled != nullptr) {
        {
            MalCalleeRoots ncr;
            mal_gc_callee_roots_begin(vm,
                &ncr, this_value, new_target, callee, args, arg_count);
            MalValue value = function->compiled(
                vm, this_value, args, arg_count, new_target, env, callee, nullptr);
            mal_gc_callee_roots_end(vm, &ncr);
            // Direct eval may splice a program and reallocate the function table
            // while the compiled constructor runs. The stable index survives; the
            // pre-call pointer does not.
            function = mal_vm_function(vm, function_index);
#if MAL_REALMS
            mal_vm_realm_switch_to(vm, saved_realm);
#endif
            if (vm->completion.kind == MAL_COMPLETION_THROW ||
                (function->is_derived_constructor &&
                    !mal_vm_check_derived_construct_result(vm, value))) {
                completion = vm->completion;
            } else {
                completion = (MalCompletion) {
                    .kind = MAL_COMPLETION_NORMAL,
                    .value = mal_vm_compiled_construct_result(value, this_value),
                };
                mal_vm_construct_learn_receiver(slack, this_value, completion.value);
            }
        }
    } else if (vm->value_stack_size + arg_count > vm->value_stack_capacity) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Maximum call stack size exceeded");
        completion = vm->completion;
    } else {
        i32 base = vm->value_stack_size;
        for (i32 i = 0; i < arg_count; i++) {
            vm->value_stack[base + i] = args[i];
        }
        vm->value_stack_size = base + arg_count;

        i32 target_frame_count = vm->frame_count;
        if (mal_vm_push_function_frame(
                vm, function_index, env, this_value, arg_count, -1, -1)) {
            vm->frames[vm->frame_count - 1].is_construct = true;
            vm->frames[vm->frame_count - 1].callee = callee;
            vm->frames[vm->frame_count - 1].new_target = new_target;
            mal_vm_dispatch_bytecode(
                vm,
                target_frame_count
#if MAL_REALMS
                , saved_realm
#endif
            );
        } else {
            vm->value_stack_size = base;
        }
        completion = vm->completion;
    }

#if MAL_REALMS
    mal_vm_realm_switch_to(vm, saved_realm);
#endif
    return completion;
}

MalCompletion mal_vm_construct_direct(
    MalVm *vm,
    i32 expected_function_index,
    MalValue callee,
    const MalValue *args,
    i32 arg_count
) {
    return mal_vm_construct_direct_with_target(
        vm, expected_function_index, callee, args, arg_count, callee);
}

// [[Construct]] for every callee but a native constructing itself: proxies, bound
// functions, other new.targets and script functions. Out of line, so its argument
// buffer and roots put no stack guard or frame on the native fast path.
static __attribute__((noinline)) MalCompletion mal_vm_construct_general(
    MalVm *vm, MalValue callee, const MalValue *args, i32 arg_count, MalValue new_target,
    MalNativeFunctionCallback exact_callback
) {
#if MAL_PROFILE && MAL_PERF_STATS
    i32 saved_profile_site = vm->profile_current_site_id;
#endif
    // A constructable proxy routes [[Construct]] through its construct trap.
    if (mal_value_is_proxy_object(callee)) {
        MalCompletion proxy_completion =
            mal_proxy_traps.construct(vm, mal_value_to_proxy_object(callee), args, arg_count, new_target);
#if MAL_PROFILE && MAL_PERF_STATS
        vm->profile_current_site_id = saved_profile_site;
#endif
        return proxy_completion;
    }

    // [[Construct]] ignores the bound this.
    MalValue inline_args[MAL_BOUND_INLINE_ARGS];
    MalBoundResolution resolution = mal_bound_function_object_resolve(
        callee, mal_value_new_undefined(), args, arg_count, false,
        inline_args, countof(inline_args));
    MalCompletion completion = {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};

    MalValue effective_new_target = mal_bound_function_object_new_target(callee, new_target);

    if (mal_value_is_proxy_object(resolution.callee)) {
        MalCalleeRoots roots;
        mal_gc_callee_roots_begin(vm, &roots, MAL_VALUE_UNDEFINED, effective_new_target,
            resolution.callee, resolution.args, resolution.arg_count);
        completion = mal_proxy_traps.construct(vm, mal_value_to_proxy_object(resolution.callee),
            resolution.args, resolution.arg_count, effective_new_target);
        mal_gc_callee_roots_end(vm, &roots);
        free(resolution.owned_args);
#if MAL_PROFILE && MAL_PERF_STATS
        vm->profile_current_site_id = saved_profile_site;
#endif
        return completion;
    }

    // EvaluateNew's IsConstructor failure belongs to the caller's running
    // execution context. Validate before crossing into a stamped callee realm.
    if (!mal_vm_is_constructor(vm, resolution.callee)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Value is not a constructor");
        free(resolution.owned_args);
#if MAL_PROFILE && MAL_PERF_STATS
        vm->profile_current_site_id = saved_profile_site;
#endif
        return vm->completion;
    }

#if MAL_REALMS
    // Enter the target constructor's realm before any default allocation (the `this`
    // object built from %Object.prototype%, or a native's own instance) or body
    // invocation, so the instance and the intrinsics it draws on come from the
    // constructor's realm. Restored at every exit below. Bound resolution and the
    // proxy path (returned earlier) ran in the caller realm; a non-constructor callee
    // resolves to the current realm here, making this a no-op on the throwing paths.
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, resolution.callee));
#endif

    if (mal_value_is_native_function_object(resolution.callee)) {
        // Native constructors allocate their own this; new_target signals construct.
        MalNativeFunctionObject *native_function =
            mal_value_to_native_function_object(resolution.callee);
        MAL_PROFILE_NATIVE_CALL(vm, native_function);
        MalNativeFunctionCallback callback = exact_callback != nullptr
            ? exact_callback : mal_native_function_object_callback(native_function);
        MalCalleeRoots ncr;
        mal_gc_callee_roots_begin(vm, &ncr, mal_value_new_undefined(), effective_new_target,
                                  resolution.callee, resolution.args, resolution.arg_count);
        vm->gc_native_frames++;
        MalValue value = callback(vm, mal_value_new_undefined(), resolution.args, resolution.arg_count, effective_new_target, resolution.callee);
        vm->gc_native_frames--;
        mal_gc_callee_roots_end(vm, &ncr);
        MalValue native_roots[] = {value, effective_new_target, resolution.callee};
        MalRootSpan native_root;
        mal_gc_root(&native_root, native_roots, countof(native_roots));
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            mal_gc_unroot(&native_root);
#if MAL_REALMS
            mal_vm_realm_switch_to(vm, saved_realm);
#endif
            free(resolution.owned_args);
#if MAL_PROFILE && MAL_PERF_STATS
            vm->profile_current_site_id = saved_profile_site;
#endif
            return vm->completion;
        }

        // Native constructors allocate internally. If one returned an object with
        // an intrinsic prototype, reapply OrdinaryCreateFromConstructor when
        // new.target differs. A non-intrinsic prototype was already selected by
        // the native and must not trigger a second observable prototype lookup.
        bool dynamic_function_constructor =
            resolution.callee == vm->intrinsics[MAL_INTRINSIC_FUNCTION_CONSTRUCTOR] ||
            resolution.callee == vm->intrinsics[MAL_INTRINSIC_GENERATOR_FUNCTION_CONSTRUCTOR] ||
            resolution.callee == vm->intrinsics[MAL_INTRINSIC_ASYNC_FUNCTION_CONSTRUCTOR] ||
            resolution.callee == vm->intrinsics[MAL_INTRINSIC_ASYNC_GENERATOR_FUNCTION_CONSTRUCTOR];
        if (!dynamic_function_constructor &&
            !mal_native_function_object_handles_new_target_prototype(native_function) &&
            mal_value_is_object(value) &&
            effective_new_target != resolution.callee &&
            mal_value_is_object(effective_new_target)) {
            MalObject *value_object = mal_value_to_object(value);
            MalObject *native_prototype = mal_object_get_prototype(value_object);
            MalIntrinsic default_proto = MAL_INTRINSIC_OBJECT_PROTOTYPE;
            bool found_default = false;
            if (native_prototype != nullptr) {
                MalValue native_prototype_value = mal_value_from_object(native_prototype);
                for (i32 slot = 0; slot < MAL_INTRINSIC_COUNT; slot++) {
                    if (vm->intrinsics[slot] == native_prototype_value) {
                        default_proto = (MalIntrinsic) slot;
                        found_default = true;
                        break;
                    }
                }
            }

            MalObject *derived_prototype;
            if (found_default) {
                if (!mal_vm_get_prototype_from_constructor(
                        vm, effective_new_target, default_proto, &derived_prototype)) {
                    mal_gc_unroot(&native_root);
#if MAL_REALMS
                    mal_vm_realm_switch_to(vm, saved_realm);
#endif
                    free(resolution.owned_args);
#if MAL_PROFILE && MAL_PERF_STATS
                    vm->profile_current_site_id = saved_profile_site;
#endif
                    return vm->completion;
                }
                mal_object_set_prototype(value_object, derived_prototype);
            }
        }
        completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = value};
        mal_gc_unroot(&native_root);
    } else if (mal_value_is_function_object(resolution.callee)) {
        i32 function_index = mal_function_object_function_index(mal_value_to_function_object(resolution.callee));
        const MalFunction *function = mal_vm_function(vm, function_index);
        if (function->kind != MAL_FUNCTION_KIND_NORMAL || !function->has_prototype) {
            // Not a constructor: generators/async (non-normal kind) and, among
            // normal-kind functions, methods/getters/setters/arrows (which own no
            // `prototype`, unlike normal functions and class constructors).
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Value is not a constructor");
            completion = vm->completion;
        } else {
            MalEnv *env = mal_value_to_function_object(resolution.callee)->creation_env;

            // A derived constructor's `this` is uninitialized until super() binds
            // it (ECMA-262 [[ThisBindingStatus]] = uninitialized): allocate no
            // eager instance and hand the frame the EMPTY sentinel, so any `this`
            // read before super() throws ReferenceError.
            MalConstructSlack *slack = effective_new_target == resolution.callee
                ? &mal_value_to_function_object(resolution.callee)->construct_slack
                : mal_vm_construct_slack(effective_new_target);
            MalValue this_value;
            if (function->is_derived_constructor) {
                this_value = mal_value_new_empty();
            } else {
                // OrdinaryCreateFromConstructor: allocate `this` from new.target's
                // `.prototype`, with the fallback taken from new.target's realm.
                u8 capacity = construct_receiver_capacity(vm, resolution.callee,
                    effective_new_target, slack, function->constructor_slot_reserve);
                this_value = mal_vm_op_create_base_construct_receiver(
                    vm, effective_new_target, capacity);
                if (vm->completion.kind == MAL_COMPLETION_THROW) {
#if MAL_REALMS
                    mal_vm_realm_switch_to(vm, saved_realm);
#endif
                    free(resolution.owned_args);
#if MAL_PROFILE && MAL_PERF_STATS
                    vm->profile_current_site_id = saved_profile_site;
#endif
                    return vm->completion;
                }
            }

            if (function->compiled != nullptr) {
                // Native-backend constructor: the compiled body returns enough raw
                // state for the post-body derived-result checks below.
                {
                    // The instance exists only as this_value until the body stores
                    // it, so root it (plus new.target/args) for the call: a
                    // collection inside the constructor would otherwise sweep it.
                    MalCalleeRoots ncr;
                    mal_gc_callee_roots_begin(vm, &ncr, this_value, effective_new_target,
                                              resolution.callee, resolution.args,
                                              resolution.arg_count);
                    MalValue value = function->compiled(vm, this_value, resolution.args, resolution.arg_count, effective_new_target, env, resolution.callee, nullptr);
                    mal_gc_callee_roots_end(vm, &ncr);
                    // Direct eval may splice a program and reallocate the function table
                    // while the compiled constructor runs. The stable index survives; the
                    // pre-call pointer does not.
                    function = mal_vm_function(vm, function_index);
#if MAL_REALMS
                    mal_vm_realm_switch_to(vm, saved_realm);
#endif
                    if (vm->completion.kind == MAL_COMPLETION_THROW ||
                        (function->is_derived_constructor &&
                            !mal_vm_check_derived_construct_result(vm, value))) {
                        completion = vm->completion;
                    } else {
                        completion = (MalCompletion) {
                            .kind = MAL_COMPLETION_NORMAL,
                            .value = mal_vm_compiled_construct_result(value, this_value),
                        };
                        mal_vm_construct_learn_receiver(
                            slack, this_value, completion.value);
                    }
                }
            } else if (vm->value_stack_size + resolution.arg_count > vm->value_stack_capacity) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Maximum call stack size exceeded");
                completion = vm->completion;
            } else {
                // Interpreted: marshal args, push a construct frame, run. The
                // RETURN handler performs the non-object→this substitution.
                i32 base = vm->value_stack_size;
                for (i32 i = 0; i < resolution.arg_count; i++) {
                    vm->value_stack[base + i] = resolution.args[i];
                }
                vm->value_stack_size = base + resolution.arg_count;

                i32 target_frame_count = vm->frame_count;
                if (mal_vm_push_function_frame(vm, function_index, env, this_value, resolution.arg_count, -1, -1)) {
                    vm->frames[vm->frame_count - 1].is_construct = true;
                    vm->frames[vm->frame_count - 1].callee = resolution.callee;
                    vm->frames[vm->frame_count - 1].new_target = effective_new_target;
                    mal_vm_dispatch_bytecode(
                        vm,
                        target_frame_count
#if MAL_REALMS
                        , saved_realm
#endif
                    );
                } else {
                    vm->value_stack_size = base;
                }
                completion = vm->completion;
            }
        }
    } else {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Value is not a constructor");
        completion = vm->completion;
    }

#if MAL_REALMS
    mal_vm_realm_switch_to(vm, saved_realm);
#endif
    free(resolution.owned_args);
#if MAL_PROFILE && MAL_PERF_STATS
    vm->profile_current_site_id = saved_profile_site;
#endif
    return completion;
}

// `new C(...)` with C itself as new.target, such as every regex literal: no proxy trap,
// bound target, or prototype from another new.target applies.
static __attribute__((noinline)) MalCompletion mal_vm_construct_native_self(
    MalVm *vm, MalValue callee, const MalValue *args, i32 arg_count,
    MalNativeFunctionCallback exact_callback
) {
    MalValue new_target = callee;
#if MAL_PROFILE && MAL_PERF_STATS
    i32 saved_profile_site = vm->profile_current_site_id;
#endif
    MalNativeFunctionObject *native_function = mal_value_to_native_function_object(callee);
    if (!mal_native_function_object_is_constructor(native_function)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Value is not a constructor");
        return vm->completion;
    }
#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, callee));
#endif
    MAL_PROFILE_NATIVE_CALL(vm, native_function);
    MalNativeFunctionCallback callback = exact_callback != nullptr
        ? exact_callback : mal_native_function_object_callback(native_function);
    MalCalleeRoots ncr;
    mal_gc_callee_roots_begin(vm, &ncr, mal_value_new_undefined(), new_target, callee, args, arg_count);
    vm->gc_native_frames++;
    MalValue value = callback(vm, mal_value_new_undefined(), args, arg_count, new_target, callee);
    vm->gc_native_frames--;
    mal_gc_callee_roots_end(vm, &ncr);
#if MAL_REALMS
    mal_vm_realm_switch_to(vm, saved_realm);
#endif
#if MAL_PROFILE && MAL_PERF_STATS
    vm->profile_current_site_id = saved_profile_site;
#endif
    return vm->completion.kind == MAL_COMPLETION_THROW
        ? vm->completion
        : (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = value};
}

// Both cases keep their frames out of line, so the dispatch needs none. It stays out of
// line itself, since its exported wrappers would otherwise copy it into every caller.
static __attribute__((noinline)) MalCompletion mal_vm_construct_with_native_target(MalVm *vm, MalValue callee, const MalValue *args, i32 arg_count, MalValue new_target, MalNativeFunctionCallback exact_callback) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return vm->completion;
    }
    if (new_target == callee && mal_value_is_native_function_object(callee)) {
        return mal_vm_construct_native_self(vm, callee, args, arg_count, exact_callback);
    }
    // A script function has no construct trap or bound target to resolve, so it takes
    // the direct path with its own index; that path sends a non-constructor back to
    // the general one for the TypeError.
    if (mal_value_is_function_object(callee)) {
#if MAL_PROFILE && MAL_PERF_STATS
        i32 saved_profile_site = vm->profile_current_site_id;
#endif
        MalCompletion completion = mal_vm_construct_direct_with_target(
            vm, mal_function_object_function_index(mal_value_to_function_object(callee)),
            callee, args, arg_count, new_target);
#if MAL_PROFILE && MAL_PERF_STATS
        vm->profile_current_site_id = saved_profile_site;
#endif
        return completion;
    }
    return mal_vm_construct_general(vm, callee, args, arg_count, new_target, exact_callback);
}

MalCompletion mal_vm_construct_value_with_target(MalVm *vm, MalValue callee, const MalValue *args, i32 arg_count, MalValue new_target) {
    return mal_vm_construct_with_native_target(vm, callee, args, arg_count, new_target, nullptr);
}

MalCompletion mal_vm_construct_exact_native(MalVm *vm, MalNativeFunctionCallback callback, MalValue callee, const MalValue *args, i32 arg_count, MalValue new_target) {
    return mal_vm_construct_with_native_target(vm, callee, args, arg_count, new_target, callback);
}

MalString *mal_vm_callable_name(MalVm *vm, MalValue callee) {
    if (mal_value_is_native_function_object(callee)) {
        return mal_native_function_object_name(mal_value_to_native_function_object(callee));
    }

    if (mal_value_is_bound_function_object(callee)) {
        // The bound function's initial display name is not preserved separately;
        // the configurable public `name` property is not a stable substitute.
        return mal_vm_callable_name(vm, mal_value_to_bound_function_object(callee)->target);
    }

    if (mal_value_is_function_object(callee)) {
        i32 index = mal_function_object_function_index(mal_value_to_function_object(callee));
        if (mal_vm_is_dynamic_function(index)) return mal_vm_dynamic_function_name(vm, index);
        i32 name_index = mal_vm_function(vm, index)->name_string_index;

        if (name_index >= 0 && name_index < vm->runtime_image->string_constant_count) {
            return mal_vm_string_constant(vm, name_index);
        }

        return mal_intrinsic_hot_ascii(vm, MAL_HOT_KEY_EMPTY);
    }

    return nullptr;
}

/**
 * Intern portable literal-shape descriptors into this VM's dense cache. Static
 * compiled output and the wire format carry the same portable table directly.
 * Keep this startup/splice-only path after the runtime's hot call machinery so
 * it does not perturb that code's layout.
 */
static void mal_vm_materialize_precompiled_literal_shapes(
    MalVm *vm, const MalRuntimeImage *program, i32 function_base, i32 string_base
) {
    for (i32 index = 0; index < program->precompiled_literal_shape_count; index++) {
        const MalPrecompiledLiteralShape *descriptor =
            &program->precompiled_literal_shapes[index];
        i32 function_index = descriptor->function_index + function_base;
        if (function_index < 0
            || function_index >= vm->runtime_image->function_count
            || descriptor->shape_cache_index < 0
            || descriptor->key_count < 1
            || descriptor->key_count > MAL_SHAPE_MAX_INLINE_SLOTS) {
            continue;
        }
        const MalFunction *function = mal_vm_function(vm, function_index);
        if (descriptor->shape_cache_index >= function->literal_shape_count) continue;
        MalShape **row = vm->literal_shape_cache[function_index];
        if (row != nullptr && row[descriptor->shape_cache_index] != nullptr) continue;

        MalString *keys[MAL_SHAPE_MAX_INLINE_SLOTS];
        bool valid = true;
        for (i32 key = 0; key < descriptor->key_count; key++) {
            i32 string_index = descriptor->key_string_indices[key] + string_base;
            if (string_index < 0
                || string_index >= vm->runtime_image->string_constant_count
                || vm->string_constant_atoms[string_index] == nullptr) {
                valid = false;
                break;
            }
            keys[key] = vm->string_constant_atoms[string_index];
        }
        if (!valid) continue;
        row = mal_vm_ensure_literal_shape_cache(vm, function_index);
        if (row != nullptr && row[descriptor->shape_cache_index] == nullptr) {
            row[descriptor->shape_cache_index] = mal_shape_from_string_keys(
                &vm->heap, keys, (u32) descriptor->key_count);
        }
    }
}
