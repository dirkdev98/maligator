#include "node_process.h"
#include "node_async_hooks.h"
#include "node_warning.h"
#include "node_rejection.h"
#include "promise_object.h"
#include "node_process_env.h"
#include "node_child_process_ipc.h"

#include <errno.h>
#include <limits.h>
#include <math.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <grp.h>
#include <pwd.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/ioctl.h>
#include <sys/utsname.h>
#if defined(__APPLE__)
#include <mach/mach.h>
#include <mach-o/dyld.h>
#elif defined(__GLIBC__)
#include <gnu/libc-version.h>
#endif

#include "ascii.h"
#include "array_object.h"
#include "array_buffer_object.h"
#include "builtin_data_view.h"
#include "builtin_error.h"
#include "function_object.h"
#include "gc.h"
#include "heap_string.h"
#include "heap_bigint.h"
#include "host.h"
#include "intern_store.h"
#include "intrinsics.h"
#include "microtask.h"
#include "node_dotenv.h"
#include "node_events.h"
#include "node_buffer.h"
#include "node_module.h"
#include "workers.h"
#include "object.h"
#include "object_ops.h"
#include "posix_signal.h"
#include "property_iter.h"
#include "property_store.h"
#include "table.h"
#include "utf8.h"
#include "value.h"
#include "value_ops.h"
#include "vm.h"
#include "vm_ops.h"
#include "web_host_timer.h"

#define MAL_PROCESS_VISIBLE \
    (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE)

// Fallback for stripped definitions whose source entry is not retained.
static const char mal_process_script_placeholder[] = "<compiled>";

// Decode `len` UTF-8 bytes into a fresh MalString value. argv / env / cwd arrive as
// OS byte strings; Node treats them as UTF-8, so a raw byte >= 0x80 becomes the
// matching code point (or U+FFFD when ill-formed) rather than a Latin-1 char.
static MalValue mal_process_utf8_string_n(MalVm *vm, const char *bytes, usize len) {
    MalString *string = mal_string_from_utf8(&vm->heap, (const byte *) bytes, len);
    if (string == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    return mal_value_from_string(string);
}

static MalValue mal_process_utf8_string(MalVm *vm, const char *cstr) {
    return mal_process_utf8_string_n(vm, cstr, strlen(cstr));
}

// Store a UTF-8 C string as array element `index`, rooting the fresh string across
// the set (mal_object_set may allocate for a non-dense index).
static void mal_process_set_element(MalVm *vm, MalObject *array, u32 index, const char *utf8) {
    MalValue element = mal_process_utf8_string(vm, utf8);
    MalRootSpan rs;
    mal_gc_root(&rs, &element, 1);
    mal_object_set(array, mal_key_index(index), element);
    mal_gc_unroot(&rs);
}

/*
 * The real path of the running executable, or null where the OS cannot tell. `argv[0]`
 * is whatever the caller passed, such as a bare name that a shell found through PATH.
 */
static char *mal_process_executable_path(void) {
#if defined(__APPLE__)
    char *resolved = nullptr;
    uint32_t size = 0;
    (void) _NSGetExecutablePath(nullptr, &size);
    char *path = malloc(size);
    if (path != nullptr && _NSGetExecutablePath(path, &size) == 0) resolved = realpath(path, nullptr);
    free(path);
    return resolved;
#elif defined(__linux__)
    return realpath("/proc/self/exe", nullptr);
#else
    return nullptr;
#endif
}

// process.argv = [executable, compiled entry, OS argv1..].
static MalValue mal_process_build_argv(MalVm *vm, const MalHostLaunchContext *launch, const char *executable) {
    i32 os_argc = launch != nullptr ? launch->argc : 0;
    char **os_argv = launch != nullptr ? launch->argv : nullptr;

    // At least the executable + the placeholder.
    u32 length = (u32) (os_argc >= 1 ? os_argc : 1) + 1u;
    MalValue argv_val = mal_value_from_array_object(mal_intrinsic_new_array(vm, length));
    MalRootSpan rs;
    mal_gc_root(&rs, &argv_val, 1);
    MalObject *argv = (MalObject *) mal_value_to_array_object(argv_val);

    mal_process_set_element(vm, argv, 0, executable);
    mal_process_set_element(
        vm, argv, 1,
        launch != nullptr && launch->script_path != nullptr
            ? launch->script_path
            : mal_process_script_placeholder);
    for (i32 i = 1; i < os_argc; i++) {
        mal_process_set_element(vm, argv, (u32) i + 1u, os_argv[i]);
    }

    mal_gc_unroot(&rs);
    return argv_val;
}

static MalValue mal_process_cwd(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;

    char stack_buf[PATH_MAX];
    char *cwd = getcwd(stack_buf, sizeof stack_buf);
    if (cwd != nullptr) {
        return mal_process_utf8_string(vm, cwd);
    }

    // Path longer than PATH_MAX: grow until it fits (bounded), else fall back to "".
    char *heap_buf = nullptr;
    usize cap = sizeof stack_buf;
    while (cwd == nullptr && errno == ERANGE && cap < (1u << 20)) {
        cap *= 2;
        char *grown = realloc(heap_buf, cap);
        if (grown == nullptr) {
            break;
        }
        heap_buf = grown;
        cwd = getcwd(heap_buf, cap);
    }
    MalValue result = cwd != nullptr
        ? mal_process_utf8_string(vm, cwd)
        : mal_value_from_string(mal_string_new_ascii(&vm->heap, (const byte *) "", 0));
    free(heap_buf);
    return result;
}

static MalValue mal_process_chdir(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    if (argc < 1 || !mal_value_is_string(args[0])) {
        mal_node_throw_invalid_arg_type(
            vm, "directory", "of type string", argc > 0 ? args[0] : mal_value_new_undefined());
        return mal_value_new_undefined();
    }
    usize length;
    byte *bytes = mal_string_to_utf8(mal_value_to_string(args[0]), &length);
    char *directory = bytes == nullptr ? nullptr : realloc(bytes, length + 1);
    if (directory == nullptr) {
        free(bytes);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    directory[length] = '\0';
    if (chdir(directory) != 0) {
        int err = errno;
        char cwd[PATH_MAX];
        mal_node_throw_errno(vm, err, "chdir",
            getcwd(cwd, sizeof cwd) != nullptr ? cwd : "", directory);
    }
    free(directory);
    return mal_value_new_undefined();
}

static MalValue mal_process_getuid(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm, (void) self, (void) args, (void) argc, (void) nt, (void) callee;
    return mal_value_from_f64((f64) getuid());
}

static MalValue mal_process_geteuid(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm, (void) self, (void) args, (void) argc, (void) nt, (void) callee;
    return mal_value_from_f64((f64) geteuid());
}

static MalValue mal_process_getgid(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm, (void) self, (void) args, (void) argc, (void) nt, (void) callee;
    return mal_value_from_f64((f64) getgid());
}

static MalValue mal_process_getegid(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm, (void) self, (void) args, (void) argc, (void) nt, (void) callee;
    return mal_value_from_f64((f64) getegid());
}

static MalValue mal_process_getgroups(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) args, (void) argc, (void) nt, (void) callee;
    int count = getgroups(0, nullptr);
    gid_t *groups = count > 0 ? malloc(sizeof(gid_t) * (usize) count) : nullptr;
    if (count > 0 && groups == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    if (count > 0) count = getgroups(count, groups);
    MalArrayObject *array = mal_intrinsic_new_dense_array(vm, count > 0 ? (u32) count : 0);
    for (int i = 0; i < count; i++) {
        mal_array_object_store(array, mal_key_index((u32) i), mal_value_from_f64((f64) groups[i]));
    }
    free(groups);
    return mal_value_from_array_object(array);
}

static u64 mal_process_monotonic_ns(void) {
    struct timespec now;
    if (clock_gettime(CLOCK_MONOTONIC, &now) != 0) return 0;
    return (u64) now.tv_sec * 1000000000ull + (u64) now.tv_nsec;
}

static MalValue mal_process_hrtime_bigint(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    return mal_value_from_bigint(mal_bigint_new(
        &vm->heap, (i128) mal_process_monotonic_ns()));
}

static MalValue mal_process_hrtime(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    (void) callee;
    u64 nanoseconds = mal_process_monotonic_ns();
    MalValue result = mal_value_from_array_object(mal_intrinsic_new_array(vm, 2));
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    MalObject *array = mal_value_to_object(result);
    mal_object_set(array, mal_key_index(0),
        mal_value_from_f64((f64) (nanoseconds / 1000000000ull)));
    mal_object_set(array, mal_key_index(1),
        mal_value_from_f64((f64) (nanoseconds % 1000000000ull)));
    mal_gc_unroot(&root);
    return result;
}

enum { NODE_TICK_PROTO, NODE_TICK_ID, NODE_TICK_TRIGGER, NODE_TICK_CLASS_SLOTS };

static MalValue node_tick_constructor(MalVm *, MalValue, const MalValue *, i32, MalValue, MalValue);

static MalArrayObject *node_tick_class(MalVm *vm) {
    if (mal_value_is_undefined(vm->async_resource_key))
        vm->async_resource_key = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
    MalObject *owner = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    MalValue cache;
    if (mal_object_get_private(owner, mal_value_to_symbol(vm->async_resource_key), &cache))
        return mal_value_to_array_object(cache);
    MalValue slots[NODE_TICK_CLASS_SLOTS] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, slots, countof(slots));
    slots[NODE_TICK_PROTO] = mal_value_from_object(mal_intrinsic_new_object(vm));
    slots[NODE_TICK_ID] = mal_value_from_symbol(mal_symbol_new(&vm->heap, mal_intrinsic_ascii(vm, "async_id_symbol")));
    slots[NODE_TICK_TRIGGER] = mal_value_from_symbol(mal_symbol_new(&vm->heap, mal_intrinsic_ascii(vm, "trigger_async_id_symbol")));
    mal_async_define_resource_class(vm, slots[NODE_TICK_PROTO], "TickObject", 4, node_tick_constructor);
    cache = mal_value_from_array_object(mal_array_object_new_from_values(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), slots, countof(slots)));
    MalRootSpan cache_root;
    mal_gc_root(&cache_root, &cache, 1);
    mal_object_add_private(owner, mal_key_from_value(vm->async_resource_key), cache);
    mal_gc_unroot(&cache_root);
    mal_gc_unroot(&root);
    return mal_value_to_array_object(cache);
}

static MalValue node_tick_object(MalVm *vm, MalObject *proto, MalValue callback, MalValue arguments,
                                 MalValue id, MalValue trigger) {
    MalArrayObject *type = node_tick_class(vm);
    if (proto == nullptr) proto = mal_value_to_object(type->elements[NODE_TICK_PROTO]);
    MalValue tick = mal_value_from_object(mal_object_new(&vm->heap, proto));
    MalRootSpan root;
    mal_gc_root(&root, &tick, 1);
    MalObject *object = mal_value_to_object(tick);
    MalPropertyDesc desc = mal_intrinsic_data_desc(id, MAL_PROCESS_VISIBLE);
    mal_object_define_own(object, mal_key_from_value(type->elements[NODE_TICK_ID]), &desc);
    desc.value = trigger;
    mal_object_define_own(object, mal_key_from_value(type->elements[NODE_TICK_TRIGGER]), &desc);
    mal_intrinsic_define_data(vm, object, "callback", callback, MAL_PROCESS_VISIBLE);
    mal_intrinsic_define_data(vm, object, "args", arguments, MAL_PROCESS_VISIBLE);
    mal_gc_unroot(&root);
    return tick;
}

