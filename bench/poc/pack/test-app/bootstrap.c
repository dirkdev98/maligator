#include "mal_poc.h"

#include <stdio.h>
#include <stdlib.h>

MalValue mal_app_main(MalVm *vm) {
    const MalValue input = mal_poc_int32(42);
    MalPocSite site = {0};
    MalValue array = mal_poc_array_new(vm, &input, 1);
    if (mal_poc_exception_pending(vm) ||
        mal_poc_get_element(vm, array, mal_poc_int32(0), &site) != input) {
        fputs("bootstrap allocation did not round-trip\n", stderr);
        abort();
    }

    if (mal_poc_process_argv(vm, 2) != MAL_POC_UNDEFINED) {
        (void) mal_poc_get_element(vm, MAL_POC_NULL, input, &site);
        if (!mal_poc_exception_pending(vm)) {
            fputs("bootstrap expected a pending TypeError\n", stderr);
            abort();
        }
    }
    puts("bootstrap allocation ok");
    return MAL_POC_UNDEFINED;
}
