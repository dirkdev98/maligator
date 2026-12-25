#include "tcp.h"

#include <errno.h>
#include <stdlib.h>
#include <string.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <sys/socket.h>
#include <unistd.h>

#include "host.h"
#include "mal_tls.h"
#include "net.h"
#include "posix_fs.h"
#include "reactor.h"

#define MAL_TCP_IO_TURN (64 * 1024)
/* A full payload batch can exceed the TCP read budget once framed. Allow a page
 * for headers so the last frame does not need another read. */
#define MAL_TCP_READ_TURN (MAL_TCP_IO_TURN + 4 * 1024)
#define MAL_TCP_WRITE_MAX (256 * 1024)

typedef struct MalTcpWrite {
    byte *bytes;
    usize length;
    usize offset;
    u64 token;
    /* Valid only while the submitting call is flushing the queue. */
    bool *flushed;
    struct MalTcpWrite *next;
} MalTcpWrite;

typedef struct MalTcpConnection {
    MalHost *host;
    MalHostHandle operation;
    int fd;
    MalOp read_op;
    MalOp write_op;
    MalTcpWrite *write_head;
    MalTcpWrite *write_tail;
    const struct MalTcpTls *tls_operations;
    MalTlsClient *tls;
    MalTlsAcceptor *tls_acceptor;
    usize queued_write_bytes;
    usize write_limit;
    MalTimer connect_deadline;
    MalTimer handshake_deadline;
    bool deadline_expired;
    bool write_failed;
    bool connecting;
    bool tls_connected_reported;
    bool awaiting_identity;
    bool tls_deferred;
    bool read_paused;
    bool copy_reads;
    bool report_read_end;
    bool read_ended;
    bool shutdown_requested;
    bool shutdown_complete;
    bool shutdown_notify;
    bool tls_close_queued;
    /* An adopted connection's bytes from its previous owner. The session may hold plaintext
     * and `tls_input` records no reader has seen, neither of which makes the socket ready;
     * `tls_output` precedes every record the session still produces. */
    bool tls_unread;
    byte *tls_input;
    usize tls_input_length;
    byte *tls_output;
    usize tls_output_length;
    usize tls_output_offset;
    /* The `flushed` target of writes the previous owner accepted, which nobody awaits. */
    bool adopted_flushed;
    struct MalTcpConnection *previous;
    struct MalTcpConnection *next;
} MalTcpConnection;

typedef struct MalTcpTls {
    typeof(mal_tls_client_from_config) *from_config;
    void (*read)(MalTcpConnection *, byte *, usize);
    void (*read_unread)(MalTcpConnection *);
    bool (*flush)(MalTcpConnection *);
    void (*destroy)(MalTcpConnection *);
    typeof(mal_tls_session_info) *session_info;
    typeof(mal_tls_client_is_handshaking) *is_handshaking;
    usize (*try_write)(MalTcpConnection *, const byte *, usize);
} MalTcpTls;

void mal_tcp_progress_free(void *data) {
    MalTcpProgress *progress = data;
    if (progress == nullptr) return;
    free(progress->bytes);
    free(progress);
}

void mal_tcp_terminal_free(void *data) {
    free(data);
}

static MalTcpConnection *tcp_find(MalHost *host, MalHostHandle operation) {
    if (host == nullptr || operation == 0) return nullptr;
    return mal_host_operation_owner(&host->tasks, operation);
}

static void tcp_link(MalTcpConnection *connection) {
    MalHost *host = connection->host;
    connection->next = host->tcp_connections;
    if (host->tcp_connections != nullptr) host->tcp_connections->previous = connection;
    host->tcp_connections = connection;
}

static void tcp_destroy(MalTcpConnection *connection) {
    MalHost *host = connection->host;
    mal_host_operation_unbind(&host->tasks, connection->operation, connection);
    if (connection->previous != nullptr) connection->previous->next = connection->next;
    else if (host->tcp_connections == connection) host->tcp_connections = connection->next;
    if (connection->next != nullptr) connection->next->previous = connection->previous;
    mal_reactor_cancel_timer(&connection->host->reactor, &connection->connect_deadline);
    mal_reactor_cancel_timer(&connection->host->reactor, &connection->handshake_deadline);
    (void) mal_reactor_cancel_op(&connection->host->reactor, &connection->read_op);
    (void) mal_reactor_cancel_op(&connection->host->reactor, &connection->write_op);
    mal_net_close(connection->fd);
    if (connection->tls_operations != nullptr) connection->tls_operations->destroy(connection);
    MalTcpWrite *write = connection->write_head;
    while (write != nullptr) {
        MalTcpWrite *next = write->next;
        free(write->bytes);
        free(write);
        write = next;
    }
    free(connection);
}

static void tcp_complete(
    MalTcpConnection *connection, MalHostTerminalResult result, int error) {
    MalTcpTerminal *terminal = malloc(sizeof(MalTcpTerminal));
    if (terminal != nullptr) {
        terminal->error = error;
        terminal->deadline_expired = connection->deadline_expired;
        terminal->write_failed = connection->write_failed;
        terminal->tls_failure[0] = '\0';
        if (error == EPROTO && connection->tls != nullptr) {
            intptr_t length = connection->tls_operations->session_info(connection->tls, MAL_TLS_INFO_FAILURE,
                (uint8_t *) terminal->tls_failure, sizeof(terminal->tls_failure) - 1);
            terminal->tls_failure[length > 0 && (usize) length < sizeof(terminal->tls_failure) ? length : 0] = '\0';
        }
    }
    if (!mal_host_operation_complete(
            &connection->host->tasks, connection->operation, result,
            terminal, mal_tcp_terminal_free)) {
        free(terminal);
    }
    tcp_destroy(connection);
}

static bool tcp_progress(MalTcpConnection *connection, MalTcpProgress *progress) {
    if (mal_host_operation_progress(
            &connection->host->tasks, connection->operation, progress,
            mal_tcp_progress_free)) {
        return true;
    }
    mal_tcp_progress_free(progress);
    return false;
}

static bool tcp_arm_read(MalTcpConnection *connection);
static bool tcp_flush(MalTcpConnection *connection);

typedef struct TcpTlsSink {
    int fd;
    int error;
} TcpTlsSink;

static intptr_t tcp_tls_sink(void *context, const struct iovec *slices, int32_t count) {
    TcpTlsSink *sink = context;
    ssize_t written;
    do {
        written = mal_net_writev(sink->fd, slices, count);
    } while (written < 0 && errno == EINTR);
    if (written < 0) sink->error = errno;
    return written;
}

/* Sends the records rustls has queued, straight from its buffers. Returns the bytes sent, or -1
 * with errno set; what the socket did not take stays queued in rustls. */