static MalValue node_tick_constructor(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
                                      MalValue new_target, MalValue callee) {
    (void) receiver; (void) callee;
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Class constructor TickObject cannot be invoked without 'new'");
        return MAL_VALUE_UNDEFINED;
    }
    MalObject *proto;
    if (!mal_vm_get_prototype_from_constructor(vm, new_target, MAL_INTRINSIC_OBJECT_PROTOTYPE, &proto))
        return MAL_VALUE_UNDEFINED;
    return node_tick_object(vm, proto, argc > 0 ? args[0] : MAL_VALUE_UNDEFINED,
        argc > 1 ? args[1] : MAL_VALUE_UNDEFINED, argc > 2 ? args[2] : MAL_VALUE_UNDEFINED,
        argc > 3 ? args[3] : MAL_VALUE_UNDEFINED);
}

static void node_tick_dispatch(MalVm *vm, MalValue tick) {
    MalValue roots[6] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED,
        MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (vm->completion.kind == MAL_COMPLETION_THROW ||
        !mal_vm_get_property(vm, tick, mal_intrinsic_string_key(vm, "callback"), &roots[0]) ||
        !mal_vm_get_property(vm, tick, mal_intrinsic_string_key(vm, "args"), &roots[1])) goto done;
    if (mal_value_is_undefined(roots[1])) {
        mal_vm_call_value(vm, roots[0], MAL_VALUE_UNDEFINED, nullptr, 0);
    } else {
        MalValue length;
        if (!mal_vm_get_property(vm, roots[1], mal_intrinsic_string_key(vm, "length"), &length)) goto done;
        // Node indexes short argument lists directly. Longer lists use their iterator.
        f64 count = mal_ops_is_number(length) ? mal_ops_number_as_f64(length) : 0;
        if (count >= 1 && count <= 4 && count == (i32) count) {
            for (i32 i = 0; i < (i32) count; i++)
                if (!mal_vm_get_property(vm, roots[1], mal_key_index((u32) i), &roots[2 + i])) goto done;
            mal_vm_call_value(vm, roots[0], MAL_VALUE_UNDEFINED, roots + 2, (i32) count);
        } else {
            mal_vm_op_call_spread_iterable(vm, roots[0], MAL_VALUE_UNDEFINED, roots[1], nullptr, 0);
        }
    }
done:
    mal_gc_unroot(&root);
}

static MalValue mal_process_next_tick_task(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self;
    (void) args;
    (void) argc;
    (void) nt;
    MalNativeFunctionObject *task =
        mal_value_to_native_function_object(callee);
    i32 forwarded_count = task->slot_count - 1;
    MalValue callback = mal_native_function_object_get_slot(task, 0);
    MalCompletion completion = mal_vm_call_value(vm, callback,
        mal_value_new_undefined(),
        forwarded_count > 0 ? task->slots + 1 : nullptr,
        forwarded_count);
    return completion.value;
}

MalValue mal_node_tick_resource(MalVm *vm, MalAsyncExecution execution) {
    MalValue callback = execution.resource;
    MalValue arguments = MAL_VALUE_UNDEFINED;
    MalRootSpan root;
    mal_gc_root(&root, &arguments, 1);
    if (mal_value_is_native_function_object(callback)) {
        MalNativeFunctionObject *fn = mal_value_to_native_function_object(callback);
        if (mal_native_function_object_callback(fn) == mal_process_next_tick_task) {
            callback = fn->slots[0];
            arguments = mal_value_from_array_object(mal_array_object_new_from_values(&vm->heap,
                mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]),
                fn->slots + 1, (u32) fn->slot_count - 1));
        }
    }
    MalValue resource = node_tick_object(vm, nullptr, callback, arguments,
        mal_value_from_f64((f64) execution.id), mal_value_from_f64((f64) execution.trigger));
    mal_gc_unroot(&root);
    return resource;
}

static void node_tick_run(MalVm *vm, void *data, MalValue callback, bool rejected) {
    (void) rejected;
    u64 id = vm->async_execution.id;
    if (__builtin_expect((vm->async_hook_flags & (1u << HOOK_BEFORE)) != 0, 0))
        mal_async_resource_emit_id(vm, HOOK_BEFORE, id);
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        MalValue resource = vm->async_execution.resource;
        if (mal_value_is_callable(resource))
            mal_vm_call_cached_checked(vm, resource, MAL_VALUE_UNDEFINED, nullptr, 0);
        else node_tick_dispatch(vm, resource);
    }
    if (__builtin_expect((vm->async_hook_flags & (1u << HOOK_AFTER)) != 0, 0) &&
        vm->completion.kind != MAL_COMPLETION_THROW)
        mal_async_resource_emit_id(vm, HOOK_AFTER, id);
}

static void node_enqueue_tick_init(MalVm *vm, MalValue callback, u64 id, u64 trigger) {
    MalAsyncContext *context = vm->async_context;
    MalValue roots[] = {callback, mal_async_internal_value((MalHeapHeader *) context)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[0] = mal_node_tick_resource(vm, (MalAsyncExecution) {id, trigger, callback});
    mal_async_emit_init(vm, "TickObject", (MalAsyncExecution) {id, trigger, roots[0]});
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        // An init hook may enter a new store after the tick captured its context.
        MalAsyncContextScope scope;
        mal_async_context_scope_enter(vm, &scope, context);
        mal_vm_enqueue_tick_callback(vm, node_tick_run, roots[0], id, trigger);
        mal_async_context_scope_exit(vm, &scope);
    }
    mal_gc_unroot(&root);
}

static MalValue mal_process_next_tick(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) self;
    (void) nt; (void) callee;
    if (argc < 1 || !mal_value_is_callable(args[0])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "nextTick callback must be a function");
        return mal_value_new_undefined();
    }
    MalValue task = args[0];
    if (argc > 1)
        task = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, "nextTick"), mal_process_next_tick_task, args, argc));
    u64 id = vm->async_next_id++;
    u64 trigger = vm->async_execution.id;
    if (__builtin_expect((vm->async_hook_flags & (1u << HOOK_INIT)) != 0, 0))
        node_enqueue_tick_init(vm, task, id, trigger);
    else mal_vm_enqueue_tick_callback(vm, node_tick_run, task, id, trigger);
    return MAL_VALUE_UNDEFINED;
}

static void mal_process_emit(MalVm *vm, const char *event, MalValue argument);

static bool mal_process_exit_code_number(MalVm *vm, MalValue value, f64 *number) {
    if (mal_value_is_string(value) && mal_string_length(mal_value_to_string(value)) > 0) {
        if (!mal_vm_to_number(vm, value, number)) return false;
    } else if (mal_ops_is_number(value)) {
        *number = mal_ops_number_as_f64(value);
    } else {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Exit code must be a number or numeric string");
        return false;
    }
    if (!isfinite(*number) || trunc(*number) != *number
        || fabs(*number) > 9007199254740991.0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "Exit code must be a safe integer");
        return false;
    }
    return true;
}

static MalValue mal_process_get_exit_code(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm; (void) self; (void) args; (void) argc; (void) nt;
    MalValue state = mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 0);
    return mal_object_get_own(mal_value_to_object(state), mal_key_index(0)).desc.value;
}

static MalValue mal_process_set_exit_code(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    MalValue state = mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 0);
    MalValue value = argc > 0 ? args[0] : mal_value_new_undefined();
    if (mal_value_is_null(value)) value = mal_value_new_undefined();
    if (!mal_value_is_undefined(value)) {
        f64 number;
        if (!mal_process_exit_code_number(vm, value, &number)) return mal_value_new_undefined();
        value = mal_value_from_f64(number);
    }
    mal_object_set(mal_value_to_object(state), mal_key_index(0), value);
    return mal_value_new_undefined();
}

static f64 mal_process_pending_exit_code(MalVm *vm, int default_code) {
    MalValue process = vm->intrinsics[MAL_INTRINSIC_NODE_PROCESS_MODULE];
    MalValue value;
    if (!mal_value_is_object(process)
        || !mal_vm_get_property(vm, process,
            mal_intrinsic_string_key(vm, (const byte *) "exitCode"), &value)
        || mal_value_is_undefined(value)) return default_code;
    f64 number;
    return mal_process_exit_code_number(vm, value, &number) ? number : 1;
}

static int mal_process_status(f64 number) {
    int code = (int) fmod(number, 256.0);
    return code < 0 ? code + 256 : code;
}

static int mal_process_finish(MalVm *vm, int default_code) {
    MalValue process = vm->intrinsics[MAL_INTRINSIC_NODE_PROCESS_MODULE];
    if (!mal_value_is_object(process)) return default_code;
    bool throwing = vm->completion.kind == MAL_COMPLETION_THROW;
    f64 number = throwing ? default_code : mal_process_pending_exit_code(vm, default_code);
    if (vm->completion.kind == MAL_COMPLETION_THROW) throwing = true;
    MalValue exiting;
    MalKey exiting_key = mal_intrinsic_string_key(vm, (const byte *) "_exiting");
    if (mal_vm_get_property(vm, process, exiting_key, &exiting)
        && !mal_value_is_truthy(exiting)) {
        mal_vm_set_property(vm, process, exiting_key, mal_value_new_boolean(true), process);
        MalCompletion completion = vm->completion;
        MalRootSpan completion_root;
        mal_gc_root(&completion_root, &completion.value, 1);
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL,
            .value = mal_value_new_undefined()};
        mal_process_emit(vm, "exit", mal_value_from_f64(number));
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            mal_gc_unroot(&completion_root);
            return 1;
        }
        if (throwing) vm->completion = completion;
        mal_gc_unroot(&completion_root);
    }
    if (throwing) return default_code == 0 ? 1 : default_code;
    f64 final_code = mal_process_pending_exit_code(vm, default_code);
    return vm->completion.kind == MAL_COMPLETION_THROW ? 1 : mal_process_status(final_code);
}

static MalValue mal_process_exit(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;

    MalValue process = vm->intrinsics[MAL_INTRINSIC_NODE_PROCESS_MODULE];
    if (argc > 0 && !mal_value_is_undefined(args[0]) && !mal_value_is_null(args[0])) {
        f64 number;
        if (!mal_process_exit_code_number(vm, args[0], &number)) return mal_value_new_undefined();
        mal_vm_set_property(vm, process,
            mal_intrinsic_string_key(vm, (const byte *) "exitCode"),
            mal_value_from_f64(number), process);
    }
    int code = mal_process_finish(vm, 0);
    // A worker isolate stops only its own thread; exit(3) would end the process.
    if (mal_workers_exit_current(vm, code)) return mal_value_new_undefined();
    exit(code);
}

static int mal_process_signal_number(const MalString *signal) {
    usize length;
    byte *name = mal_string_to_utf8(signal, &length);
    if (name == nullptr) return 0;
    int number = strlen((const char *) name) == length
        ? mal_host_signal_number_named((const char *) name) : 0;
    free(name);
    return number;
}

