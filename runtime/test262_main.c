#include "vm.h"
#include "host.h"
#include "test262_host.h"
#include "perf_stats.h"
#include "profile.h"
#include "web_host_timer.h"

#include <stdlib.h> // getenv

// C fixture entry with an optional Test262 host. An uncaught throw fails the process.
extern const MalRuntimeImage mal_runtime_image;

int main(int argc, char **argv) {
    MalVm *vm = mal_vm_allocate(&mal_runtime_image, sizeof *vm);
    mal_vm_init(vm, &mal_runtime_image);

    // Fill any reached host built-in / `process` global slots before execution.
    // An installer may attach the host event loop, which the teardown releases.
    MalHostLaunchContext launch = {.argc = argc, .argv = argv};
    mal_vm_run_host_installs(vm, &launch);
    if (getenv("MAL_TEST262") != nullptr) {
        mal_test262_install(vm);
    }

    MalCallable *callable = mal_vm_create_callable(vm, 0);
    mal_perf_stats_reset();
    mal_vm_run(vm, callable);

	int code = vm->completion.kind == MAL_COMPLETION_THROW ? 1 : 0;
	mal_profile_finish(vm);

    // Leak-audit teardown (MAL_GC_AT_EXIT): force a final full collection, then
    // tear the VM down so it frees every reclaimable allocation. A `leaks` /
    // Guard Malloc run then reports only genuinely-static residue. Off by
    // default — a normal run lets the OS reclaim everything on exit (faster).
    if (getenv("MAL_GC_AT_EXIT") != nullptr) {
        mal_gc_collect(vm);
        mal_vm_free_callable(callable);
        // A program's host installers may attach the event loop lazily; it is torn
        // down before the VM, as the host entry does.
        if (mal_host(vm) != nullptr) {
            mal_host_timers_free(vm);
            mal_host_detach(vm);
        }
        mal_vm_free(vm);
        mal_vm_release(vm, &mal_runtime_image);
    }

    return code;
}