static ssize_t tcp_tls_send(MalTcpConnection *connection) {
    if (connection->tls_output != nullptr) {
        ssize_t count = mal_net_write(connection->fd, connection->tls_output + connection->tls_output_offset,
            connection->tls_output_length - connection->tls_output_offset);
        if (count > 0) connection->tls_output_offset += (usize) count;
        if (connection->tls_output_offset == connection->tls_output_length) {
            free(connection->tls_output);
            connection->tls_output = nullptr;
        }
        return count;
    }
    TcpTlsSink sink = {.fd = connection->fd};
    usize sent = 0;
    if (mal_tls_client_send_ciphertext(connection->tls, tcp_tls_sink, &sink, &sent) != MAL_TLS_STATUS_OK) {
        errno = sink.error != 0 ? sink.error : EPROTO;
        return -1;
    }
    return (ssize_t) sent;
}

static bool tcp_tls_wants_write(MalTcpConnection *connection) {
    return connection->tls_output != nullptr || mal_tls_client_wants_write(connection->tls) > 0;
}

/* Best effort: the peer learns why the handshake failed instead of seeing a bare close. */
static void tcp_tls_send_alert(MalTcpConnection *connection) {
    (void) tcp_tls_send(connection);
}

/* A reader can hold a read's buffer for long, so a short read moves to a buffer of its own
 * size instead of pinning a whole turn's allocation for a few bytes. */
static byte *tcp_fit(byte *bytes, usize length, usize capacity) {
    if (length >= capacity / 2) return bytes;
    byte *fitted = malloc(length);
    if (fitted == nullptr) return bytes;
    memcpy(fitted, bytes, length);
    free(bytes);
    return fitted;
}

/*
 * Plain reads of a copy_reads connection go through one buffer per thread. Its reader keeps small
 * slices of each chunk alive until GC, so a fresh buffer per read would make the kernel copy into memory
 * gone cold since its last use while it holds the socket's receive buffer, which also delays the next
 * delivery. The buffer holds data only within one tcp_read_ready call, which only queues host tasks, so
 * no JavaScript or other read on this thread runs while it does.
 */
static MAL_ISOLATE_LOCAL byte *tcp_read_scratch;

/* Publishes the session's next plaintext chunk; `*produced` is 0 when it has none. */
static int tcp_tls_publish_chunk(MalTcpConnection *connection, usize length, usize *produced) {
    byte *plain = malloc(length);
    if (plain == nullptr) return ENOMEM;
    *produced = 0;
    if (mal_tls_client_read_plaintext(connection->tls, plain, length, produced) != MAL_TLS_STATUS_OK) {
        free(plain);
        return EPROTO;
    }
    MalTcpProgress *progress = *produced == 0 ? nullptr : calloc(1, sizeof(MalTcpProgress));
    if (progress == nullptr) {
        free(plain);
        return *produced == 0 ? 0 : ENOMEM;
    }
    progress->kind = MAL_TCP_DATA;
    progress->decrypted = true;
    progress->bytes = plain;
    progress->length = *produced;
    return tcp_progress(connection, progress) ? 0 : ENOMEM;
}

static int tcp_tls_publish_plaintext(MalTcpConnection *connection, usize available) {
    if (!connection->tls_connected_reported
        && mal_tls_client_is_handshaking(connection->tls) == 0) {
        MalTcpProgress *secure = calloc(1, sizeof(MalTcpProgress));
        if (secure == nullptr) return ENOMEM;
        secure->kind = MAL_TCP_SECURE_CONNECTED;
        connection->tls_connected_reported = true;
        mal_reactor_cancel_timer(&connection->host->reactor, &connection->handshake_deadline);
        if (!tcp_progress(connection, secure)) return ENOMEM;
    }
    // Node limits each TLSSocket chunk to one maximum TLS plaintext record.
    while (available > 0) {
        usize produced;
        int error = tcp_tls_publish_chunk(connection, available < 16 * 1024 ? available : 16 * 1024, &produced);
        if (error != 0) return error;
        if (produced == 0) return EPROTO;
        available -= produced;
    }
    return 0;
}

static void tcp_peer_end(MalTcpConnection *connection) {
    if (!connection->report_read_end) {
        tcp_complete(connection, MAL_HOST_TERMINAL_OK, 0);
        return;
    }
    connection->read_ended = true;
    MalTcpProgress *end = calloc(1, sizeof(*end));
    if (end != nullptr) {
        end->kind = MAL_TCP_READ_END;
        if (tcp_progress(connection, end)) return;
    }
    tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, ENOMEM);
}

static void tcp_read_tls(MalTcpConnection *connection, byte *bytes, usize count) {
    if (connection->tls_acceptor != nullptr) {
        int status = mal_tls_acceptor_read(connection->tls_acceptor, bytes, count);
        free(bytes);
        if (status != MAL_TLS_STATUS_OK) {
            tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, EPROTO);
            return;
        }
        byte name[256];
        intptr_t length = mal_tls_acceptor_server_name(connection->tls_acceptor, name, sizeof(name));
        if (length == -2) {
            if (!connection->read_paused && !tcp_arm_read(connection)) {
                tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, errno);
            }
            return;
        }
        MalTcpProgress *hello = calloc(1, sizeof(MalTcpProgress));
        if (hello != nullptr && length >= 0) {
            usize copied = (usize) length < sizeof(name) ? (usize) length : sizeof(name);
            hello->bytes = malloc(copied + 1);
            if (hello->bytes != nullptr) {
                memcpy(hello->bytes, name, copied);
                hello->length = copied;
            }
        }
        if (hello == nullptr || (length >= 0 && hello->bytes == nullptr)) {
            mal_tcp_progress_free(hello);
            tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, ENOMEM);
            return;
        }
        hello->kind = MAL_TCP_TLS_CLIENT_HELLO;
        // Reads stay off until mal_tcp_tls_select installs the session.
        if (!tcp_progress(connection, hello)) {
            tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, ENOMEM);
        }
        return;
    }
    usize offset = 0;
    int error = 0;
    while (offset < count) {
        usize consumed = 0;
        usize available = count - offset;
        int plaintext = mal_tls_client_read_ciphertext(connection->tls, bytes + offset, available, &consumed);
        if (plaintext < 0 || consumed == 0 || consumed > available) {
            tcp_tls_send_alert(connection);
            error = EPROTO;
            break;
        }
        offset += consumed;
        // Rustls can accept another prefix once its pending plaintext has been drained.
        error = tcp_tls_publish_plaintext(connection, (usize) plaintext);
        if (error != 0) break;
    }
    free(bytes);
    if (error != 0) {
        tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, error);
        return;
    }
    if (!tcp_flush(connection)) {
        tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, errno == 0 ? EPROTO : errno);
    } else if (mal_tls_client_peer_closed(connection->tls) != 0) {
        tcp_peer_end(connection);
    } else if (!tcp_arm_read(connection)) {
        tcp_complete(connection, MAL_HOST_TERMINAL_ERROR,
            errno == 0 ? EPROTO : errno);
    }
}

/* Reads what an adopted connection's previous owner left behind the socket's own bytes. */
static void tcp_read_tls_unread(MalTcpConnection *connection) {
    connection->tls_unread = false;
    usize produced;
    int error;
    do {
        error = tcp_tls_publish_chunk(connection, 16 * 1024, &produced);
    } while (error == 0 && produced > 0);
    byte *input = connection->tls_input;
    connection->tls_input = nullptr;
    if (error == 0) {
        tcp_read_tls(connection, input, connection->tls_input_length);
        return;
    }
    free(input);
    tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, error);
}

