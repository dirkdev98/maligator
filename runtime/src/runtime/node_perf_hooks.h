#pragma once

#include "vm.h"

/* node:perf_hooks: user timing, observers, timerify, histograms and nodeTiming. */
void mal_host_install_node_perf_hooks(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch);

/*
 * What a native fetch reports through `vm->mark_resource_timing` once its response
 * body ends, or once it fails to get a response. Times are mal_monotonic_now_ns()
 * readings; a time stays zero for a step the fetch did not reach. `connected` is false
 * for a network error, whose entry has no connection timing.
 */
typedef struct MalResourceTiming {
    i64 start_ns;
    i64 redirect_start_ns;
    i64 redirect_end_ns;
    i64 request_start_ns;
    i64 response_start_ns;
    i64 end_ns;
    u64 encoded_body_size;
    u64 decoded_body_size;
    i32 status;
    bool connected;
} MalResourceTiming;
