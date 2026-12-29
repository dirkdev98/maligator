#include "net.h"
#include "net_transfer.h"

#include <stdlib.h>

#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

bool mal_net_order_addresses(MalNetAddress **addresses, usize *count) {
    if (*count < 2) return true;
    MalNetAddress *input = *addresses;
    MalNetAddress *ordered = calloc(*count, sizeof(*ordered));
    if (ordered == nullptr) return false;
    int first_family = input[0].storage.ss_family;
    usize cursor[2] = {0, 0}, used = 0;
    while (cursor[0] < *count || cursor[1] < *count) {
        for (usize group = 0; group < 2; group++) {
            while (cursor[group] < *count) {
                MalNetAddress *candidate = &input[cursor[group]++];
                if ((candidate->storage.ss_family != first_family) != (group == 1)) continue;
                bool duplicate = false;
                for (usize i = 0; i < used; i++) {
                    if (ordered[i].storage.ss_family == candidate->storage.ss_family
                        && strcmp(ordered[i].text, candidate->text) == 0) { duplicate = true; break; }
                }
                if (duplicate) continue;
                ordered[used++] = *candidate;
                break;
            }
        }
    }
    free(input);
    *addresses = ordered;
    *count = used;
    return true;
}

static int mal_net_set_nonblock(int fd) {
    int flags = fcntl(fd, F_GETFL, 0);
    if (flags < 0) {
        return -1;
    }
    return fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}

static int mal_net_set_cloexec(int fd) {
    int flags = fcntl(fd, F_GETFD, 0);
    if (flags < 0) {
        return -1;
    }
    return fcntl(fd, F_SETFD, flags | FD_CLOEXEC);
}

static int mal_net_prepare_fd(int fd) {
    return mal_net_set_nonblock(fd) < 0 || mal_net_set_cloexec(fd) < 0 ? -1 : 0;
}

/*
 * BSD kernels give Unix stream sockets 8 KiB buffers, and the sender's send buffer bounds what may wait
 * in its peer, so a busy stream moved 8 KiB per wake. Linux defaults to about 256 KiB already. Accepted
 * sockets inherit a listener's sizes, and a refusal leaves the default.
 */
static void mal_net_size_unix_buffers(int fd) {
    int buffer_size = 256 * 1024;
    (void) setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &buffer_size, sizeof(buffer_size));
    (void) setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &buffer_size, sizeof(buffer_size));
}

bool mal_net_parse_ip(
    const char *host, u16 port, struct sockaddr_storage *address, socklen_t *length) {
    if (host == nullptr || address == nullptr || length == nullptr) {
        return false;
    }
    memset(address, 0, sizeof(*address));
    struct sockaddr_in *ipv4 = (struct sockaddr_in *) address;
    ipv4->sin_family = AF_INET;
    ipv4->sin_port = htons(port);
    if (inet_pton(AF_INET, host, &ipv4->sin_addr) == 1) {
        *length = sizeof(*ipv4);
        return true;
    }
    memset(address, 0, sizeof(*address));
    struct sockaddr_in6 *ipv6 = (struct sockaddr_in6 *) address;
    ipv6->sin6_family = AF_INET6;
    ipv6->sin6_port = htons(port);
    if (inet_pton(AF_INET6, host, &ipv6->sin6_addr) == 1) {
        *length = sizeof(*ipv6);
        return true;
    }
    return false;
}

int mal_net_listen(const char *host, u16 port, int backlog) {
    struct sockaddr_storage address;
    socklen_t length;
    const char *numeric_host = (host == nullptr || host[0] == '\0') ? "0.0.0.0" : host;
    if (!mal_net_parse_ip(numeric_host, port, &address, &length)) {
        errno = EINVAL;
        return -1;
    }
    return mal_net_listen_address((const struct sockaddr *) &address, length,
        backlog > 0 ? backlog : 128, false);
}