static void tcp_read_ready(void *data) {
    MalTcpConnection *connection = data;
    if (connection->tls_unread) {
        connection->tls_operations->read_unread(connection);
        return;
    }
    bool copied = connection->copy_reads && connection->tls_operations == nullptr;
    if (copied && tcp_read_scratch == nullptr) tcp_read_scratch = malloc(MAL_TCP_READ_TURN);
    byte *bytes = copied ? tcp_read_scratch : malloc(MAL_TCP_READ_TURN);
    if (bytes == nullptr) {
        tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, ENOMEM);
        return;
    }
    ssize_t count;
    do {
        count = read(connection->fd, bytes, MAL_TCP_READ_TURN);
    } while (count < 0 && errno == EINTR);
    if (count > 0) {
        if (connection->tls_operations != nullptr) {
            connection->tls_operations->read(connection, bytes, (usize) count);
            return;
        }
        byte *chunk = copied ? malloc((usize) count) : tcp_fit(bytes, (usize) count, MAL_TCP_READ_TURN);
        MalTcpProgress *progress = chunk == nullptr ? nullptr : calloc(1, sizeof(MalTcpProgress));
        if (progress == nullptr) {
            free(chunk);
            tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, ENOMEM);
            return;
        }
        if (copied) memcpy(chunk, bytes, (usize) count);
        progress->kind = MAL_TCP_DATA;
        progress->bytes = chunk;
        progress->length = (usize) count;
        if (!tcp_progress(connection, progress)
            || (!connection->read_paused && !tcp_arm_read(connection))) {
            tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, ENOMEM);
        }
        return;
    }
    if (!copied) free(bytes);
    if (count == 0) {
        if ((connection->tls != nullptr || connection->tls_acceptor != nullptr)
            && !connection->tls_connected_reported) {
            tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, ECONNRESET);
            return;
        }
        tcp_peer_end(connection);
        return;
    }
    if (errno == EAGAIN || errno == EWOULDBLOCK) {
        if (!tcp_arm_read(connection)) {
            tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, errno);
        }
        return;
    }
    tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, errno);
}

static bool tcp_arm_read(MalTcpConnection *connection) {
    if (connection->read_op.active || connection->read_paused || connection->read_ended || connection->tls_deferred
        || (connection->awaiting_identity && connection->tls_connected_reported)) return true;
    connection->read_op = (MalOp) {
        .fd = connection->fd,
        .interest = MAL_IO_READ,
        .unreferenced = connection->read_op.unreferenced,
        .waker = {.fn = tcp_read_ready, .data = connection},
    };
    if (connection->tls_unread) return mal_reactor_defer_op(&connection->host->reactor, &connection->read_op);
    return mal_reactor_add_op(&connection->host->reactor, &connection->read_op);
}

static void tcp_deadline_expired(void *data);

static void tcp_write_ready(void *data) {
    MalTcpConnection *connection = data;
    if (connection->connecting) {
        // The reactor can dispatch fd readiness before an already-due timer in the same turn.
        if (connection->connect_deadline.deadline_ns && mal_reactor_now_ns() >= connection->connect_deadline.deadline_ns) {
            tcp_deadline_expired(connection);
            return;
        }
        int error = mal_net_socket_error(connection->fd);
        if (error != 0) {
            tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, error);
            return;
        }
        mal_reactor_cancel_timer(&connection->host->reactor, &connection->connect_deadline);
        connection->connecting = false;
        MalTcpProgress *progress = calloc(1, sizeof(MalTcpProgress));
        if (progress == nullptr) {
            tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, ENOMEM);
            return;
        }
        progress->kind = MAL_TCP_CONNECTED;
        if (!tcp_progress(connection, progress)
            || (!connection->read_paused && !tcp_arm_read(connection))) {
            tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, ENOMEM);
            return;
        }
    }
    if (!tcp_flush(connection)) {
        tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, errno == 0 ? EIO : errno);
    }
}

static bool tcp_arm_write(MalTcpConnection *connection) {
    connection->write_op = (MalOp) {
        .fd = connection->fd,
        .interest = MAL_IO_WRITE,
        .waker = {.fn = tcp_write_ready, .data = connection},
    };
    return mal_reactor_add_op(&connection->host->reactor, &connection->write_op);
}

static bool tcp_finish_write(
    MalTcpConnection *connection, MalTcpWrite *write) {
    connection->write_head = write->next;
    if (connection->write_head == nullptr) connection->write_tail = nullptr;
    u64 token = write->token;
    bool *flushed = write->flushed;
    free(write->bytes);
    free(write);
    if (flushed != nullptr) {
        *flushed = true;
        return true;
    }
    MalTcpProgress *progress = calloc(1, sizeof(MalTcpProgress));
    if (progress == nullptr) {
        errno = ENOMEM;
        return false;
    }
    progress->kind = MAL_TCP_WRITE_COMPLETE;
    progress->write_token = token;
    if (!tcp_progress(connection, progress)) {
        errno = ENOMEM;
        return false;
    }
    return true;
}

/* Like Node's afterShutdown, this ignores the shutdown's status: a peer that already reset
 * refuses the FIN, and the write half must still finish so the stream can close. */
static bool tcp_finish_shutdown(MalTcpConnection *connection) {
    if (!connection->shutdown_requested || connection->shutdown_complete) return true;
    (void) shutdown(connection->fd, SHUT_WR);
    connection->shutdown_complete = true;
    if (!connection->shutdown_notify) return true;
    MalTcpProgress *progress = calloc(1, sizeof(*progress));
    if (progress == nullptr) {
        errno = ENOMEM;
        return false;
    }
    progress->kind = MAL_TCP_WRITE_SHUTDOWN;
    if (tcp_progress(connection, progress)) return true;
    errno = ENOMEM;
    return false;
}

static bool tcp_flush_raw(MalTcpConnection *connection) {
    usize turn = 0;
    while (connection->write_head != nullptr && turn < MAL_TCP_IO_TURN) {
        MalTcpWrite *write = connection->write_head;
        usize available = write->length - write->offset;
        usize allowed = MAL_TCP_IO_TURN - turn;
        if (available > allowed) available = allowed;
        ssize_t count = mal_net_write(
            connection->fd, write->bytes + write->offset, available);
        if (count > 0) {
            write->offset += (usize) count;
            turn += (usize) count;
            connection->queued_write_bytes -= (usize) count;
            if (write->offset != write->length) continue;
            if (!tcp_finish_write(connection, write)) return false;
            continue;
        }
        if (count < 0 && errno == EINTR) continue;
        if (count < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            return tcp_arm_write(connection);
        }
        connection->write_failed = true;
        return false;
    }
    if (connection->write_head != nullptr) return tcp_arm_write(connection);
    return tcp_finish_shutdown(connection);
}