static MalValue mal_process_kill(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self;
    (void) nt;
    (void) callee;
    if (argc < 1 || !mal_ops_is_number(args[0])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "The \"pid\" argument must be of type number");
        return mal_value_new_undefined();
    }
    f64 pid_number = mal_ops_number_as_f64(args[0]);
    if (!isfinite(pid_number) || trunc(pid_number) != pid_number
        || pid_number < INT_MIN || pid_number > INT_MAX) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                           "The value of \"pid\" is out of range");
        return mal_value_new_undefined();
    }
    int signal_number = SIGTERM;
    if (argc >= 2 && !mal_value_is_undefined(args[1])) {
        if (mal_ops_is_number(args[1])) {
            f64 number = mal_ops_number_as_f64(args[1]);
            if (!isfinite(number) || trunc(number) != number || number < 0 || number > INT_MAX) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid signal number");
                return mal_value_new_undefined();
            }
            signal_number = (int) number;
        } else if (!mal_value_is_string(args[1])) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                               "The \"signal\" argument must be a string");
            return mal_value_new_undefined();
        } else {
            signal_number = mal_process_signal_number(mal_value_to_string(args[1]));
            if (signal_number == 0) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Unknown signal");
                return mal_value_new_undefined();
            }
        }
    }
    if (kill((pid_t) pid_number, signal_number) != 0) {
        MalValue error = mal_node_socket_error(vm, errno, "kill", nullptr, 0);
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_THROW, .value = error};
        return mal_value_new_undefined();
    }
    return mal_value_new_boolean(true);
}

static MalValue mal_process_get_builtin_module(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    if (argc == 0 || !mal_value_is_string(args[0])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Builtin module id must be a string");
        return mal_value_new_undefined();
    }
    return mal_node_module_get_linked(vm, mal_value_to_string(args[0]));
}

static MalValue mal_process_umask(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    if (argc == 0 || mal_value_is_undefined(args[0])) {
        mode_t mask = umask(0);
        umask(mask);
        return mal_value_from_i32((i32) mask);
    }
    f64 number = -1;
    if (mal_value_is_string(args[0])) {
        const MalString *string = mal_value_to_string(args[0]);
        const c16 *units = mal_string_code_units(string);
        usize length = mal_string_length(string);
        number = length == 0 ? -1 : 0;
        for (usize i = 0; i < length; i++) {
            if (units[i] < '0' || units[i] > '7') {
                number = -1;
                break;
            }
            number = number * 8 + units[i] - '0';
        }
    } else if (mal_ops_is_number(args[0])) {
        number = mal_ops_number_as_f64(args[0]);
    } else {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "umask must be a number or octal string");
        return mal_value_new_undefined();
    }
    if (!isfinite(number) || trunc(number) != number || number < 0 || number > UINT32_MAX) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "Invalid umask");
        return mal_value_new_undefined();
    }
    return mal_value_from_i32((i32) umask((mode_t) (u32) number));
}

static bool mal_process_rss_bytes(usize *bytes) {
#if defined(__APPLE__)
    mach_task_basic_info_data_t info;
    mach_msg_type_number_t count = MACH_TASK_BASIC_INFO_COUNT;
    if (task_info(mach_task_self(), MACH_TASK_BASIC_INFO, (task_info_t) &info, &count) != KERN_SUCCESS) {
        return false;
    }
    *bytes = (usize) info.resident_size;
    return true;
#elif defined(__linux__)
    FILE *file = fopen("/proc/self/statm", "r");
    if (file == nullptr) return false;
    unsigned long resident;
    int parsed = fscanf(file, "%*lu %lu", &resident);
    fclose(file);
    long page = sysconf(_SC_PAGESIZE);
    if (parsed != 1 || page <= 0) return false;
    *bytes = (usize) resident * (usize) page;
    return true;
#else
    (void) bytes;
    return false;
#endif
}

static MalValue mal_process_memory_rss(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt; (void) callee;
    usize bytes;
    if (!mal_process_rss_bytes(&bytes)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Current RSS measurement is unavailable");
        return mal_value_new_undefined();
    }
    return mal_value_from_f64((f64) bytes);
}

static MalValue mal_process_memory_usage(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt; (void) callee;
    usize rss;
    if (!mal_process_rss_bytes(&rss)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Current RSS measurement is unavailable");
        return mal_value_new_undefined();
    }
    MalHeapCurrentUsage usage = mal_heap_current_usage(&vm->heap);
    // heap*/external describe this isolate; arrayBuffers adds every live shared
    // backing in the process (reservation size, freed on its last release on
    // any thread), the same bytes the shared-memory cap admits. Runtime-compiled
    // code counts as heap, as V8 keeps compiled code and bytecode in its heap.
    u64 shared = mal_shared_memory_live_bytes();
    usize buffers = usage.array_buffer_bytes
        + (shared > SIZE_MAX - usage.array_buffer_bytes
            ? SIZE_MAX - usage.array_buffer_bytes : (usize) shared);
    const usize values[] = {rss, usage.chunk_mapped_bytes + usage.managed_large_bytes + usage.code_bytes,
        usage.managed_owned_bytes + usage.code_bytes, usage.raw_owned_bytes + buffers, buffers};
    const char *names[] = {"rss", "heapTotal", "heapUsed", "external", "arrayBuffers"};
    MalValue result = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    for (usize i = 0; i < countof(names); i++) {
        mal_intrinsic_define_data(vm, mal_value_to_object(result), (const byte *) names[i],
            mal_value_from_f64((f64) values[i]),
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    }
    mal_gc_unroot(&root);
    return result;
}

static MalValue mal_process_active_resources(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt; (void) callee;
    MalHost *host = mal_host(vm);
    MalValue result = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    u32 index = 0;
    for (MalHostTimer *timer = host->timers; timer != nullptr; timer = timer->next) {
        if (timer->referenced && !timer->cancelled) {
            mal_process_set_element(vm, mal_value_to_object(result), index++, "Timeout");
        }
    }
    for (i32 i = 0; i < host->reactor.pending_ops; i++) {
        mal_process_set_element(vm, mal_value_to_object(result), index++, "IO");
    }
    usize tasks = atomic_load_explicit(&host->reactor.retained_work, memory_order_acquire);
    for (usize i = 0; i < tasks; i++) {
        mal_process_set_element(vm, mal_value_to_object(result), index++, "HostTask");
    }
    mal_gc_unroot(&root);
    return result;
}

static MalValue mal_process_get_report(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt; (void) callee;
    MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalObject *header = mal_value_to_object(roots[1]);
    MalValue process = vm->intrinsics[MAL_INTRINSIC_NODE_PROCESS_MODULE];
    const char *metadata[] = {"arch", "platform"};
    for (usize i = 0; i < countof(metadata); i++) {
        MalValue value;
        if (mal_vm_get_property(vm, process, mal_intrinsic_string_key(vm, (const byte *) metadata[i]), &value)) {
            mal_intrinsic_define_data(vm, header, (const byte *) metadata[i], value, MAL_PROPERTY_ENUMERABLE);
        }
    }
    mal_intrinsic_define_data(vm, header, (const byte *) "processId",
        mal_value_from_i32((i32) getpid()), MAL_PROPERTY_ENUMERABLE);
    struct utsname system;
    if (uname(&system) == 0) {
        mal_intrinsic_define_data(vm, header, (const byte *) "osName",
            mal_process_utf8_string(vm, system.sysname), MAL_PROPERTY_ENUMERABLE);
        mal_intrinsic_define_data(vm, header, (const byte *) "osRelease",
            mal_process_utf8_string(vm, system.release), MAL_PROPERTY_ENUMERABLE);
    }
#if defined(__GLIBC__)
    mal_intrinsic_define_data(vm, header, (const byte *) "glibcVersionRuntime",
        mal_process_utf8_string(vm, gnu_get_libc_version()), MAL_PROPERTY_ENUMERABLE);
#endif
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "header",
        roots[1], MAL_PROPERTY_ENUMERABLE);
    MalValue result = roots[0];
    mal_gc_unroot(&root);
    return result;
}

static MalValue mal_process_stdio_complete(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalNativeFunctionObject *task = mal_value_to_native_function_object(callee);
    MalValue callback = mal_native_function_object_get_slot(task, 1);
    MalValue error = mal_native_function_object_get_slot(task, 2);
    if (mal_value_is_callable(callback)) {
        mal_vm_call_value(vm, callback, mal_value_new_undefined(),
            mal_value_is_undefined(error) ? nullptr : &error,
            mal_value_is_undefined(error) ? 0 : 1);
    }
    if (!mal_value_is_undefined(error) && vm->completion.kind != MAL_COMPLETION_THROW) {
        MalValue stream = mal_native_function_object_get_slot(task, 0);
        MalValue emit;
        MalValue arguments[] = {
            mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "error")), error,
        };
        MalRootSpan root;
        mal_gc_root(&root, arguments, countof(arguments));
        if (mal_vm_get_property(vm, stream,
                mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_EMIT), &emit)) {
            mal_vm_call_value(vm, emit, stream, arguments, 2);
        }
        mal_gc_unroot(&root);
    }
    return mal_value_new_undefined();
}

static MalValue mal_process_stdio_write(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt;
    (void) callee;
    if (argc < 1) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "The \"chunk\" argument is required");
        return mal_value_new_undefined();
    }

    MalValue fd_value;
    if (!mal_vm_get_property(
            vm, self, mal_intrinsic_string_key(vm, (const byte *) "fd"), &fd_value)
        || !mal_ops_is_number(fd_value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "stdio write called on incompatible receiver");
        return mal_value_new_undefined();
    }
    f64 fd_number = mal_ops_number_as_f64(fd_value);
    if (fd_number != STDOUT_FILENO && fd_number != STDERR_FILENO) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "stdio stream has an invalid file descriptor");
        return mal_value_new_undefined();
    }
    int fd = (int) fd_number;

    MalValue callback = argc > 1 && mal_value_is_callable(args[1]) ? args[1]
        : argc > 2 ? args[2] : mal_value_new_undefined();
    if (!mal_value_is_undefined(callback) && !mal_value_is_callable(callback)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Write callback must be a function");
        return mal_value_new_undefined();
    }
    byte *owned = nullptr;
    const byte *bytes;
    usize length = 0;
    if (mal_value_is_string(args[0])) {
        if (argc > 1 && mal_value_is_string(args[1])
            && !mal_node_buffer_encoding_is_known(args[1])) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Unknown write encoding");
            return mal_value_new_undefined();
        }
        owned = mal_node_buffer_decode_string(vm, args[0],
            argc > 1 && mal_value_is_string(args[1]) ? args[1] : mal_value_new_undefined(), &length);
        if (owned == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return mal_value_new_undefined();
        }
        bytes = owned;
    } else if (mal_value_is_typed_array_object(args[0])) {
        MalBufferSourceSpan span;
        if (mal_buffer_source_span(args[0], &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid write buffer");
            return mal_value_new_undefined();
        }
        bytes = mal_buffer_source_span_private(&span, &owned);
        length = span.length;
    } else {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Write chunk must be a string or Uint8Array");
        return mal_value_new_undefined();
    }
    if (bytes == nullptr && length > 0) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    /* `console` writes through the stream's buffer; flushing it first keeps the
     * program's output in the order it wrote it. */
    fflush(fd == STDOUT_FILENO ? stdout : stderr);
    int write_error = 0;
    usize offset = 0;
    while (offset < length) {
        ssize_t written = write(fd, bytes + offset, length - offset);
        if (written < 0 && errno == EINTR) continue;
        if (written <= 0) {
            write_error = errno;
            break;
        }
        offset += (usize) written;
    }
    free(owned);
    MalValue roots[] = {self, callback, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (write_error != 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, strerror(write_error));
        roots[2] = vm->completion.value;
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL,
            .value = mal_value_new_undefined()};
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[2]), (const byte *) "code",
            mal_process_utf8_string(vm, write_error == EPIPE ? "EPIPE" : "EIO"),
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    }
    if (write_error != 0 || mal_value_is_callable(callback)) {
        roots[3] = mal_value_from_native_function_object(
            mal_native_function_object_new_with_slots(&vm->heap,
                mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                mal_intrinsic_ascii(vm, (const byte *) "writeComplete"),
                mal_process_stdio_complete, roots, 3));
        mal_vm_enqueue_next_tick(vm, roots[3]);
    }
    mal_gc_unroot(&root);
    return mal_value_new_boolean(write_error == 0);
}

