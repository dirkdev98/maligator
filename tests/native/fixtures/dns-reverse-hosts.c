#include "mal_poc.h"

#include <dlfcn.h>
#include <stdio.h>
#include <string.h>

FILE *fopen(const char *path, const char *mode) {
    static char hosts[] = "192.0.2.40 local-only.test other-alias.test\n2001:0db8::40 local-v6.test\n";
    static char resolvers[] = "nameserver 127.0.0.1\n";
    if (strcmp(path, "/etc/hosts") == 0) return fmemopen(hosts, sizeof hosts - 1, mode);
    if (strcmp(path, "/etc/resolv.conf") == 0) return fmemopen(resolvers, sizeof resolvers - 1, mode);
    FILE *(*next)(const char *, const char *) = dlsym(RTLD_NEXT, "fopen");
    return next(path, mode);
}

int main(int argc, char **argv) {
    MalPocIsolate *isolate = mal_poc_isolate_new(argc, argv);
    int status = mal_poc_isolate_run(isolate);
    mal_poc_isolate_free(isolate);
    return status;
}
