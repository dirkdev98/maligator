#include <node_api.h>
#include <stdint.h>

// Apple XNU's THSC_CPI reads the calling thread, excluding background V8 work.
extern int thread_selfcounts(uint32_t, void *, size_t) __attribute__((weak_import));

static napi_value instructions(napi_env env, napi_callback_info info) {
    (void)info;
    const uint32_t instruction_and_cycle_counts = 1;
    struct {
        uint64_t instructions;
        uint64_t cycles;
    } counts = {0};
    if (!thread_selfcounts ||
        thread_selfcounts(instruction_and_cycle_counts, &counts, sizeof(counts)) != 0 ||
        counts.instructions == 0) {
        napi_throw_error(env, NULL, "Current-thread retired instructions are unavailable");
        return NULL;
    }
    napi_value value;
    if (napi_create_double(env, (double)counts.instructions, &value) != napi_ok)
        return NULL;
    return value;
}

NAPI_MODULE_INIT() {
    (void)exports;
    napi_value read;
    if (napi_create_function(env, "instructions", NAPI_AUTO_LENGTH, instructions, NULL, &read)
        != napi_ok)
        return NULL;
    return read;
}