static bool tcp_flush_tls(MalTcpConnection *connection) {
    usize turn = 0;
    for (;;) {
        if (tcp_tls_wants_write(connection)) {
            if (turn >= MAL_TCP_IO_TURN) break;
            ssize_t count = tcp_tls_send(connection);
            if (count > 0) {
                turn += (usize) count;
                continue;
            }
            if (count == 0 || errno == EAGAIN || errno == EWOULDBLOCK) {
                return connection->write_op.active || tcp_arm_write(connection);
            }
            // Every application write already completed, so a reset peer refuses only the
            // close_notify, which the shutdown does not wait for.
            if (connection->tls_close_queued) return tcp_finish_shutdown(connection);
            connection->write_failed = true;
            return false;
        }
        if (connection->awaiting_identity || mal_tls_client_is_handshaking(connection->tls) != 0) return true;
        MalTcpWrite *write = connection->write_head;
        if (write == nullptr) {
            if (!connection->shutdown_requested || connection->tls_close_queued)
                return tcp_finish_shutdown(connection);
            mal_tls_client_send_close_notify(connection->tls);
            connection->tls_close_queued = true;
            continue;
        }
        if (write->offset == write->length) {
            if (!tcp_finish_write(connection, write)) return false;
            continue;
        }
        if (turn >= MAL_TCP_IO_TURN) break;
        usize consumed = 0;
        if (mal_tls_client_write_plaintext(connection->tls,
                write->bytes + write->offset, write->length - write->offset,
                &consumed) != MAL_TLS_STATUS_OK || consumed == 0) {
            errno = EPROTO;
            return false;
        }
        write->offset += consumed;
        connection->queued_write_bytes -= consumed;
    }
    return connection->write_op.active || tcp_arm_write(connection);
}

static bool tcp_flush(MalTcpConnection *connection) {
    if (connection->connecting) return true;
    return connection->tls_operations == nullptr || connection->tls_deferred
        ? tcp_flush_raw(connection) : connection->tls_operations->flush(connection);
}

static bool tcp_flush_secure(MalTcpConnection *connection) {
    // Writes queued while a ClientHello awaits its config must wait for the session.
    return connection->tls_acceptor != nullptr || tcp_flush_tls(connection);
}

/*
 * Encrypts what the session takes now and sends it, but only with no ciphertext left from earlier
 * writes, so at most one batch waits on the kernel. A failed send stays pending, and the armed write
 * reports it, because the caller treats the plaintext as written.
 */
static usize tcp_try_write_tls(MalTcpConnection *connection, const byte *bytes, usize length) {
    if (connection->tls_deferred || connection->tls == nullptr || connection->tls_acceptor != nullptr
        || connection->awaiting_identity || mal_tls_client_is_handshaking(connection->tls) != 0
        || tcp_tls_wants_write(connection))
        return 0;
    usize consumed = 0;
    if (mal_tls_client_write_plaintext(connection->tls, bytes, length, &consumed) != MAL_TLS_STATUS_OK) return 0;
    if (consumed != 0 && !tcp_flush_tls(connection) && !connection->write_op.active)
        (void) tcp_arm_write(connection);
    return consumed;
}

static void tcp_destroy_tls(MalTcpConnection *connection) {
    mal_tls_client_free(&connection->tls);
    mal_tls_acceptor_free(&connection->tls_acceptor);
    free(connection->tls_input);
    free(connection->tls_output);
}

static const MalTcpTls tcp_tls_operations = {
    .from_config = mal_tls_client_from_config,
    .read = tcp_read_tls,
    .read_unread = tcp_read_tls_unread,
    .flush = tcp_flush_secure,
    .destroy = tcp_destroy_tls,
    .session_info = mal_tls_session_info,
    .is_handshaking = mal_tls_client_is_handshaking,
    .try_write = tcp_try_write_tls,
};

static void tcp_shutdown(MalHost *host);

static bool tcp_connect_address_start(
    MalHost *host, const struct sockaddr *address, socklen_t length,
    const MalTcpTls *tls, const MalTlsClientConfig *config, MalHostHandle *operation) {
    if (host == nullptr || address == nullptr || operation == nullptr
        || !mal_host_operation_start(&host->tasks, operation)) {
        return false;
    }
    MalTcpConnection *connection = calloc(1, sizeof(MalTcpConnection));
    if (connection == nullptr) goto fail;
    connection->host = host;
    connection->operation = *operation;
    connection->fd = -1;
    connection->tls_operations = tls;
    connection->awaiting_identity = config != nullptr;
    if (tls != nullptr && tls->from_config(config, &connection->tls) != MAL_TLS_STATUS_OK)
        goto fail_connection;
    connection->fd = mal_net_connect_address(address, length);
    int connect_error = connection->fd < 0 ? errno : 0;
    connection->connecting = true;
    if (!mal_host_operation_bind(
            &host->tasks, *operation, connection)) {
        goto fail_connection;
    }
    if (connect_error != 0) {
        // A refused Unix path or unreachable route fails inside connect(); report it like a late failure.
        if (!mal_host_operation_activate(&host->tasks, *operation)) goto fail_connection;
        tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, connect_error);
        return true;
    }
    if (!tcp_arm_write(connection)
        || !mal_host_operation_activate(&host->tasks, *operation)) {
        goto fail_connection;
    }
    tcp_link(connection);
    host->tcp_shutdown = tcp_shutdown;
    return true;

fail_connection:
    tcp_destroy(connection);
fail:
    (void) mal_host_operation_abort_start(&host->tasks, *operation);
    return false;
}

bool mal_tcp_connect_address_start(
    MalHost *host, const struct sockaddr *address, socklen_t length,
    MalHostHandle *operation) {
    return tcp_connect_address_start(host, address, length, nullptr, nullptr, operation);
}

bool mal_tcp_connect_tls_address_start(
    MalHost *host, const struct sockaddr *address, socklen_t length,
    const MalTlsClientConfig *config, MalHostHandle *operation) {
    const MalTcpTls *tls = config == nullptr ? nullptr : &tcp_tls_operations;
    return tcp_connect_address_start(host, address, length, tls, config, operation);
}

bool mal_tcp_connect_start(
    MalHost *host, const char *numeric_host, u16 port,
    MalHostHandle *operation) {
    struct sockaddr_storage address;
    socklen_t length;
    return numeric_host != nullptr
        && mal_net_parse_ip(numeric_host, port, &address, &length)
        && mal_tcp_connect_address_start(
            host, (const struct sockaddr *) &address, length, operation);
}

static void tcp_deadline_expired(void *data) {
    MalTcpConnection *connection = data;
    connection->deadline_expired = true;
    tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, ETIMEDOUT);
}

void mal_tcp_set_connect_deadline(MalHost *host, MalHostHandle operation, u32 timeout_ms) {
    MalTcpConnection *connection = tcp_find(host, operation);
    if (connection == nullptr || !connection->connecting) return;
    connection->connect_deadline.waker = (MalWaker) {.fn = tcp_deadline_expired, .data = connection};
    mal_reactor_rearm_timer(&host->reactor, &connection->connect_deadline,
        mal_reactor_now_ns() + (i64) timeout_ms * 1000000);
}

