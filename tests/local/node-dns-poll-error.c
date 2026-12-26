#include "mal_poc.h"

#include <dlfcn.h>
#include <errno.h>
#include <netinet/in.h>
#include <poll.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/socket.h>

static _Atomic unsigned poll_errors;
static _Atomic bool pipe_failed;
static _Atomic unsigned snapshot_errors;
static bool test_pipe;
static bool test_snapshot;

extern void *__interceptor_calloc(size_t count, size_t width) __attribute__((weak));

static bool fail_dns_poll(const struct pollfd *fds, nfds_t count) {
    if (test_pipe || test_snapshot || count == 0 || (fds[0].events & POLLIN) == 0) return false;
    int type;
    socklen_t type_length = sizeof(type);
    struct sockaddr_in peer;
    socklen_t peer_length = sizeof(peer);
    int fd = fds[0].fd;
    if (getsockopt(fd, SOL_SOCKET, SO_TYPE, &type, &type_length) != 0 || type != SOCK_DGRAM
        || getpeername(fd, (struct sockaddr *) &peer, &peer_length) != 0
        || peer.sin_family != AF_INET || peer.sin_addr.s_addr != htonl(INADDR_LOOPBACK)) return false;
    atomic_fetch_add(&poll_errors, 1);
    errno = EIO;
    return true;
}

int poll(struct pollfd *fds, nfds_t count, int timeout) {
    if (fail_dns_poll(fds, count)) return -1;
    int (*next)(struct pollfd *, nfds_t, int) = dlsym(RTLD_NEXT, "poll");
    return next(fds, count, timeout);
}

// The ASan build uses glibc's fortified entry point for the same DNS wait.
int __poll_chk(struct pollfd *fds, nfds_t count, int timeout, size_t buffer_size) {
    if (count <= buffer_size / sizeof(*fds) && fail_dns_poll(fds, count)) return -1;
    int (*next)(struct pollfd *, nfds_t, int, size_t) = dlsym(RTLD_NEXT, "__poll_chk");
    return next(fds, count, timeout, buffer_size);
}

int pipe2(int fds[2], int flags) {
    if (test_pipe && !atomic_exchange(&pipe_failed, true)) {
        errno = EMFILE;
        return -1;
    }
    int (*next)(int[2], int) = dlsym(RTLD_NEXT, "pipe2");
    return next(fds, flags);
}

void *calloc(size_t count, size_t width) {
    struct {
        struct sockaddr_storage address;
        socklen_t length;
    } endpoint;
    if (test_snapshot && count == 9 && width == sizeof endpoint) {
        atomic_fetch_add(&snapshot_errors, 1);
        errno = ENOMEM;
        return NULL;
    }
    // Resolving libc's calloc directly would pair it with ASan's free.
    if (__interceptor_calloc != NULL) return __interceptor_calloc(count, width);
    void *(*next)(size_t, size_t) = dlsym(RTLD_NEXT, "calloc");
    return next(count, width);
}

int main(int argc, char **argv) {
    test_pipe = getenv("DNS_TEST_PIPE_FAILURE") != NULL;
    test_snapshot = getenv("DNS_TEST_SNAPSHOT_FAILURE") != NULL;
    MalPocIsolate *isolate = mal_poc_isolate_new(argc, argv);
    int status = mal_poc_isolate_run(isolate);
    mal_poc_isolate_free(isolate);
    bool injected = test_pipe ? atomic_load(&pipe_failed)
        : test_snapshot ? atomic_load(&snapshot_errors) == 2 : atomic_load(&poll_errors) == 2;
    if (!injected) {
        fprintf(stderr, "Unexpected fault counts: poll=%u pipe=%d snapshot=%u\n",
            atomic_load(&poll_errors), atomic_load(&pipe_failed), atomic_load(&snapshot_errors));
        return 1;
    }
    return status;
}
