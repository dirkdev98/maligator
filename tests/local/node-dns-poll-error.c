#include "mal_poc.h"

#include <dlfcn.h>
#include <errno.h>
#include <netinet/in.h>
#include <poll.h>
#include <sys/socket.h>

static bool fail_dns_poll(const struct pollfd *fds, nfds_t count) {
    if (count == 0 || (fds[0].events & POLLIN) == 0) return false;
    int type;
    socklen_t type_length = sizeof(type);
    struct sockaddr_in peer;
    socklen_t peer_length = sizeof(peer);
    int fd = fds[0].fd;
    if (getsockopt(fd, SOL_SOCKET, SO_TYPE, &type, &type_length) != 0 || type != SOCK_DGRAM
        || getpeername(fd, (struct sockaddr *) &peer, &peer_length) != 0
        || peer.sin_family != AF_INET || peer.sin_addr.s_addr != htonl(INADDR_LOOPBACK)) return false;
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

int main(int argc, char **argv) {
    MalPocIsolate *isolate = mal_poc_isolate_new(argc, argv);
    int status = mal_poc_isolate_run(isolate);
    mal_poc_isolate_free(isolate);
    return status;
}