static MalValue mal_process_emit_warning(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    enum { WARNING, TYPE, CODE, CTOR, DETAIL, OPTIONS, NAME, FLAG, ROOT_COUNT };
    MalValue slots[ROOT_COUNT];
    for (usize i = 0; i < ROOT_COUNT; i++) slots[i] = i < 4 && i < (usize) argc ? args[i] : MAL_VALUE_UNDEFINED;
    MalRootSpan root;
    mal_gc_root(&root, slots, ROOT_COUNT);
    MalValue process = vm->intrinsics[MAL_INTRINSIC_NODE_PROCESS_MODULE];
    if (!mal_vm_get_property(vm, process, mal_intrinsic_string_key(vm, "noDeprecation"), &slots[FLAG])) goto done;
    if (mal_value_is_truthy(slots[FLAG]) && mal_value_is_string(slots[TYPE]) &&
        mal_string_equals_ascii(mal_value_to_string(slots[TYPE]), "DeprecationWarning")) goto done;
    if (mal_value_is_callable(slots[TYPE])) {
        slots[CTOR] = slots[TYPE];
        slots[TYPE] = slots[CODE] = MAL_VALUE_UNDEFINED;
    } else if (mal_value_is_object(slots[TYPE]) && !mal_value_is_array_object(slots[TYPE])) {
        slots[OPTIONS] = slots[TYPE];
        if (!mal_vm_get_property(vm, slots[OPTIONS], mal_intrinsic_string_key(vm, "ctor"), &slots[CTOR]) ||
            !mal_vm_get_property(vm, slots[OPTIONS], mal_intrinsic_string_key(vm, "code"), &slots[CODE]) ||
            !mal_vm_get_property(vm, slots[OPTIONS], mal_intrinsic_string_key(vm, "detail"), &slots[DETAIL])) goto done;
        if (mal_value_is_string(slots[DETAIL])) {
            if (!mal_vm_get_property(vm, slots[OPTIONS], mal_intrinsic_string_key(vm, "detail"), &slots[DETAIL])) goto done;
        } else slots[DETAIL] = MAL_VALUE_UNDEFINED;
        if (!mal_vm_get_property(vm, slots[OPTIONS], mal_intrinsic_string_key(vm, "type"), &slots[TYPE])) goto done;
        if (!mal_value_is_truthy(slots[TYPE])) slots[TYPE] = MAL_VALUE_UNDEFINED;
    }
    if (!mal_value_is_undefined(slots[TYPE]) && !mal_value_is_string(slots[TYPE])) {
        mal_node_throw_invalid_arg_type(vm, "type", "of type string", slots[TYPE]);
        goto done;
    }
    if (mal_value_is_callable(slots[CODE])) {
        slots[CTOR] = slots[CODE];
        slots[CODE] = MAL_VALUE_UNDEFINED;
    } else if (!mal_value_is_undefined(slots[CODE]) && !mal_value_is_string(slots[CODE])) {
        mal_node_throw_invalid_arg_type(vm, "code", "of type string", slots[CODE]);
        goto done;
    }
    if (mal_value_is_string(slots[WARNING])) {
        if (!mal_value_is_truthy(slots[TYPE])) slots[TYPE] = mal_value_from_string(mal_intrinsic_ascii(vm, "Warning"));
        slots[WARNING] = mal_node_new_warning(vm, slots[WARNING], slots[TYPE]);
        if (!mal_value_is_object(slots[WARNING])) goto done;
        MalPropertyFlags flags = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE | MAL_PROPERTY_ENUMERABLE;
        if (!mal_value_is_undefined(slots[CODE])) mal_intrinsic_define_data(vm, mal_value_to_object(slots[WARNING]), "code", slots[CODE], flags);
        if (!mal_value_is_undefined(slots[DETAIL])) mal_intrinsic_define_data(vm, mal_value_to_object(slots[WARNING]), "detail", slots[DETAIL], flags);
        mal_builtin_error_recapture_stack(vm, slots[WARNING], slots[CTOR]);
    } else if (!mal_vm_instanceof(vm, slots[WARNING], vm->intrinsics[MAL_INTRINSIC_ERROR_CONSTRUCTOR])) {
        if (vm->completion.kind != MAL_COMPLETION_THROW)
            mal_node_throw_invalid_arg_type(vm, "warning", "of type string or an instance of Error", slots[WARNING]);
        goto done;
    }
    if (!mal_vm_get_property(vm, slots[WARNING], mal_intrinsic_string_key(vm, "name"), &slots[NAME])) goto done;
    bool throw_warning = false;
    if (mal_value_is_string(slots[NAME]) && mal_string_equals_ascii(mal_value_to_string(slots[NAME]), "DeprecationWarning")) {
        if (!mal_vm_get_property(vm, process, mal_intrinsic_string_key(vm, "noDeprecation"), &slots[FLAG]) || mal_value_is_truthy(slots[FLAG])) goto done;
        if (!mal_vm_get_property(vm, process, mal_intrinsic_string_key(vm, "throwDeprecation"), &slots[FLAG])) goto done;
        throw_warning = mal_value_is_truthy(slots[FLAG]);
    }
    mal_node_schedule_warning(vm, slots[WARNING], throw_warning);
done:
    mal_gc_unroot(&root);
    return MAL_VALUE_UNDEFINED;
}

// Checkpoint hooks are registered per isolate, matching web_host_timer's registry.
static MAL_ISOLATE_LOCAL bool mal_process_hooks_registered;

/* The installed process object. Read from the intrinsic rather than globalThis
 * so a program that reassigns the `process` global keeps its emitter identity. */
static MalValue mal_process_object(MalVm *vm) {
    return vm->intrinsics[MAL_INTRINSIC_NODE_PROCESS_MODULE];
}

/* Call the JS-visible `emit`, so a subclassed or patched emit still sees the
 * host-originated events. */
static void mal_process_emit(MalVm *vm, const char *event, MalValue argument) {
    MalValue roots[] = {mal_process_object(vm), mal_value_new_undefined(),
                        mal_value_new_undefined(), argument};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_value_is_object(roots[0])) {
        roots[2] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) event));
        if (mal_vm_get_property(
                vm, roots[0], mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_EMIT), &roots[1])
            && mal_value_is_callable(roots[1])) {
            mal_vm_call_value(vm, roots[1], roots[0], roots + 2, 2);
        }
    }
    mal_gc_unroot(&root);
}

static void mal_process_sync_signal(MalVm *vm, MalHostSignal signal) {
    if (mal_workers_is_worker()) return;
    MalHost *host = mal_host(vm);
    if (host == nullptr) {
        return;
    }
    u32 listeners = mal_node_events_listener_count(
        vm, mal_process_object(vm), mal_host_signal_name(signal));
    if (listeners > 0) {
        (void) mal_host_signal_listen(&host->reactor, signal);
    } else {
        mal_host_signal_unlisten(&host->reactor, signal);
    }
}

/* node:events change hook: re-derive both dispositions from the current listener
 * counts. Re-deriving rather than tracking transitions is what makes
 * removeAllListeners() — which clears every event at once — come out right. */
static void mal_process_listeners_changed(MalVm *vm, MalValue receiver, void *owner) {
    (void) owner;
    mal_ipc_process_listeners_changed(vm, receiver);
    for (int i = 0; i < MAL_HOST_SIGNAL_COUNT; i++) {
        mal_process_sync_signal(vm, (MalHostSignal) i);
    }
}

/* Macrotask source: deliver at most one flagged signal per turn so microtasks
 * drain between deliveries, like any other macrotask. */
bool mal_process_deliver_pending_signal(MalVm *vm) {
    MalHost *host = mal_host(vm);
    if (host == nullptr || mal_workers_is_worker()) return false;
    for (int i = 0; i < MAL_HOST_SIGNAL_COUNT; i++) {
        MalHostSignal signal = (MalHostSignal) i;
        if (!mal_host_signal_take(&host->reactor, signal)) {
            continue;
        }
        const char *name = mal_host_signal_name(signal);
        MalValue argument =
            mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) name));
        MalRootSpan root;
        mal_gc_root(&root, &argument, 1);
        mal_process_emit(vm, name, argument);
        mal_gc_unroot(&root);
        return true;
    }
    return false;
}

static bool mal_process_emit_before_exit(MalVm *vm) {
    // An uncaught top-level exception is a fatal error, not a clean drain.
    if (vm->completion.kind == MAL_COMPLETION_THROW
        || mal_node_events_listener_count(vm, mal_process_object(vm), "beforeExit") == 0) {
        return false;
    }
    mal_process_emit(vm, "beforeExit", mal_value_from_f64(mal_process_pending_exit_code(vm, 0)));
    return true;
}

static MalValue mal_process_stdio_columns(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalValue fd;
    struct winsize dimensions;
    if (!mal_vm_get_property(vm, self,
            mal_intrinsic_string_key(vm, (const byte *) "fd"), &fd)
        || !mal_ops_is_number(fd)
        || ioctl((int) mal_ops_number_as_f64(fd), TIOCGWINSZ, &dimensions) != 0) {
        return mal_value_new_undefined();
    }
    return mal_value_from_i32(dimensions.ws_col);
}

static MAL_ISOLATE_LOCAL MalProcessStdinFactory mal_process_stdin_factory;

void mal_process_set_stdin_factory(MalProcessStdinFactory factory) {
    mal_process_stdin_factory = factory;
}

static MalValue mal_process_build_stdio(MalVm *vm, int fd);

/* Like Node, process.stdin is built on its first read; slot 0 keeps it. */
static MalValue mal_process_get_stdin(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    MalValue roots[] = {callee, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalNativeFunctionObject *getter = mal_value_to_native_function_object(roots[0]);
    roots[1] = mal_native_function_object_get_slot(getter, 0);
    if (mal_value_is_undefined(roots[1]) && mal_process_stdin_factory != nullptr) {
        roots[1] = mal_process_stdin_factory(vm);
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW && mal_value_is_undefined(roots[1])) {
        roots[1] = mal_process_build_stdio(vm, STDIN_FILENO);
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        mal_native_function_object_set_slot(getter, 0, roots[1]);
    }
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : roots[1];
}

/* Bindings snapshot `process` when node:process installs, as Node's builtin ESM facade
 * reads every export, but module export never runs accessors, so read stdin here. */
static void mal_process_bind_stdin(MalVm *vm, const MalHostInstallSlot *slots, i32 count) {
    for (i32 i = 0; i < count && vm->completion.kind != MAL_COMPLETION_THROW; i++) {
        if (strcmp(slots[i].name, "stdin") != 0) continue;
        MalValue value;
        if (mal_vm_get_property(vm, mal_process_object(vm),
                mal_intrinsic_string_key(vm, (const byte *) "stdin"), &value)) {
            vm->globals[slots[i].slot] = value;
        }
    }
}

static MalValue mal_process_build_stdio(MalVm *vm, int fd) {
    const MalPropertyFlags flags =
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
    MalValue stream_value = mal_value_from_object(mal_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_PROTOTYPE])));
    MalRootSpan root;
    mal_gc_root(&root, &stream_value, 1);
    MalObject *stream = mal_value_to_object(stream_value);
    mal_intrinsic_define_data(
        vm, stream, (const byte *) "fd", mal_value_from_i32(fd), flags);
    if (isatty(fd) == 1) {
        mal_intrinsic_define_data(vm, stream, (const byte *) "isTTY", mal_value_new_boolean(true), flags);
    }
    if (fd != STDIN_FILENO) {
        mal_intrinsic_define_method_n(
            vm, stream, (const byte *) "write", 1, mal_process_stdio_write);
        mal_intrinsic_define_getter(vm, stream, (const byte *) "columns",
            (const byte *) "get columns", mal_process_stdio_columns,
            MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    }
    mal_gc_unroot(&root);
    return stream_value;
}

