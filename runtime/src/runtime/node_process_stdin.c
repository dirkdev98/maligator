#include "node_process_stdin.h"

#include <sys/stat.h>
#include <unistd.h>

#include "function_object.h"
#include "gc.h"
#include "host.h"
#include "intrinsics.h"
#include "node_child_process.h"
#include "node_fs.h"
#include "node_process.h"
#include "node_stream.h"
#include "node_tty.h"
#include "node_tty_reading.h"
#include "object.h"
#include "workers.h"

static MalValue mal_process_stdin_read_nothing(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm; (void) self; (void) args; (void) argc; (void) nt; (void) callee;
    return mal_value_new_undefined();
}

/* Node's `new Readable({ read() {} })` that has already ended. */
static MalValue mal_process_stdin_empty(MalVm *vm) {
    mal_host_install_node_stream(vm, nullptr, 0, nullptr);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    MalValue roots[] = {mal_value_from_object(mal_intrinsic_new_object(vm)), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_native_function_object(mal_native_function_object_new_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "read"), 0, mal_process_stdin_read_nothing));
    mal_object_set(mal_value_to_object(roots[0]), mal_intrinsic_string_key(vm, (const byte *) "read"),
        roots[1]);
    MalCompletion stream = mal_vm_construct_value(
        vm, vm->intrinsics[MAL_INTRINSIC_NODE_READABLE_CONSTRUCTOR], roots, 1);
    MalValue result = mal_value_new_undefined();
    if (stream.kind == MAL_COMPLETION_THROW) {
        vm->completion = stream;
    } else {
        roots[1] = stream.value;
        mal_node_stream_push_chunk(vm, roots[1], mal_value_new_null());
        if (vm->completion.kind != MAL_COMPLETION_THROW) result = roots[1];
    }
    mal_gc_unroot(&root);
    return result;
}

static MalValue mal_process_stdin_open(MalVm *vm) {
    // A host-less harness VM has no event loop to read on.
    if (mal_host(vm) == nullptr) return mal_value_new_undefined();
    // A worker shares fd 0 with the main thread; like Node's worker without the
    // `stdin` option, it reads nothing.
    if (mal_workers_is_worker()) return mal_process_stdin_empty(vm);
    struct stat info;
    if (fstat(STDIN_FILENO, &info) != 0) return mal_process_stdin_empty(vm);
    if (isatty(STDIN_FILENO) == 1) return mal_node_tty_read_stream(vm, STDIN_FILENO);
    if (!S_ISFIFO(info.st_mode) && !S_ISSOCK(info.st_mode)) {
        return mal_node_fs_descriptor_read_stream(vm, STDIN_FILENO);
    }
    MalValue stream = mal_node_fd_readable(vm, STDIN_FILENO, false, mal_value_new_undefined(), -1);
    if (!mal_value_is_undefined(stream)) {
        MalRootSpan root;
        mal_gc_root(&root, &stream, 1);
        mal_object_set(mal_value_to_object(stream), mal_intrinsic_string_key(vm, (const byte *) "fd"),
            mal_value_from_i32(STDIN_FILENO));
        mal_gc_unroot(&root);
    }
    return stream;
}

void mal_host_install_process_stdin(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    mal_host_install_node_tty_reading(vm, slots, count, launch);
    mal_process_set_stdin_factory(mal_process_stdin_open);
}
