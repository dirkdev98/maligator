#include "mal_poc.h"

#include <dlfcn.h>
#include <errno.h>
#include <netinet/in.h>
#include <poll.h>
#include <stdatomic.h>
#include <stdio.h>
#include <sys/socket.h>

static _Atomic bool held_tcp_read;

static bool hold_dns_tcp_read(const struct pollfd *fds, nfds_t count) {
    if (count == 0 || fds[0].events != POLLIN || atomic_load(&held_tcp_read)) return false;
    int type;
    socklen_t type_length = sizeof type;
    struct sockaddr_in peer;
    socklen_t peer_length = sizeof peer;
    int fd = fds[0].fd;
    if (getsockopt(fd, SOL_SOCKET, SO_TYPE, &type, &type_length) != 0 || type != SOCK_STREAM
        || getpeername(fd, (struct sockaddr *) &peer, &peer_length) != 0
        || peer.sin_family != AF_INET || peer.sin_addr.s_addr != htonl(INADDR_LOOPBACK)) return false;
    // The test withholds the first TCP reply. Only cancellation can wake this read.
    return !atomic_exchange(&held_tcp_read, true);
}

int poll(struct pollfd *fds, nfds_t count, int timeout) {
    int (*next)(struct pollfd *, nfds_t, int) = dlsym(RTLD_NEXT, "poll");
    bool held = hold_dns_tcp_read(fds, count);
    int result;
    do result = next(fds, count, held ? -1 : timeout);
    while (held && result < 0 && errno == EINTR);
    return result;
}

int __poll_chk(struct pollfd *fds, nfds_t count, int timeout, size_t buffer_size) {
    int (*next)(struct pollfd *, nfds_t, int, size_t) = dlsym(RTLD_NEXT, "__poll_chk");
    bool held = count <= buffer_size / sizeof *fds && hold_dns_tcp_read(fds, count);
    int result;
    do result = next(fds, count, held ? -1 : timeout, buffer_size);
    while (held && result < 0 && errno == EINTR);
    return result;
}

int main(int argc, char **argv) {
    MalPocIsolate *isolate = mal_poc_isolate_new(argc, argv);
    int status = mal_poc_isolate_run(isolate);
    mal_poc_isolate_free(isolate);
    if (!atomic_load(&held_tcp_read)) {
        fprintf(stderr, "DNS never tried to read the withheld TCP reply\n");
        return 1;
    }
    return status;
}