static u64 mal_process_start_ns;

__attribute__((constructor)) static void mal_process_record_start(void) {
    mal_process_start_ns = mal_process_monotonic_ns();
}

static MalValue mal_process_uptime(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm, (void) self, (void) args, (void) argc, (void) nt, (void) callee;
    return mal_value_from_f64((f64) (mal_process_monotonic_ns() - mal_process_start_ns) / 1e9);
}

static f64 mal_process_timeval_us(struct timeval value) {
    return (f64) value.tv_sec * 1e6 + (f64) value.tv_usec;
}

static MalValue mal_process_cpu_result(
    MalVm *vm, MalValue previous, f64 user, f64 system) {
    if (!mal_value_is_undefined(previous) && !mal_value_is_null(previous)) {
        static const char *const fields[] = {"user", "system"};
        f64 *totals[] = {&user, &system};
        for (usize i = 0; i < countof(fields); i++) {
            MalValue field;
            if (!mal_vm_get_property(vm, previous,
                    mal_intrinsic_string_key(vm, (const byte *) fields[i]), &field)) {
                return mal_value_new_undefined();
            }
            char name[32];
            snprintf(name, sizeof name, "prevValue.%s", fields[i]);
            if (!mal_node_validate_number(vm, field, name)) return mal_value_new_undefined();
            f64 number = mal_ops_number_as_f64(field);
            if (number < 0 || !isfinite(number)) {
                mal_node_throw_out_of_range(vm, name, ">= 0 && <= 9007199254740991", field);
                return mal_value_new_undefined();
            }
            *totals[i] -= number;
        }
    }
    MalValue result = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    mal_intrinsic_define_data(vm, mal_value_to_object(result), (const byte *) "user",
        mal_value_from_f64(user), MAL_PROCESS_VISIBLE);
    mal_intrinsic_define_data(vm, mal_value_to_object(result), (const byte *) "system",
        mal_value_from_f64(system), MAL_PROCESS_VISIBLE);
    mal_gc_unroot(&root);
    return result;
}

static MalValue mal_process_cpu_usage(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) nt, (void) callee;
    struct rusage usage;
    getrusage(RUSAGE_SELF, &usage);
    return mal_process_cpu_result(vm, argc > 0 ? args[0] : mal_value_new_undefined(),
        mal_process_timeval_us(usage.ru_utime), mal_process_timeval_us(usage.ru_stime));
}

static MalValue mal_process_thread_cpu_usage(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) nt, (void) callee;
    f64 user = 0, system = 0;
#if defined(__APPLE__)
    thread_basic_info_data_t info;
    mach_msg_type_number_t count = THREAD_BASIC_INFO_COUNT;
    mach_port_t thread = mach_thread_self();
    if (thread_info(thread, THREAD_BASIC_INFO, (thread_info_t) &info, &count) == KERN_SUCCESS) {
        user = (f64) info.user_time.seconds * 1e6 + (f64) info.user_time.microseconds;
        system = (f64) info.system_time.seconds * 1e6 + (f64) info.system_time.microseconds;
    }
    mach_port_deallocate(mach_task_self(), thread);
#elif defined(RUSAGE_THREAD)
    struct rusage usage;
    getrusage(RUSAGE_THREAD, &usage);
    user = mal_process_timeval_us(usage.ru_utime);
    system = mal_process_timeval_us(usage.ru_stime);
#endif
    return mal_process_cpu_result(vm, argc > 0 ? args[0] : mal_value_new_undefined(), user, system);
}

static MalValue mal_process_resource_usage(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) args, (void) argc, (void) nt, (void) callee;
    struct rusage usage;
    getrusage(RUSAGE_SELF, &usage);
#if defined(__APPLE__)
    f64 max_rss = (f64) usage.ru_maxrss / 1024;
#else
    f64 max_rss = (f64) usage.ru_maxrss;
#endif
    const struct {
        const char *name;
        f64 value;
    } fields[] = {
        {"userCPUTime", mal_process_timeval_us(usage.ru_utime)},
        {"systemCPUTime", mal_process_timeval_us(usage.ru_stime)},
        {"maxRSS", max_rss},
        {"sharedMemorySize", (f64) usage.ru_ixrss},
        {"unsharedDataSize", (f64) usage.ru_idrss},
        {"unsharedStackSize", (f64) usage.ru_isrss},
        {"minorPageFault", (f64) usage.ru_minflt},
        {"majorPageFault", (f64) usage.ru_majflt},
        {"swappedOut", (f64) usage.ru_nswap},
        {"fsRead", (f64) usage.ru_inblock},
        {"fsWrite", (f64) usage.ru_oublock},
        {"ipcSent", (f64) usage.ru_msgsnd},
        {"ipcReceived", (f64) usage.ru_msgrcv},
        {"signalsCount", (f64) usage.ru_nsignals},
        {"voluntaryContextSwitches", (f64) usage.ru_nvcsw},
        {"involuntaryContextSwitches", (f64) usage.ru_nivcsw},
    };
    MalValue result = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalRootSpan root;
    mal_gc_root(&root, &result, 1);
    for (usize i = 0; i < countof(fields); i++) {
        mal_intrinsic_define_data(vm, mal_value_to_object(result), (const byte *) fields[i].name,
            mal_value_from_f64(fields[i].value), MAL_PROCESS_VISIBLE);
    }
    mal_gc_unroot(&root);
    return result;
}

static MalValue mal_process_available_memory(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm, (void) self, (void) args, (void) argc, (void) nt, (void) callee;
    f64 available = 0;
#if defined(__APPLE__)
    vm_statistics64_data_t stats;
    mach_msg_type_number_t count = HOST_VM_INFO64_COUNT;
    if (host_statistics64(mach_host_self(), HOST_VM_INFO64, (host_info64_t) &stats, &count)
        == KERN_SUCCESS) {
        available = (f64) stats.free_count * (f64) sysconf(_SC_PAGESIZE);
    }
#else
    long pages = sysconf(_SC_AVPHYS_PAGES);
    if (pages > 0) available = (f64) pages * (f64) sysconf(_SC_PAGESIZE);
#endif
    return mal_value_from_f64(available);
}

/* No cgroup or rlimit constraint is detected, which Node reports as 0. */
static MalValue mal_process_constrained_memory(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm, (void) self, (void) args, (void) argc, (void) nt, (void) callee;
    return mal_value_from_i32(0);
}

static MalValue mal_process_abort(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm, (void) self, (void) args, (void) argc, (void) nt, (void) callee;
    fflush(stdout);
    fflush(stderr);
    abort();
}

static MalValue mal_process_really_exit(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) nt, (void) callee;
    f64 code = 0;
    if (argc > 0 && !mal_value_is_undefined(args[0])
        && !mal_process_exit_code_number(vm, args[0], &code)) {
        return mal_value_new_undefined();
    }
    fflush(stdout);
    fflush(stderr);
    if (mal_workers_exit_current(vm, mal_process_status(code))) return mal_value_new_undefined();
    _exit(mal_process_status(code));
}

static MalValue mal_process_unsupported(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) args, (void) argc, (void) nt;
    MalString *name = mal_vm_callable_name(vm, callee);
    usize length = 0;
    byte *utf8 = name == nullptr ? nullptr : mal_string_to_utf8(name, &length);
    char message[160];
    snprintf(message, sizeof message, "process.%.*s is not supported by this runtime",
        (int) length, utf8 == nullptr ? "" : (const char *) utf8);
    free(utf8);
    mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message, "ERR_METHOD_NOT_IMPLEMENTED");
    return mal_value_new_undefined();
}

#define MAL_PROCESS_CAPTURE_KEY "_malUncaughtCapture"

static MalValue mal_process_capture_callback(MalVm *vm) {
    MalValue process = mal_process_object(vm);
    if (!mal_value_is_object(process)) return mal_value_new_undefined();
    MalPropertyLookup found = mal_object_get_own(mal_value_to_object(process),
        mal_intrinsic_string_key(vm, (const byte *) MAL_PROCESS_CAPTURE_KEY));
    return found.present ? found.desc.value : mal_value_new_undefined();
}

static MalValue mal_process_set_capture_callback(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) nt, (void) callee;
    MalValue callback = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_null(callback) && !mal_value_is_callable(callback)) {
        mal_node_throw_invalid_arg_type(vm, "fn", "of type function or null", callback);
        return mal_value_new_undefined();
    }
    if (!mal_value_is_null(callback) && mal_value_is_callable(mal_process_capture_callback(vm))) {
        mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "`process.setupUncaughtExceptionCapture()` was called while a capture callback "
            "was already active", "ERR_UNCAUGHT_EXCEPTION_CAPTURE_ALREADY_SET");
        return mal_value_new_undefined();
    }
    MalValue process = mal_process_object(vm);
    if (mal_value_is_object(process)) {
        mal_intrinsic_define_data(vm, mal_value_to_object(process),
            (const byte *) MAL_PROCESS_CAPTURE_KEY, callback,
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    }
    return mal_value_new_undefined();
}

static MalValue mal_process_has_capture_callback(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) args, (void) argc, (void) nt, (void) callee;
    return mal_value_new_boolean(mal_value_is_callable(mal_process_capture_callback(vm)));
}

static bool mal_process_emit_values(MalVm *vm, const char *event, const MalValue *values, i32 count) {
    MalValue roots[5] = {mal_process_object(vm)};
    for (i32 i = 0; i < count && i < 3; i++) roots[2 + i] = values[i];
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) event));
    bool handled = false;
    MalValue emit;
    if (mal_vm_get_property(vm, roots[0], mal_intrinsic_hot_string_key(vm, MAL_HOT_KEY_EMIT), &emit)
        && mal_value_is_callable(emit)) {
        MalCompletion result = mal_vm_call_value(vm, emit, roots[0], roots + 1, 1 + count);
        handled = result.kind == MAL_COMPLETION_NORMAL && mal_value_is_truthy(result.value);
    }
    mal_gc_unroot(&root);
    return handled;
}

static bool mal_process_notify_rejection(MalVm *vm, MalValue promise_value, bool handled) {
    MalPromiseObject *promise = mal_value_to_promise_object(promise_value);
    if (!handled) {
        MalValue args[] = {promise->result, promise_value};
        return mal_process_emit_values(vm, "unhandledRejection", args, 2);
    }
    if (!mal_process_emit_values(vm, "rejectionHandled", &promise_value, 1) &&
        vm->completion.kind != MAL_COMPLETION_THROW) {
        char message[96];
        snprintf(message, sizeof(message), "Promise rejection was handled asynchronously (rejection id: %u)", promise->rejection_id);
        MalValue name = mal_value_from_string(mal_intrinsic_ascii(vm, "PromiseRejectionHandledWarning"));
        MalValue text = mal_value_from_string(mal_string_new_ascii(&vm->heap, (const byte *) message, strlen(message)));
        mal_node_queue_warning(vm, text, name);
    }
    return true;
}

