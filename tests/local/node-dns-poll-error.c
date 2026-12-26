#include <dlfcn.h>
#include <errno.h>
#include <netinet/in.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>

int poll(struct pollfd *fds, nfds_t count, int timeout) {
    int (*next)(struct pollfd *, nfds_t, int) = dlsym(RTLD_NEXT, "poll");
    if (count == 1 && (fds[0].events & POLLIN) != 0) {
        int type;
        socklen_t type_length = sizeof(type);
        struct sockaddr_in peer;
        socklen_t peer_length = sizeof(peer);
        int fd = fds[0].fd;
        if (getsockopt(fd, SOL_SOCKET, SO_TYPE, &type, &type_length) == 0 && type == SOCK_DGRAM
            && getpeername(fd, (struct sockaddr *) &peer, &peer_length) == 0
            && peer.sin_family == AF_INET && peer.sin_addr.s_addr == htonl(INADDR_LOOPBACK)) {
            static const char fault[] = "DNS poll failed\n";
            (void) write(STDERR_FILENO, fault, sizeof(fault) - 1);
            errno = EIO;
            return -1;
        }
    }
    return next(fds, count, timeout);
}
