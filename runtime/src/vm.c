#include "vm.h"

#include <limits.h>
#include <stdio.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>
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
#include "error_text.h"
#include "gc.h"
#include "generator_object.h"
#include "heap_string.h"
#include "intrinsics.h"
#include "leak_roots.h"
#include "map_object.h"
#include "module_data.h"
#include "module_loader.h"
#include "microtask.h"
#include "object_ops.h"
#include "promise_object.h"
#include "perf_stats.h"
#include "profile.h"
#include "proxy_object.h"
#include "set_object.h"
#include "text_buffer.h"
#include "value_ops.h"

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

void mal_vm_release_shaded_coroutine_buffer(MalVm *vm, MalValue *values) {
    if (values == nullptr) {
        return;
    }
    MalCoroutineBuffer *buffer = mal_coroutine_buffer_from_values(values);
    g_coroutine_buffer_releases++;
    for (usize i = 0; i < buffer->used; i++) {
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

// Reentrant call helpers keep argument vectors here across calls that may collect.
#define MAL_VALUE_STACK_CAPACITY (256 * 1024)

MalEnv *mal_env_new(MalVm *vm, MalEnv *parent, i32 function_index, i32 count) {
    MalEnv *env = mal_heap_alloc_uninitialized(
        &vm->heap, sizeof(MalEnv) + sizeof(MalValue) * (usize) count, MAL_HEAP_ENV);
    env->parent = parent;
    env->function_index = function_index;
    env->slot_count = count;
    for (i32 i = 0; i < count; i++) atomic_init(&env->slots[i], MAL_VALUE_UNDEFINED);
    return env;
}

// Bytes of C stack kept in reserve below the limit: a single compiled frame (its
// MalValue registers) plus the runtime helpers it may call before the next
// compiled-entry check. Generous — the stack is megabytes, so reserving this much
// costs nothing but prevents the deepest single level from overrunning.
#define MAL_NATIVE_STACK_MARGIN (512u * 1024u)

/* The stack grows down. Both the scan's high bound and the recursion limit must
 * come from the same thread stack; zero leaves that part of the guard disabled. */
static void mal_vm_init_stack_bounds(MalVm *vm) {
    vm->stack_limit = 0;
    vm->native_stack_top = 0;
#if defined(__APPLE__)
    pthread_t self = pthread_self();
    uptr top = (uptr) pthread_get_stackaddr_np(self);
    size_t size = pthread_get_stacksize_np(self);
    vm->native_stack_top = top;
    if (top != 0 && size != 0) vm->stack_limit = top - size + MAL_NATIVE_STACK_MARGIN;
#elif defined(__linux__)
    pthread_attr_t attr;
    if (pthread_getattr_np(pthread_self(), &attr) != 0) return;
    void *low = nullptr;
    size_t size = 0;
    int ok = pthread_attr_getstack(&attr, &low, &size);
    pthread_attr_destroy(&attr);
    if (ok != 0 || low == nullptr) return;
    vm->native_stack_top = (uptr) low + size;
    if (size != 0) vm->stack_limit = (uptr) low + MAL_NATIVE_STACK_MARGIN;
#endif
}

/** Set up GC and engine state before adopting the image. */
static void mal_vm_init_engine_state(MalVm *vm) {
    vm->compiled_state = nullptr;
    vm->dynamic_functions = nullptr;
    vm->dynamic_function_count = 0;
    vm->dynamic_function_capacity = 0;
    vm->dynamic_script_count = 0;
    vm->error_stack_marker = mal_value_new_undefined();
    memset(&vm->error_shapes, 0, sizeof vm->error_shapes);
    vm->error_callsite_marker = mal_value_new_undefined();
    vm->blob_url_store = mal_value_new_undefined();
    vm->node_cwd = mal_value_new_undefined();
    vm->node_cwd_epoch = 0;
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
    memset(vm->key_atom_cache, 0, sizeof(vm->key_atom_cache));
    memset(vm->name_atoms, 0, sizeof(vm->name_atoms));
    vm->semantic_epochs = (MalSemanticEpochs) {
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

static void mal_vm_adopt_program_image(MalVm *vm, const MalRuntimeImage *program) {
	if (program->initialize_generated_data != nullptr) {
        program->initialize_generated_data();
    }

    vm->program_image = program;
    vm->live_runtime_image = *program;
    // Realm initialization reads the policy, so it is fixed before any intrinsic exists.
    vm->engine_policy = program->engine_policy;
    vm->runtime_image = &vm->live_runtime_image;

    i32 function_count = program->function_count;
    vm->function_capacity = program->function_capacity > function_count ? program->function_capacity
        : function_count > 0 ? function_count : 1;
    i32 string_count = program->string_constant_count;
    vm->string_constant_cells = string_count == 0 ? nullptr : calloc((usize) string_count, sizeof(MalString));
    vm->string_constant_atoms = string_count == 0 ? nullptr : calloc((usize) string_count, sizeof(MalString *));
    vm->file_string_atoms = program->file_count == 0 ? nullptr :
        calloc((usize) program->file_count, sizeof(MalString *));
    if ((string_count != 0 && (vm->string_constant_cells == nullptr || vm->string_constant_atoms == nullptr)) ||
        (program->file_count != 0 && vm->file_string_atoms == nullptr)) abort();
    vm->call_entries = program->call_entries;
    vm->owns_call_entries = vm->call_entries == nullptr;
    if (vm->owns_call_entries) {
        MalCompiledFunction *entries = calloc((usize) vm->function_capacity, sizeof *entries);
        if (entries == nullptr) abort();
        for (i32 i = 0; i < function_count; i++) entries[i] = mal_function_call_entry(&program->functions[i]);
        vm->call_entries = entries;
    }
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

static void mal_vm_init_execution_state(MalVm *vm, const MalRuntimeImage *program) {
#if !MAL_REALMS
    vm->closure_metadata = (MalClosureMetadataPool) {0};
#endif
    vm->property_stub = nullptr;
    vm->inherited_property_stub = nullptr;
    vm->builtin_missing_rows = nullptr;
    vm->for_in_lists = nullptr;
#if MAL_NATIVE_FRAME_WALK
    vm->native_return = nullptr;
    vm->native_stack_text = nullptr;
    vm->native_boundary_polls = false;
#endif
    vm->launch = (MalHostLaunchContext) {0};
    vm->iterator_result_shape = nullptr;
    vm->read_result_shape = nullptr;
    memset(vm->arguments_shapes, 0, sizeof(vm->arguments_shapes));
    vm->uint8_set_from_result_shape = nullptr;
    vm->proxy_revocable_result_shape = nullptr;
    vm->data_descriptor_shape = nullptr;
    vm->accessor_descriptor_shape = nullptr;
    vm->regexp_instance_shape = nullptr;
    vm->regexp_exec_method = MAL_VALUE_EMPTY;
    vm->regexp_test_method = MAL_VALUE_EMPTY;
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
    vm->exact_script_call = nullptr;
    vm->global_capacity = program->global_count > 0 ? program->global_count : 1;
#if !MAL_REALMS
    vm->global_environment = (MalGlobalEnvironment) {0};
    vm->globals = malloc(sizeof(MalValue) * (usize) vm->global_capacity);
#endif
    vm->value_stack_capacity = MAL_VALUE_STACK_CAPACITY;
    vm->value_stack = malloc(sizeof(MalValue) * (usize) vm->value_stack_capacity);
    vm->value_stack_size = 0;
    vm->proxy_dispatch_depth = 0;
    mal_vm_init_stack_bounds(vm);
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

    vm->root_frame_head = nullptr;
#if MAL_PROFILE
#endif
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
    vm->event_resist_stop_key = MAL_VALUE_UNDEFINED;
    vm->async_hook_emit = nullptr;
    vm->node_v8_expose_gc = false;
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
#if MAL_REALMS
	vm->worker_module_url = nullptr;
#endif
    vm->errors_forwarded = false;
    vm->rejection_reasons_forwarded = false;
    vm->uncaught_reported = false;
    vm->resumed_async = nullptr;
}

static void mal_vm_init_language_state(MalVm *vm, const MalRuntimeImage *program) {
    vm->symbol_registry = (MalSymbolRegistry) {0};
    vm->private_names = (MalPrivateNames) {0};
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
    vm->module_loader = nullptr;
    vm->module_loader_state = MAL_VALUE_UNDEFINED;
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
    for (u32 i = 0; i < MAL_HOT_KEY_COUNT; i++) {
        vm->hot_intrinsic_keys[i] = nullptr;
    }
    vm->closure_metadata_shape = nullptr;
    for (u32 i = 0; i < MAL_ASCII_ATOM_CACHE_CAPACITY; i++) {
        vm->ascii_atom_cache[i] = (MalAsciiAtomCacheEntry) {0};
    }
    memset(vm->string_case_cache, 0, sizeof(vm->string_case_cache));
    memset(vm->zone_spans, 0, sizeof(vm->zone_spans));
    vm->recent_day.day = 0;
    vm->iterated_class.prototype = nullptr;
    vm->proxy_revoke_shape = nullptr;
    vm->segment_data_shapes[false] = vm->segment_data_shapes[true] = nullptr;
    for (u32 i = 0; i < MAL_STATIC_SLOT_CACHE_CAPACITY; i++) {
        vm->static_slot_cache[i] = (MalStaticSlotCacheEntry) {0};
    }
    vm->regexp_templates = nullptr;
    vm->static_load_sites = nullptr;
    vm->node_stream_caches = nullptr;
    vm->node_emit_loads = nullptr;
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

/* What the mapping of a VM has in front of it: its length and the isolate's bytes. */
static usize mal_vm_bytes_before(const MalRuntimeImage *program) {
    const usize page = (usize) sysconf(_SC_PAGESIZE);
    return (sizeof(usize) + (usize) program->isolate_bytes + page - 1) / page * page;
}

/* `length` zeroed bytes with byte `before` at MAL_VM_ADDRESS_LOW, or null. */
static byte *mal_vm_map(usize before, usize length) {
#ifdef __APPLE__
    // The addresses before 0x70 << 32 are the program's, the shared libraries' and the GPU's, so
    // this is the first of these places, and free unless there is a VM already.
    byte *likely = (byte *) (((uptr) 0x70 << 32 | MAL_VM_ADDRESS_LOW) - before);
#else
    byte *likely = nullptr;
#endif
    byte *bytes = mmap(likely, length, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0);
    if (bytes == MAP_FAILED) return nullptr;
    if (bytes == likely) return bytes;
    // One address in each 4 GB will do. Where the system puts a mapping by itself is in the range
    // that this processor has, and as random as it makes that.
    for (uptr high = (uptr) bytes >> 32; high > 0 && high < 1 << 16;) {
        munmap(bytes, length);
        byte *wanted = (byte *) ((high << 32 | MAL_VM_ADDRESS_LOW) - before);
        bytes = mmap(wanted, length, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANON, -1, 0);
        if (bytes == wanted) return bytes;
        if (bytes == MAP_FAILED) return nullptr;
#ifdef __APPLE__
        // It is the first room above `wanted`, past all that a process can't have.
        const uptr next = (uptr) bytes >> 32;
        high = next > high ? next : high + 1;
#else
        // Mappings start at the top.
        high--;
#endif
    }
    munmap(bytes, length);
    return nullptr;
}

MalVm *mal_vm_allocate(const MalRuntimeImage *program, usize size) {
    // Sizes what the image keeps per isolate.
    if (program->initialize_generated_data != nullptr) program->initialize_generated_data();
    const usize before = mal_vm_bytes_before(program);
    if (size > SIZE_MAX - before) return nullptr;
    byte *bytes = mal_vm_map(before, before + size);
    if (bytes == nullptr) return nullptr;
    *(usize *) bytes = before + size;
    __lsan_register_root_region(bytes, before + size);
    return (MalVm *) (bytes + before);
}

void mal_vm_release(MalVm *vm, const MalRuntimeImage *program) {
    byte *bytes = (byte *) vm - mal_vm_bytes_before(program);
    const usize length = *(usize *) bytes;
    __lsan_unregister_root_region(bytes, length);
    munmap(bytes, length);
}

MAL_RARELY_RUN void mal_vm_init(MalVm *vm, const MalRuntimeImage *program) {
	mal_isolate_claim_sole();
	vm->isolate = &mal_isolate;
	mal_vm_init_engine_state(vm);
	mal_vm_adopt_program_image(vm, program);
	mal_vm_init_execution_state(vm, program);
	mal_vm_init_language_state(vm, program);
	// Register image-specific roots and state after the VM can allocate and collect.
	if (program->initialize_isolate != nullptr) program->initialize_isolate(vm);
}

MalValue mal_vm_cjs_require(MalVm *vm, i32 id) {
    return mal_vm_cjs_require_wrapper(vm, id, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED,
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, false, nullptr);
}

bool mal_vm_cjs_add_child(MalVm *vm, MalValue parent, MalValue child, bool cached) {
    if (!mal_value_is_object(parent)) return true;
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

void mal_vm_cjs_remove_child(MalVm *vm, MalValue parent, MalValue child) {
    if (!mal_value_is_object(parent)) return;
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

/** The fields of a module that comes from a file, with the `paths` that the loader adds to its own. */
#define MAL_CJS_MODULE_FIELDS 8

static MalObject *mal_vm_cjs_new_object(MalVm *vm, u8 fields) {
    return mal_object_new_reserved(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]), fields);
}

MalValue mal_vm_cjs_new_module(
    MalVm *vm, MalValue filename, MalValue dirname, MalValue parent, bool main, u8 export_count) {
    MalValue roots[] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool has_path = !mal_value_is_undefined(filename);
    // Every reader of the module goes through this object, so its fields belong in its cell.
    roots[1] = mal_value_from_object(mal_vm_cjs_new_object(vm, export_count));
    MalObject *module = mal_vm_cjs_new_object(vm, has_path ? MAL_CJS_MODULE_FIELDS : 1);
    roots[0] = mal_value_from_object(module);
#if MAL_REALMS
    if (vm->module_loader != nullptr)
        mal_object_set_prototype(module, mal_value_to_object(mal_module_loader_value(vm, MAL_MODULE_LOADER_PROTOTYPE)));
#endif
    MalPropertyFlags visible = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
    if (has_path) {
        MalValue module_id = main ? mal_value_from_string(mal_intrinsic_ascii(vm, ".")) : filename;
        mal_intrinsic_define_data(vm, module, "id", module_id, visible);
        mal_intrinsic_define_data(vm, module, "path", dirname, visible);
    }
    mal_object_set(module, mal_intrinsic_string_key(vm, (const byte *) "exports"), roots[1]);
    if (has_path) {
        mal_intrinsic_define_data(vm, module, "filename", filename, visible);
        mal_intrinsic_define_data(vm, module, "loaded", MAL_VALUE_FALSE, visible);
        mal_intrinsic_define_data(vm, module, "parent", main ? MAL_VALUE_NULL : parent,
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
        MalValue children = mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0));
        mal_intrinsic_define_data(vm, module, "children", children, visible);
    }
    mal_gc_unroot(&root);
    return roots[0];
}

MalValue mal_vm_cjs_require_wrapper(MalVm *vm, i32 id, MalValue wrapper, MalValue filename,
    MalValue dirname, MalValue parent, bool main, const MalModuleDataImage *image) {
    if (id < 0 || id >= vm->runtime_image->cjs_module_count) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "invalid CommonJS module id");
        return mal_value_new_undefined();
    }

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
    const MalFunction *function = mal_vm_function(vm, vm->runtime_image->cjs_module_function_indices[id]);
    args[Module] =
        mal_vm_cjs_new_module(vm, filename, dirname, parent, main, function->constructor_slot_reserve);
    args[Exports] = mal_object_get_own(mal_value_to_object(args[Module]), exports_key).desc.value;
    bool has_path = !mal_value_is_undefined(filename);
    if (!mal_vm_cjs_add_child(vm, parent, args[Module], false)) {
        mal_gc_unroot(&args_span);
        return MAL_VALUE_UNDEFINED;
    }
    slot->module_object = args[Module];
    slot->loaded = true;
#if MAL_REALMS
    if (has_path && vm->module_loader != nullptr) vm->module_loader->enter(vm, filename, args[Module]);
#endif

    bool prepared = false;
    if (image != nullptr && vm->completion.kind != MAL_COMPLETION_THROW) {
        if (image->kind == MAL_MODULE_IMAGE_REPLACE_EXPORTS) {
            MalObject *module = mal_value_to_object(args[Module]);
            MalPropertyLookup exports = mal_object_get_own(module, exports_key);
            // An observer can replace the exports property before the original assignment.
            if (exports.present && exports.desc.flags == (MAL_PROPERTY_WRITABLE |
                    MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE)) {
                prepared = true;
                args[Exports] = mal_module_data_image(vm, image, MAL_VALUE_UNDEFINED, nullptr, 0);
                if (vm->completion.kind != MAL_COMPLETION_THROW &&
                        !mal_object_set(module, exports_key, args[Exports])) abort();
            }
        } else if (image->kind == MAL_MODULE_IMAGE_INITIALIZE_EXPORTS) {
            prepared = mal_module_data_try_exports(vm, image, args[Exports], nullptr, 0);
        }
    }
    if (!prepared) {
        MAL_OPERATION_PROGRAM_CALL(vm, wrapper,
            function->compiled(
                args[Exports], 5, args, mal_value_new_undefined(), nullptr,
                wrapper, nullptr, vm
            ));
    }
    if (has_path && vm->completion.kind != MAL_COMPLETION_THROW) {
        MalKey loaded_key = mal_intrinsic_string_key(vm, "loaded");
        if (!mal_vm_set_property(vm, args[Module], loaded_key, MAL_VALUE_TRUE, args[Module])
            && vm->completion.kind != MAL_COMPLETION_THROW)
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot assign to module.loaded");
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        // Node removes a module whose evaluation failed. A later require must run
        // a fresh module object rather than return this attempt's partial exports.
        slot->module_object = mal_value_new_undefined();
        slot->loaded = false;
#if MAL_REALMS
        if (has_path && vm->module_loader != nullptr) vm->module_loader->drop(vm, filename);
#endif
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
    // mal_fiber_destroy); the main fiber borrowed the VM's buffers, so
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
    mal_vm_release_ancestry(vm);
    if (vm->builtin_missing_rows != nullptr)
        for (u32 row = 0; row < MAL_BUILTIN_MISSING_ROW_COUNT; row++)
            mal_object_unwatch_own_data(&vm->builtin_missing_rows[row].key);
    free(vm->builtin_missing_rows);
    free(vm->for_in_lists);
    free(vm->value_stack);
#if !MAL_REALMS
    free(vm->global_environment.bindings);
    free(vm->globals);
#endif
    free(vm->cjs_registry);
    if (vm->owns_call_entries) free((MalCompiledFunction *) vm->call_entries);

    free(vm->string_constant_atoms);
    free(vm->string_constant_cells);
    free(vm->file_string_atoms);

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
    mal_private_names_free(&vm->private_names);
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
    mal_vm_detach_entry_stack_limit(vm);
}

static i32 mal_vm_grown_capacity(i32 capacity, i32 needed) {
    i64 grown = (i64) capacity * 2;
    if (grown < needed) grown = needed;
    return grown > INT32_MAX ? needed : (i32) grown;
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
    // Static scripts use signed file indices. Slot reuse must preserve distinct script identities.
    code->script_id = (u64) INT32_MAX + ++vm->dynamic_script_count;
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

MalCallable *mal_vm_create_callable(MalVm *vm, i32 function_index) {
    (void) vm;
    MalCallable *callable = malloc(sizeof(MalCallable));
    callable->function_index = function_index;
    return callable;
}

void mal_vm_free_callable(MalCallable *callable) {
    free(callable);
}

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
    const MalShape *shape = mal_object_shape(constructor);
    MalTable *table = mal_object_overflow(constructor);
    if (shape->inline_count != 0) {
        if (mal_vm_try_constructor_prototype_shape(vm, constructor, out)) return true;
    } else if (table != nullptr) {
        for (usize i = 0; i < countof(heap->constructor_prototype_rows); i++) {
            u8 flags;
            if (mal_table_named_hint_read(table, heap->constructor_prototype_rows[i],
                    mal_value_from_string(atom), out, &flags)) {
                if (flags & MAL_PROPERTY_ACCESSOR) return false;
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

MAL_RARELY_RUN void mal_vm_report_unhandled_rejections(MalVm *vm) {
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
            bool forwarded = vm->errors_forwarded;
            if (!forwarded && !vm->host_node && vm->handle_uncaught == nullptr) {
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

static void mal_vm_throw_entry_reason(MalVm *vm, void *data, MalValue reason, bool rejected) {
    (void) data;
    (void) rejected;
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = reason};
}

static void mal_vm_call_image_entry(MalVm *vm, MalCallable *callable);

void mal_vm_run(MalVm *vm, MalCallable *callable) {
    bool module_entry = vm->runtime_image->module_entry;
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
    MalValue entry_this = mal_vm_callee_this(vm, entry, MAL_VALUE_UNDEFINED);
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = MAL_VALUE_UNDEFINED};
    MalValue value = MAL_OPERATION_PROGRAM_CALL(vm, MAL_VALUE_UNDEFINED,
        entry->compiled(
            entry_this, 0, nullptr, MAL_VALUE_UNDEFINED, nullptr, MAL_VALUE_UNDEFINED, nullptr, vm
        ));
    // A top-level-await module returns a promise whose rejection fails the run.
    if (entry->kind == MAL_FUNCTION_KIND_ASYNC) vm->entry_async_promise = value;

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
    const MalFunction *function = mal_vm_function(vm, suspended->function_index);

    // SATB resume seam (concurrent cycle): a suspended coroutine's frame is heap
    // state; resuming migrates it to root state.
    // Shade its current register/arg values into the snapshot BEFORE the resume
    // delivers the sent value / runs the body, or a value published from a
    // coroutine register into an already-black object would be lost (the
    // root-migration window). A released frame has no snapshot to shade.
    if (vm->isolate->gc_marking_active && suspended->function != nullptr) {
        suspended->function = function;
        mal_gc_satb_shade_frame(suspended);
    }

#if MAL_REALMS
    // A resume has no caller seam to cross into the coroutine's realm, so enter it
    // here from the frame's stamped realm and restore the resumer's realm afterwards.
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, suspended->realm);
#endif

    if (!mal_vm_enter_compiled_coroutine(vm, owner, activation, function, sent_value, resume_mode) &&
        owner->type == MAL_HEAP_ASYNC_FUNCTION_STATE) {
        // Termination can bypass async settlement, which releases the snapshot.
        // Completed activations have no finalizer that could release it.
        mal_async_function_release_frame(vm, (MalAsyncFunctionState *) owner);
        mal_heap_cell_owns_nothing(owner);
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
    bool poll_entries = vm->runtime_image != nullptr &&
        (vm->runtime_image->compiled_entry_polls || vm->runtime_image->conservative_stack_roots);
    atomic_store_explicit(
        &vm->isolate->stack_poll_limits, poll_entries ? &vm->stack_poll_limits : nullptr,
        memory_order_release);
    mal_stack_poll_limits_set(&vm->stack_poll_limits, vm->stack_limit, mal_gc_loop_boundary(vm));
    // Recheck after resetting both words, so a concurrent request keeps its next poll. The
    // fence keeps this load behind those stores, which may have overwritten the request.
    atomic_thread_fence(memory_order_seq_cst);
    if (poll_entries && mal_vm_gc_poll_requested(vm))
        mal_stack_poll_limits_set(&vm->stack_poll_limits, UINTPTR_MAX, 0);
}

void mal_vm_detach_entry_stack_limit(MalVm *vm) {
    MalIsolateLocals *isolate = vm->isolate;
    MalStackPollLimits *expected = &vm->stack_poll_limits;
    if (!atomic_compare_exchange_strong(&isolate->stack_poll_limits, &expected, nullptr)) return;
    while (atomic_load(&isolate->stack_poll_requests) != 0) {
    }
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

MalValue mal_vm_leave_with_result(MalVm *vm, MalValue result) {
    MalRootSpan span;
    mal_gc_root(&span, &result, 1);
    bool alive = mal_vm_leave_compiled_limit(vm);
    mal_gc_unroot(&span);
    return alive ? result : MAL_VALUE_UNDEFINED;
}

__attribute__((cold, noinline)) MalValue mal_vm_poll_returned_slow(MalVm *vm, MalValue result) {
    // A builtin with unrooted values keeps the collector off, so its request stays
    // pending and every call it makes would take the whole service for nothing.
    return vm->gc_native_frames != 0 ? result : mal_vm_leave_with_result(vm, result);
}

#if MAL_OPERATION_ASSERTIONS

// A safepoint may switch fibers while the suspended C stack still owns scopes.
static _Thread_local MalOperationScope *unbound_operation_scope;

static MalOperationScope **mal_operation_scope_head(void) {
    return mal_current_fiber == nullptr ? &unbound_operation_scope : &mal_current_fiber->operation_scope;
}

static __attribute__((noreturn)) void mal_operation_claim_failed(
    const MalOperationScope *scope, const char *reason, int32_t operand
) {
    fprintf(stderr, "maligator runtime contract: %s%s %s", scope->claim->name,
        scope->primitive ? " (primitive refinement)" : "", reason);
    if (operand >= 0) fprintf(stderr, " (operand %d)", operand);
    fputc('\n', stderr);
    abort();
}

static unsigned mal_operation_operand_use(MalOperationUses use, int32_t operand) {
    unsigned index = (unsigned) operand;
    if (index < use.prefix) return use.bits[index];
    if (use.repeat == 0) return 0;
    return use.bits[use.prefix + (index - use.prefix) % use.repeat];
}

static MalValue mal_operation_operand(const MalOperationScope *scope, int32_t index) {
    if (scope->receiver != nullptr)
        return index == 0 ? *scope->receiver : scope->operands[index - 1];
    return scope->operands[index];
}

static bool mal_operation_has_primitive_inputs(const MalOperationScope *scope) {
    for (int32_t index = 0; index < scope->count; index++) {
        if (!(mal_operation_operand_use(scope->use, index) & MAL_OPERATION_CONVERTS)) continue;
        MalValue value = mal_operation_operand(scope, index);
        if (mal_value_is_object(value) || mal_value_is_bigint(value) || mal_value_is_symbol(value))
            return false;
    }
    return true;
}

void mal_operation_scope_begin(
    MalOperationScope *scope, MalVm *vm, const MalOperationClaim *claim,
    const MalValue *operands, int32_t count, const MalValue *receiver
) {
    MalOperationScope **head = mal_operation_scope_head();
    *scope = (MalOperationScope) {
        .vm = vm, .claim = claim, .head = head, .parent = *head,
        .operands = operands, .count = count + (receiver != nullptr), .receiver = receiver,
        .allocation_epoch = mal_heap_allocation_epoch(), .flags = claim->flags, .use = claim->use,
    };
    if (claim->refines && mal_operation_has_primitive_inputs(scope)) {
        scope->primitive = true;
        scope->flags = claim->primitive_flags;
        scope->use = claim->primitive_use;
    }
    *head = scope;
}

void mal_operation_scope_end(MalOperationScope *scope) {
    if (*scope->head != scope || scope->program_entries != 0) abort();
    *scope->head = scope->parent;
    bool pending = scope->vm->completion.kind == MAL_COMPLETION_THROW;
    if ((scope->flags & MAL_OPERATION_ALWAYS_THROWS) && !pending)
        mal_operation_claim_failed(scope, "returned without its required exception", -1);
    if ((scope->flags & MAL_OPERATION_NO_EXCEPTION) && pending)
        mal_operation_claim_failed(scope, "left an unexpected exception", -1);
}

static void mal_operation_check_operand(
    const MalOperationScope *scope, MalValue value, MalOperationUseBit action, const char *reason
) {
    int32_t offending = -1;
    bool elsewhere = false;
    for (int32_t index = 0; index < scope->count; index++) {
        unsigned use = mal_operation_operand_use(scope->use, index);
        if (mal_operation_operand(scope, index) != value) {
            elsewhere |= (use & action) != 0;
            continue;
        }
        // An identity alone cannot tell which argument supplied a multiply passed object.
        if (use & action) return;
        if (offending < 0) offending = index;
    }
    // Nor can it tell a called operand from a function found through another one: an
    // iterator method, a getter or a hook of an operand the operation may call into can
    // be the very object a second operand passes.
    if (action == MAL_OPERATION_CALLS && elsewhere) return;
    if (offending >= 0 && mal_heap_cell_allocation_epoch(mal_value_to_heap(value)) <= scope->allocation_epoch)
        mal_operation_claim_failed(scope, reason, offending);
}

MalValue mal_operation_scope_result(const MalOperationScope *scope, MalValue result) {
    if (scope->vm->completion.kind == MAL_COMPLETION_THROW || !mal_value_is_object(result))
        return result;
    if (scope->claim->fresh && mal_heap_cell_allocation_epoch(mal_value_to_heap(result)) <= scope->allocation_epoch) {
        int32_t operand = 0;
        while (operand < scope->count && mal_operation_operand(scope, operand) != result) operand++;
        mal_operation_claim_failed(scope, "returned a pre-existing object as fresh",
            operand < scope->count ? operand : -1);
    }
    mal_operation_check_operand(scope, result, MAL_OPERATION_RETURNS, "returned an undeclared operand");
    return result;
}

void mal_operation_assert_allowed(MalVm *vm, MalOperationAssertion action) {
    for (const MalOperationScope *scope = *mal_operation_scope_head(); scope != nullptr; scope = scope->parent) {
        if (scope->vm == vm && (scope->flags & action))
            mal_operation_claim_failed(scope, action == MAL_OPERATION_NO_COLLECTION
                ? "entered the collector" : "entered program code", -1);
    }
}

static void mal_operation_check_current_operands(
    MalVm *vm, MalValue value, MalOperationUseBit action, const char *reason
) {
    if (!mal_value_is_object(value)) return;
    for (const MalOperationScope *scope = *mal_operation_scope_head(); scope != nullptr; scope = scope->parent) {
        // Effects still propagate across a program entry. Direct operand use stops there.
        if (scope->program_entries != 0) break;
        if (scope->vm == vm) mal_operation_check_operand(scope, value, action, reason);
    }
}

void mal_operation_convert(MalVm *vm, MalValue value) {
    mal_operation_check_current_operands(vm, value, MAL_OPERATION_CONVERTS, "converted an undeclared operand");
}

MalOperationScope *mal_operation_program_enter(MalVm *vm, MalValue callee, bool script) {
    if (script) mal_operation_assert_allowed(vm, MAL_OPERATION_NO_REENTRY);
    mal_operation_check_current_operands(vm, callee, MAL_OPERATION_CALLS, "called an undeclared operand");
    MalOperationScope *scope = *mal_operation_scope_head();
    if (scope != nullptr) scope->program_entries++;
    return scope;
}

void mal_operation_program_leave(MalOperationScope **boundary) {
    if (*boundary != nullptr) (*boundary)->program_entries--;
}
#endif

__attribute__((cold, noinline)) bool mal_vm_enter_compiled_limit(MalVm *vm) {
    if (mal_vm_native_stack_address() < vm->stack_limit) {
        mal_vm_throw_stack_overflow(vm);
        return false;
    }
    return mal_vm_leave_compiled_limit(vm);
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
    trace->native_addresses = false;
    trace->async_parent = nullptr;
    trace->frame_skip = 0;
    trace->frame_limit = 0;
    return trace;
}

#if MAL_NATIVE_FRAME_WALK
static pthread_once_t g_compiled_frames_once = PTHREAD_ONCE_INIT;
static MalCompiledFrameDesc *g_compiled_frames;
static usize g_compiled_frame_count;
static uptr g_construct_text_start;
static uptr g_construct_text_end;

#if defined(__APPLE__)
// The header of the image that this code is in, from the linker. `dladdr` finds it as well, but
// also looks through all symbols for the nearest one.
extern const struct mach_header_64 __dso_handle;
#else
extern const char __start_mal_construct_text[] __attribute__((weak));
extern const char __stop_mal_construct_text[] __attribute__((weak));
extern MalCompiledFrameDesc __start_mal_js_frames[] __attribute__((weak));
extern MalCompiledFrameDesc __stop_mal_js_frames[] __attribute__((weak));
#endif

/* Without the sections a walk finds no compiled frames. */
static void mal_compiled_frames_load(void) {
#if defined(__APPLE__)
    const struct mach_header_64 *header = &__dso_handle;
    unsigned long size = 0;
    const u8 *text = getsectiondata(header, "__TEXT", "__mal_construct", &size);
    if (text != nullptr) {
        g_construct_text_start = (uptr) text;
        g_construct_text_end = (uptr) text + size;
    }
    g_compiled_frames = (MalCompiledFrameDesc *) getsectiondata(header, "__DATA", "__mal_frames", &size);
    g_compiled_frame_count = g_compiled_frames == nullptr ? 0 : size / sizeof *g_compiled_frames;
#else
    g_construct_text_start = (uptr) __start_mal_construct_text;
    g_construct_text_end = (uptr) __stop_mal_construct_text;
    g_compiled_frames = __start_mal_js_frames;
    g_compiled_frame_count = g_compiled_frames == nullptr
        ? 0 : (usize) (__stop_mal_js_frames - __start_mal_js_frames);
#endif
}

static uptr mal_vm_running_stack_top(const MalVm *vm) {
    const MalFiber *fiber = vm->current_fiber;
    if (fiber != nullptr && fiber->stack_base != nullptr) {
        return (uptr) fiber->stack_base + fiber->stack_size;
    }
    return vm->native_stack_top != 0 ? vm->native_stack_top : UINTPTR_MAX;
}

static bool mal_vm_returns_to_construct(uptr return_address) {
    return return_address > g_construct_text_start && return_address < g_construct_text_end;
}

typedef struct MalWalkedFrame {
    /** The activation as of the walk. */
    MalNativeFrame row;
    bool constructor;
} MalWalkedFrame;

/*
 * The live record in the frame at `caller`, whose callee's frame is at `frame`, or
 * nullptr when no code that keeps records owns it. Every frame is asked, the runtime's
 * own too, so the record has to be in its place: a search through a frame would also
 * find a descriptor and a frame pointer that an earlier walk left side by side there.
 */
static __attribute__((no_sanitize("address", "thread"))) const MalExecutorFrameRecord *mal_compiled_frame_record(
    uptr frame, uptr caller
) {
    for (usize index = 0; index < g_compiled_frame_count; index++) {
        const MalCompiledFrameDesc *desc = &g_compiled_frames[index];
        const i32 offset = __atomic_load_n(&desc->record_offset, __ATOMIC_RELAXED);
        const MalExecutorFrameRecord *record = (const MalExecutorFrameRecord *) (caller + (uptr) (intptr_t) offset);
        if (offset != 0 && (uptr) record > frame && record->frame == caller &&
            ((uptr) record->desc & ~MAL_NATIVE_CONSTRUCTOR_FRAME) == (uptr) desc) return record;
    }
    return nullptr;
}

/* A walk over the running stack's compiled frames that its reader resumes chunk by
 * chunk, so a reader that needs the innermost few never visits the rest. */
typedef struct MalCompiledFrameWalk {
    /** The frame whose caller the walk examines next; zero before the first chunk. */
    uptr frame;
    uptr top;
    MalVm *vm;
    /** The last address that it looked up, which is the first one of the next frame. */
    uptr returned_to;
    /** What was there, or nothing for code of the runtime. */
    const MalNativeReturn *found;
    bool ended;
} MalCompiledFrameWalk;

static MalCompiledFrameWalk mal_compiled_frame_walk_start(MalVm *vm) {
    return (MalCompiledFrameWalk) {.top = mal_vm_running_stack_top(vm), .vm = vm};
}

static inline const MalNativeReturn *mal_vm_native_return(MalCompiledFrameWalk *walk, uptr address) {
    if (address != walk->returned_to) {
        walk->returned_to = address;
        walk->found = walk->vm->native_return == nullptr ? nullptr : walk->vm->native_return(walk->vm, address);
    }
    return walk->found;
}

/* Whether the function that returns to `address` runs for a `new`, which the runtime or
 * compiled code made. */
static bool mal_vm_called_by_new(MalCompiledFrameWalk *walk, uptr address) {
    if (mal_vm_returns_to_construct(address)) return true;
    const MalNativeReturn *caller = mal_vm_native_return(walk, address);
    return caller != nullptr && caller->constructs;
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
    const uptr top = walk->top;
    // Another walk may have run since the last chunk.
    walk->returned_to = 0;
    pthread_once(&g_compiled_frames_once, mal_compiled_frames_load);
    const MalNativeCallPosition *position = walk->vm->isolate->native_call_position;
    while (position != nullptr && position->helper_frame < frame) position = position->previous;
    while (count < capacity) {
        const uptr *link = (const uptr *) frame;
        uptr caller = link[0];
        if (caller <= frame || caller >= top || (caller & (sizeof(uptr) - 1)) != 0) {
            walk->ended = true;
            break;
        }
        const MalNativeReturn *native = mal_vm_native_return(walk, link[1]);
        const MalExecutorFrameRecord *record;
        if (native != nullptr) {
            // The frames that a trace leaves out include the one a shared call makes, whose
            // caller is the function itself.
            if (!mal_native_frame_hidden(&native->frame)) {
                out[count++] = (MalWalkedFrame) {
                    .row = native->frame,
                    .constructor = mal_vm_function(walk->vm, native->frame.code_index)->is_class_constructor,
                };
                if (position != nullptr && position->helper_frame == frame && position->entry != 0)
                    out[count - 1].row.position_entry = position->entry;
                out[count - 1].constructor |= mal_vm_called_by_new(walk, ((const uptr *) caller)[1]);
            }
        } else if ((record = mal_compiled_frame_record(frame, caller)) != nullptr) {
            out[count++] = (MalWalkedFrame) {
                .row = record->row,
                .constructor = ((uptr) record->desc & MAL_NATIVE_CONSTRUCTOR_FRAME) != 0 ||
                    mal_vm_called_by_new(walk, ((const uptr *) caller)[1]),
            };
        }
        if (position != nullptr && position->helper_frame == frame) position = position->previous;
        frame = caller;
    }
    walk->frame = frame;
    return count;
}

// Sanitizers have no shadow for a frame record, and the store has to reach the epilogue's load.
__attribute__((noinline, no_sanitize("address", "thread"))) void mal_vm_return_to_handler(MalVm *vm, void *frame) {
    volatile uptr *record = frame;
    const MalNativeReturn *caller = vm->native_return == nullptr ? nullptr : vm->native_return(vm, record[1]);
    if (caller != nullptr && caller->handler != 0) record[1] = caller->handler;
}

#if MAL_PROFILE
usize mal_vm_profile_frames(MalVm *vm, MalProfileFrame *frames, usize capacity, u32 *total) {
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
        if (next_native == native_count) break;
        const MalNativeFrame *frame = &native[next_native++].row;
        if (mal_native_frame_hidden(frame)) continue;
        i32 position = mal_vm_native_frame_pos_id(vm, frame);
        if (count < capacity) frames[count++] = (MalProfileFrame) {
            .function_index = frame->function_index,
            .position_id = position,
        };
        visible++;
    }
    if (total != nullptr) *total = visible;
    return count;
}
#endif
#endif

bool mal_vm_innermost_compiled_frame(MalVm *vm, MalNativeFrame *out) {
#if MAL_NATIVE_FRAME_WALK
    MalWalkedFrame frames[16];
    MalCompiledFrameWalk walk = mal_compiled_frame_walk_start(vm);
    usize count = mal_vm_walk_compiled_frames(&walk, frames, sizeof frames / sizeof frames[0]);
    for (usize index = 0; index < count; index++) {
        if (mal_native_frame_hidden(&frames[index].row)) continue;
        *out = frames[index].row;
        return true;
    }
#endif
    return false;
}

i32 mal_vm_innermost_compiled_function(MalVm *vm) {
    MalNativeFrame frame;
    return mal_vm_innermost_compiled_frame(vm, &frame) ? frame.function_index : -1;
}

i32 mal_vm_innermost_function(MalVm *vm) {
    return mal_vm_innermost_compiled_function(vm);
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
    bool defer_inline_frames;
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
static __attribute__((noinline)) i32 mal_stack_capture_expanded_count(
    MalStackCapture *capture, i32 function_index, i32 pos_id, i32 *skipped
) {
    const MalRuntimeImage *image = mal_vm_function_image(capture->vm, function_index);
    i32 logical = 0;
    i32 through_skip = 0;
    for (i32 guard = 0; guard < 100000; guard++) {
        MalSourcePos position;
        bool positioned = mal_image_source_position(image, pos_id, &position);
        bool inlined = positioned && mal_vm_position_inlined(image, &position);
        i32 current = inlined ? position.inlined_function_index : function_index;
        const MalFunction *function = mal_vm_function(capture->vm, current);
        if (!mal_vm_stack_frame_visible(image, function, positioned)) break;
        if (positioned && position.initializer != MAL_STACK_INITIALIZER_NONE) logical++;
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

static inline bool mal_stack_capture_visible(MalVm *vm, i32 function_index, i32 pos_id) {
    // A valid source position guarantees that this record shows at least
    // one logical frame. The formatter already expands and limits them.
    const MalRuntimeImage *image = vm->runtime_image;
    if (pos_id >= 0 && pos_id < image->source_position_count) return true;
    return mal_vm_stack_frame_visible(image, mal_vm_function(vm, function_index), false);
}

static inline i32 mal_stack_capture_shown(
    MalStackCapture *capture, i32 function_index, i32 pos_id, i32 *skipped
) {
    if (!capture->defer_inline_frames)
        return mal_stack_capture_expanded_count(capture, function_index, pos_id, skipped);
    *skipped = 0;
    return mal_stack_capture_visible(capture->vm, function_index, pos_id);
}

/* The trace's head carries the skip, which only the first record that shows frames can end. */
static void mal_stack_capture_count(MalStackCapture *capture, i32 shown, i32 skipped) {
    if (skipped > 0) capture->trace->frame_skip = skipped;
    capture->shown += shown;
}

static bool mal_stack_capture_record(MalStackCapture *capture, i32 function_index, i32 pos_id, bool constructor) {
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
        .constructor = constructor,
    };
    mal_stack_capture_count(capture, shown, skipped);
    return true;
}

static bool mal_stack_capture_native(MalStackCapture *capture, const MalNativeFrame *frame, bool constructor) {
    if (mal_native_frame_hidden(frame)) return true;
    return mal_stack_capture_record(capture, frame->function_index, mal_vm_native_frame_pos_id(capture->vm, frame), constructor);
}

static bool mal_stack_capture_synchronous(MalStackCapture *capture) {
#if MAL_NATIVE_FRAME_WALK
    MalVm *vm = capture->vm;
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
        if (next_native == native_count) break;
        MalWalkedFrame *frame = &native[next_native++];
        if (!mal_stack_capture_native(capture, &frame->row, frame->constructor)) return false;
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
        MalStackFrameRecord record = {
            .function_index = parent_frame->function_index,
            .pos_id = mal_function_position_entry_id(
                function, parent_frame->compiled_suspend_position_entry - 1),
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

#if MAL_NATIVE_FRAME_WALK
static inline u32 mal_stack_return_offset(MalNativeTextRange text, uptr address) {
    uptr offset = address - text.start;
    return offset != 0 && offset <= text.size ? (u32) offset : 0;
}

/* A shallow native stack fits without identifying any frames. If it does not, the
 * eager walk stops at the requested number of visible frames rather than scanning
 * arbitrarily far. Portable and suspended frames need their live records. */
static __attribute__((noinline, no_sanitize("address", "thread"))) bool mal_stack_capture_addresses(
    MalStackCapture *capture
) {
    MalVm *vm = capture->vm;
    if (vm->native_stack_text == nullptr || vm->resumed_async != nullptr) return false;
    const MalNativeTextRange text = vm->native_stack_text();
    if (text.size == 0) return false;
    pthread_once(&g_compiled_frames_once, mal_compiled_frames_load);
    for (usize i = 0; i < g_compiled_frame_count; i++) {
        if (__atomic_load_n(&g_compiled_frames[i].record_offset, __ATOMIC_RELAXED) != 0) return false;
    }

    const uptr top = mal_vm_running_stack_top(vm);
    uptr frame = (uptr) __builtin_frame_address(0);
    const MalNativeCallPosition *position = vm->isolate->native_call_position;
    while (position != nullptr && position->helper_frame < frame) position = position->previous;
    MalStackTrace *trace = capture->trace;
    i32 count = 0;
    for (u32 walked = 0; walked < 64; walked++) {
        const uptr *link = (const uptr *) frame;
        uptr caller = link[0];
        if (caller <= frame || caller >= top || (caller & (sizeof(uptr) - 1)) != 0) {
            trace->frame_count = count;
            trace->native_addresses = count != 0;
            return true;
        }
        u32 offset = mal_stack_return_offset(text, link[1]);
        if (offset != 0) {
            if (count == capture->capacity) return false;
            uptr returned_to = ((const uptr *) caller)[1];
            // Runtime construct adapters are outside the linked code's position table.
            u32 caller_offset = mal_vm_returns_to_construct(returned_to)
                ? UINT32_MAX : mal_stack_return_offset(text, returned_to);
            trace->frames[count++].native = (typeof(trace->frames[0].native)) {
                .return_offset = offset,
                .caller_offset = caller_offset,
                .position_entry = position != nullptr && position->helper_frame == frame ? position->entry : 0,
            };
        }
        if (position != nullptr && position->helper_frame == frame) position = position->previous;
        frame = caller;
    }
    return false;
}

static MAL_RARELY_RUN void mal_stack_decode_addresses(MalVm *vm, MalStackTrace *trace) {
    const uptr start = vm->native_stack_text().start;
    MalCompiledFrameWalk walk = {.vm = vm};
    i32 count = 0;
    for (i32 i = 0; i < trace->frame_count; i++) {
        MalStackFrameRecord record = trace->frames[i];
        const MalNativeReturn *site = mal_vm_native_return(&walk, start + record.native.return_offset);
        if (site == nullptr || mal_native_frame_hidden(&site->frame)) continue;
        MalNativeFrame frame = site->frame;
        if (record.native.position_entry != 0) frame.position_entry = record.native.position_entry;
        i32 pos_id = mal_vm_native_frame_pos_id(vm, &frame);
        if (!mal_stack_capture_visible(vm, frame.function_index, pos_id)) continue;
        u32 caller_offset = record.native.caller_offset;
        trace->frames[count++] = (MalStackFrameRecord) {
            .function_index = frame.function_index,
            .pos_id = pos_id,
            .constructor = mal_vm_function(vm, frame.code_index)->is_class_constructor ||
                caller_offset == UINT32_MAX || (caller_offset != 0 && mal_vm_called_by_new(&walk, start + caller_offset)),
        };
    }
    trace->frame_count = count;
    trace->native_addresses = false;
}
#endif

static __attribute__((noinline)) MalStackTrace *mal_vm_capture_stack_frames(
    MalVm *vm, i32 frame_limit, i32 skip_until, bool include_async, bool defer_addresses) {
    MalStackCapture capture = {
        .vm = vm,
        .limit = frame_limit < 0 ? 0 : frame_limit,
        .skip_until = skip_until < 0 ? -1 : skip_until,
        // A skip needs the inlined function identities before we can keep a
        // frame. Keep the exact recording boundary for dynamic code as well.
        .defer_inline_frames = skip_until < 0 && vm->dynamic_function_count == 0,
    };
    capture.capacity = capture.limit < 16 ? capture.limit : 16;
    capture.trace = mal_vm_stack_trace_new(vm, (usize) capture.capacity);
    if (capture.trace == nullptr) return nullptr;
    capture.trace->frame_limit = capture.limit;
#if MAL_NATIVE_FRAME_WALK
    if (defer_addresses && capture.defer_inline_frames && capture.limit > 0 &&
        mal_stack_capture_addresses(&capture)) return capture.trace;
#endif
    if (!mal_stack_capture_synchronous(&capture) ||
        (include_async && !mal_stack_capture_async(&capture))) {
        mal_vm_free_stack_trace(capture.trace);
        return nullptr;
    }
    return capture.trace;
}

MalStackTrace *mal_vm_capture_stack(MalVm *vm, i32 frame_limit, i32 skip_until) {
    return mal_vm_capture_stack_frames(vm, frame_limit, skip_until, true, false);
}

MalStackTrace *mal_vm_capture_error_stack(MalVm *vm, i32 frame_limit, i32 skip_until) {
    return mal_vm_capture_stack_frames(vm, frame_limit, skip_until, true, true);
}

MalStackTrace *mal_vm_capture_current_stack(MalVm *vm, i32 frame_limit) {
    return mal_vm_capture_stack_frames(vm, frame_limit, -1, false, false);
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
    MalStackTrace *trace = vm->captured_traces[id];
#if MAL_NATIVE_FRAME_WALK
    if (trace != nullptr && trace->native_addresses) mal_stack_decode_addresses(vm, trace);
#endif
    return trace;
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

const char *mal_vm_stack_filename(const MalRuntimeImage *image, i32 file) {
    if (file < 0 || file >= image->file_count) return nullptr;
    return file < image->stack_file_count && image->stack_files[file] != nullptr
        ? image->stack_files[file] : image->files[file];
}

const char *mal_vm_stack_initializer_name(MalStackInitializer initializer) {
    if (initializer == MAL_STACK_INITIALIZER_INSTANCE) return "<instance_members_initializer>";
    if (initializer == MAL_STACK_INITIALIZER_STATIC) return "<static_initializer>";
    return nullptr;
}

bool mal_vm_stack_frame_visible(const MalRuntimeImage *image, const MalFunction *function, bool have_pos) {
    // The CommonJS module body is an adapter that invokes the source wrapper.
    return have_pos || function->name_string_index >= 0 || function->commonjs_wrapper ||
        function->file_index < 0 || function->file_index >= image->stack_file_count ||
        image->stack_files[function->file_index] == nullptr;
}

static void mal_stack_format_position(MalStackBuf *buf, const char *file, const MalSourcePos *pos) {
    if (file == nullptr && pos == nullptr) return;
    mal_stack_buf_push_ascii(buf, " (");
    if (file != nullptr) mal_stack_buf_push_ascii(buf, file);
    if (pos != nullptr) {
        mal_stack_buf_push_ascii(buf, ":");
        mal_stack_buf_push_i32(buf, pos->line);
        mal_stack_buf_push_ascii(buf, ":");
        mal_stack_buf_push_i32(buf, pos->column + 1);
    }
    mal_stack_buf_push_ascii(buf, ")");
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
                bool inlined = pos != nullptr && mal_vm_position_inlined(image, pos);
                i32 function_index = inlined ? pos->inlined_function_index : record->function_index;
                const MalFunction *function = mal_vm_function(vm, function_index);

                if (!mal_vm_stack_frame_visible(image, function, have_pos)) break;
                const char *file = mal_vm_stack_filename(image, function->file_index);
                const char *prefix = segment == trace ? "\n    at " : "\n    at async ";
                const char *initializer = pos == nullptr ? nullptr
                    : mal_vm_stack_initializer_name(pos->initializer);
                if (initializer != nullptr && logical_index++ >= trace->frame_skip) {
                    if (emitted >= trace->frame_limit) goto done;
                    emitted++;
                    mal_stack_buf_push_ascii(&buf, prefix);
                    mal_stack_buf_push_ascii(&buf, initializer);
                    mal_stack_format_position(&buf, file, pos);
                }
                if (logical_index++ >= trace->frame_skip) {
                    if (emitted >= trace->frame_limit) goto done;
                    emitted++;
                    mal_stack_buf_push_ascii(&buf, prefix);
                    if (inlined ? pos->constructs : record->constructor)
                        mal_stack_buf_push_ascii(&buf, "new ");
                    MalString image_name;
                    const MalString *name = mal_vm_is_dynamic_function(function_index)
                        ? mal_vm_dynamic_function_name(vm, function_index)
                        : function->name_string_index >= 0 &&
                            function->name_string_index < vm->runtime_image->string_constant_count
                        ? mal_image_string_constant(vm->program_image, function->name_string_index, &image_name)
                        : nullptr;
                    if (name != nullptr && mal_string_length(name) > 0) {
                        mal_stack_buf_push_string(&buf, name);
                    } else {
                        mal_stack_buf_push_ascii(&buf, function->commonjs_wrapper ? "Object.<anonymous>" : "<anonymous>");
                    }
                    mal_stack_format_position(&buf, file, pos);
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

/** The completion of a call that C made and that returned `value`. */
static inline __attribute__((always_inline)) MalCompletion mal_vm_returned_completion(
    MalVm *vm, MalValue value
) {
    value = mal_vm_poll_returned(vm, value);
    return vm->completion.kind == MAL_COMPLETION_THROW
        ? vm->completion
        : (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = value};
}

// Out of line so its callee roots stay out of the compiled front's frame.
__attribute__((noinline)) MalCompletion mal_vm_call_native_prepared(
    MalVm *vm, MalValue callee, MalValue this_value, const MalValue *args, i32 arg_count
) {
    return mal_vm_returned_completion(
        vm, mal_vm_call_native_value(vm, callee, this_value, args, arg_count));
}

__attribute__((noinline)) MalValue mal_vm_call_native_result(
    MalVm *vm, MalValue callee, MalValue this_value, const MalValue *args, i32 arg_count
) {
    MalValue value = mal_vm_call_native_value(vm, callee, this_value, args, arg_count);
    return vm->completion.kind == MAL_COMPLETION_THROW ? MAL_VALUE_UNDEFINED : value;
}

__attribute__((noinline)) MalValue mal_vm_call_known_native(
    MalVm *vm, MalNativeFunctionCallback callback, MalValue receiver, const MalValue *args, i32 count
) {
    MalCalleeRoots roots;
    mal_gc_callee_roots_begin(vm, &roots, receiver, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, args, count);
    if (vm->gc_stress_enabled) mal_gc_safepoint(vm);
    vm->gc_native_frames++;
    MalValue result = callback(vm, receiver, args, count, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED);
    vm->gc_native_frames--;
    mal_gc_callee_roots_end(vm, &roots);
    return result;
}

MAL_RARELY_RUN __attribute__((no_sanitize("address", "thread")))
MAL_COMPILED_CALL MalValue mal_vm_call_native_bad_receiver(MAL_NATIVE_DIRECT_PARAMETERS) {
#if MAL_NATIVE_FRAME_WALK
    if (vm->native_return != nullptr && vm->completion.kind != MAL_COMPLETION_THROW && !mal_gc_terminating()) {
        volatile uptr *record = __builtin_frame_address(0);
        const MalNativeReturn *site = vm->native_return(vm, record[1]);
        // The direct return address identifies the JavaScript landing that takes this completion.
        if (site != nullptr && site->drops_exception && site->handler != 0) {
            vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = MAL_VALUE_UNDEFINED};
            record[1] = site->handler;
            return MAL_VALUE_UNDEFINED;
        }
    }
#endif
    MAL_NATIVE_DECLINE();
}

__attribute__((noinline)) MAL_COMPILED_CALL MalValue mal_vm_call_native_declined(MAL_NATIVE_DIRECT_PARAMETERS) {
    (void) env;
    struct { MalValue slots[MAL_NATIVE_REGISTER_ARGUMENTS]; } values = {
        {first, second, (MalValue) (uptr) entry_state}};
    const MalValue *args = count < 0 ? values.slots : (const MalValue *) (uptr) first;
    MAL_COMPILED_RETURN(vm, mal_vm_call_native_value(vm, callee, receiver, args, count < 0 ? ~count : count));
}

__attribute__((noinline)) MAL_COMPILED_CALL MalValue mal_vm_call_native_leaf(MAL_NATIVE_DIRECT_PARAMETERS) {
    (void) env;
    (void) entry_state;
    const struct { MalValue slots[MAL_NATIVE_DIRECT_ARGUMENTS]; } args = {{first, second}};
    MalNativeFunctionCallback callback =
        mal_native_function_object_callback(mal_value_to_native_function_object(callee));
    MAL_COMPILED_RETURN(vm, callback(vm, receiver, args.slots, ~count, MAL_VALUE_UNDEFINED, callee));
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
                MalValue value = MAL_OPERATION_PROGRAM_CALL(vm, callee,
                    function->compiled(
                        this_value, arg_count, args, mal_value_new_undefined(),
                        function_object->creation_env, callee, nullptr, vm));
#if MAL_REALMS
                mal_vm_realm_switch_to(vm, saved_realm);
#endif
                return mal_vm_returned_completion(vm, value);
            }
        }
    }
    // Native accessors, such as C library struct fields, need no bound resolution either.
    if (mal_value_is_native_function_object(callee))
        return mal_vm_call_native_prepared(vm, callee, this_value, args, arg_count);
    // A bound callback, such as `method.bind(receiver)` handed to a builtin, takes the
    // cached dispatch's bound tier, which merges a short prefix on the stack and enters
    // the target without the generic resolution.
    if (mal_value_is_bound_function_object(callee))
        return mal_vm_returned_completion(
            vm, mal_vm_call_bound_value(vm, callee, this_value, args, arg_count));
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
    // A callable proxy routes [[Call]] through its apply trap.
    if (mal_value_is_proxy_object(callee)) {
        MalCompletion proxy_completion =
            mal_proxy_traps.apply(vm, mal_value_to_proxy_object(callee), this_value, args, arg_count);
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
        return proxy_completion;
    }
    MalCompletion completion = {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};

#if MAL_REALMS
    // Bound resolution runs in the caller's realm. Enter the resolved callee's realm
    // only for its body and restore the caller's realm on both return and throw.
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, resolution.callee));
#endif

    if (mal_value_is_native_function_object(resolution.callee)) {
        MalNativeFunctionObject *native_function =
            mal_value_to_native_function_object(resolution.callee);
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
        MalValue value = MAL_OPERATION_NATIVE_CALL(vm, resolution.callee,
            callback(vm, resolution.this_value, resolution.args, resolution.arg_count, mal_value_new_undefined(), resolution.callee));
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
        } else {
            MalValue this_value = mal_vm_callee_this(vm, function, resolution.this_value);
            MalValue value = MAL_OPERATION_PROGRAM_CALL(vm, resolution.callee,
                function->compiled(this_value, resolution.arg_count, resolution.args, MAL_VALUE_UNDEFINED, env, resolution.callee, nullptr, vm));
            completion = vm->completion.kind == MAL_COMPLETION_THROW
                ? vm->completion
                : (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = value};
        }
    } else {
        // Compiled calls reach this entry directly with unchecked user values.
        mal_error_throw_not_callable(vm, resolution.callee);
        completion = vm->completion;
    }

#if MAL_REALMS
    mal_vm_realm_switch_to(vm, saved_realm);
#endif
    free(resolution.owned_args);
    return mal_vm_returned_completion(vm, completion.value);
}

// Capture the callback before publishing roots so the compiler can reuse the dispatch check.
static inline __attribute__((always_inline)) MalValue mal_vm_invoke_native(
    MalVm *vm, MalValue callee, MalValue this_value, const MalValue *args, i32 arg_count,
    MalNativeFunctionCallback callback
) {
    MalNativeFunctionObject *native_function = mal_value_to_native_function_object(callee);
    if (mal_perf_stats_enabled) {
        MalString *native_name = mal_native_function_object_name(native_function);
        if (native_name != nullptr) mal_perf_native_call_name(native_name);
    }
#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, callee));
#endif
    vm->gc_native_frames++;
    MalValue value = MAL_OPERATION_NATIVE_CALL(vm, callee,
        callback(vm, this_value, args, arg_count, mal_value_new_undefined(), callee));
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

MAL_CONSTRUCT_TEXT __attribute__((disable_tail_calls))
MalValue mal_vm_construct_compiled(
    const MalFunction *function,
    MalVm *vm,
    MalValue this_value,
    const MalValue *args,
    i32 arg_count,
    MalValue new_target,
    MalEnv *env,
    MalValue callee
) {
    return MAL_OPERATION_PROGRAM_CALL(vm, callee,
        function->compiled(this_value, arg_count, args, new_target, env, callee, nullptr, vm));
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
    return MAL_OPERATION_PROGRAM_CALL(vm, callee,
        function->compiled(
            mal_vm_callee_this(vm, function, this_value), arg_count, args,
            mal_value_new_undefined(), mal_value_to_function_object(callee)->creation_env, callee,
            nullptr, vm));
}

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
#if MAL_REALMS
                MalRealm *saved_realm = vm->current_realm;
                mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, callee));
#endif
                MalValue value = MAL_OPERATION_PROGRAM_CALL(vm, callee,
                    function->compiled(
                        mal_vm_callee_this(vm, function, this_value), arg_count, args,
                        mal_value_new_undefined(), function_object->creation_env, callee, nullptr, vm));
#if MAL_REALMS
                mal_vm_realm_switch_to(vm, saved_realm);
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
                return MAL_OPERATION_PROGRAM_CALL(vm, callee,
                    strict_entry(
                        this_value, arg_count, args, mal_value_new_undefined(),
                        function_object->creation_env, callee, nullptr, vm));
            }
            const MalFunction *function = mal_vm_function(vm, function_index);
            if (function->compiled != nullptr && !function->is_class_constructor) {
                MAL_PERF_COUNT(call_cache_compiled_dispatches);
                if (!function->strict && !mal_value_is_object(this_value))
                    return mal_vm_call_compiled_bound_this(
                        vm, function, callee, this_value, args, arg_count);
                return MAL_OPERATION_PROGRAM_CALL(vm, callee,
                    function->compiled(
                        this_value, arg_count, args, mal_value_new_undefined(),
                        function_object->creation_env, callee, nullptr, vm));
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
        .env = closure->creation_env,
    };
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
            if (!function->has_iterator_next && function->parameter_count <= arg_count &&
                function->parameter_count <= MAL_NUMBERS_ARGUMENTS)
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
    } else {
        MalValue callee_this = mal_vm_callee_this(vm, function, this_value);
        MalValue value = MAL_OPERATION_PROGRAM_CALL(vm, callee,
            function->compiled(
                callee_this, arg_count, args, MAL_VALUE_UNDEFINED, env, callee, nullptr, vm));
        completion = vm->completion.kind == MAL_COMPLETION_THROW
            ? vm->completion
            : (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = value};
    }

#if MAL_REALMS
    mal_vm_realm_switch_to(vm, saved_realm);
#endif
    return completion;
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

static MalCompletion mal_vm_construct_general(
    MalVm *vm, MalValue callee, const MalValue *args, i32 arg_count, MalValue new_target);

bool mal_vm_construct_completes(const MalVm *vm, MalValue callee, MalValue new_target) {
    return callee == new_target || !mal_value_is_function_object(new_target) ||
        !mal_vm_function(vm, mal_function_object_function_index(mal_value_to_function_object(new_target)))
             ->is_derived_constructor;
}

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
        return mal_vm_construct_general(vm, callee, args, arg_count, new_target);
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
        // Reflect.construct can supply an unrelated new.target, so the constructor's own
        // fields still count.
        u8 capacity = mal_vm_construct_receiver_reserve(slack, function->constructor_slot_reserve);
        this_value = slack->window != 0
            ? mal_vm_create_first_construct_receiver(vm, new_target, capacity)
            : mal_vm_op_create_base_construct_receiver(vm, new_target, capacity);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
#if MAL_REALMS
            mal_vm_realm_switch_to(vm, saved_realm);
#endif
            return vm->completion;
        }
    }

    MalEnv *env = function_object->creation_env;
    MalCompletion completion;
    MalCalleeRoots ncr;
    mal_gc_callee_roots_begin(vm,
        &ncr, this_value, new_target, callee, args, arg_count);
    MalValue value = mal_vm_construct_compiled(
        function, vm, this_value, args, arg_count, new_target, env, callee);
    mal_gc_callee_roots_end(vm, &ncr);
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
        if (mal_vm_construct_completes(vm, callee, new_target))
            mal_vm_construct_learn_receiver(slack, this_value, completion.value);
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

static inline MalValue mal_vm_invoke_native_constructor(
    MalVm *vm, MalNativeFunctionObject *function, MalValue callee, MalValue new_target,
    const MalValue *args, i32 arg_count
) {
    MalCalleeRoots roots;
    mal_gc_callee_roots_begin(vm, &roots, MAL_VALUE_UNDEFINED, new_target, callee, args, arg_count);
    bool ordinary = function->ordinary_constructor;
    MalValue receiver = MAL_VALUE_UNDEFINED;
    if (ordinary) {
        receiver = mal_vm_op_create_base_construct_receiver(vm, new_target, 0);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            mal_gc_callee_roots_end(vm, &roots);
            return MAL_VALUE_UNDEFINED;
        }
        roots.receiver_slots[0] = receiver;
    }
    MalNativeFunctionCallback callback = mal_native_function_object_callback(function);
    vm->gc_native_frames++;
    MalValue value = MAL_OPERATION_NATIVE_CALL(vm, callee,
        callback(vm, receiver, args, arg_count, new_target, callee));
    vm->gc_native_frames--;
    mal_gc_callee_roots_end(vm, &roots);
    return ordinary ? mal_vm_compiled_construct_result(value, receiver) : value;
}

// [[Construct]] for every callee but a native constructing itself: proxies, bound
// functions, other new.targets and script functions. Out of line, so its argument
// buffer and roots put no stack guard or frame on the native fast path.
static __attribute__((noinline)) MalCompletion mal_vm_construct_general(
    MalVm *vm, MalValue callee, const MalValue *args, i32 arg_count, MalValue new_target
) {
    // A constructable proxy routes [[Construct]] through its construct trap.
    if (mal_value_is_proxy_object(callee)) {
        MalCompletion proxy_completion =
            mal_proxy_traps.construct(vm, mal_value_to_proxy_object(callee), args, arg_count, new_target);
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
        return completion;
    }

    // EvaluateNew's IsConstructor failure belongs to the caller's running
    // execution context. Validate before crossing into a stamped callee realm.
    if (!mal_vm_is_constructor(vm, resolution.callee)) {
        mal_error_throw_not_constructor(vm, resolution.callee);
        free(resolution.owned_args);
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
        MalNativeFunctionObject *native_function = mal_value_to_native_function_object(resolution.callee);
        MalValue value = mal_vm_invoke_native_constructor(vm, native_function,
            resolution.callee, effective_new_target, resolution.args, resolution.arg_count);
        MalValue native_roots[] = {value, effective_new_target, resolution.callee};
        MalRootSpan native_root;
        mal_gc_root(&native_root, native_roots, countof(native_roots));
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            mal_gc_unroot(&native_root);
#if MAL_REALMS
            mal_vm_realm_switch_to(vm, saved_realm);
#endif
            free(resolution.owned_args);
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
            mal_error_throw_not_constructor(vm, resolution.callee);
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
                u8 capacity = mal_vm_construct_receiver_reserve(
                    slack, function->constructor_slot_reserve);
                this_value = slack->window != 0
                    ? mal_vm_create_first_construct_receiver(vm, effective_new_target, capacity)
                    : mal_vm_op_create_base_construct_receiver(vm, effective_new_target, capacity);
                if (vm->completion.kind == MAL_COMPLETION_THROW) {
#if MAL_REALMS
                    mal_vm_realm_switch_to(vm, saved_realm);
#endif
                    free(resolution.owned_args);
                    return vm->completion;
                }
            }

            // The instance exists only as this_value until the body stores
            // it, so root it (plus new.target/args) for the call: a
            // collection inside the constructor would otherwise sweep it.
            MalCalleeRoots ncr;
            mal_gc_callee_roots_begin(vm, &ncr, this_value, effective_new_target,
                                      resolution.callee, resolution.args,
                                      resolution.arg_count);
            MalValue value = mal_vm_construct_compiled(
                function, vm, this_value, resolution.args, resolution.arg_count,
                effective_new_target, env, resolution.callee);
            mal_gc_callee_roots_end(vm, &ncr);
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
                if (mal_vm_construct_completes(vm, resolution.callee, effective_new_target))
                    mal_vm_construct_learn_receiver(slack, this_value, completion.value);
            }
        }
    } else {
        mal_error_throw_not_constructor(vm, resolution.callee);
        completion = vm->completion;
    }