/* lib/internal/process/execution.js: an unhandled rejection reaches 'unhandledRejection'
 * listeners first; otherwise it and every uncaught throw go to the capture callback or
 * 'uncaughtException', after 'uncaughtExceptionMonitor' has seen it. */
static bool mal_process_handle_uncaught(
    MalVm *vm, MalValue error, bool from_rejection) {
    MalValue process = mal_process_object(vm);
    if (!mal_value_is_object(process)) return false;
    MalValue roots[] = {error, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool handled = false;
    roots[1] = mal_value_from_string(mal_intrinsic_ascii(
        vm, (const byte *) (from_rejection ? "unhandledRejection" : "uncaughtException")));
    MalValue origin_args[] = {roots[0], roots[1]};
    if (mal_node_events_listener_count(vm, process, "uncaughtExceptionMonitor") > 0) {
        mal_process_emit_values(vm, "uncaughtExceptionMonitor", origin_args, 2);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    }
    MalValue capture = mal_process_capture_callback(vm);
    if (mal_value_is_callable(capture)) {
        mal_vm_call_value(vm, capture, mal_value_new_undefined(), roots, 1);
        handled = vm->completion.kind != MAL_COMPLETION_THROW;
    } else if (mal_node_events_listener_count(vm, process, "uncaughtException") > 0) {
        mal_process_emit_values(vm, "uncaughtException", origin_args, 2);
        handled = vm->completion.kind != MAL_COMPLETION_THROW;
    }
done:
    mal_gc_unroot(&root);
    return handled;
}

static MalValue mal_process_source_maps_enabled(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm, (void) self, (void) args, (void) argc, (void) nt;
    return mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
}

static MalValue mal_process_set_source_maps_enabled(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) nt, (void) callee;
    MalValue value = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_boolean(value)) {
        mal_node_throw_invalid_arg_type(vm, "enabled", "of type boolean", value);
        return mal_value_new_undefined();
    }
    MalValue process = mal_process_object(vm);
    MalPropertyLookup getter = mal_value_is_object(process)
        ? mal_object_get_own(mal_value_to_object(process),
            mal_intrinsic_string_key(vm, (const byte *) "sourceMapsEnabled"))
        : (MalPropertyLookup) {0};
    if (getter.present && (getter.desc.flags & MAL_PROPERTY_ACCESSOR) != 0
        && mal_value_is_native_function_object(getter.desc.getter)) {
        mal_native_function_object_set_slot(
            mal_value_to_native_function_object(getter.desc.getter), 0, value);
    }
    return mal_value_new_undefined();
}

/* process.ref/unref(maybeRefable): Node prefers the nodejs.ref/unref symbol hook. */
static MalValue mal_process_ref_impl(MalVm *vm, MalValue target, bool referenced) {
    if (!mal_value_is_object(target)) return mal_value_new_undefined();
    MalValue roots[] = {target, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalString *symbol_name = mal_intrinsic_ascii(
        vm, (const byte *) (referenced ? "nodejs.ref" : "nodejs.unref"));
    MalSymbol *symbol = mal_symbol_registry_find(&vm->symbol_registry, symbol_name);
    bool called = false;
    if (symbol != nullptr && mal_vm_get_property(vm, roots[0],
            mal_key_from_value(mal_value_from_symbol(symbol)), &roots[1])
        && mal_value_is_callable(roots[1])) {
        mal_vm_call_value(vm, roots[1], roots[0], nullptr, 0);
        called = true;
    }
    if (!called && vm->completion.kind != MAL_COMPLETION_THROW
        && mal_vm_get_property(vm, roots[0],
            mal_intrinsic_string_key(vm, (const byte *) (referenced ? "ref" : "unref")), &roots[1])
        && mal_value_is_callable(roots[1])) {
        mal_vm_call_value(vm, roots[1], roots[0], nullptr, 0);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue mal_process_ref(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) nt, (void) callee;
    return mal_process_ref_impl(vm, argc > 0 ? args[0] : mal_value_new_undefined(), true);
}

static MalValue mal_process_unref(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) nt, (void) callee;
    return mal_process_ref_impl(vm, argc > 0 ? args[0] : mal_value_new_undefined(), false);
}

typedef enum MalProcessIdentity {
    MAL_PROCESS_SETUID,
    MAL_PROCESS_SETEUID,
    MAL_PROCESS_SETGID,
    MAL_PROCESS_SETEGID,
} MalProcessIdentity;

/* A numeric id, or a user or group name resolved through the passwd/group databases. */
static bool mal_process_identity_id(MalVm *vm, MalValue value, bool group, const char *name, u32 *out) {
    if (mal_ops_is_number(value)) {
        f64 number;
        if (!mal_node_validate_integer(vm, value, name, 0, 4294967295.0, &number)) return false;
        *out = (u32) number;
        return true;
    }
    if (!mal_value_is_string(value)) {
        mal_node_throw_invalid_arg_type(vm, name, "one of type number or string", value);
        return false;
    }
    usize length = 0;
    byte *utf8 = mal_string_to_utf8(mal_value_to_string(value), &length);
    char *text = utf8 == nullptr ? nullptr : realloc(utf8, length + 1);
    if (text == nullptr) {
        free(utf8);
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    text[length] = '\0';
    bool found = false;
    if (group) {
        struct group *entry = getgrnam(text);
        if (entry != nullptr) {
            *out = (u32) entry->gr_gid;
            found = true;
        }
    } else {
        struct passwd *entry = getpwnam(text);
        if (entry != nullptr) {
            *out = (u32) entry->pw_uid;
            found = true;
        }
    }
    if (!found) {
        char message[320];
        snprintf(message, sizeof message, "%s identifier does not exist: %s",
            group ? "Group" : "User", text);
        mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message, "ERR_UNKNOWN_CREDENTIAL");
    }
    free(text);
    return found;
}

static MalValue mal_process_set_identity(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) nt;
    MalProcessIdentity kind = (MalProcessIdentity) mal_value_to_i32(
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0));
    static const char *const names[] = {"id", "id", "id", "id"};
    static const char *const syscalls[] = {"setuid", "seteuid", "setgid", "setegid"};
    bool group = kind == MAL_PROCESS_SETGID || kind == MAL_PROCESS_SETEGID;
    u32 id;
    if (!mal_process_identity_id(vm, argc > 0 ? args[0] : mal_value_new_undefined(), group,
            names[kind], &id)) {
        return mal_value_new_undefined();
    }
    int status = kind == MAL_PROCESS_SETUID ? setuid((uid_t) id)
        : kind == MAL_PROCESS_SETEUID ? seteuid((uid_t) id)
        : kind == MAL_PROCESS_SETGID ? setgid((gid_t) id)
        : setegid((gid_t) id);
    if (status != 0) mal_node_throw_errno(vm, errno, syscalls[kind], nullptr, nullptr);
    return mal_value_new_undefined();
}

static MalValue mal_process_setgroups(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) nt, (void) callee;
    MalValue list = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_array_object(list)) {
        mal_node_throw_invalid_arg_type(vm, "groups", "an instance of Array", list);
        return mal_value_new_undefined();
    }
    u32 count = mal_array_object_length(mal_value_to_array_object(list));
    gid_t *groups = malloc(sizeof(gid_t) * (count == 0 ? 1 : count));
    if (groups == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    for (u32 i = 0; i < count; i++) {
        MalValue item;
        char name[32];
        snprintf(name, sizeof name, "groups[%u]", i);
        u32 id;
        if (!mal_vm_get_property(vm, list, mal_key_index(i), &item)
            || !mal_process_identity_id(vm, item, true, name, &id)) {
            free(groups);
            return mal_value_new_undefined();
        }
        groups[i] = (gid_t) id;
    }
    if (setgroups((int) count, groups) != 0) mal_node_throw_errno(vm, errno, "setgroups", nullptr, nullptr);
    free(groups);
    return mal_value_new_undefined();
}

static MalValue mal_process_initgroups(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) nt, (void) callee;
    MalValue user = argc > 0 ? args[0] : mal_value_new_undefined();
    u32 uid, gid;
    if (!mal_process_identity_id(vm, user, false, "user", &uid)
        || !mal_process_identity_id(vm, argc > 1 ? args[1] : mal_value_new_undefined(), true,
            "extraGroup", &gid)) {
        return mal_value_new_undefined();
    }
    struct passwd *entry = getpwuid((uid_t) uid);
    if (entry == nullptr) {
        mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "User identifier does not exist",
            "ERR_UNKNOWN_CREDENTIAL");
        return mal_value_new_undefined();
    }
    if (initgroups(entry->pw_name, (int) gid) != 0) {
        mal_node_throw_errno(vm, errno, "initgroups", nullptr, nullptr);
    }
    return mal_value_new_undefined();
}

static char *mal_process_c_string(MalVm *vm, MalValue value) {
    MalString *string;
    if (!mal_vm_to_string(vm, value, &string)) return nullptr;
    usize length = 0;
    byte *utf8 = mal_string_to_utf8(string, &length);
    char *text = utf8 == nullptr ? nullptr : realloc(utf8, length + 1);
    if (text == nullptr) {
        free(utf8);
        mal_vm_throw_allocation_error(vm);
        return nullptr;
    }
    text[length] = '\0';
    return text;
}

static void mal_process_free_strings(char **strings) {
    if (strings == nullptr) return;
    for (char **cursor = strings; *cursor != nullptr; cursor++) free(*cursor);
    free(strings);
}

