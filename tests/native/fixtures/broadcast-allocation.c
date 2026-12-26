#include "intrinsics.h"
#include "mal_poc.h"
#include "vm.h"

#include <errno.h>
#include <stdlib.h>

/* The Linux pack links against glibc. Use its allocator for all untargeted calls. */
extern void *__libc_realloc(void *ptr, size_t size);

static _Thread_local size_t fail_size;

void *realloc(void *ptr, size_t size) {
    if (fail_size != 0 && size == fail_size) {
        fail_size = 0;
        errno = ENOMEM;
        return NULL;
    }
    return __libc_realloc(ptr, size);
}

static MalValue fail_target_allocation(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) vm; (void) receiver; (void) argc; (void) new_target; (void) callee;
    fail_size = (size_t) mal_value_to_i32(args[0]) * sizeof(void *);
    return mal_value_new_undefined();
}

int main(int argc, char **argv) {
    MalPocIsolate *isolate = mal_poc_isolate_new(argc, argv);
    MalVm *vm = mal_poc_isolate_vm(isolate);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS]),
        "failTargetAllocation", 1, fail_target_allocation);
    int status = mal_poc_isolate_run(isolate);
    mal_poc_isolate_free(isolate);
    return status;
}