int mal_net_listen_address(
    const struct sockaddr *address, socklen_t length, int backlog, bool ipv6_only) {
    if (address == nullptr || (address->sa_family != AF_INET && address->sa_family != AF_INET6
                                && address->sa_family != AF_UNIX)) {
        errno = EINVAL;
        return -1;
    }
    int fd = socket(address->sa_family, SOCK_STREAM, 0);
    if (fd < 0) return -1;
    int one = 1;
    if (address->sa_family != AF_UNIX) setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
    else mal_net_size_unix_buffers(fd);
    if (address->sa_family == AF_INET6) {
        int only = ipv6_only ? 1 : 0;
        setsockopt(fd, IPPROTO_IPV6, IPV6_V6ONLY, &only, sizeof(only));
    }
    if (mal_net_prepare_fd(fd) < 0 || bind(fd, address, length) < 0
        || listen(fd, backlog > 0 ? backlog : 511) < 0) {
        int error = errno;
        close(fd);
        errno = error;
        return -1;
    }
    return fd;
}

/* Close-on-exec is atomic with accept so concurrent spawns cannot inherit the socket. */
static inline __attribute__((always_inline)) int mal_net_accept_socket(int listen_fd, bool restart) {
    int client;
    do {
#if defined(__linux__)
        client = accept4(listen_fd, nullptr, nullptr, SOCK_NONBLOCK | SOCK_CLOEXEC);
#else
        client = accept(listen_fd, nullptr, nullptr);
#endif
    } while (restart && client < 0 && errno == EINTR);
    if (client < 0) return -1;
#if !defined(__linux__)
    if (mal_net_prepare_fd(client) < 0) {
        int error = errno;
        close(client);
        errno = error;
        return -1;
    }
#endif
    return client;
}

int mal_net_accept_connection(int listen_fd) {
    int client = mal_net_accept_socket(listen_fd, true);
    if (client < 0) return -1;
#if defined(SO_NOSIGPIPE)
    int one = 1;
    setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one));
#endif
    return client;
}

i64 mal_net_accept_backoff_ns(int error, i64 previous_ns) {
    if (error != EMFILE && error != ENFILE && error != ENOBUFS && error != ENOMEM) return 0;
    const i64 first_ns = (i64) 5 * 1000000;
    const i64 limit_ns = (i64) 1000 * 1000000;
    if (previous_ns <= 0) return first_ns;
    return previous_ns >= limit_ns / 2 ? limit_ns : previous_ns * 2;
}

int mal_net_accept(int listen_fd) {
    int client = mal_net_accept_socket(listen_fd, false);
    if (client < 0) return -1;
    int one = 1;
    setsockopt(client, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
    return client;
}

int mal_net_connect(const char *host, u16 port) {
    struct sockaddr_storage address;
    socklen_t length;
    if (!mal_net_parse_ip(host, port, &address, &length)) {
        errno = EINVAL;
        return -1;
    }
    return mal_net_connect_address((const struct sockaddr *) &address, length);
}

bool mal_net_no_delay(int fd, bool enabled) {
    int value = enabled ? 1 : 0;
    return setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &value, sizeof(value)) == 0;
}

bool mal_net_keep_alive(int fd, MalNetKeepAlive options) {
    int value = options.enabled;
    if (setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE,
            &value, sizeof(value)) != 0) {
        return false;
    }
    if (!options.enabled) return true;
#if defined(TCP_KEEPINTVL)
    if (options.interval > 0 && setsockopt(fd, IPPROTO_TCP, TCP_KEEPINTVL,
            &options.interval, sizeof(options.interval)) != 0) return false;
#endif
#if defined(TCP_KEEPCNT)
    if (options.count > 0 && setsockopt(fd, IPPROTO_TCP, TCP_KEEPCNT,
            &options.count, sizeof(options.count)) != 0) return false;
#endif
    if (options.delay <= 0) return true;
#if defined(TCP_KEEPALIVE)
    return setsockopt(fd, IPPROTO_TCP, TCP_KEEPALIVE, &options.delay, sizeof(options.delay)) == 0;
#elif defined(TCP_KEEPIDLE)
    return setsockopt(fd, IPPROTO_TCP, TCP_KEEPIDLE, &options.delay, sizeof(options.delay)) == 0;
#else
    return true;
#endif
}