/* process.execve(file[, args[, env]]) replaces the process image; it only returns by throwing. */
static MalValue mal_process_execve(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) nt, (void) callee;
    MalValue file = argc > 0 ? args[0] : mal_value_new_undefined();
    MalValue list = argc > 1 ? args[1] : mal_value_new_undefined();
    MalValue env = argc > 2 ? args[2] : mal_value_new_undefined();
    if (!mal_value_is_string(file)) {
        mal_node_throw_invalid_arg_type(vm, "execPath", "of type string", file);
        return mal_value_new_undefined();
    }
    if (!mal_value_is_undefined(list) && !mal_value_is_array_object(list)) {
        mal_node_throw_invalid_arg_type(vm, "args", "an instance of Array", list);
        return mal_value_new_undefined();
    }
    if (!mal_value_is_undefined(env) && !mal_value_is_object(env)) {
        mal_node_throw_invalid_arg_type(vm, "env", "of type object", env);
        return mal_value_new_undefined();
    }
    char *path = mal_process_c_string(vm, file);
    if (path == nullptr) return mal_value_new_undefined();
    u32 count = mal_value_is_undefined(list) ? 0 : mal_array_object_length(mal_value_to_array_object(list));
    char **argv = calloc((usize) count + 2, sizeof(char *));
    char **envp = nullptr;
    if (argv == nullptr) goto allocation_failed;
    if (count == 0) {
        argv[0] = strdup(path);
        if (argv[0] == nullptr) goto allocation_failed;
    }
    for (u32 i = 0; i < count; i++) {
        MalValue item;
        if (!mal_vm_get_property(vm, list, mal_key_index(i), &item)) goto failed;
        argv[i] = mal_process_c_string(vm, item);
        if (argv[i] == nullptr) goto failed;
    }
    if (mal_value_is_object(env)) {
        MalPropertyIter iter;
        mal_property_iter_init(&iter, mal_value_to_object(env), MAL_PROPERTY_ITER_ENUMERABLE_OWN_PROPERTY_ORDER);
        usize capacity = 16, used = 0;
        envp = calloc(capacity + 1, sizeof(char *));
        if (envp == nullptr) goto allocation_failed;
        MalKey key;
        MalPropertyDesc desc;
        while (mal_property_iter_next(&iter, &key, &desc)) {
            if (key.kind == MAL_KEY_SYMBOL || (desc.flags & MAL_PROPERTY_ACCESSOR) != 0) continue;
            char *name = mal_process_c_string(vm, key.value);
            char *text = name == nullptr ? nullptr : mal_process_c_string(vm, desc.value);
            if (text == nullptr) {
                free(name);
                goto failed;
            }
            if (used == capacity) {
                char **grown = realloc(envp, sizeof(char *) * (capacity * 2 + 1));
                if (grown == nullptr) {
                    free(name);
                    free(text);
                    goto allocation_failed;
                }
                envp = grown;
                capacity *= 2;
            }
            usize length = strlen(name) + strlen(text) + 2;
            envp[used] = malloc(length);
            if (envp[used] == nullptr) {
                free(name);
                free(text);
                goto allocation_failed;
            }
            snprintf(envp[used], length, "%s=%s", name, text);
            envp[++used] = nullptr;
            free(name);
            free(text);
        }
    }
    fflush(stdout);
    fflush(stderr);
    execve(path, argv, envp != nullptr ? envp : mal_process_environ());
    mal_node_throw_errno(vm, errno, "execve", path, nullptr);
    goto failed;
allocation_failed:
    mal_vm_throw_allocation_error(vm);
failed:
    free(path);
    mal_process_free_strings(argv);
    mal_process_free_strings(envp);
    return mal_value_new_undefined();
}