void mal_tcp_set_handshake_deadline(MalHost *host, MalHostHandle operation, u32 timeout_ms) {
    MalTcpConnection *connection = tcp_find(host, operation);
    if (connection == nullptr || connection->tls_connected_reported) return;
    connection->handshake_deadline.waker = (MalWaker) {.fn = tcp_deadline_expired, .data = connection};
    mal_reactor_timer_set_referenced(&host->reactor, &connection->handshake_deadline, false);
    mal_reactor_rearm_timer(&host->reactor, &connection->handshake_deadline,
        mal_reactor_now_ns() + (i64) timeout_ms * 1000000);
}

void mal_tcp_set_write_limit(MalHost *host, MalHostHandle operation, usize limit) {
    MalTcpConnection *connection = tcp_find(host, operation);
    if (connection != nullptr) connection->write_limit = limit;
}

bool mal_tcp_is_open(MalHost *host, MalHostHandle operation) {
    return tcp_find(host, operation) != nullptr;
}

int mal_tcp_descriptor(MalHost *host, MalHostHandle operation) {
    MalTcpConnection *connection = tcp_find(host, operation);
    return connection != nullptr ? connection->fd : -1;
}

bool mal_tcp_write_owned(
    MalHost *host, MalHostHandle operation, byte *bytes, usize length,
    u64 write_token, bool *flushed) {
    MalTcpConnection *connection = host == nullptr ? nullptr : tcp_find(host, operation);
    if (flushed != nullptr) *flushed = false;
    if (connection == nullptr || (length != 0 && bytes == nullptr)) return false;
    if (length == 0 && (flushed == nullptr || connection->tls == nullptr || connection->tls_deferred)) return false;
    usize limit = connection->write_limit == 0 ? MAL_TCP_WRITE_MAX : connection->write_limit;
    if (connection->queued_write_bytes > limit || length > limit - connection->queued_write_bytes) {
        return false;
    }
    MalTcpWrite *write = calloc(1, sizeof(MalTcpWrite));
    if (write == nullptr) return false;
    write->bytes = bytes;
    write->length = length;
    write->token = write_token;
    if (connection->write_tail == nullptr) connection->write_head = write;
    else connection->write_tail->next = write;
    connection->write_tail = write;
    connection->queued_write_bytes += length;
    if (!connection->connecting && !connection->write_op.active) {
        write->flushed = flushed;
        if (!tcp_flush(connection)) {
            tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, errno == 0 ? EIO : errno);
        } else if (flushed != nullptr && !*flushed) {
            write->flushed = nullptr;
        }
    }
    return true;
}

usize mal_tcp_try_write(MalHost *host, MalHostHandle operation, const byte *bytes, usize length) {
    MalTcpConnection *connection = host == nullptr ? nullptr : tcp_find(host, operation);
    if (connection == nullptr || connection->connecting || connection->write_head != nullptr
        || connection->shutdown_requested) return 0;
    if (connection->tls_operations != nullptr) return connection->tls_operations->try_write(connection, bytes, length);
    usize written = 0;
    while (written < length) {
        ssize_t count = mal_net_write(connection->fd, bytes + written, length - written);
        if (count > 0) written += (usize) count;
        else if (count < 0 && errno == EINTR) continue;
        else break;
    }
    return written;
}

MalTcpWriteShutdown mal_tcp_shutdown_write(MalHost *host, MalHostHandle operation) {
    MalTcpConnection *connection = host == nullptr ? nullptr : tcp_find(host, operation);
    if (connection == nullptr) return MAL_TCP_SHUTDOWN_FAILED;
    if (connection->shutdown_complete) return MAL_TCP_SHUTDOWN_COMPLETE;
    connection->shutdown_requested = true;
    if (!connection->connecting && connection->write_head == nullptr && !tcp_flush(connection))
        return MAL_TCP_SHUTDOWN_FAILED;
    if (connection->shutdown_complete) return MAL_TCP_SHUTDOWN_COMPLETE;
    connection->shutdown_notify = true;
    return MAL_TCP_SHUTDOWN_PENDING;
}

void mal_tcp_report_read_end(MalHost *host, MalHostHandle operation) {
    MalTcpConnection *connection = tcp_find(host, operation);
    if (connection != nullptr) connection->report_read_end = true;
}

bool mal_tcp_read_pause(MalHost *host, MalHostHandle operation) {
    MalTcpConnection *connection = host == nullptr ? nullptr : tcp_find(host, operation);
    if (connection == nullptr) return false;
    connection->read_paused = true;
    return mal_reactor_cancel_op(&connection->host->reactor, &connection->read_op);
}

bool mal_tcp_read_resume(MalHost *host, MalHostHandle operation) {
    MalTcpConnection *connection = host == nullptr ? nullptr : tcp_find(host, operation);
    if (connection == nullptr) return false;
    connection->read_paused = false;
    return connection->connecting || connection->read_op.active
        || tcp_arm_read(connection);
}

void mal_tcp_set_referenced(MalHost *host, MalHostHandle operation, bool referenced) {
    MalTcpConnection *connection = tcp_find(host, operation);
    if (connection != nullptr) mal_reactor_op_set_referenced(&connection->read_op, referenced);
}

bool mal_tcp_set_keep_alive(
    MalHost *host, MalHostHandle operation, MalNetKeepAlive options) {
    MalTcpConnection *connection = host == nullptr ? nullptr : tcp_find(host, operation);
    if (connection == nullptr) return false;
    return mal_net_keep_alive(connection->fd, options);
}

bool mal_tcp_set_no_delay(MalHost *host, MalHostHandle operation, bool enabled) {
    MalTcpConnection *connection = host == nullptr ? nullptr : tcp_find(host, operation);
    if (connection == nullptr) return false;
    return mal_net_no_delay(connection->fd, enabled);
}

bool mal_tcp_set_copy_reads(MalHost *host, MalHostHandle operation, bool enabled) {
    MalTcpConnection *connection = host == nullptr ? nullptr : tcp_find(host, operation);
    if (connection == nullptr) return false;
    connection->copy_reads = enabled;
    return true;
}

int mal_tcp_tls_default_roots(byte **out, usize *length) {
    static const char *bundles[] = {
        "/etc/ssl/cert.pem", "/etc/ssl/certs/ca-certificates.crt",
        "/etc/pki/tls/certs/ca-bundle.crt", "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
    };
    byte *roots = nullptr;
    usize roots_length = 0;
    for (usize i = 0; i < countof(bundles); i++) {
        if (mal_posix_fs_read_file(bundles[i], &roots, &roots_length) == 0) break;
    }
    const char *extra_path = getenv("NODE_EXTRA_CA_CERTS");
    if (extra_path != nullptr && extra_path[0] != '\0') {
        byte *extra = nullptr;
        usize extra_length = 0;
        if (mal_posix_fs_read_file(extra_path, &extra, &extra_length) != 0) {
            free(roots); return MAL_TLS_STATUS_ERROR;
        }
        MalTlsClientConfig *validation = nullptr;
        int status = mal_tls_client_config_create((const uint8_t *)"localhost", 9,
            (const uint8_t *)extra, extra_length, nullptr, 0, nullptr, 0, nullptr, 0, 0, 1, 0, 0, nullptr, nullptr, &validation);
        mal_tls_client_config_free(&validation);
        if (status != MAL_TLS_STATUS_OK || roots_length == SIZE_MAX || extra_length > SIZE_MAX - roots_length - 1) {
            free(extra); free(roots); return MAL_TLS_STATUS_ERROR;
        }
        byte *combined = realloc(roots, roots_length + extra_length + 1);
        if (combined == nullptr) { free(extra); free(roots); return MAL_TLS_STATUS_ERROR; }
        roots = combined;
        roots[roots_length++] = '\n';
        memcpy(roots + roots_length, extra, extra_length);
        roots_length += extra_length;
        free(extra);
    }
    *out = roots;
    *length = roots_length;
    return MAL_TLS_STATUS_OK;
}

