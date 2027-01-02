#include "node_cwd.h"

#include <errno.h>
#include <limits.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "node_module.h"
#include "utf8.h"
#include "vm_ops.h"

static _Atomic u64 cwd_epoch = 1;

static MalValue mal_node_cwd_string(MalVm *vm, const char *path) {
    MalString *string = mal_string_from_utf8(&vm->heap, (const byte *) path, strlen(path));
    if (string == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    return mal_value_from_string(string);
}

static MalValue mal_node_read_cwd(MalVm *vm) {
    char stack_buf[PATH_MAX];
    char *cwd = getcwd(stack_buf, sizeof stack_buf);
    if (cwd != nullptr) {
        return mal_node_cwd_string(vm, cwd);
    }

    char *heap_buf = nullptr;
    usize cap = sizeof stack_buf;
    while (cwd == nullptr && errno == ERANGE && cap < (1u << 20)) {
        cap *= 2;
        char *grown = realloc(heap_buf, cap);
        if (grown == nullptr) {
            free(heap_buf);
            mal_vm_throw_allocation_error(vm);
            return mal_value_new_undefined();
        }
        heap_buf = grown;
        cwd = getcwd(heap_buf, cap);
    }
    if (cwd == nullptr) {
        int err = errno;
        free(heap_buf);
        mal_node_throw_errno(vm, err, "uv_cwd", nullptr, nullptr);
        return mal_value_new_undefined();
    }
    MalValue result = mal_node_cwd_string(vm, cwd);
    free(heap_buf);
    return result;
}

MalValue mal_node_current_directory(MalVm *vm) {
    u64 epoch = atomic_load_explicit(&cwd_epoch, memory_order_acquire);
    if (vm->node_cwd_epoch == epoch) return vm->node_cwd;

    MalValue directory = mal_node_read_cwd(vm);
    if (mal_value_is_string(directory)) {
        vm->node_cwd = directory;
        vm->node_cwd_epoch = epoch;
    }
    return directory;
}

void mal_node_invalidate_cwd(void) {
    // The OS working directory is process-wide. Other isolates refresh their
    // own strings when they next observe a successful chdir.
    atomic_fetch_add_explicit(&cwd_epoch, 1, memory_order_release);
}