#if MAL_REALMS
    mal_vm_realm_switch_to(vm, saved_realm);
#endif
    free(resolution.owned_args);
    return completion;
}

static __attribute__((noinline)) MalValue mal_vm_construct_native_self_callback(
    MalVm *vm, MalValue callee, const MalValue *args, i32 arg_count
) {
    MalNativeFunctionObject *native_function = mal_value_to_native_function_object(callee);
#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_vm_realm_switch_to(vm, mal_vm_callee_realm(vm, callee));
#endif
    MalValue value = mal_vm_invoke_native_constructor(vm, native_function, callee, callee, args, arg_count);
#if MAL_REALMS
    mal_vm_realm_switch_to(vm, saved_realm);
#endif
    return value;
}

// `new C(...)` with C itself as new.target has no proxy trap or bound target.
__attribute__((noinline)) MalValue mal_vm_construct_native_self(
    MalVm *vm, MalValue callee, const MalValue *args, i32 arg_count
) {
    if (arg_count == 0) {
        bool set = callee == vm->intrinsics[MAL_INTRINSIC_SET_CONSTRUCTOR];
        if (set || callee == vm->intrinsics[MAL_INTRINSIC_MAP_CONSTRUCTOR]) {
            // The constructor and its immutable prototype are roots of the current
            // realm. An empty construction reads no adder and runs no iterator.
            MalObject *prototype = mal_value_to_object(vm->intrinsics[
                set ? MAL_INTRINSIC_SET_PROTOTYPE : MAL_INTRINSIC_MAP_PROTOTYPE]);
            vm->gc_native_frames++;
            MalValue value = MAL_OPERATION_NATIVE_CALL(vm, callee,
                set ? mal_value_from_set_object(mal_set_object_new(&vm->heap, prototype))
                    : mal_value_from_map_object(mal_map_object_new(&vm->heap, prototype)));
            vm->gc_native_frames--;
            return value;
        }
    }
    return mal_vm_construct_native_self_callback(vm, callee, args, arg_count);
}