int mal_tcp_tls_create_client_config(
    const byte *server_name, usize server_name_length,
    const byte *ca_pem, usize ca_pem_length,
    const byte *alpn, usize alpn_length, const MalTlsClientOptions *tls_options, bool insecure,
    MalTlsClientConfig **out) {
    static const MalTlsClientOptions anonymous = {0};
    if (tls_options == nullptr) tls_options = &anonymous;
    // Insecure clients still load the default roots: authorizationError reports their verdict.
    if (ca_pem != nullptr) {
        return mal_tls_client_config_create((const uint8_t *)server_name, server_name_length,
            (const uint8_t *)ca_pem, ca_pem_length, (const uint8_t *)alpn, alpn_length,
            tls_options->cert_pem, tls_options->cert_pem_length,
            tls_options->key_pem, tls_options->key_pem_length, insecure ? 1 : 0, !tls_options->omit_sni,
            tls_options->node_identity, tls_options->agent_sessions, tls_options->policy,
            tls_options->previous, out);
    }
    byte *roots = nullptr;
    usize roots_length = 0;
    int loaded = mal_tcp_tls_default_roots(&roots, &roots_length);
    if (loaded != MAL_TLS_STATUS_OK) return loaded;
    int status = mal_tls_client_config_create((const uint8_t *)server_name, server_name_length,
        (const uint8_t *)roots, roots_length, (const uint8_t *)alpn, alpn_length,
        tls_options->cert_pem, tls_options->cert_pem_length,
        tls_options->key_pem, tls_options->key_pem_length, insecure ? 1 : 0, !tls_options->omit_sni,
        tls_options->node_identity, tls_options->agent_sessions, tls_options->policy,
        tls_options->previous, out);
    free(roots);
    return status;
}

int mal_tcp_tls_create_client(
    const byte *server_name, usize server_name_length,
    const byte *ca_pem, usize ca_pem_length,
    const byte *alpn, usize alpn_length, const MalTlsClientOptions *tls_options, bool insecure,
    MalTlsClient **out) {
    if (out == nullptr) return -1;
    *out = nullptr;
    MalTlsClientConfig *config = nullptr;
    int status = mal_tcp_tls_create_client_config(server_name, server_name_length,
        ca_pem, ca_pem_length, alpn, alpn_length, tls_options, insecure, &config);
    if (status == MAL_TLS_STATUS_OK) status = mal_tls_client_from_config(config, out);
    mal_tls_client_config_free(&config);
    return status;
}

static bool tcp_start_tls_session(
    MalHost *host, MalHostHandle operation, bool client,
    const byte *server_name, usize server_name_length,
    const byte *ca_pem, usize ca_pem_length,
    const byte *alpn, usize alpn_length, const MalTlsClientOptions *tls_options, bool insecure,
    const MalTlsServerConfig *server_config) {
    MalTcpConnection *connection = host == nullptr ? nullptr : tcp_find(host, operation);
    if (connection == nullptr || connection->connecting || connection->tls != nullptr) {
        return false;
    }
    int status = client
        ? mal_tcp_tls_create_client(server_name, server_name_length,
            ca_pem, ca_pem_length, alpn, alpn_length, tls_options, insecure, &connection->tls)
        : mal_tls_server_create(server_config, &connection->tls);
    if (status != MAL_TLS_STATUS_OK) return false;
    connection->awaiting_identity = client && tls_options != nullptr && tls_options->node_identity;
    connection->tls_operations = &tcp_tls_operations;
    if (!tcp_flush(connection)) {
        tcp_complete(connection, MAL_HOST_TERMINAL_ERROR,
            errno == 0 ? EPROTO : errno);
        return false;
    }
    return true;
}

bool mal_tcp_wrap_tls(MalHost *host, MalHostHandle operation, const MalTlsClientConfig *client,
    const MalTlsServerConfig *server) {
    MalTcpConnection *connection = tcp_find(host, operation);
    if (connection == nullptr || connection->connecting || connection->tls_operations != nullptr) return false;
    int status = server != nullptr ? mal_tls_server_create(server, &connection->tls)
        : mal_tls_client_from_config(client, &connection->tls);
    if (status != MAL_TLS_STATUS_OK) return false;
    connection->tls_operations = &tcp_tls_operations;
    connection->awaiting_identity = client != nullptr;
    connection->tls_deferred = true;
    mal_reactor_cancel_op(&host->reactor, &connection->read_op);
    return true;
}

bool mal_tcp_activate_tls(MalHost *host, MalHostHandle operation) {
    MalTcpConnection *connection = tcp_find(host, operation);
    if (connection == nullptr || !connection->tls_deferred) return false;
    connection->tls_deferred = false;
    connection->read_paused = false;
    if (tcp_flush(connection) && tcp_arm_read(connection)) return true;
    tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, errno == 0 ? EPROTO : errno);
    return false;
}

void mal_tcp_tls_feed_owned(MalHost *host, MalHostHandle operation, byte *bytes, usize length) {
    MalTcpConnection *connection = tcp_find(host, operation);
    if (connection != nullptr && connection->tls != nullptr) tcp_read_tls(connection, bytes, length);
    else free(bytes);
}

bool mal_tcp_start_tls(
    MalHost *host, MalHostHandle operation,
    const byte *server_name, usize server_name_length,
    const byte *ca_pem, usize ca_pem_length,
    const byte *alpn, usize alpn_length, const MalTlsClientOptions *tls_options, bool insecure) {
    if (server_name == nullptr || server_name_length == 0) return false;
    return tcp_start_tls_session(host, operation, true, server_name, server_name_length,
        ca_pem, ca_pem_length, alpn, alpn_length, tls_options, insecure, nullptr);
}

bool mal_tcp_start_tls_server(
    MalHost *host, MalHostHandle operation, const MalTlsServerConfig *config) {
    return config != nullptr && tcp_start_tls_session(host, operation, false,
        nullptr, 0, nullptr, 0, nullptr, 0, nullptr, false, config);
}

const MalTlsClient *mal_tcp_tls_session(MalHost *host, MalHostHandle operation) {
    MalTcpConnection *connection = tcp_find(host, operation);
    return connection == nullptr ? nullptr : connection->tls;
}

void mal_tcp_tls_verified(MalHost *host, MalHostHandle operation) {
    MalTcpConnection *connection = tcp_find(host, operation);
    if (connection == nullptr || !connection->awaiting_identity) return;
    connection->awaiting_identity = false;
    if (!tcp_flush(connection) || (!connection->read_paused && !tcp_arm_read(connection)))
        tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, errno == 0 ? EPROTO : errno);
}