int mal_net_connect_bound(const struct sockaddr *address, socklen_t length, const char *local_address) {
    if (address == nullptr || (address->sa_family != AF_INET && address->sa_family != AF_INET6
                                && address->sa_family != AF_UNIX)) {
        errno = EINVAL;
        return -1;
    }
    int fd = socket(address->sa_family, SOCK_STREAM, 0);
    if (fd < 0) {
        return -1;
    }
    if (mal_net_prepare_fd(fd) < 0) {
        int error = errno;
        close(fd);
        errno = error;
        return -1;
    }
#if defined(SO_NOSIGPIPE)
    int one = 1;
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one));
#endif
    if (address->sa_family != AF_UNIX) {
        int no_delay = 1;
        setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &no_delay, sizeof(no_delay));
    } else {
        mal_net_size_unix_buffers(fd);
    }
    if (local_address != nullptr) {
        struct sockaddr_storage local;
        socklen_t local_length;
        if (!mal_net_parse_ip(local_address, 0, &local, &local_length)) {
            close(fd);
            errno = EINVAL;
            return -1;
        }
        if (bind(fd, (const struct sockaddr *) &local, local_length) != 0) {
            int error = errno;
            close(fd);
            errno = error;
            return -1;
        }
    }
    int r = connect(fd, address, length);
    if (r < 0 && errno != EINPROGRESS) {
        int error = errno;
        close(fd);
        errno = error;
        return -1;
    }
    return fd;
}

int mal_net_connect_address(const struct sockaddr *address, socklen_t length) {
    return mal_net_connect_bound(address, length, nullptr);
}

static bool mal_net_endpoint(int fd, bool remote, MalNetEndpoint *out) {
    if (out == nullptr) return false;
    memset(out, 0, sizeof(*out));
    struct sockaddr_storage address;
    socklen_t length = sizeof(address);
    int status = remote
        ? getpeername(fd, (struct sockaddr *) &address, &length)
        : getsockname(fd, (struct sockaddr *) &address, &length);
    if (status < 0) return false;
    const void *numeric;
    if (address.ss_family == AF_INET) {
        const struct sockaddr_in *ipv4 = (const struct sockaddr_in *) &address;
        numeric = &ipv4->sin_addr;
        out->port = ntohs(ipv4->sin_port);
        out->family = MAL_NET_ADDRESS_IPV4;
    } else if (address.ss_family == AF_INET6) {
        const struct sockaddr_in6 *ipv6 = (const struct sockaddr_in6 *) &address;
        numeric = &ipv6->sin6_addr;
        out->port = ntohs(ipv6->sin6_port);
        out->family = MAL_NET_ADDRESS_IPV6;
    } else {
        return false;
    }
    return inet_ntop(address.ss_family, numeric, out->address, sizeof(out->address))
        != nullptr;
}

bool mal_net_local_endpoint(int fd, MalNetEndpoint *out) {
    return mal_net_endpoint(fd, false, out);
}

bool mal_net_remote_endpoint(int fd, MalNetEndpoint *out) {
    return mal_net_endpoint(fd, true, out);
}

u16 mal_net_local_port(int fd) {
    MalNetEndpoint endpoint;
    return mal_net_local_endpoint(fd, &endpoint) ? endpoint.port : 0;
}

int mal_net_socket_error(int fd) {
    int err = 0;
    socklen_t len = sizeof(err);
    if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &len) < 0) {
        return errno;
    }
    return err;
}

void mal_net_reset_on_close(int fd) {
    struct linger abort_on_close = {.l_onoff = 1, .l_linger = 0};
    (void) setsockopt(fd, SOL_SOCKET, SO_LINGER, &abort_on_close, sizeof(abort_on_close));
}

void mal_net_close(int fd) {
    if (fd >= 0) {
        close(fd);
    }
}

ssize_t mal_net_write(int fd, const void *bytes, usize length) {
#if defined(MSG_NOSIGNAL)
    return send(fd, bytes, length, MSG_NOSIGNAL);
#else
    return send(fd, bytes, length, 0);
#endif
}

ssize_t mal_net_writev(int fd, const struct iovec *iov, int iov_count) {
    struct msghdr message = {
        .msg_iov = (struct iovec *) iov,
        .msg_iovlen = (usize) iov_count,
    };
#if defined(MSG_NOSIGNAL)
    return sendmsg(fd, &message, MSG_NOSIGNAL);
#else
    return sendmsg(fd, &message, 0);
#endif
}

void mal_net_transfer_drop(MalNetTransfer *transfer) {
    if (transfer->fd >= 0) mal_net_close(transfer->fd);
    free(transfer->head);
    free(transfer->input);
    free(transfer->output);
    free(transfer->pending);
    *transfer = (MalNetTransfer) {.fd = -1};
}
