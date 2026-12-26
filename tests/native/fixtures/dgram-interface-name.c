#include "mal_poc.h"

#include <dlfcn.h>
#include <net/if.h>
#include <string.h>

unsigned int if_nametoindex(const char *name) {
    unsigned int (*next)(const char *) = dlsym(RTLD_NEXT, "if_nametoindex");
    // Give loopback a test alias without changing the guest's interfaces.
    return next(strcmp(name, "test_loopback") == 0 ? "lo" : name);
}

int main(int argc, char **argv) {
    MalPocIsolate *isolate = mal_poc_isolate_new(argc, argv);
    int status = mal_poc_isolate_run(isolate);
    mal_poc_isolate_free(isolate);
    return status;
}