bool mal_tcp_start_tls_server_sni(MalHost *host, MalHostHandle operation) {
    MalTcpConnection *connection = host == nullptr ? nullptr : tcp_find(host, operation);
    if (connection == nullptr || connection->connecting || connection->tls != nullptr
        || connection->tls_acceptor != nullptr) {
        return false;
    }
    if (mal_tls_acceptor_create(&connection->tls_acceptor) != MAL_TLS_STATUS_OK) return false;
    connection->tls_operations = &tcp_tls_operations;
    return true;
}

bool mal_tcp_tls_select(MalHost *host, MalHostHandle operation, const MalTlsServerConfig *config) {
    MalTcpConnection *connection = host == nullptr ? nullptr : tcp_find(host, operation);
    if (connection == nullptr || connection->tls_acceptor == nullptr) return false;
    int status = config == nullptr ? MAL_TLS_STATUS_INVALID_ARGUMENT
        : mal_tls_acceptor_accept(connection->tls_acceptor, config, &connection->tls);
    mal_tls_acceptor_free(&connection->tls_acceptor);
    if (status != MAL_TLS_STATUS_OK) {
        tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, EPROTO);
        return false;
    }
    if (!tcp_flush(connection) || !tcp_arm_read(connection)) {
        tcp_complete(connection, MAL_HOST_TERMINAL_ERROR, errno == 0 ? EPROTO : errno);
        return false;
    }
    return true;
}

i64 mal_tcp_tls_info(
    MalHost *host, MalHostHandle operation, int kind, byte *output, usize output_length) {
    MalTcpConnection *connection = host == nullptr ? nullptr : tcp_find(host, operation);
    if (connection == nullptr || connection->tls == nullptr) return -1;
    return mal_tls_session_info(connection->tls, kind, output, output_length);
}

typedef struct MalTcpListener {
    MalHost *host;
    MalHostHandle operation;
    int fd;
    MalOp accept_op;
    /* Armed instead of accept_op while accept() lacks descriptors. */
    MalTimer backoff;
    i64 backoff_ns;
    struct MalTcpListener *next;
} MalTcpListener;

// Listeners belong to the reactor thread of the isolate that opened them.
static MAL_ISOLATE_LOCAL MalTcpListener *tcp_listeners;

static bool tcp_listener_disarm(MalTcpListener *listener) {
    MalReactor *reactor = &listener->host->reactor;
    mal_reactor_cancel_timer(reactor, &listener->backoff);
    return mal_reactor_cancel_op(reactor, &listener->accept_op);
}

static void tcp_listener_destroy(MalTcpListener *listener) {
    MalTcpListener **link = &tcp_listeners;
    while (*link != nullptr && *link != listener) link = &(*link)->next;
    if (*link == listener) *link = listener->next;
    (void) tcp_listener_disarm(listener);
    mal_host_operation_unbind(&listener->host->tasks, listener->operation, listener);
    mal_net_close(listener->fd);
    free(listener);
}

static MalTcpListener *tcp_listener_find(MalHost *host, MalHostHandle operation) {
    for (MalTcpListener *listener = tcp_listeners; listener != nullptr; listener = listener->next) {
        if (listener->host == host && listener->operation == operation) return listener;
    }
    return nullptr;
}

static bool tcp_listener_arm(MalTcpListener *listener);

/* Takes over a connected descriptor, closing it on failure. Reads start paused, so no data
 * task can precede the adopter's socket state. */
static MalTcpConnection *tcp_connection_from_fd(MalHost *host, int fd) {
    MalTcpConnection *connection = calloc(1, sizeof(MalTcpConnection));
    MalHostHandle operation = 0;
    if (connection == nullptr || !mal_host_operation_start(&host->tasks, &operation)) {
        free(connection);
        mal_net_close(fd);
        return nullptr;
    }
    connection->host = host;
    connection->operation = operation;
    connection->fd = fd;
    connection->read_paused = true;
    if (!mal_host_operation_bind(&host->tasks, operation, connection)
        || !mal_host_operation_activate(&host->tasks, operation)) {
        tcp_destroy(connection);
        (void) mal_host_operation_abort_start(&host->tasks, operation);
        return nullptr;
    }
    tcp_link(connection);
    host->tcp_shutdown = tcp_shutdown;
    return connection;
}

static bool tcp_adopt_transfer(MalHost *host, MalNetTransfer *transfer, const MalTcpTls *tls,
    MalHostHandle *operation) {
    MalTcpWrite *write = nullptr;
    if (transfer->pending_length > 0 && (write = calloc(1, sizeof(*write))) == nullptr) return false;
    int fd = transfer->fd;
    transfer->fd = -1;
    MalTcpConnection *connection = tcp_connection_from_fd(host, fd);
    if (connection == nullptr) {
        free(write);
        return false;
    }
    connection->read_op.unreferenced = transfer->unreferenced;
    if (write != nullptr) {
        write->bytes = transfer->pending;
        write->length = transfer->pending_length;
        write->flushed = &connection->adopted_flushed;
        transfer->pending = nullptr;
        connection->write_head = connection->write_tail = write;
        connection->queued_write_bytes = write->length;
        // The previous owner's own budget admitted these bytes, on top of what the adopter may queue.
        connection->write_limit = MAL_TCP_WRITE_MAX + write->length;
    }
    if (tls != nullptr) {
        connection->tls_operations = tls;
        connection->tls = transfer->tls;
        connection->tls_connected_reported = true;
        connection->tls_unread = !transfer->socket_ended;
        connection->tls_input = transfer->input;
        connection->tls_input_length = transfer->input_length;
        if (transfer->output_length > 0) {
            connection->tls_output = transfer->output;
            connection->tls_output_length = transfer->output_length;
            transfer->output = nullptr;
        }
        transfer->tls = nullptr;
        transfer->input = nullptr;
    }
    *operation = connection->operation;
    // A refused write leaves its error to the socket's owner, as on any other connection.
    if ((write != nullptr || tls != nullptr) && !tcp_arm_write(connection)) {
        (void) mal_tcp_cancel(host, connection->operation);
        return false;
    }
    return true;
}

bool mal_tcp_adopt(MalHost *host, MalNetTransfer *transfer, MalHostHandle *operation) {
    return tcp_adopt_transfer(host, transfer, nullptr, operation);
}

bool mal_tcp_adopt_tls(MalHost *host, MalNetTransfer *transfer, MalHostHandle *operation) {
    bool adopted = tcp_adopt_transfer(host, transfer, &tcp_tls_operations, operation);
    mal_tls_client_free(&transfer->tls);
    return adopted;
}