static __attribute__((noinline)) MalCompletion mal_vm_construct_native_completion(
    MalVm *vm, MalValue callee, const MalValue *args, i32 arg_count
) {
    if (!mal_native_function_object_is_constructor(mal_value_to_native_function_object(callee))) {
        mal_error_throw_not_constructor(vm, callee);
        return vm->completion;
    }
    MalValue value = mal_vm_construct_native_self(vm, callee, args, arg_count);
    return vm->completion.kind == MAL_COMPLETION_THROW
        ? vm->completion
        : (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = value};
}

MalCompletion mal_vm_construct_value_with_target(
    MalVm *vm, MalValue callee, const MalValue *args, i32 arg_count, MalValue new_target
) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return vm->completion;
    }
    if (new_target == callee && mal_value_is_native_function_object(callee)) {
        return mal_vm_construct_native_completion(vm, callee, args, arg_count);
    }
    // A script function has no construct trap or bound target to resolve, so it takes
    // the direct path with its own index; that path sends a non-constructor back to
    // the general one for the TypeError.
    if (mal_value_is_function_object(callee)) {
        MalCompletion completion = mal_vm_construct_direct_with_target(
            vm, mal_function_object_function_index(mal_value_to_function_object(callee)),
            callee, args, arg_count, new_target);
        return completion;
    }
    return mal_vm_construct_general(vm, callee, args, arg_count, new_target);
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
