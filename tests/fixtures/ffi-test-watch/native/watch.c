#include "watch.h"
#include <stdio.h>
#include <unistd.h>
static int counter;
int watch_value(void) { return WATCH_VALUE; }
int watch_next(void) { return ++counter; }
void watch_report(void) {
    fprintf(stderr, "ffi watch pid %ld\n", (long)getpid());
    fprintf(stderr, "ffi watch value %d\n", watch_value());
    fflush(stderr);
}
