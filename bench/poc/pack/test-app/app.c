#include "mal_poc.h"

/*
 * Stands in for the compiled two-function fixture
 * (bench/poc/fixtures/two-function): each function calls only the pack helpers an
 * emitted function would, and sees nothing of the runtime beyond mal_poc.h.
 */
static MalValue left(MalVm *vm, MalValue n) {
    return mal_poc_add(vm, n, mal_poc_int32(1));
}

static MalValue right(MalVm *vm, MalValue n) {
    return mal_poc_mul(vm, n, mal_poc_int32(2));
}

MalValue mal_app_main(MalVm *vm) {
    MalValue argument = mal_poc_process_argv(vm, 2);
    if (mal_poc_exception_pending(vm)) return MAL_POC_UNDEFINED;
    MalValue n = mal_poc_to_number(vm, argument);
    if (mal_poc_exception_pending(vm)) return MAL_POC_UNDEFINED;
    MalValue results[2];
    results[0] = left(vm, n);
    if (mal_poc_exception_pending(vm)) return MAL_POC_UNDEFINED;
    results[1] = right(vm, n);
    if (mal_poc_exception_pending(vm)) return MAL_POC_UNDEFINED;
    mal_poc_console_log(vm, results, 2);
    return MAL_POC_UNDEFINED;
}
