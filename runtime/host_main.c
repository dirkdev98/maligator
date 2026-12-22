#include "mal_poc.h"

#include <stdlib.h>

#include "test262_host.h"

/*
 * The host entry of fixtures that need more than one realm: it runs the program as the
 * pack's own `main` does, and with MAL_TEST262 set also gives it `$262`, the only way to
 * create a realm without `node:vm`.
 */
int main(int argc, char **argv) {
    MalPocIsolate *isolate = mal_poc_isolate_new(argc, argv);
    if (getenv("MAL_TEST262") != nullptr) mal_test262_install(mal_poc_isolate_vm(isolate));
    int status = mal_poc_isolate_run(isolate);
    if (getenv("MAL_GC_AT_EXIT") != nullptr) mal_poc_isolate_free(isolate);
    return status;
}
