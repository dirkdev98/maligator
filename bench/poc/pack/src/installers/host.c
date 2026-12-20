#include "../pack_installers.h"

#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>

#include "gc.h"
#include "host.h"
#include "runtime/web_host_timer.h"

static void mal_poc_line_buffer_stdout(void) {
    // A pipe peer can wait for a console line while the host loop keeps running.
    setvbuf(stdout, nullptr, _IOLBF, 0);
}

void mal_poc_install_host(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    (void) slots;
    (void) count;
    (void) launch;
    if (mal_host(vm) != nullptr) return;
    static pthread_once_t stdout_setup = PTHREAD_ONCE_INIT;
    if (pthread_once(&stdout_setup, mal_poc_line_buffer_stdout) != 0) abort();
    if (mal_host_attach(vm) == nullptr) {
        fputs("mal_poc: the host event loop could not start\n", stderr);
        exit(2);
    }
}

/*
 * Node's turn after the main module: timers and I/O with their microtasks until the
 * isolate is idle, then its exit steps, which settle `process.exitCode` and emit
 * `exit`. A termination ends the loop and skips them, since no JavaScript may run then.
 */
__attribute__((visibility("hidden"))) int mal_poc_after_run(MalVm *vm, int status) {
    if (mal_host(vm) == nullptr) return mal_poc_module_graph_status(vm, status);
    mal_host_run_event_loop(vm);
    if (mal_gc_terminating()) return status;
    return mal_host_finish_process(vm,
        vm->completion.kind == MAL_COMPLETION_THROW ? 1 : mal_poc_module_graph_status(vm, status));
}

__attribute__((visibility("hidden"))) void mal_poc_release(MalVm *vm) {
    if (mal_host(vm) == nullptr) return;
    mal_host_timers_free(vm);
    mal_host_detach(vm);
}