/* process.loadEnvFile(path = '.env'): existing environment variables win over the file. */
static MalValue mal_process_load_env_file(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) nt, (void) callee;
    MalValue path_value = argc > 0 && !mal_value_is_undefined(args[0]) ? args[0]
        : mal_process_utf8_string(vm, ".env");
    MalRootSpan path_root;
    mal_gc_root(&path_root, &path_value, 1);
    if (mal_value_is_object(path_value) && !mal_value_is_typed_array_object(path_value)) {
        MalValue pathname;
        if (!mal_vm_get_property(vm, path_value, mal_intrinsic_string_key(vm, (const byte *) "pathname"), &pathname)) {
            mal_gc_unroot(&path_root);
            return mal_value_new_undefined();
        }
        if (mal_value_is_string(pathname)) path_value = pathname;
    }
    char *path = nullptr;
    if (mal_value_is_string(path_value)) {
        usize length = 0;
        byte *utf8 = mal_string_to_utf8(mal_value_to_string(path_value), &length);
        path = utf8 == nullptr ? nullptr : realloc(utf8, length + 1);
        if (path != nullptr) path[length] = '\0';
        else free(utf8);
    } else if (mal_value_is_typed_array_object(path_value)) {
        MalBufferSourceSpan span;
        if (mal_buffer_source_span(path_value, &span) == MAL_BUFFER_SOURCE_SPAN_OK) {
            path = malloc(span.length + 1);
            if (path != nullptr) {
                mal_buffer_source_span_read(&span, 0, (byte *) path, span.length);
                path[span.length] = '\0';
            }
        }
    } else {
        mal_node_throw_invalid_arg_type(vm, "path",
            "of type string or an instance of Buffer or URL", path_value);
        mal_gc_unroot(&path_root);
        return mal_value_new_undefined();
    }
    mal_gc_unroot(&path_root);
    if (path == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    FILE *file = fopen(path, "rb");
    if (file == nullptr) {
        mal_node_throw_errno(vm, errno, "open", path, nullptr);
        free(path);
        return mal_value_new_undefined();
    }
    free(path);
    byte *content = nullptr;
    usize length = 0, capacity = 0;
    for (;;) {
        if (length == capacity) {
            capacity = capacity == 0 ? 4096 : capacity * 2;
            byte *grown = realloc(content, capacity);
            if (grown == nullptr) {
                free(content);
                fclose(file);
                mal_vm_throw_allocation_error(vm);
                return mal_value_new_undefined();
            }
            content = grown;
        }
        usize read = fread(content + length, 1, capacity - length, file);
        length += read;
        if (read == 0) break;
    }
    fclose(file);
    MalString *text = mal_string_from_utf8(&vm->heap, content, length);
    free(content);
    if (text == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    MalValue roots[] = {mal_value_from_string(text), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_vm_get_property(vm, mal_process_object(vm), mal_intrinsic_string_key(vm, (const byte *) "env"), &roots[1])
        && mal_value_is_object(roots[1])) {
        mal_node_dotenv_parse(vm, mal_value_to_string(roots[0]), roots[1], true);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

void mal_host_install_process(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    if (mal_node_module_install_cached(vm, "node:process", slots, count)) {
        mal_process_bind_stdin(vm, slots, count);
        return;
    }
    MalValue cached = vm->intrinsics[MAL_INTRINSIC_NODE_PROCESS_MODULE];
    if (!mal_value_is_undefined(cached)) {
        mal_node_module_publish(vm, "node:process", slots, count, cached);
        mal_process_bind_stdin(vm, slots, count);
        return;
    }
    // Materialize the realm's EventEmitter first so `process` can inherit from it
    // whichever of the two installers the program's manifest reaches first.
    mal_host_install_node_events(vm, nullptr, 0, launch);
    MalValue emitter_prototype = vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_PROTOTYPE];
    MalObject *process_prototype = mal_value_is_object(emitter_prototype)
        ? mal_value_to_object(emitter_prototype)
        : mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);

    MalValue process_val =
        mal_value_from_object(mal_object_new(&vm->heap, process_prototype));
    MalRootSpan root;
    mal_gc_root(&root, &process_val, 1);
    MalObject *process = mal_value_to_object(process_val);
    MalPropertyDesc tag = {
        .value = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) "process")),
        .flags = MAL_PROPERTY_WRITABLE,
    };
    mal_object_define_own(process, mal_intrinsic_symbol_key(vm, MAL_INTRINSIC_SYMBOL_TO_STRING_TAG),
        &tag);
    MalObject *global_this = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]);
    // Node timers live on the host reactor; host-less harness entries install `process` without one.
    if (mal_host(vm) != nullptr) mal_host_timers_install(vm, global_this);
    struct sigaction ignored = {.sa_handler = SIG_IGN};
    sigemptyset(&ignored.sa_mask);
    sigaction(SIGPIPE, &ignored, nullptr);

    vm->handle_uncaught = mal_process_handle_uncaught;
    vm->notify_rejection = mal_process_notify_rejection;
    vm->rejection_error = mal_node_rejection_error;
    if (!mal_process_hooks_registered) {
        static MAL_ISOLATE_LOCAL MalNodeEventsChangeHook hook = {
            .receiver = MAL_VALUE_UNDEFINED, .intrinsic = MAL_INTRINSIC_NODE_PROCESS_MODULE,
            .changed = mal_process_listeners_changed,
        };
        mal_node_events_watch_changes(&hook);
        mal_host_register_macrotask_drain(
            mal_process_deliver_pending_signal, nullptr, MAL_HOST_DRAIN_PRIORITY);
        mal_host_register_idle_notify(mal_process_emit_before_exit);
        mal_host_register_exit_notify(mal_process_finish);
        mal_process_hooks_registered = true;
    }

    const MalPropertyFlags data_flags =
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
    MalValue exit_roots[] = {
        mal_value_from_array_object(mal_intrinsic_new_array(vm, 1)),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan exit_root;
    mal_gc_root(&exit_root, exit_roots, countof(exit_roots));
    mal_object_set(mal_value_to_object(exit_roots[0]), mal_key_index(0), mal_value_new_undefined());
    exit_roots[1] = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots_arity(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) "get exitCode"), 0,
            mal_process_get_exit_code, exit_roots, 1));
    exit_roots[2] = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots_arity(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) "set exitCode"), 1,
            mal_process_set_exit_code, exit_roots, 1));
    MalPropertyDesc exit_descriptor = mal_intrinsic_accessor_desc(exit_roots[1], exit_roots[2],
        MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(process, mal_intrinsic_string_key(vm, (const byte *) "exitCode"),
        &exit_descriptor);
    mal_gc_unroot(&exit_root);
    mal_intrinsic_define_data(vm, process, (const byte *) "_exiting",
        mal_value_new_boolean(false), data_flags);

    // argv / env are built detached then defined; root each across the define, which
    // may allocate (shape transition) after taking the value.
    const char *argv0 = launch != nullptr && launch->argc > 0
        && launch->argv != nullptr && launch->argv[0] != nullptr
        ? launch->argv[0]
        : "";
    char *resolved = mal_process_executable_path();
    const char *executable = resolved != nullptr ? resolved : argv0;
    MalValue argv = mal_process_build_argv(vm, launch, executable);
    MalRootSpan argv_root;
    mal_gc_root(&argv_root, &argv, 1);
    mal_intrinsic_define_data(vm, process, (const byte *) "argv", argv, data_flags);
    mal_gc_unroot(&argv_root);

    MalValue path_value = mal_process_utf8_string(vm, executable);
    free(resolved);
    MalRootSpan path_root;
    mal_gc_root(&path_root, &path_value, 1);
    mal_intrinsic_define_data(
        vm, process, (const byte *) "execPath", path_value, data_flags);
    path_value = mal_process_utf8_string(vm, argv0);
    mal_intrinsic_define_data(
        vm, process, (const byte *) "argv0", path_value, data_flags);
    mal_gc_unroot(&path_root);

    if (!mal_workers_is_worker()) mal_ipc_inherit(vm, process_val);
    if (vm->completion.kind == MAL_COMPLETION_THROW) { mal_gc_unroot(&root); return; }
    mal_process_define_env(vm, process);

    MalValue stdout_value = mal_process_build_stdio(vm, STDOUT_FILENO);
    MalRootSpan stdout_root;
    mal_gc_root(&stdout_root, &stdout_value, 1);
    mal_intrinsic_define_data(
        vm, process, (const byte *) "stdout", stdout_value, data_flags);
    mal_gc_unroot(&stdout_root);

    MalValue stderr_value = mal_process_build_stdio(vm, STDERR_FILENO);
    MalRootSpan stderr_root;
    mal_gc_root(&stderr_root, &stderr_value, 1);
    mal_intrinsic_define_data(
        vm, process, (const byte *) "stderr", stderr_value, data_flags);
    mal_gc_unroot(&stderr_root);
    MalValue stdin_roots[] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan stdin_root;
    mal_gc_root(&stdin_root, stdin_roots, countof(stdin_roots));
    stdin_roots[1] = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots_arity(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) "get stdin"), 0,
            mal_process_get_stdin, stdin_roots, 1));
    MalPropertyDesc stdin_descriptor = mal_intrinsic_accessor_desc(stdin_roots[1],
        mal_value_new_undefined(), MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(process, mal_intrinsic_string_key(vm, (const byte *) "stdin"),
        &stdin_descriptor);
    mal_gc_unroot(&stdin_root);

    // Version guards and feature probes in packages select their Node 26 paths.
    MalValue compat[] = {
        mal_value_from_object(mal_intrinsic_new_object(vm)),
        mal_value_from_object(mal_intrinsic_new_object(vm)),
        mal_value_from_object(mal_intrinsic_new_object(vm)),
        mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0)),
        mal_process_utf8_string(vm, "v" MAL_NODE_COMPAT_VERSION),
        mal_process_utf8_string(vm, MAL_NODE_COMPAT_VERSION),
        mal_process_utf8_string(vm, "node"),
    };
    MalRootSpan compat_root;
    mal_gc_root(&compat_root, compat, countof(compat));
    mal_intrinsic_define_data(vm, process, (const byte *) "version", compat[4], data_flags);
    mal_intrinsic_define_data(vm, mal_value_to_object(compat[0]), (const byte *) "node",
        compat[5], data_flags);
    mal_intrinsic_define_data(vm, process, (const byte *) "versions", compat[0], data_flags);
    mal_intrinsic_define_data(vm, mal_value_to_object(compat[1]), (const byte *) "name",
        compat[6], data_flags);
    mal_intrinsic_define_data(vm, process, (const byte *) "release", compat[1], data_flags);
    static const struct { const char *name; bool value; } features[] = {
        {"inspector", false}, {"debug", false}, {"uv", true}, {"ipv6", true},
        {"tls_alpn", true}, {"tls_sni", true}, {"tls_ocsp", false}, {"tls", true},
        {"openssl_is_boringssl", false}, {"cached_builtins", true},
        {"require_module", true}, {"dtls", false}, {"quic", false}, {"typescript", false},
    };
    for (usize i = 0; i < countof(features); i++) {
        mal_intrinsic_define_data(vm, mal_value_to_object(compat[2]),
            (const byte *) features[i].name, mal_value_new_boolean(features[i].value), data_flags);
    }
    mal_intrinsic_define_data(vm, process, (const byte *) "features", compat[2], data_flags);
    mal_intrinsic_define_data(vm, process, (const byte *) "execArgv", compat[3], data_flags);
    mal_intrinsic_define_data(vm, process, (const byte *) "title", compat[6], data_flags);
    mal_gc_unroot(&compat_root);

    mal_intrinsic_define_method_n(vm, process, (const byte *) "cwd", 0, mal_process_cwd);
    mal_intrinsic_define_method_n(vm, process, (const byte *) "chdir", 1, mal_process_chdir);
    mal_intrinsic_define_method_n(vm, process, (const byte *) "getuid", 0, mal_process_getuid);
    mal_intrinsic_define_method_n(vm, process, (const byte *) "geteuid", 0, mal_process_geteuid);
    mal_intrinsic_define_method_n(vm, process, (const byte *) "getgid", 0, mal_process_getgid);
    mal_intrinsic_define_method_n(vm, process, (const byte *) "getegid", 0, mal_process_getegid);
    mal_intrinsic_define_method_n(
        vm, process, (const byte *) "getgroups", 0, mal_process_getgroups);
    mal_intrinsic_define_method_n(
        vm, process, (const byte *) "nextTick", 1, mal_process_next_tick);
    MalValue hrtime = mal_intrinsic_define_method_n(
        vm, process, (const byte *) "hrtime", 1, mal_process_hrtime);
    MalRootSpan hrtime_root;
    mal_gc_root(&hrtime_root, &hrtime, 1);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(hrtime),
        (const byte *) "bigint", 0, mal_process_hrtime_bigint);
    mal_gc_unroot(&hrtime_root);
    mal_intrinsic_define_method_n(
        vm, process, (const byte *) "emitWarning", 1, mal_process_emit_warning);
    mal_intrinsic_define_method_n(vm, process, (const byte *) "exit", 1, mal_process_exit);
    mal_intrinsic_define_method_n(vm, process, (const byte *) "kill", 2, mal_process_kill);
    mal_intrinsic_define_method_n(vm, process, (const byte *) "umask", 1, mal_process_umask);
    static const struct {
        const char *name;
        i32 length;
        MalNativeFunctionCallback callback;
    } methods[] = {
        {"uptime", 0, mal_process_uptime},
        {"cpuUsage", 1, mal_process_cpu_usage},
        {"threadCpuUsage", 1, mal_process_thread_cpu_usage},
        {"resourceUsage", 0, mal_process_resource_usage},
        {"availableMemory", 0, mal_process_available_memory},
        {"constrainedMemory", 0, mal_process_constrained_memory},
        {"abort", 0, mal_process_abort},
        {"reallyExit", 1, mal_process_really_exit},
        {"setUncaughtExceptionCaptureCallback", 1, mal_process_set_capture_callback},
        {"hasUncaughtExceptionCaptureCallback", 0, mal_process_has_capture_callback},
        {"setSourceMapsEnabled", 1, mal_process_set_source_maps_enabled},
        {"ref", 1, mal_process_ref},
        {"unref", 1, mal_process_unref},
        {"setgroups", 1, mal_process_setgroups},
        {"initgroups", 2, mal_process_initgroups},
        {"execve", 3, mal_process_execve},
        {"loadEnvFile", 1, mal_process_load_env_file},
        {"binding", 1, mal_process_unsupported},
        {"dlopen", 2, mal_process_unsupported},
    };
    for (usize i = 0; i < countof(methods); i++) {
        mal_intrinsic_define_method_n(vm, process, (const byte *) methods[i].name,
            methods[i].length, methods[i].callback);
    }
    static const char *const identity_setters[] = {"setuid", "seteuid", "setgid", "setegid"};
    for (usize i = 0; i < countof(identity_setters); i++) {
        MalValue kind = mal_value_from_i32((i32) i);
        MalValue setter = mal_value_from_native_function_object(
            mal_native_function_object_new_with_slots_arity(&vm->heap,
                mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                mal_intrinsic_ascii(vm, (const byte *) identity_setters[i]), 1,
                mal_process_set_identity, &kind, 1));
        MalRootSpan setter_root;
        mal_gc_root(&setter_root, &setter, 1);
        mal_intrinsic_define_data(vm, process, (const byte *) identity_setters[i], setter, data_flags);
        mal_gc_unroot(&setter_root);
    }
    {
        MalValue disabled = mal_value_new_boolean(false);
        MalValue getter = mal_value_from_native_function_object(
            mal_native_function_object_new_with_slots_arity(&vm->heap,
                mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                mal_intrinsic_ascii(vm, (const byte *) "get sourceMapsEnabled"), 0,
                mal_process_source_maps_enabled, &disabled, 1));
        MalRootSpan getter_root;
        mal_gc_root(&getter_root, &getter, 1);
        MalPropertyDesc descriptor = mal_intrinsic_accessor_desc(
            getter, mal_value_new_undefined(), MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
        mal_object_define_own(process, mal_intrinsic_string_key(vm, (const byte *) "sourceMapsEnabled"),
            &descriptor);
        mal_gc_unroot(&getter_root);
    }
    mal_intrinsic_define_data(vm, process, (const byte *) "debugPort", mal_value_from_i32(9229),
        data_flags);
    mal_intrinsic_define_data(vm, process, (const byte *) "domain", mal_value_new_null(), data_flags);
    {
        MalValue legacy[] = {
            mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0)),
            mal_value_from_object(mal_intrinsic_new_object(vm)),
            mal_value_from_object(mal_intrinsic_new_object(vm)),
            mal_value_from_object(mal_intrinsic_new_object(vm)),
            mal_value_new_undefined(),
        };
        MalRootSpan legacy_root;
        mal_gc_root(&legacy_root, legacy, countof(legacy));
        mal_intrinsic_define_data(vm, process, (const byte *) "moduleLoadList", legacy[0], data_flags);
        mal_intrinsic_define_data(vm, mal_value_to_object(legacy[1]), (const byte *) "target_defaults",
            legacy[2], data_flags);
        mal_intrinsic_define_data(vm, mal_value_to_object(legacy[1]), (const byte *) "variables",
            legacy[3], data_flags);
        mal_intrinsic_define_data(vm, process, (const byte *) "config", legacy[1], data_flags);
        MalCompletion flags = mal_vm_construct_value(
            vm, vm->intrinsics[MAL_INTRINSIC_SET_CONSTRUCTOR], nullptr, 0);
        if (flags.kind == MAL_COMPLETION_NORMAL) {
            legacy[4] = flags.value;
            mal_intrinsic_define_data(vm, process, (const byte *) "allowedNodeEnvironmentFlags",
                legacy[4], data_flags);
        } else {
            vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL,
                .value = mal_value_new_undefined()};
        }
        mal_gc_unroot(&legacy_root);
    }
    mal_intrinsic_define_method_n(vm, process, (const byte *) "getBuiltinModule", 1,
        mal_process_get_builtin_module);
    MalValue memory = mal_intrinsic_define_method_n(vm, process, (const byte *) "memoryUsage", 0,
        mal_process_memory_usage);
    MalRootSpan memory_root;
    mal_gc_root(&memory_root, &memory, 1);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(memory), (const byte *) "rss", 0,
        mal_process_memory_rss);
    mal_gc_unroot(&memory_root);
    mal_intrinsic_define_method_n(vm, process, (const byte *) "getActiveResourcesInfo", 0,
        mal_process_active_resources);
    MalValue report = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalRootSpan report_root;
    mal_gc_root(&report_root, &report, 1);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(report), (const byte *) "getReport", 0,
        mal_process_get_report);
    mal_intrinsic_define_data(vm, process, (const byte *) "report", report, data_flags);
    mal_gc_unroot(&report_root);
    mal_intrinsic_define_data(
        vm, process, (const byte *) "pid", mal_value_from_f64((f64) getpid()), data_flags);
    mal_intrinsic_define_data(
        vm, process, (const byte *) "ppid", mal_value_from_f64((f64) getppid()), data_flags);
#if defined(__APPLE__)
    MalValue platform = mal_process_utf8_string(vm, "darwin");
#elif defined(__linux__)
    MalValue platform = mal_process_utf8_string(vm, "linux");
#else
    MalValue platform = mal_process_utf8_string(vm, "unknown");
#endif
    MalRootSpan platform_root;
    mal_gc_root(&platform_root, &platform, 1);
    mal_intrinsic_define_data(vm, process, (const byte *) "platform", platform, data_flags);
    mal_gc_unroot(&platform_root);
#if defined(__aarch64__) || defined(__arm64__)
    MalValue arch = mal_process_utf8_string(vm, "arm64");
#elif defined(__x86_64__)
    MalValue arch = mal_process_utf8_string(vm, "x64");
#else
    MalValue arch = mal_process_utf8_string(vm, "unknown");
#endif
    MalRootSpan arch_root;
    mal_gc_root(&arch_root, &arch, 1);
    mal_intrinsic_define_data(vm, process, (const byte *) "arch", arch, data_flags);
    mal_gc_unroot(&arch_root);

    // A free `process` identifier resolves through the ordinary global object, so
    // publish the same writable/configurable property observed by globalThis.process.
    mal_intrinsic_define_data(
        vm, global_this, (const byte *) "process", process_val, data_flags);
    mal_intrinsic_define_data(vm, global_this, (const byte *) "global",
        vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS], data_flags);

    vm->intrinsics[MAL_INTRINSIC_NODE_PROCESS_MODULE] = process_val;
    mal_node_install_warning_listener(vm, process_val);
    mal_node_module_publish(vm, "node:process", slots, count, process_val);
    mal_process_bind_stdin(vm, slots, count);
    mal_gc_unroot(&root);
}
