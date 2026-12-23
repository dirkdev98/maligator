#include <stddef.h>
#include <stdint.h>

extern int thread_selfcounts(uint32_t, void *, size_t) __attribute__((weak_import));

/* Match the Node addon's calling-thread counter at the FFI boundary. */
double maligator_retired_instructions(void) {
    struct {
        uint64_t instructions;
        uint64_t cycles;
    } counts = {0};
    if (!thread_selfcounts || thread_selfcounts(1, &counts, sizeof(counts)) != 0)
        return 0;
    return (double)counts.instructions;
}
