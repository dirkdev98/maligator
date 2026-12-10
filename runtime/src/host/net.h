#pragma once

#include "./defaults.h"

#include <net/if.h>
#include <sys/socket.h>
#include <sys/uio.h>

#define MAL_NET_ADDRESS_MAX 46

typedef struct MalNetAddress {
    struct sockaddr_storage storage;
    socklen_t length;
    char text[MAL_NET_ADDRESS_MAX + IF_NAMESIZE];
} MalNetAddress;

/* Stable family alternation, starting with the first record. Duplicate spellings
 * within a family produce only one attempt. Replaces the owned array on success. */
bool mal_net_order_addresses(MalNetAddress **addresses, usize *count);

typedef enum MalNetAddressFamily {
    MAL_NET_ADDRESS_UNKNOWN = 0,
    MAL_NET_ADDRESS_IPV4 = 1,
    MAL_NET_ADDRESS_IPV6 = 2,
} MalNetAddressFamily;

typedef struct MalNetEndpoint {
    char address[MAL_NET_ADDRESS_MAX];
    u16 port;
    MalNetAddressFamily family;
} MalNetEndpoint;

/*
 * Non-blocking TCP socket helpers (host layer). Thin wrappers over POSIX sockets
 * that the reactor drives: create sockets in non-blocking mode, and expose the
 * pieces the reactor's readiness model needs (accept-when-readable, complete a
 * connect-when-writable). Numeric IPv4 and IPv6 are supported; DNS stays in the
 * asynchronous host resolver. The WinterTC fetch server sits on these.
 */

/*
 * Create a non-blocking listening socket bound to a numeric IPv4/IPv6 host.
 * Null/empty host selects 0.0.0.0. `port` 0 selects
 * an ephemeral port (read it back with mal_net_local_port). SO_REUSEADDR is set.
 * Returns the fd, or -1 on error (errno set).
 */
int mal_net_listen(const char *host, u16 port, int backlog);

/*
 * Accept one pending connection on a listening fd, returning a non-blocking client
 * fd (TCP_NODELAY set), or -1 when none are pending (errno EAGAIN/EWOULDBLOCK) or
 * on error.
 */
int mal_net_accept(int listen_fd);

/* A nonblocking, close-on-exec listening socket for any IP family; -1 with errno on failure. */
int mal_net_listen_address(
    const struct sockaddr *address, socklen_t length, int backlog, bool ipv6_only);

/* Accepts one nonblocking connection without the HTTP server's TCP_NODELAY default. */
int mal_net_accept_connection(int listen_fd);

/* How long a listener whose accept() just failed with `error` waits before it is polled
 * again; 0 means at once. Running out of descriptors or kernel memory leaves the connection
 * queued on Linux, so the listener stays readable and an immediate re-poll spins. The delay
 * doubles from 5 ms to 1 s over consecutive failures, as Go's net/http does; `previous_ns`
 * is the last delay returned, or 0 after a successful accept. */
i64 mal_net_accept_backoff_ns(int error, i64 previous_ns);

/*
 * Create a non-blocking IPv4/IPv6 socket and begin connecting to host:port. Returns the
 * fd immediately; the connection may still be in progress (wait for the fd to
 * become writable, then check mal_net_socket_error). Returns -1 on immediate error.
 */
int mal_net_connect(const char *host, u16 port);

/* Parse a numeric IP literal and connect an already-resolved address. */
bool mal_net_parse_ip(
    const char *host, u16 port, struct sockaddr_storage *address, socklen_t *length);
int mal_net_connect_bound(const struct sockaddr *address, socklen_t length, const char *local_address);
bool mal_net_no_delay(int fd, bool enabled);
typedef struct MalNetKeepAlive {
    bool enabled;
    i32 delay;
    i32 interval;
    i32 count;
} MalNetKeepAlive;
bool mal_net_keep_alive(int fd, MalNetKeepAlive options);
int mal_net_connect_address(const struct sockaddr *address, socklen_t length);

/* The local port a socket is bound to (host byte order), or 0 on error. */
u16 mal_net_local_port(int fd);

/* Numeric local/peer endpoint metadata for an established socket. */
bool mal_net_local_endpoint(int fd, MalNetEndpoint *out);
bool mal_net_remote_endpoint(int fd, MalNetEndpoint *out);

/* SO_ERROR of a socket (0 = ok), for completing a non-blocking connect. */
int mal_net_socket_error(int fd);

/* Close a socket fd (no-op for fd < 0). */
void mal_net_close(int fd);
/* Make the next close of `fd` abort the connection with an RST instead of a FIN. */
void mal_net_reset_on_close(int fd);

/* Socket write that suppresses SIGPIPE when the peer has already closed. */
ssize_t mal_net_write(int fd, const void *bytes, usize length);
ssize_t mal_net_writev(int fd, const struct iovec *iov, int iov_count);
