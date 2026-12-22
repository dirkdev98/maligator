#include "mal_poc.h"

static bool run_once(int argc, char **argv) {
    MalPocIsolate *isolate = mal_poc_isolate_new(argc, argv);
    int status = mal_poc_isolate_run(isolate);
    mal_poc_isolate_free(isolate);
    return status == 0;
}

int main(int argc, char **argv) {
    return run_once(argc, argv) && run_once(argc, argv) ? 0 : 1;
}
