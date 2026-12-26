#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

struct dirent *readdir(DIR *directory) {
    struct dirent *(*next)(DIR *) = dlsym(RTLD_NEXT, "readdir");
    const char *target = getenv("MAL_TEST_WATCH_READ_ERROR");
    if (target != NULL) {
        char fd_path[64], path[4096];
        snprintf(fd_path, sizeof(fd_path), "/proc/self/fd/%d", dirfd(directory));
        ssize_t length = readlink(fd_path, path, sizeof(path) - 1);
        if (length >= 0) {
            path[length] = '\0';
            if (strcmp(path, target) == 0) {
                errno = EIO;
                return NULL;
            }
        }
    }
    return next(directory);
}