static bool tcp_adopt(MalTcpListener *listener, int fd) {
    MalHost *host = listener->host;
    MalTcpProgress *progress = calloc(1, sizeof(MalTcpProgress));
    if (progress == nullptr) {
        mal_net_close(fd);
        return false;
    }
    MalTcpConnection *connection = tcp_connection_from_fd(host, fd);
    if (connection == nullptr) {
        free(progress);
        return false;
    }
    MalHostHandle operation = connection->operation;
    progress->kind = MAL_TCP_ACCEPTED;
    progress->accepted = operation;
    if (!mal_host_operation_progress(&host->tasks, listener->operation, progress, mal_tcp_progress_free)) {
        mal_tcp_progress_free(progress);
        (void) mal_tcp_cancel(host, operation);
        return false;
    }
    return true;
}

static void tcp_accept_resume(void *data) {
    MalTcpListener *listener = data;
    if (!listener->accept_op.active) (void) tcp_listener_arm(listener);
}

static void tcp_accept_ready(void *data) {
    MalTcpListener *listener = data;
    for (usize turn = 0; turn < 64; turn++) {
        int fd = mal_net_accept_connection(listener->fd);
        if (fd >= 0) {
            listener->backoff_ns = 0;
            (void) tcp_adopt(listener, fd);
            continue;
        }
        i64 backoff_ns = mal_net_accept_backoff_ns(errno, listener->backoff_ns);
        if (backoff_ns > 0) {
            MalReactor *reactor = &listener->host->reactor;
            listener->backoff_ns = backoff_ns;
            listener->backoff.waker = (MalWaker) {.fn = tcp_accept_resume, .data = listener};
            mal_reactor_timer_set_referenced(reactor, &listener->backoff, !listener->accept_op.unreferenced);
            mal_reactor_rearm_timer(reactor, &listener->backoff, mal_reactor_loop_now_ns(reactor) + backoff_ns);
            return;
        }
        if (errno == EAGAIN || errno == EWOULDBLOCK || errno == ECONNABORTED) break;
        MalTcpTerminal *terminal = malloc(sizeof(MalTcpTerminal));
        if (terminal != nullptr) terminal->error = errno;
        if (!mal_host_operation_complete(&listener->host->tasks, listener->operation,
                MAL_HOST_TERMINAL_ERROR, terminal, mal_tcp_terminal_free)) {
            free(terminal);
        }
        tcp_listener_destroy(listener);
        return;
    }
    (void) tcp_listener_arm(listener);
}

static bool tcp_listener_arm(MalTcpListener *listener) {
    listener->accept_op = (MalOp) {
        .fd = listener->fd,
        .interest = MAL_IO_READ,
        .unreferenced = listener->accept_op.unreferenced,
        .waker = {.fn = tcp_accept_ready, .data = listener},
    };
    return mal_reactor_add_op(&listener->host->reactor, &listener->accept_op);
}

int mal_tcp_listen_start(
    MalHost *host, const struct sockaddr *address, socklen_t length, int backlog, bool ipv6_only,
    MalHostHandle *operation) {
    if (host == nullptr || address == nullptr || operation == nullptr) return EINVAL;
    int fd = mal_net_listen_address(address, length, backlog, ipv6_only);
    if (fd < 0) return errno != 0 ? errno : EIO;
    MalTcpListener *listener = calloc(1, sizeof(MalTcpListener));
    if (listener == nullptr || !mal_host_operation_start(&host->tasks, operation)) {
        free(listener);
        mal_net_close(fd);
        return ENOMEM;
    }
    listener->host = host;
    listener->operation = *operation;
    listener->fd = fd;
    listener->backoff.heap_index = -1;
    if (!mal_host_operation_bind(&host->tasks, *operation, listener) || !tcp_listener_arm(listener)
        || !mal_host_operation_activate(&host->tasks, *operation)) {
        (void) mal_reactor_cancel_op(&host->reactor, &listener->accept_op);
        mal_host_operation_unbind(&host->tasks, *operation, listener);
        (void) mal_host_operation_abort_start(&host->tasks, *operation);
        mal_net_close(fd);
        free(listener);
        return EIO;
    }
    listener->next = tcp_listeners;
    tcp_listeners = listener;
    host->tcp_shutdown = tcp_shutdown;
    return 0;
}

bool mal_tcp_listen_endpoint(MalHost *host, MalHostHandle operation, MalNetEndpoint *out) {
    MalTcpListener *listener = tcp_listener_find(host, operation);
    return listener != nullptr && mal_net_local_endpoint(listener->fd, out);
}

bool mal_tcp_connection_endpoints(
    MalHost *host, MalHostHandle operation, MalNetEndpoint *local, MalNetEndpoint *remote) {
    MalTcpConnection *connection = host == nullptr ? nullptr : tcp_find(host, operation);
    return connection != nullptr && mal_net_local_endpoint(connection->fd, local)
        && mal_net_remote_endpoint(connection->fd, remote);
}

bool mal_tcp_listen_pause(MalHost *host, MalHostHandle operation, bool paused) {
    MalTcpListener *listener = tcp_listener_find(host, operation);
    if (listener == nullptr) return false;
    if (paused) return tcp_listener_disarm(listener);
    return listener->accept_op.active || tcp_listener_arm(listener);
}

bool mal_tcp_listen_set_referenced(MalHost *host, MalHostHandle operation, bool referenced) {
    MalTcpListener *listener = tcp_listener_find(host, operation);
    if (listener == nullptr) return false;
    mal_reactor_op_set_referenced(&listener->accept_op, referenced);
    mal_reactor_timer_set_referenced(&host->reactor, &listener->backoff, referenced);
    return true;
}

bool mal_tcp_listen_close(MalHost *host, MalHostHandle operation) {
    MalTcpListener *listener = tcp_listener_find(host, operation);
    if (listener == nullptr) return false;
    MalTcpTerminal *terminal = calloc(1, sizeof(MalTcpTerminal));
    if (!mal_host_operation_complete(&host->tasks, operation, MAL_HOST_TERMINAL_OK, terminal,
            mal_tcp_terminal_free)) {
        free(terminal);
    }
    tcp_listener_destroy(listener);
    return true;
}

bool mal_tcp_cancel(MalHost *host, MalHostHandle operation) {
    if (host == nullptr) return false;
    MalTcpConnection *connection = tcp_find(host, operation);
    if (connection != nullptr) {
        if (!mal_host_operation_cancel(&host->tasks, operation)) return false;
        tcp_destroy(connection);
        return true;
    }
    return mal_host_operation_cancel(&host->tasks, operation);
}

bool mal_tcp_reset(MalHost *host, MalHostHandle operation) {
    MalTcpConnection *connection = tcp_find(host, operation);
    if (connection != nullptr) mal_net_reset_on_close(connection->fd);
    return mal_tcp_cancel(host, operation);
}

static void tcp_shutdown(MalHost *host) {
    free(tcp_read_scratch);
    tcp_read_scratch = nullptr;
    for (MalTcpListener *listener = tcp_listeners, *next; listener != nullptr; listener = next) {
        next = listener->next;
        if (listener->host != host) continue;
        (void) mal_host_operation_cancel(&host->tasks, listener->operation);
        tcp_listener_destroy(listener);
    }
    while (host->tcp_connections != nullptr) {
        MalTcpConnection *connection = host->tcp_connections;
        (void) mal_host_operation_cancel(&host->tasks, connection->operation);
        tcp_destroy(connection);
    }
}
