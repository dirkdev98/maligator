#include "server.h"

#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/uio.h>
#include <time.h>
#include <unistd.h>

#include "host.h"
#include "http_framing.h"
#include "mal_tls.h"
#include "net.h"
#include "reactor.h"
#include "vm.h"

#define MAL_HTTP_RBUF_INIT 4096
#define MAL_HTTP_READ_TURN (64 * 1024)
#define MAL_HTTP_READ_CREDIT_MAX (256 * 1024)
#define MAL_HTTP_WRITE_TURN (64 * 1024)
#define MAL_HTTP_WRITE_MAX (256 * 1024)
#define MAL_HTTP_WRITE_IOV 16
#define MAL_HTTP_DEFAULT_HEADERS_TIMEOUT_MS 60000u
#define MAL_HTTP_DEFAULT_REQUEST_TIMEOUT_MS 300000u
#define MAL_HTTP_DEFAULT_KEEP_ALIVE_TIMEOUT_MS 5000u
#define MAL_HTTP_DEFAULT_MAX_CONNECTIONS 1024u
// Node's parser defaults to 2000 header entries, a name and a value each.
#define MAL_HTTP_DEFAULT_MAX_HEADER_FIELDS 1000u

/*
 * Every connection is always inside exactly one armed phase, so no state can park
 * a socket indefinitely:
 *   HEADERS    accepted (or first byte of a reused connection) until the head parses
 *   REQUEST    the whole transaction: head parsed until the response has flushed,
 *              including a stalled write and an application that never releases
 *   KEEP_ALIVE response flushed until the next request's first byte
 * REQUEST is an absolute deadline. Refreshing it on socket activity would let a peer
 * that reads its response one byte at a time hold a connection slot forever.
 */
typedef enum MalHttpTimeoutPhase {
    MAL_HTTP_TIMEOUT_NONE,
    MAL_HTTP_TIMEOUT_HEADERS,
    MAL_HTTP_TIMEOUT_REQUEST,
    MAL_HTTP_TIMEOUT_KEEP_ALIVE,
} MalHttpTimeoutPhase;

// A server that terminates TLS reaches the backend only through this table.
typedef struct MalHttpServerTls {
    void (*config_free)(MalTlsServerConfig **config);
    void (*conn_free)(MalHttpConn *c);
    int (*conn_start)(MalHttpServer *server, MalHttpConn *c);
    ssize_t (*read)(MalHttpConn *c, char *out, usize length);
    ssize_t (*writev)(MalHttpConn *c, const struct iovec *iov, int count);
    bool (*drain)(MalHttpConn *c);
    typeof(mal_tls_client_send_close_notify) *send_close_notify;
    bool (*detach)(MalHttpConn *c, MalNetTransfer *transfer);
} MalHttpServerTls;

struct MalHttpServer {
    MalVm *vm;
    MalHttpServer *next;
    int listen_fd;
    MalOp accept_op;
    /* Armed instead of accept_op while accept() lacks descriptors. */
    MalTimer accept_backoff;
    i64 accept_backoff_ns;
    MalHttpServerStreamHandler stream_handler;
    void *handler_data;
    struct MalHttpConn *connections;
    usize connection_count;
    i64 headers_timeout_ns;
    i64 request_timeout_ns;
    i64 keep_alive_timeout_ns;
    f64 inactivity_timeout_ms;
    MalHttpConnectionTimeoutCallback inactivity_callback;
    void *inactivity_data;
    MalHttpServerAcceptCallback accept_callback;
    void *accept_data;
    usize max_connections;
    usize max_header_size;
    usize max_header_fields;
    bool closing;
    MalHttpServerCloseCallback close_callback;
    void *close_data;
    bool (*response_ended_probe)(const void *);
    /* The handler decides what an upgrade or CONNECT request becomes; others are refused. */
    bool decides_upgrades;
    /* Owned; accepted connections then speak TLS in the server role. */
    MalTlsServerConfig *tls_config;
    /* Set together with tls_config. */
    const MalHttpServerTls *tls;
    MalHttpServerTlsCallback tls_callback;
    void *tls_data;
    MalHttpServerTlsHelloCallback tls_hello;
    MalHttpServerClientErrorCallback client_error;
    void *client_error_data;
    /* The Date field of the current second, formatted once as Node caches it. */
    MalHttpDate date;
};

typedef struct MalHttpWireWrite {
    byte prefix[32];
    usize prefix_length;
    usize prefix_offset;
    byte *bytes;
    usize length;
    usize offset;
    byte suffix[8];
    usize suffix_length;
    usize suffix_offset;
    usize plain_length;
    u64 token;
    bool notify;
    bool final;
    bool bytes_inline;
    bool borrowed;
    bool raw;
    struct MalHttpWireWrite *next;
} MalHttpWireWrite;

typedef struct MalHttpConn {
    MalVm *vm;
    int fd;
    MalOp read_op;
    MalOp write_op;
    /* Application bytes the socket has carried, over all its messages. */
    u64 bytes_read;
    u64 bytes_written;
    MalTimer timeout;
    MalHttpTimeoutPhase timeout_phase;
    MalTimer inactivity_timeout;
    f64 inactivity_timeout_ms;
    u64 inactivity_generation;
    bool inactivity_pending;
    bool inactivity_keep_alive_override;

    /* Transport staging only: the codec has taken bytes [0, rpos) and the rest waits
     * for it, so this never has to hold a whole message. Capped at
     * MAL_HTTP_READ_TURN — message-size limits belong to the codec. Taken bytes stay
     * until the codec has taken everything or a read needs their room, so a client
     * error can report the whole read that failed, as Node's rawPacket does; the
     * latest read starts at read_start. */
    char *rbuf;
    usize rcap;
    usize rlen;
    usize rpos;
    usize read_start;

    MalHttpCodec codec;
    usize request_read_credit;
    bool codec_initialized;
    bool request_stream_open;
    bool request_message_complete;
    bool request_has_body;
    bool request_autoread;
    bool request_discard;
    bool request_released;
    bool response_finished;
    /* The request may receive 1xx answers: it is HTTP/1.1 or later. */
    bool request_interim_allowed;
    /* The request carries Expect: 100-continue and no 100 has been queued for it. */
    bool continue_pending;
    /* An upgrade or CONNECT request waits for the handler's decision; nothing is parsed or
     * read meanwhile, because the decision settles what the bytes after the head are. */
    bool upgrade_pending;
    /* The bytes after this request belong to another protocol. */
    bool upgrade_accepted;
    MalHttpRequestDataCallback request_data_callback;
    MalHttpRequestEndCallback request_end_callback;
    void *request_data;

    MalHttpWireWrite *write_head;
    MalHttpWireWrite *write_tail;
    /* A Node response head that waits in the queue for the next write or an explicit
     * flush; the writes queued before it still go out. */
    MalHttpWireWrite *held_head;
    usize queued_plain_bytes;
    i64 response_remaining;

    bool keep_alive;
    /* A failed parser cannot resume. Any response already assigned to the
     * connection still owns its writes until the application ends the socket. */
    bool client_error_held;
    bool client_error_pending;
    bool client_error_default;
    bool pipeline_head_started;
    bool close_idle_after_write;
    int client_error_status;
    const char *client_error_phrase;
    /* Close once every queued write has reached the socket; after a client error, shut
     * the write side down then and close once the peer ends. */
    bool end_after_flush;
    bool write_shut;
    bool tls_close_queued;
    u64 end_token;
    /* Set by mal_http_conn_set_node_head for the next response head only. */
    bool node_head_set;
    MalHttpNodeHead node_head;
    /* Null unless mal_http_conn_set_response_trailers gave the current response some. */
    byte *response_trailers;
    usize response_trailers_length;
    bool awaiting_response;
    bool response_started;
    bool response_chunked;
    bool response_ended;
    /* What the socket made of the response when the connection was aborted: it took all of
     * it, or what it didn't take is canceled. */
    bool response_sent;
    bool response_canceled;
    bool read_ended;
    void (*peer_end)(void *);
    void *peer_end_data;
    MalHttpConnInputCallback abandoned_input;
    void *abandoned_input_data;
    bool in_handler;
    bool close_pending;
    /* conn_write_cb is reporting a sent write, whose callback may queue the next. */
    bool acknowledging;
    MalHttpResponseCompleteCallback response_callback;
    void *response_data;
    /* The failed socket call that is closing the connection, reported to its response. */
    MalHttpSocketFailure failure;
    MalHttpResponseWriteCallback write_callback;
    void *write_data;
    MalHttpResponseWriteCallback raw_write_callback;
    void *raw_write_data;
    MalHttpServer *server;
    void *context;
    MalHttpConnectionCloseCallback context_close;
    struct MalHttpConn *next;
    // A connected socket keeps its endpoints, yet every keep-alive request asks again.
    MalNetEndpoint local_endpoint;
    MalNetEndpoint remote_endpoint;
    bool local_endpoint_known;
    bool remote_endpoint_known;
    MalTlsClient *tls;
    /* Ciphertext the socket has not accepted yet; it precedes every later record. */
    byte *tls_out;
    usize tls_out_length;
    usize tls_out_offset;
    byte *tls_pending;
    usize tls_pending_offset;
    usize tls_pending_length;
    /* The last plaintext read filled its buffer, so the session may hold more. */
    bool tls_maybe_buffered;
    bool tls_secure;
    int tls_error;
    struct MalTlsAcceptor *tls_acceptor;
    /* The ClientHello is with JavaScript; reads stay off until a config is selected. */
    bool tls_selecting;
} MalHttpConn;

void *mal_http_conn_context(const MalHttpConn *conn) {
    return conn == nullptr ? nullptr : conn->context;
}

bool mal_http_conn_attach_context(
    MalHttpConn *conn, void *context, MalHttpConnectionCloseCallback close) {
    if (conn == nullptr || conn->context != nullptr || context == nullptr || close == nullptr)
        return false;
    conn->context = context;
    conn->context_close = close;
    return true;
}

bool mal_http_conn_local_endpoint(MalHttpConn *conn, MalNetEndpoint *out) {
    if (conn == nullptr) return false;
    if (!conn->local_endpoint_known) {
        if (!mal_net_local_endpoint(conn->fd, &conn->local_endpoint)) return false;
        conn->local_endpoint_known = true;
    }
    *out = conn->local_endpoint;
    return true;
}

void mal_http_conn_no_delay(MalHttpConn *conn, bool enabled) {
    (void) mal_net_no_delay(conn->fd, enabled);
}

void mal_http_conn_keep_alive(MalHttpConn *conn, MalNetKeepAlive options) {
    (void) mal_net_keep_alive(conn->fd, options);
}

bool mal_http_conn_remote_endpoint(MalHttpConn *conn, MalNetEndpoint *out) {
    if (conn == nullptr) return false;
    if (!conn->remote_endpoint_known) {
        if (!mal_net_remote_endpoint(conn->fd, &conn->remote_endpoint)) return false;
        conn->remote_endpoint_known = true;
    }
    *out = conn->remote_endpoint;
    return true;
}

static MalReactor *conn_reactor(MalHttpConn *c) {
    return &mal_host(c->vm)->reactor;
}

static bool conn_arm_read(MalHttpConn *c);

static bool conn_arm_write(MalHttpConn *c);
static void conn_process_stream(MalHttpConn *c);
static void conn_stream_reset_request(MalHttpConn *c);
static void conn_close(MalHttpConn *c);
static void conn_close_failed(MalHttpConn *c, const char *syscall);
static void conn_fail_request(MalHttpConn *c, int status, const char *reason);
static void conn_give_up(
    MalHttpConn *c, int status, const char *reason, const MalHttpClientError *error);
static void conn_wire_write_free(MalHttpWireWrite *write);

static i64 server_timeout_ns(u32 configured, u32 fallback) {
    u32 milliseconds = configured == 0 ? fallback : configured;
    return (i64) milliseconds * 1000000;
}

static void conn_cancel_timeout(MalHttpConn *c) {
    mal_reactor_cancel_timer(conn_reactor(c), &c->timeout);
    c->timeout_phase = MAL_HTTP_TIMEOUT_NONE;
}

static void conn_cancel_inactivity_timeout(MalHttpConn *c) {
    mal_reactor_cancel_timer(conn_reactor(c), &c->inactivity_timeout);
    c->inactivity_generation++;
    c->inactivity_pending = false;
}

static void conn_inactivity_timeout_cb(void *data) {
    MalHttpConn *c = data;
    c->inactivity_pending = true;
    if (c->server->inactivity_callback != nullptr)
        c->server->inactivity_callback(
            c->server->inactivity_data, c, c->inactivity_generation, c->inactivity_timeout.deadline_ns);
    else conn_close(c);
}

static void conn_refresh_inactivity_timeout(MalHttpConn *c) {
    conn_cancel_inactivity_timeout(c);
    if (c->inactivity_timeout_ms <= 0 ||
        (c->timeout_phase == MAL_HTTP_TIMEOUT_KEEP_ALIVE && !c->inactivity_keep_alive_override)) return;
    if ((c->tls != nullptr || c->tls_acceptor != nullptr) && !c->tls_secure) return;
    f64 milliseconds = c->inactivity_timeout_ms > INT32_MAX ? INT32_MAX : c->inactivity_timeout_ms;
    i64 duration = (i64) (milliseconds * 1000000);
    i64 now = mal_reactor_now_ns();
    c->inactivity_timeout.waker = (MalWaker) {.fn = conn_inactivity_timeout_cb, .data = c};
    mal_reactor_rearm_timer(conn_reactor(c), &c->inactivity_timeout,
        duration > INT64_MAX - now ? INT64_MAX : now + duration);
}

void mal_http_server_set_inactivity_timeout(
    MalHttpServer *server, f64 milliseconds, MalHttpConnectionTimeoutCallback callback, void *data) {
    if (server == nullptr) return;
    server->inactivity_timeout_ms = milliseconds;
    server->inactivity_callback = callback;
    server->inactivity_data = data;
}

void mal_http_conn_set_inactivity_timeout(MalHttpConn *conn, f64 milliseconds) {
    if (conn == nullptr) return;
    conn->inactivity_timeout_ms = milliseconds;
    conn->inactivity_keep_alive_override = conn->timeout_phase == MAL_HTTP_TIMEOUT_KEEP_ALIVE;
    conn_refresh_inactivity_timeout(conn);
}

f64 mal_http_conn_inactivity_timeout(const MalHttpConn *conn) {
    return conn == nullptr ? 0 : conn->inactivity_timeout_ms;
}

bool mal_http_conn_consume_inactivity_timeout(MalHttpConn *conn, u64 generation) {
    if (conn == nullptr || !conn->inactivity_pending || conn->inactivity_generation != generation) return false;
    conn->inactivity_pending = false;
    return true;
}

static void conn_timeout_cb(void *data) {
    MalHttpConn *c = data;
    MalHttpTimeoutPhase phase = c->timeout_phase;
    c->timeout_phase = MAL_HTTP_TIMEOUT_NONE;
    // The application ended a connection it took over after a client error, which only
    // waits for its peer's end now.
    if (c->end_after_flush && c->client_error_status != 0) {
        conn_close(c);
        return;
    }
    // Like Node, a request still arriving at its deadline is answered 408. Node's
    // requestTimeout ends once the request has arrived, so the transaction deadline
    // past that point cuts off a slow application or a peer that stopped reading
    // without a status line.
    bool arriving = phase == MAL_HTTP_TIMEOUT_HEADERS
        || (phase == MAL_HTTP_TIMEOUT_REQUEST && !c->request_message_complete);
    // Node's connection check still counts a request its 'clientError' listener left
    // unanswered, and reports it once more at the deadline.
    arriving = arriving || c->client_error_held;
    // A TLS handshake that never finished has no channel to answer on.
    bool answerable = (c->tls == nullptr && c->tls_acceptor == nullptr) || c->tls_secure;
    if (arriving && answerable) {
        conn_give_up(c, 408, "Request Timeout", &(MalHttpClientError) {.code = "ERR_HTTP_REQUEST_TIMEOUT"});
    } else {
        conn_close(c);
    }
}

static void conn_arm_timeout(
    MalHttpConn *c, MalHttpTimeoutPhase phase, i64 duration_ns) {
    // Second-scale limits tolerate the loop clock's lag of one callback batch.
    i64 now = mal_reactor_loop_now_ns(conn_reactor(c));
    c->timeout.waker = (MalWaker) {.fn = conn_timeout_cb, .data = c};
    c->timeout_phase = phase;
    mal_reactor_rearm_timer(
        conn_reactor(c), &c->timeout,
        duration_ns > INT64_MAX - now ? INT64_MAX : now + duration_ns);
}

static void conn_arm_headers_timeout(MalHttpConn *c) {
    conn_arm_timeout(c, MAL_HTTP_TIMEOUT_HEADERS, c->server->headers_timeout_ns);
}

static void conn_arm_request_timeout(MalHttpConn *c) {
    conn_arm_timeout(c, MAL_HTTP_TIMEOUT_REQUEST, c->server->request_timeout_ns);
}

// Node's keepAliveTimeoutBuffer: an idle socket closes a second after keepAliveTimeout,
// so a client that reuses it near that deadline does not race the close.
#define MAL_HTTP_KEEP_ALIVE_CLOSE_BUFFER_NS ((i64) 1000 * 1000000)

static void conn_arm_keep_alive_timeout(MalHttpConn *c) {
    c->inactivity_keep_alive_override = false;
    conn_cancel_inactivity_timeout(c);
    conn_arm_timeout(c, MAL_HTTP_TIMEOUT_KEEP_ALIVE,
        c->server->keep_alive_timeout_ns + MAL_HTTP_KEEP_ALIVE_CLOSE_BUFFER_NS);
}

static void server_finish_close(MalHttpServer *server) {
    MalHttpServerCloseCallback callback = server->close_callback;
    void *data = server->close_data;
    MalHttpServer **link = &mal_host(server->vm)->http_servers;
    while (*link != server) link = &(*link)->next;
    *link = server->next;
    if (server->tls != nullptr) server->tls->config_free(&server->tls_config);
    free(server);
    if (callback != nullptr) {
        callback(data);
    }
}

static void conn_close(MalHttpConn *c) {
    if (c->in_handler) {
        c->close_pending = true;
        return;
    }
    MalHttpServer *server = c->server;
    if ((c->tls != nullptr || c->tls_acceptor != nullptr) && !c->tls_secure && server->tls_callback != nullptr) {
        c->tls_secure = true;
        server->tls_callback(server->tls_data, c, c->tls_error != 0 ? c->tls_error : ECONNRESET);
    }
    conn_cancel_timeout(c);
    conn_cancel_inactivity_timeout(c);
    (void) mal_reactor_cancel_op(conn_reactor(c), &c->read_op);
    (void) mal_reactor_cancel_op(conn_reactor(c), &c->write_op);
    mal_net_close(c->fd);
    MalHttpConn **link = &server->connections;
    while (*link != nullptr && *link != c) {
        link = &(*link)->next;
    }
    if (*link == c) {
        *link = c->next;
        server->connection_count--;
    }
    free(c->rbuf);
    if (server->tls != nullptr) server->tls->conn_free(c);
    free(c->tls_out);
    free(c->response_trailers);
    if (c->codec_initialized) mal_http_codec_free(&c->codec);
    bool ended = c->end_after_flush && c->write_head == nullptr && c->failure.syscall == nullptr;
    bool peer_ended = c->read_ended;
    MalHttpWireWrite *write = c->write_head;
    while (write != nullptr) {
        MalHttpWireWrite *next = write->next;
        conn_wire_write_free(write);
        write = next;
    }
    MalHttpResponseCompleteCallback response_callback = c->response_callback;
    void *response_data = c->response_data;
    MalHttpResponseEnd response_end =
        c->response_sent ? MAL_HTTP_RESPONSE_SENT_CLOSED : MAL_HTTP_RESPONSE_FAILED;
    MalHttpSocketFailure failure = c->failure;
    MalHttpSocketFailure response_failure = c->response_canceled && failure.syscall == nullptr
        ? (MalHttpSocketFailure) {ECANCELED, "write"} : failure;
    MalHttpRequestEndCallback request_end_callback = c->request_end_callback;
    void *request_data = c->request_data;
    bool request_stream_open = c->request_stream_open;
    bool finish_server = server->closing && server->connection_count == 0;
    MalHttpConnectionCloseCallback context_close = c->context_close;
    void *context = c->context;
    free(c);
    if (request_stream_open && request_end_callback != nullptr) {
        request_end_callback(request_data, false);
    }
    if (response_callback != nullptr) response_callback(response_data, response_end, response_failure);
    if (context_close != nullptr) context_close(context, failure, ended, peer_ended);
    if (finish_server) server_finish_close(server);
}

/* Closes after a socket read or write failed with errno, which the response learns.
 * The first failure wins when the close waits for a handler to return. */
static void conn_close_failed(MalHttpConn *c, const char *syscall) {
    if (c->failure.syscall == nullptr) c->failure = (MalHttpSocketFailure) {errno, syscall};
    conn_close(c);
}

/*
 * Closes after a socket read or write failed with errno, reporting a peer's reset from the
 * call that Node reports it from. A reset makes both directions of a socket ready, and
 * libuv keeps a socket's write interest registered while writes are queued. Its epoll
 * backend reports both in one event and reads first, while a write that goes out
 * optimistically outside the poll here can consume the reset first. kqueue on Darwin
 * wakes a socket's writers before its readers, the order the reactor delivers them in.
 */
static void conn_close_io_failed(MalHttpConn *c, const char *syscall) {
#if defined(__linux__)
    if (errno == ECONNRESET && c->read_op.active) syscall = "read";
#endif
    conn_close_failed(c, syscall);
}

static void conn_read_cb(void *data);
static void conn_write_cb(void *data);
static bool conn_arm_read(MalHttpConn *c);

/* Every write queued before an end reached the socket. A connection the application
 * took over after a client error half-closes then, as Node's socket.end() does, and
 * closes once its peer ends too, which it may still announce with more bytes. */
static void conn_end_flushed(MalHttpConn *c) {
    if (c->write_shut) {
        if (c->read_ended) conn_close(c);
        return;
    }
    if (c->tls != nullptr) {
        if (!c->tls_close_queued) {
            c->server->tls->send_close_notify(c->tls);
            c->tls_close_queued = true;
        }
        if (!c->server->tls->drain(c)) return;
    }
    if (c->client_error_status == 0 || c->client_error_default || c->read_ended) {
        conn_close(c);
        return;
    }
    if (shutdown(c->fd, SHUT_WR) != 0) {
        conn_close_failed(c, "shutdown");
        return;
    }
    c->write_shut = true;
    if (c->end_token != 0 && c->raw_write_callback != nullptr)
        c->raw_write_callback(c->raw_write_data, c->end_token);
    if (!c->read_op.active && !conn_arm_read(c)) conn_close(c);
}

static bool conn_arm_read(MalHttpConn *c) {
    if (c->tls_selecting) return true;
    c->read_op.fd = c->fd;
    c->read_op.interest = MAL_IO_READ;
    c->read_op.waker = (MalWaker) {.fn = conn_read_cb, .data = c};
    // Neither decrypted bytes nor ciphertext already read from the fd cause another readiness.
    if (c->tls != nullptr && (c->tls_maybe_buffered || c->tls_pending != nullptr)) {
        return mal_reactor_defer_op(conn_reactor(c), &c->read_op);
    }
    return mal_reactor_add_op(conn_reactor(c), &c->read_op);
}

static void conn_wait_response(MalHttpConn *c) {
    if (c->read_ended) {
        if (c->request_released && c->peer_end != nullptr) {
            void (*notify)(void *) = c->peer_end;
            c->peer_end = nullptr;
            notify(c->peer_end_data);
        }
        return;
    }
    // Keep disconnects observable without buffering an unbounded pipelined request.
    if (c->rlen - c->rpos < MAL_HTTP_READ_TURN && !c->read_op.active && !conn_arm_read(c)) {
        conn_close(c);
    }
}


static bool conn_arm_write(MalHttpConn *c) {
    c->write_op.fd = c->fd;
    c->write_op.interest = MAL_IO_WRITE;
    c->write_op.waker = (MalWaker) {.fn = conn_write_cb, .data = c};
    return mal_reactor_add_op(conn_reactor(c), &c->write_op);
}

static bool conn_defer_write(MalHttpConn *c) {
    c->write_op.fd = c->fd;
    c->write_op.interest = MAL_IO_WRITE;
    c->write_op.waker = (MalWaker) {.fn = conn_write_cb, .data = c};
    return mal_reactor_defer_op(conn_reactor(c), &c->write_op);
}

static bool conn_size_add(usize *total, usize added) {
    if (added > SIZE_MAX - *total) return false;
    *total += added;
    return true;
}

/* Queues `write` and schedules the queue, which releases a held head ahead of it. A
 * write queued while conn_write_cb reports a sent one joins the writes it is sending. */
static bool conn_queue_write(MalHttpConn *c, MalHttpWireWrite *write) {
    MalHttpWireWrite *previous = c->write_tail;
    MalHttpWireWrite *held = c->held_head;
    bool idle = previous == nullptr || held != nullptr;
    if (previous == nullptr) c->write_head = write;
    else previous->next = write;
    c->write_tail = write;
    c->held_head = nullptr;
    if (idle && !c->acknowledging && !c->write_op.active && !conn_defer_write(c)) {
        if (previous == nullptr) c->write_head = nullptr;
        else previous->next = nullptr;
        c->write_tail = previous;
        c->held_head = held;
        return false;
    }
    conn_refresh_inactivity_timeout(c);
    return true;
}

/* Queues a response head that waits for mal_http_conn_response_flush_head or the next
 * queued write. Writes already queued, such as a 100 Continue, are sent meanwhile. */
static void conn_hold_head(MalHttpConn *c, MalHttpWireWrite *write) {
    if (c->write_tail == nullptr) c->write_head = write;
    else c->write_tail->next = write;
    c->write_tail = write;
    c->held_head = write;
}

static void conn_drop_held_head(MalHttpConn *c) {
    if (c->held_head == nullptr) return;
    MalHttpWireWrite **link = &c->write_head;
    c->write_tail = nullptr;
    while (*link != c->held_head) {
        c->write_tail = *link;
        link = &(*link)->next;
    }
    conn_wire_write_free(c->held_head);
    c->held_head = *link = nullptr;
}

bool mal_http_conn_response_flush_head(MalHttpConn *c) {
    if (c == nullptr || c->held_head == nullptr) return true;
    c->held_head = nullptr;
    if (!c->write_op.active && !conn_defer_write(c)) return false;
    conn_refresh_inactivity_timeout(c);
    return true;
}

static void conn_wire_write_free(MalHttpWireWrite *write) {
    if (!write->bytes_inline && !write->borrowed) free(write->bytes);
    free(write);
}

/* A non-null `body` completes the response in the head's own write: one allocation
 * and one queue entry instead of a head write plus an owned body write. */
static bool conn_response_start(
    MalHttpConn *c,
    int status,
    const char *reason,
    const char *headers,
    usize headers_len,
    i64 declared_content_length,
    i64 expected_body_length,
    bool chunked,
    MalHttpResponseHeadSink head_sink,
    void *head_data,
    const byte *body,
    usize body_len) {
    static const char default_ct[] = "Content-Type: text/plain; charset=utf-8\r\n";
    if (c == nullptr) return false;
    const MalHttpNodeHead *node_head = c->node_head_set ? &c->node_head : nullptr;
    c->node_head_set = false;
    bool hold = node_head != nullptr && body == nullptr;
    if (reason == nullptr || status < 100 || status > 999
        || c->response_started || c->response_ended
        || (chunked && (declared_content_length >= 0 || expected_body_length >= 0))
        || (body != nullptr && (chunked || expected_body_length != (i64) body_len))) {
        return false;
    }
    // A client still waiting for 100 Continue may or may not send its body after a
    // final answer, so the bytes after it cannot be framed: Node closes too.
    if (c->continue_pending && !c->request_message_complete) c->keep_alive = false;
    bool keep_alive = c->keep_alive && !c->server->closing;
    usize reason_length = strlen(reason);
    byte framing[MAL_HTTP_FRAME_FIELDS_MAX];
    usize framing_length = 0;
    if (node_head != nullptr && node_head->date) {
        mal_http_frame_date(framing, &framing_length, &c->server->date);
    }
    // Node names the connection's fate ahead of the body framing.
    if (node_head != nullptr && !node_head->connection)
        mal_http_frame_connection(framing, &framing_length, keep_alive, node_head->keep_alive_timeout_ms);
    if (chunked) {
        if (node_head == nullptr || !node_head->transfer_encoding)
            mal_http_frame_chunked(framing, &framing_length);
    } else if (declared_content_length >= 0 && (node_head == nullptr || !node_head->content_length)) {
        mal_http_frame_content_length(framing, &framing_length, (u64) declared_content_length);
    }
    if (node_head == nullptr) mal_http_frame_connection(framing, &framing_length, keep_alive, 0);
    mal_http_frame_text(framing, &framing_length, "\r\n");
    const char *header_bytes = headers == nullptr ? default_ct : headers;
    usize header_length = headers == nullptr ? sizeof(default_ct) - 1 : headers_len;
    usize total = 0;
    if (!conn_size_add(&total, MAL_HTTP_FRAME_STATUS)
        || !conn_size_add(&total, reason_length)
        || !conn_size_add(&total, 2)
        || !conn_size_add(&total, header_length)
        || !conn_size_add(&total, framing_length)) {
        return false;
    }
    usize head_length = total;
    if (body != nullptr && !conn_size_add(&total, body_len)) return false;
    if (total > SIZE_MAX - sizeof(MalHttpWireWrite)) return false;
    MalHttpWireWrite *write = calloc(1, sizeof(*write) + total);
    if (write == nullptr) return false;
    write->bytes = (byte *) (write + 1);
    write->bytes_inline = true;
    usize offset = 0;
    mal_http_frame_status(write->bytes, &offset, status);
    memcpy(write->bytes + offset, reason, reason_length);
    offset += reason_length;
    memcpy(write->bytes + offset, "\r\n", 2);
    offset += 2;
    if (header_length > 0) {
        memcpy(write->bytes + offset, header_bytes, header_length);
        offset += header_length;
    }
    memcpy(write->bytes + offset, framing, framing_length);
    offset += framing_length;
    if (body != nullptr && body_len > 0) memcpy(write->bytes + offset, body, body_len);
    write->length = total;
    // Like an owned body written with the transport limit waived, a complete
    // response is not counted against the streaming write budget.
    write->final = body != nullptr;
    // The queue may send and free the write before this returns.
    if (head_sink != nullptr) head_sink(head_data, write->bytes, head_length);
    c->response_started = true;
    c->response_chunked = chunked;
    c->response_remaining = body != nullptr ? 0 : expected_body_length;
    c->response_ended = body != nullptr;
    c->awaiting_response = false;
    if (hold) {
        conn_hold_head(c, write);
    } else if (!conn_queue_write(c, write)) {
        c->response_started = false;
        c->response_chunked = false;
        c->response_remaining = 0;
        c->response_ended = false;
        c->awaiting_response = true;
        conn_wire_write_free(write);
        return false;
    }
    return true;
}

bool mal_http_conn_response_start(
    MalHttpConn *c,
    int status,
    const char *reason,
    const char *headers,
    usize headers_len,
    i64 declared_content_length,
    i64 expected_body_length,
    bool chunked,
    MalHttpResponseHeadSink head_sink,
    void *head_data) {
    return conn_response_start(c, status, reason, headers, headers_len,
        declared_content_length, expected_body_length, chunked, head_sink, head_data,
        nullptr, 0);
}

static bool conn_response_queue_frame(
    MalHttpConn *c,
    byte *bytes,
    usize length,
    u64 token,
    bool end_stream,
    usize frame_length,
    bool frame_end,
    bool allow_large,
    bool borrowed) {
    usize budget = MAL_HTTP_WRITE_MAX;
    if (allow_large && length > budget && c != nullptr && !mal_http_conn_is_tls(c)
        && c->queued_plain_bytes <= budget) {
        budget = c->queued_plain_bytes + INT32_MAX;
    }
    if (c == nullptr || bytes == nullptr || !c->response_started || c->response_ended
        || (length != 0 && (c->queued_plain_bytes >= budget || length > budget - c->queued_plain_bytes))) {
        return false;
    }
    MalHttpWireWrite *write = calloc(1, sizeof(*write));
    if (write == nullptr) return false;
    // A peer reads what follows the declared length as the next response, so the surplus
    // never leaves. It would take the next response for a missing rest, so a response that
    // ends short takes the connection with it.
    if (c->response_remaining >= 0) {
        if ((u64) length > (u64) c->response_remaining) length = (usize) c->response_remaining;
        if (end_stream && (u64) length != (u64) c->response_remaining) mal_http_conn_close_after_response(c);
    }
    write->length = length;
    byte *trailed = nullptr;
    if (end_stream && c->response_trailers != nullptr && c->response_chunked) {
        usize trailed_length;
        trailed = mal_http_frame_trailers(bytes, length, frame_length, frame_end,
            c->response_trailers, c->response_trailers_length, &trailed_length);
        if (trailed == nullptr) {
            free(write);
            return false;
        }
        write->length = trailed_length;
    }
    write->bytes = trailed != nullptr ? trailed : bytes;
    write->plain_length = length;
    write->token = token;
    write->notify = !end_stream;
    write->final = end_stream;
    write->borrowed = borrowed && trailed == nullptr;
    if (c->response_chunked && trailed == nullptr) {
        if (frame_length > 0) write->prefix_length = mal_http_frame_chunk_prefix(write->prefix, frame_length);
        write->suffix_length = mal_http_frame_chunk_suffix(write->suffix, frame_end, end_stream);
    }
    usize queued = length > 0 ? write->length : 0;
    c->queued_plain_bytes += queued;
    if (c->response_remaining >= 0) c->response_remaining -= (i64) length;
    if (end_stream) c->response_ended = true;
    if (!conn_queue_write(c, write)) {
        c->queued_plain_bytes -= queued;
        if (c->response_remaining >= 0) c->response_remaining += (i64) length;
        if (end_stream) c->response_ended = false;
        write->bytes = nullptr;
        free(write);
        free(trailed);
        return false;
    }
    if (trailed != nullptr && !borrowed) free(bytes);
    return true;
}

bool mal_http_conn_response_write_owned(
    MalHttpConn *c,
    byte *bytes,
    usize length,
    u64 token,
    bool end_stream) {
    return conn_response_queue_frame(c, bytes, length, token, end_stream, length, length != 0, false, false);
}

bool mal_http_conn_response_write_frame(
    MalHttpConn *c,
    byte *bytes,
    usize length,
    u64 token,
    bool end_stream,
    usize frame_length,
    bool frame_end,
    bool borrowed) {
    return conn_response_queue_frame(c, bytes, length, token, end_stream, frame_length, frame_end, true, borrowed);
}

void mal_http_conn_respond_framed(
    MalHttpConn *c,
    int status,
    const char *reason,
    const char *headers,
    usize headers_len,
    const char *body,
    usize body_len,
    i64 declared_content_length) {
    if (!conn_response_start(
            c, status, reason, headers, headers_len,
            declared_content_length, (i64) body_len, false, nullptr, nullptr,
            body != nullptr ? (const byte *) body : (const byte *) "", body_len)) {
        conn_close(c);
    }
}

void mal_http_conn_respond(
    MalHttpConn *c,
    int status,
    const char *reason,
    const char *headers,
    usize headers_len,
    const char *body,
    usize body_len) {
    mal_http_conn_respond_framed(
        c, status, reason, headers, headers_len, body, body_len, (i64) body_len);
}

bool mal_http_conn_write_interim(
    MalHttpConn *c, int status, const char *reason, const char *headers, usize headers_len) {
    if (c == nullptr || reason == nullptr || status < 100 || status > 199 || status == 101
        || c->response_started || c->response_ended || c->response_finished) {
        return false;
    }
    if (!c->request_interim_allowed) return true;
    usize reason_length = strlen(reason);
    usize total = MAL_HTTP_FRAME_STATUS;
    if (!conn_size_add(&total, reason_length) || !conn_size_add(&total, 2)
        || !conn_size_add(&total, headers_len) || !conn_size_add(&total, 2)
        || total > SIZE_MAX - sizeof(MalHttpWireWrite)) {
        return false;
    }
    MalHttpWireWrite *write = calloc(1, sizeof(*write) + total);
    if (write == nullptr) return false;
    write->bytes = (byte *) (write + 1);
    write->bytes_inline = true;
    write->length = total;
    usize offset = 0;
    mal_http_frame_status(write->bytes, &offset, status);
    mal_http_frame_append(write->bytes, &offset, reason, reason_length);
    mal_http_frame_append(write->bytes, &offset, "\r\n", 2);
    if (headers_len > 0) mal_http_frame_append(write->bytes, &offset, headers, headers_len);
    mal_http_frame_append(write->bytes, &offset, "\r\n", 2);
    if (!conn_queue_write(c, write)) {
        conn_wire_write_free(write);
        return false;
    }
    if (status == 100) c->continue_pending = false;
    return true;
}

void mal_http_conn_close_after_response(MalHttpConn *c) {
    c->keep_alive = false;
}

void mal_http_conn_set_response_trailers(MalHttpConn *c, byte *lines, usize length) {
    free(c->response_trailers);
    c->response_trailers = lines;
    c->response_trailers_length = length;
}

void mal_http_conn_set_node_head(MalHttpConn *c, const MalHttpNodeHead *head) {
    c->node_head_set = true;
    c->node_head = *head;
}

void mal_http_conn_on_response_complete(
    MalHttpConn *c, MalHttpResponseCompleteCallback callback, void *data) {
    c->response_callback = callback;
    c->response_data = data;
}

void mal_http_conn_on_response_write(
    MalHttpConn *c, MalHttpResponseWriteCallback callback, void *data) {
    c->write_callback = callback;
    c->write_data = data;
}

void mal_http_conn_on_raw_write(
    MalHttpConn *c, MalHttpResponseWriteCallback callback, void *data) {
    c->raw_write_callback = callback;
    c->raw_write_data = data;
}

static ssize_t conn_send_queued(MalHttpConn *c, usize available);

/* Whether the socket took the whole queue, without a head that still waits for its flush. */
static bool conn_all_sent(const MalHttpConn *c) {
    for (const MalHttpWireWrite *write = c->write_head; write != c->held_head; write = write->next)
        if (write->prefix_offset != write->prefix_length || write->offset != write->length
            || write->suffix_offset != write->suffix_length) return false;
    return c->tls_out == nullptr;
}

/* Node gives the socket at once what end() completes or an earlier turn wrote, so what
 * fits survives a destroy() or an exit right after it, as in answering an upload that is
 * refused. Returns whether anything was queued. */
static bool conn_send_before_close(MalHttpConn *c) {
    if (c->close_pending || c->write_head == c->held_head) return false;
    while (conn_send_queued(c, INT32_MAX) > 0) {}
    return true;
}

/* Runs as the process ends, so it reports nothing to JavaScript. */
static void servers_send_before_exit(MalHost *host) {
    for (MalHttpServer *server = host->http_servers; server != nullptr; server = server->next)
        for (MalHttpConn *c = server->connections; c != nullptr; c = c->next)
            (void) conn_send_before_close(c);
}

void mal_http_conn_abort(MalHttpConn *c) {
    if (c == nullptr) return;
    if (conn_send_before_close(c)) {
        bool sent = conn_all_sent(c);
        c->response_sent = c->response_ended && sent;
        c->response_canceled = !sent;
    }
    conn_close(c);
}

void mal_http_server_set_client_error(
    MalHttpServer *server, MalHttpServerClientErrorCallback callback, void *data) {
    server->client_error = callback;
    server->client_error_data = data;
}

void mal_http_server_set_accept(MalHttpServer *server, MalHttpServerAcceptCallback callback, void *data) {
    server->accept_callback = callback;
    server->accept_data = data;
}

void mal_http_conn_resolve_client_error(MalHttpConn *c, bool handled, bool head_sent) {
    if (c == nullptr) return;
    c->client_error_pending = false;
    if (handled) return;
    c->client_error_held = false;
    // A held head belongs to writeHead(), which prepares a response without sending it.
    // A response already handed to the socket precludes a second status line.
    if (c->end_after_flush) {
        conn_close(c);
        return;
    }
    if (head_sent || (c->response_started && c->held_head == nullptr)) {
        // Node submits end()'s uncorked writes before the parser destroys the
        // socket. Bytes that can reach the socket survive, but the response fails.
        if (c->response_ended) {
            c->client_error_default = true;
            mal_http_conn_end(c, 0);
        } else {
            conn_close(c);
        }
        return;
    }
    conn_drop_held_head(c);
    char wire[128];
    int length = snprintf(wire, sizeof(wire), "HTTP/1.1 %d %s\r\nConnection: close\r\n\r\n",
        c->client_error_status, c->client_error_phrase);
    if (length <= 0 || (usize) length >= sizeof(wire)
        || !mal_http_conn_write_raw(c, (const byte *) wire, (usize) length, 0)) {
        conn_close(c);
        return;
    }
    c->client_error_default = true;
    mal_http_conn_end(c, 0);
}

static ssize_t conn_writev(MalHttpConn *c, const struct iovec *iov, int count);

bool mal_http_conn_write_raw(MalHttpConn *c, const byte *bytes, usize length, u64 token) {
    if (c == nullptr || c->end_after_flush || length > SIZE_MAX - sizeof(MalHttpWireWrite)) return false;
    if (length == 0 && token == 0) return true;
    // An idle plain socket takes the bytes at once, as libuv tries a write before it
    // queues one: what it takes is written by the time this returns.
    usize sent = 0;
    if (c->write_head == c->held_head && !c->write_op.active && c->tls == nullptr && c->tls_acceptor == nullptr) {
        while (sent < length) {
            struct iovec part = {.iov_base = (void *) (bytes + sent), .iov_len = length - sent};
            ssize_t n = conn_writev(c, &part, 1);
            if (n > 0) sent += (usize) n;
            else if (n < 0 && errno == EINTR) continue;
            else break;
        }
        if (sent == length) {
            if (token != 0 && c->raw_write_callback != nullptr)
                c->raw_write_callback(c->raw_write_data, token);
            return true;
        }
    }
    // A failed attempt leaves its error to the queued write, which reports it.
    usize remaining = length - sent;
    MalHttpWireWrite *write = calloc(1, sizeof(*write) + remaining);
    if (write == nullptr) return false;
    write->bytes = (byte *) (write + 1);
    write->bytes_inline = true;
    write->length = remaining;
    write->token = token;
    write->notify = token != 0;
    write->raw = true;
    if (remaining > 0) memcpy(write->bytes, bytes + sent, remaining);
    if (c->held_head != nullptr) {
        // A raw socket write does not send a ServerResponse's unflushed writeHead().
        if (!c->write_op.active && !conn_defer_write(c)) {
            conn_wire_write_free(write);
            return false;
        }
        write->next = c->held_head;
        MalHttpWireWrite **link = &c->write_head;
        while (*link != c->held_head) link = &(*link)->next;
        *link = write;
        conn_refresh_inactivity_timeout(c);
    } else if (!conn_queue_write(c, write)) {
        conn_wire_write_free(write);
        return false;
    }
    return true;
}

void mal_http_conn_end(MalHttpConn *c, u64 token) {
    if (c == nullptr || c->end_after_flush) return;
    c->end_after_flush = true;
    c->end_token = token;
    c->keep_alive = false;
    conn_drop_held_head(c);
    if (c->write_head == nullptr) conn_end_flushed(c);
}

MalHttpCodecHead *mal_http_conn_take_trailers(MalHttpConn *c) {
    return c == nullptr ? nullptr : mal_http_codec_take_trailers(&c->codec);
}

void mal_http_conn_on_peer_end(MalHttpConn *conn, void (*notify)(void *), void *data) {
    conn->peer_end = notify;
    conn->peer_end_data = data;
}

void mal_http_conn_on_abandoned_input(MalHttpConn *conn, MalHttpConnInputCallback input, void *data) {
    conn->abandoned_input = input;
    conn->abandoned_input_data = data;
}

void mal_http_conn_on_request_stream(
    MalHttpConn *c,
    MalHttpRequestDataCallback data_callback,
    MalHttpRequestEndCallback end_callback,
    void *data) {
    if (c == nullptr) return;
    c->request_data_callback = data_callback;
    c->request_end_callback = end_callback;
    c->request_data = data;
}

bool mal_http_conn_request_read_credit(MalHttpConn *c, usize bytes) {
    if (c == nullptr || bytes == 0 || !c->request_stream_open
        || c->request_message_complete || c->request_discard
        || bytes > MAL_HTTP_READ_CREDIT_MAX - c->request_read_credit) {
        return false;
    }
    c->request_read_credit += bytes;
    // Inside a transport callback the drain loop underneath picks the credit up when
    // the callback returns; processing here would re-enter it.
    if (!c->in_handler) conn_process_stream(c);
    return true;
}

void mal_http_conn_request_autoread(MalHttpConn *c) {
    if (c == nullptr || !c->request_stream_open || c->request_message_complete) return;
    c->request_autoread = true;
    // Credit is refreshed inside conn_process_stream, never from a callback frame. A
    // body blocked on credit has no read armed, so outside a callback it resumes here.
    if (!c->in_handler) conn_process_stream(c);
}

void mal_http_conn_request_discard(MalHttpConn *c) {
    if (c == nullptr || !c->request_stream_open || c->request_message_complete) return;
    c->request_discard = true;
    c->request_read_credit = MAL_HTTP_READ_CREDIT_MAX;
    if (!c->in_handler) conn_process_stream(c);
}

void mal_http_server_decide_upgrades(MalHttpServer *server) {
    server->decides_upgrades = true;
}

void mal_http_conn_decide_upgrade(MalHttpConn *c, bool accept) {
    if (c == nullptr || !c->upgrade_pending) return;
    c->upgrade_pending = false;
    c->upgrade_accepted = accept;
    if (!accept) c->codec.parser.upgrade = 0;
    // The bytes already read hold all or part of the request's body.
    if (accept && c->request_has_body && c->request_read_credit < c->rlen - c->rpos)
        c->request_read_credit = c->rlen - c->rpos;
    if (!c->in_handler) conn_process_stream(c);
}

/* Appends what is left of one piece of a queued write. */
static byte *conn_take_piece(byte *out, const byte *bytes, usize offset, usize length) {
    if (offset < length) memcpy(out, bytes + offset, length - offset);
    return out + (length - offset);
}

MalHttpServer *mal_http_conn_detach(MalHttpConn *c, MalNetTransfer *transfer) {
    *transfer = (MalNetTransfer) {.fd = -1};
    if (c == nullptr || !c->upgrade_accepted || !c->request_message_complete || c->in_handler) return nullptr;
    MalHttpServer *server = c->server;
    conn_drop_held_head(c);
    usize pending = 0;
    for (MalHttpWireWrite *write = c->write_head; write != nullptr; write = write->next)
        pending += write->prefix_length - write->prefix_offset + write->length - write->offset
            + write->suffix_length - write->suffix_offset;
    usize head = c->rlen - c->rpos;
    if ((pending > 0 && (transfer->pending = malloc(pending)) == nullptr)
        || (head > 0 && (transfer->head = malloc(head)) == nullptr)
        || (c->tls != nullptr && !c->server->tls->detach(c, transfer))) {
        free(transfer->pending);
        free(transfer->head);
        *transfer = (MalNetTransfer) {.fd = -1};
        return nullptr;
    }
    if (head > 0) memcpy(transfer->head, c->rbuf + c->rpos, head);
    transfer->head_length = head;
    transfer->pending_length = pending;
    transfer->bytes_read = c->bytes_read;
    transfer->bytes_written = c->bytes_written + pending;
    conn_cancel_timeout(c);
    conn_cancel_inactivity_timeout(c);
    (void) mal_reactor_cancel_op(conn_reactor(c), &c->read_op);
    (void) mal_reactor_cancel_op(conn_reactor(c), &c->write_op);
    transfer->fd = c->fd;
    MalHttpConn **link = &c->server->connections;
    while (*link != c) link = &(*link)->next;
    *link = c->next;
    byte *out = transfer->pending;
    while (c->write_head != nullptr) {
        MalHttpWireWrite *write = c->write_head;
        c->write_head = write->next;
        out = conn_take_piece(out, write->prefix, write->prefix_offset, write->prefix_length);
        out = conn_take_piece(out, write->bytes, write->offset, write->length);
        out = conn_take_piece(out, write->suffix, write->suffix_offset, write->suffix_length);
        if (write->notify && write->raw && c->raw_write_callback != nullptr)
            c->raw_write_callback(c->raw_write_data, write->token);
        conn_wire_write_free(write);
    }
    free(c->rbuf);
    mal_http_codec_free(&c->codec);
    free(c);
    return server;
}

void mal_http_server_release_detached(MalHttpServer *server) {
    server->connection_count--;
    if (server->closing && server->connection_count == 0) server_finish_close(server);
}

void mal_http_conn_request_release(MalHttpConn *c) {
    if (c == nullptr || !c->request_message_complete) return;
    c->request_released = true;
    if (c->client_error_status != 0 || c->upgrade_accepted) return;
    // From the request-end callback, the completion handler underneath moves the
    // connection on; continuing here would start the next request inside it.
    if (c->in_handler) return;
    if (!c->response_finished) {
        conn_wait_response(c);
        return;
    }
    if (!c->keep_alive || c->server->closing) {
        conn_close(c);
        return;
    }
    conn_stream_reset_request(c);
    conn_arm_keep_alive_timeout(c);
    conn_process_stream(c);
}

static void conn_consume_read(MalHttpConn *c, usize consumed) {
    c->rpos += consumed;
    // A failure can no longer point into a read the codec took whole.
    if (c->rpos == c->rlen) c->rpos = c->rlen = c->read_start = 0;
}

// Drop the bytes the codec took to make room for a read.
static void conn_compact_read(MalHttpConn *c) {
    if (c->rpos == 0) return;
    c->rlen -= c->rpos;
    memmove(c->rbuf, c->rbuf + c->rpos, c->rlen);
    c->read_start = c->read_start > c->rpos ? c->read_start - c->rpos : 0;
    c->rpos = 0;
}

/* A request the transport gives up on is diagnosable only while this transaction
 * still owns the write side: a bare FIN is indistinguishable from a crashed server, so
 * answer `status` and close after it flushes. Once any response byte has been queued or
 * sent, a second status line would desynchronize the peer, so the only safe move left
 * is to close. */
static bool conn_answerable(const MalHttpConn *c) {
    return !c->response_started && !c->response_ended && !c->response_finished;
}

/* Ends the request side as failed and drops the application's callbacks for it.
 * False when a callback closed the connection meanwhile. */
static bool conn_abandon_request(MalHttpConn *c) {
    MalHttpRequestEndCallback request_end_callback = c->request_end_callback;
    void *request_data = c->request_data;
    MalHttpResponseCompleteCallback response_callback = c->response_callback;
    void *response_data = c->response_data;
    bool request_stream_open = c->request_stream_open;
    c->request_read_credit = 0;
    c->request_stream_open = false;
    c->request_message_complete = true;
    c->request_has_body = false;
    c->request_autoread = false;
    c->request_discard = false;
    c->request_released = true;
    c->request_data_callback = nullptr;
    c->request_end_callback = nullptr;
    c->request_data = nullptr;
    c->response_callback = nullptr;
    c->response_data = nullptr;
    c->write_callback = nullptr;
    c->write_data = nullptr;
    c->peer_end = nullptr;
    c->peer_end_data = nullptr;
    c->in_handler = true;
    if (request_stream_open && request_end_callback != nullptr) {
        request_end_callback(request_data, false);
    }
    if (response_callback != nullptr) response_callback(response_data, MAL_HTTP_RESPONSE_FAILED, (MalHttpSocketFailure) {0});
    c->in_handler = false;
    if (c->close_pending) {
        conn_close(c);
        return false;
    }
    return true;
}

static void conn_fail_request(MalHttpConn *c, int status, const char *reason) {
    if (!conn_answerable(c)) {
        conn_close(c);
        return;
    }
    if (!conn_abandon_request(c)) return;
    // The request deadline bounds the flush, as the peer may never read the
    // answer. Like Node's, it is a bare status line that the connection's end
    // delimits.
    conn_arm_request_timeout(c);
    c->keep_alive = false;
    mal_http_conn_respond_framed(c, status, reason, "", 0, "", 0, -1);
}

static void conn_give_up(
    MalHttpConn *c, int status, const char *reason, const MalHttpClientError *error) {
    MalHttpServer *server = c->server;
    if (server->client_error == nullptr) {
        conn_fail_request(c, status, reason);
        return;
    }
    // Node's parser error gives the application a still-writable socket. A response
    // may already be using it, and the request is aborted only when the socket closes.
    c->client_error_held = true;
    c->client_error_pending = true;
    c->client_error_status = status;
    c->client_error_phrase = reason;
    c->in_handler = true;
    server->client_error(server->client_error_data, c, error);
    c->in_handler = false;
    // The listener got the rejected read; Node's parser drops the rest of it.
    c->rpos = c->rlen = c->read_start = 0;
    if (c->close_pending) {
        conn_close(c);
    } else if (c->read_ended) {
        // The peer ended with the input that failed: the application learns of it, and
        // its end, before the connection ends after its answer.
        if (c->peer_end != nullptr) {
            void (*notify)(void *) = c->peer_end;
            c->peer_end = nullptr;
            notify(c->peer_end_data);
        }
    } else if (!c->read_op.active && !conn_arm_read(c)) {
        conn_close(c);
    }
}

/* Node's socket keeps reading after its parser failed. What the peer sends then goes to
 * the application, and its end closes the connection once the listener's answer is out,
 * as socketOnEnd ends Node's socket. */
static void conn_read_abandoned(MalHttpConn *c) {
    bool kept = c->rlen == 0 || c->abandoned_input == nullptr
        || c->abandoned_input(c->abandoned_input_data, (const byte *) c->rbuf, c->rlen);
    c->rpos = c->rlen = c->read_start = 0;
    if (!kept) {
        conn_close(c);
        return;
    }
    if (!c->read_ended) {
        if (!c->read_op.active && !conn_arm_read(c)) conn_close(c);
        return;
    }
    if (c->peer_end != nullptr) {
        void (*notify)(void *) = c->peer_end;
        c->peer_end = nullptr;
        notify(c->peer_end_data);
    }
    if (c->write_shut) conn_close(c);
    else if (!c->client_error_pending) mal_http_conn_end(c, 0);
}

static void conn_stream_error(MalHttpConn *c) {
    if (c->codec.chunk_extensions_overflow) conn_fail_request(c, 413, "Payload Too Large");
    else if (c->codec.header_overflow) conn_fail_request(c, 431, "Request Header Fields Too Large");
    else conn_fail_request(c, 400, "Bad Request");
}

/* The parser rejected staged input. Node reports the read its parser was given, so the
 * packet is the latest read, or the staged input when an older read's bytes failed. */
static void conn_parse_error(MalHttpConn *c, usize executed) {
    MalHttpCodecError parse = mal_http_codec_error(&c->codec);
    const byte *packet = (const byte *) c->rbuf
        + (executed < c->read_start ? executed : c->read_start);
    const byte *end = (const byte *) c->rbuf + c->rlen;
    // After a body event the error belongs to input released since.
    bool within = parse.position >= packet && parse.position <= end;
    MalHttpClientError error = {
        .code = parse.code,
        .reason = parse.reason,
        .packet = packet,
        .packet_length = (usize) (end - packet),
        .bytes_parsed = within ? (usize) (parse.position - packet) : 0,
    };
    if (c->codec.chunk_extensions_overflow) conn_give_up(c, 413, "Payload Too Large", &error);
    else if (c->codec.header_overflow) conn_give_up(c, 431, "Request Header Fields Too Large", &error);
    else conn_give_up(c, 400, "Bad Request", &error);
}

/* The peer ended mid-request, which Node's parser.finish() reports as a parse error with
 * no input. llhttp_finish() returns its unfinished-message error without recording the
 * errno that its reason goes with. */
static void conn_end_error(MalHttpConn *c) {
    MalHttpCodecError parse = mal_http_codec_error(&c->codec);
    MalHttpClientError error = {
        .code = llhttp_get_errno(&c->codec.parser) == HPE_OK
            ? llhttp_errno_name(HPE_INVALID_EOF_STATE) : parse.code,
        .reason = parse.reason,
    };
    conn_give_up(c, 400, "Bad Request", &error);
}

static void conn_stream_reset_request(MalHttpConn *c) {
    c->continue_pending = false;
    c->peer_end = nullptr;
    c->peer_end_data = nullptr;
    c->request_read_credit = 0;
    c->request_stream_open = false;
    c->request_message_complete = false;
    c->request_has_body = false;
    c->request_autoread = false;
    c->request_discard = false;
    c->request_released = false;
    c->response_finished = false;
    c->pipeline_head_started = false;
    c->request_data_callback = nullptr;
    c->request_end_callback = nullptr;
    c->request_data = nullptr;
}

static bool conn_stream_handle_event(MalHttpConn *c) {
    MalHttpCodecEventKind event = mal_http_codec_event(&c->codec);
    if (event == MAL_HTTP_CODEC_EVENT_HEAD) {
        if (c->request_stream_open || c->request_message_complete) {
            conn_stream_error(c);
            return false;
        }
        MalHttpCodecHead *head = mal_http_codec_take_head(&c->codec);
        if (head == nullptr || (head->upgrade && !c->server->decides_upgrades)) {
            mal_http_codec_head_free(head);
            conn_stream_error(c);
            return false;
        }
        c->upgrade_pending = head->upgrade;
        c->keep_alive = head->keep_alive && !c->read_ended;
        c->request_interim_allowed = head->major_version > 1 || head->minor_version >= 1;
        c->continue_pending = c->request_interim_allowed && (head->chunked || head->content_length > 0)
            && mal_http_codec_head_expectation(head) == MAL_HTTP_EXPECT_CONTINUE;
        c->awaiting_response = true;
        c->request_stream_open = true;
        c->request_message_complete = false;
        c->request_has_body = head->chunked || head->content_length > 0;
        c->request_read_credit = 0;
        c->request_autoread = false;
        c->request_discard = false;
        c->request_released = false;
        c->response_finished = false;
        conn_arm_request_timeout(c);
        c->in_handler = true;
        c->server->stream_handler(
            c->server->handler_data, c->vm, c, head);
        c->in_handler = false;
        mal_http_codec_release_head(&c->codec, head);
        if (c->close_pending) {
            conn_close(c);
            return false;
        }
        if (c->request_end_callback == nullptr) {
            c->request_discard = true;
            c->request_read_credit = MAL_HTTP_READ_CREDIT_MAX;
            c->request_released = true;
        }
        return true;
    }
    if (event == MAL_HTTP_CODEC_EVENT_BODY) {
        usize length = 0;
        usize capacity = 0;
        byte *bytes = mal_http_codec_take_body_owned(&c->codec, &length, &capacity);
        if (bytes == nullptr || !c->request_stream_open
            || (!c->request_discard && length > c->request_read_credit)) {
            free(bytes);
            conn_stream_error(c);
            return false;
        }
        if (length <= c->request_read_credit) c->request_read_credit -= length;
        else c->request_read_credit = 0;
        if (c->request_discard || c->request_data_callback == nullptr) {
            free(bytes);
        } else {
            c->in_handler = true;
            c->request_data_callback(c->request_data, bytes, length, capacity);
            c->in_handler = false;
            if (c->close_pending) {
                conn_close(c);
                return false;
            }
        }
        return true;
    }
    if (event == MAL_HTTP_CODEC_EVENT_COMPLETE) {
        mal_http_codec_clear_event(&c->codec);
        if (!c->request_stream_open) {
            conn_stream_error(c);
            return false;
        }
        c->request_stream_open = false;
        c->request_message_complete = true;
        // The transaction deadline stays armed: a fully received request whose
        // response is still queued, stalled on a full socket, or held by an
        // application that never releases it must not own a slot indefinitely.
        MalHttpRequestEndCallback callback = c->request_end_callback;
        void *data = c->request_data;
        c->request_data_callback = nullptr;
        c->request_end_callback = nullptr;
        c->request_data = nullptr;
        c->in_handler = true;
        if (callback != nullptr) callback(data, true);
        c->in_handler = false;
        if (c->close_pending) {
            conn_close(c);
            return false;
        }
        if (!c->response_finished || !c->request_released) return true;
        if (!c->keep_alive || c->server->closing) {
            conn_close(c);
            return false;
        }
        conn_stream_reset_request(c);
        conn_arm_keep_alive_timeout(c);
        return true;
    }
    return true;
}

/* Continue on the next reactor turn without waiting for readiness. */
static bool conn_defer_read(MalHttpConn *c) {
    if (c->tls_selecting) return true;
    if (c->read_op.active) (void) mal_reactor_cancel_op(conn_reactor(c), &c->read_op);
    c->read_op.fd = c->fd;
    c->read_op.interest = MAL_IO_READ;
    c->read_op.waker = (MalWaker) {.fn = conn_read_cb, .data = c};
    return mal_reactor_defer_op(conn_reactor(c), &c->read_op);
}

static void conn_process_stream(MalHttpConn *c) {
    if (!c->codec_initialized || c->client_error_status != 0) return;
    usize turn = 0;
    for (;;) {
        // A decoded event costs no reads, so it is delivered past the turn budget
        // too. Left in the codec, it would wait for bytes a finished peer never sends.
        MalHttpCodecEventKind pending = mal_http_codec_event(&c->codec);
        if (pending != MAL_HTTP_CODEC_EVENT_NONE) {
            // The codec can diagnose a pipelined head using the bytes that are already
            // staged. A valid head waits here until the earlier response releases it.
            if (pending == MAL_HTTP_CODEC_EVENT_HEAD && c->request_message_complete) {
                conn_wait_response(c);
                return;
            }
            if (!conn_stream_handle_event(c)) return;
            continue;
        }
        if (c->upgrade_pending || (c->upgrade_accepted && c->request_message_complete)) return;
        if (turn >= MAL_HTTP_READ_TURN) break;
        if (c->request_message_complete) {
            if ((c->rpos == c->rlen && !(c->read_ended && c->pipeline_head_started))
                || c->server->client_error == nullptr || (!c->keep_alive && !c->read_ended)) {
                conn_wait_response(c);
                return;
            }
            c->pipeline_head_started = true;
        }
        if (c->request_autoread && c->request_stream_open && !c->request_discard
            && c->request_read_credit < MAL_HTTP_READ_CREDIT_MAX) {
            c->request_read_credit = MAL_HTTP_READ_CREDIT_MAX;
        }
        bool body_blocked = c->request_stream_open && c->request_has_body
            && !c->request_discard && c->request_read_credit == 0;
        // Completion carries no body bytes and cannot require another read credit. A body
        // the application holds back still stages up to a read turn, so a peer's reset
        // closes the connection then rather than at its next write.
        if (body_blocked && !c->codec.complete_pending) {
            if (!c->read_ended && c->rlen - c->rpos < MAL_HTTP_READ_TURN && !c->read_op.active
                && !conn_arm_read(c)) {
                conn_close(c);
            }
            return;
        }

        usize executed = c->rpos;
        usize supplied = c->rlen - executed;
        if (supplied > MAL_HTTP_CODEC_BODY_MAX) supplied = MAL_HTTP_CODEC_BODY_MAX;
        if (supplied > MAL_HTTP_READ_TURN - turn) {
            supplied = MAL_HTTP_READ_TURN - turn;
        }
        if (c->request_stream_open && c->request_has_body
            && !c->request_discard && supplied > c->request_read_credit) {
            supplied = c->request_read_credit;
        }
        usize consumed = 0;
        MalHttpCodecResult result = mal_http_codec_execute(
            &c->codec, (const byte *) c->rbuf + executed, supplied, &consumed);
        if (consumed > supplied) {
            conn_stream_error(c);
            return;
        }
        if (result == MAL_HTTP_CODEC_ERROR) {
            conn_parse_error(c, executed);
            return;
        }
        conn_consume_read(c, consumed);
        turn += consumed;
        if (result == MAL_HTTP_CODEC_EVENT) continue;
        if (consumed > 0) continue;
        if (c->read_ended) {
            result = mal_http_codec_finish(&c->codec);
            if (result == MAL_HTTP_CODEC_ERROR) {
                // The socket belongs to the application once it took the upgrade, so its
                // end is no failed request, even within the request's body.
                if (c->upgrade_accepted) conn_read_abandoned(c);
                else conn_end_error(c);
                return;
            }
            if (result == MAL_HTTP_CODEC_EVENT) continue;
            if (c->request_message_complete) {
                conn_wait_response(c);
                return;
            }
            conn_close(c);
            return;
        }
        if (!c->read_op.active && !conn_arm_read(c)) conn_close(c);
        return;
    }
    // The turn budget ran out. Buffered bytes and a completion the codec still holds
    // continue next turn instead of on readiness, which a peer that has sent
    // everything never signals again.
    if (c->rlen > c->rpos || c->codec.complete_pending) {
        if (!conn_defer_read(c)) conn_close(c);
    } else if (!c->read_ended && !c->read_op.active && !conn_arm_read(c)) {
        conn_close(c);
    }
}

/* Writes queued ciphertext; false with errno EAGAIN while the socket is full. */
static bool conn_tls_flush(MalHttpConn *c) {
    for (;;) {
        if (c->tls_out == nullptr) {
            if (mal_tls_client_wants_write(c->tls) <= 0) return true;
            c->tls_out = malloc(MAL_HTTP_WRITE_TURN);
            if (c->tls_out == nullptr) {
                errno = ENOMEM;
                return false;
            }
            usize produced = 0;
            if (mal_tls_client_write_ciphertext(c->tls, c->tls_out, MAL_HTTP_WRITE_TURN, &produced)
                != MAL_TLS_STATUS_OK) {
                errno = EPROTO;
                return false;
            }
            c->tls_out_length = produced;
            c->tls_out_offset = 0;
        }
        while (c->tls_out_offset < c->tls_out_length) {
            ssize_t n = mal_net_write(c->fd, c->tls_out + c->tls_out_offset,
                c->tls_out_length - c->tls_out_offset);
            if (n > 0) {
                conn_refresh_inactivity_timeout(c);
                c->tls_out_offset += (usize) n;
                continue;
            }
            if (n < 0 && errno == EINTR) continue;
            if (n == 0) errno = EIO;
            return false;
        }
        free(c->tls_out);
        c->tls_out = nullptr;
        c->tls_out_length = 0;
        c->tls_out_offset = 0;
    }
}

/* Flushes, arming the write op when the socket is full; false after closing. */
static bool conn_tls_drain(MalHttpConn *c) {
    if (conn_tls_flush(c)) return true;
    if (errno == EAGAIN || errno == EWOULDBLOCK) {
        if (c->close_idle_after_write || (!c->write_op.active && !conn_arm_write(c))) conn_close(c);
        return false;
    }
    conn_close_io_failed(c, "write");
    return false;
}

static ssize_t conn_tls_hello_read(MalHttpConn *c) {
    if (c->tls_selecting) {
        errno = EAGAIN;
        return -1;
    }
    byte cipher[16384];
    ssize_t n = read(c->fd, cipher, sizeof(cipher));
    if (n <= 0) return n;
    conn_refresh_inactivity_timeout(c);
    if (mal_tls_acceptor_read(c->tls_acceptor, cipher, (usize) n) != MAL_TLS_STATUS_OK) {
        c->tls_error = EPROTO;
        errno = EPROTO;
        return -1;
    }
    byte name[256];
    intptr_t length = mal_tls_acceptor_server_name(c->tls_acceptor, name, sizeof(name));
    errno = EAGAIN;
    if (length == -2) return -1;
    c->tls_selecting = true;
    usize copied = length > 0 ? ((usize) length < sizeof(name) ? (usize) length : sizeof(name)) : 0;
    c->server->tls_hello(c->server->tls_data, c, length >= 0 ? name : nullptr, copied);
    errno = EAGAIN;
    return -1;
}

static ssize_t conn_tls_read(MalHttpConn *c, char *out, usize length) {
    if (c->tls_acceptor != nullptr) return conn_tls_hello_read(c);
    for (;;) {
        usize total = 0;
        while (total < length) {
            usize produced = 0;
            if (mal_tls_client_read_plaintext(c->tls, (byte *) out + total, length - total, &produced)
                != MAL_TLS_STATUS_OK) {
                errno = EPROTO;
                return -1;
            }
            if (produced == 0) break;
            total += produced;
        }
        c->tls_maybe_buffered = total == length;
        if (total > 0) return (ssize_t) total;
        if (mal_tls_client_peer_closed(c->tls)) return 0;
        byte cipher[16384];
        const byte *input = cipher;
        usize available;
        if (c->tls_pending != nullptr) {
            input = c->tls_pending + c->tls_pending_offset;
            available = c->tls_pending_length - c->tls_pending_offset;
        } else {
            ssize_t n = read(c->fd, cipher, sizeof(cipher));
            if (n <= 0) return n;
            conn_refresh_inactivity_timeout(c);
            available = (usize) n;
        }
        usize consumed = 0;
        int status = mal_tls_client_read_ciphertext(c->tls, input, available, &consumed);
        if (status < 0 || consumed == 0 || consumed > available) {
            (void) conn_tls_flush(c); // Send the alert before closing.
            c->tls_error = EPROTO;
            errno = EPROTO;
            return -1;
        }
        if (c->tls_pending != nullptr) {
            c->tls_pending_offset += consumed;
            if (consumed == available) {
                free(c->tls_pending);
                c->tls_pending = nullptr;
            }
        } else if (consumed < available) {
            c->tls_pending_length = available - consumed;
            c->tls_pending_offset = 0;
            c->tls_pending = malloc(c->tls_pending_length);
            if (c->tls_pending == nullptr) { errno = ENOMEM; return -1; }
            memcpy(c->tls_pending, input + consumed, c->tls_pending_length);
        }
        bool flushed = conn_tls_flush(c);
        if (!c->tls_secure && mal_tls_client_is_handshaking(c->tls) == 0) {
            c->tls_secure = true;
            conn_refresh_inactivity_timeout(c);
            if (c->server->tls_callback != nullptr) {
                c->server->tls_callback(c->server->tls_data, c, 0);
            }
        }
        if (!flushed) {
            if (errno != EAGAIN && errno != EWOULDBLOCK) return -1;
            if (!c->write_op.active && !conn_arm_write(c)) return -1;
        }
    }
}

static ssize_t conn_tls_writev(MalHttpConn *c, const struct iovec *iov, int count) {
    if (!conn_tls_flush(c)) return -1;
    usize total = 0;
    for (int i = 0; i < count; i++) {
        usize consumed = 0;
        if (mal_tls_client_write_plaintext(c->tls, iov[i].iov_base, iov[i].iov_len, &consumed)
            != MAL_TLS_STATUS_OK) {
            errno = EPROTO;
            return -1;
        }
        total += consumed;
        if (consumed < iov[i].iov_len) break;
    }
    if (!conn_tls_flush(c) && errno != EAGAIN && errno != EWOULDBLOCK) return -1;
    if (total == 0) {
        errno = EAGAIN;
        return -1;
    }
    return (ssize_t) total;
}

static void conn_tls_free(MalHttpConn *c) {
    free(c->tls_pending);
    mal_tls_client_free(&c->tls);
    mal_tls_acceptor_free(&c->tls_acceptor);
}

/* Moves the session and the records on either side of it. False leaves the connection as it was. */
static bool conn_tls_detach(MalHttpConn *c, MalNetTransfer *transfer) {
    usize input = c->tls_pending == nullptr ? 0 : c->tls_pending_length - c->tls_pending_offset;
    if (input > 0) {
        if ((transfer->input = malloc(input)) == nullptr) return false;
        memcpy(transfer->input, c->tls_pending + c->tls_pending_offset, input);
        transfer->input_length = input;
    }
    if (c->tls_out != nullptr) {
        usize output = c->tls_out_length - c->tls_out_offset;
        memmove(c->tls_out, c->tls_out + c->tls_out_offset, output);
        transfer->output = c->tls_out;
        transfer->output_length = output;
    }
    free(c->tls_pending);
    transfer->tls = c->tls;
    c->tls_pending = c->tls_out = nullptr;
    c->tls = nullptr;
    return true;
}

static int conn_tls_start(MalHttpServer *server, MalHttpConn *c) {
    return server->tls_hello != nullptr
        ? mal_tls_acceptor_create(&c->tls_acceptor)
        : mal_tls_server_create(server->tls_config, &c->tls);
}

static const MalHttpServerTls server_tls = {
    .config_free = mal_tls_server_config_free,
    .conn_free = conn_tls_free,
    .detach = conn_tls_detach,
    .conn_start = conn_tls_start,
    .read = conn_tls_read,
    .writev = conn_tls_writev,
    .drain = conn_tls_drain,
    .send_close_notify = mal_tls_client_send_close_notify,
};

static ssize_t conn_read(MalHttpConn *c, char *out, usize length) {
    bool secure = c->tls != nullptr || c->tls_acceptor != nullptr;
    ssize_t count = secure ? c->server->tls->read(c, out, length) : read(c->fd, out, length);
    if (count <= 0) return count;
    c->bytes_read += (usize) count;
    if (!secure) conn_refresh_inactivity_timeout(c);
    return count;
}

static ssize_t conn_writev(MalHttpConn *c, const struct iovec *iov, int count) {
    ssize_t written = c->tls != nullptr ? c->server->tls->writev(c, iov, count) : mal_net_writev(c->fd, iov, count);
    if (written <= 0) return written;
    c->bytes_written += (usize) written;
    if (c->tls == nullptr) conn_refresh_inactivity_timeout(c);
    return written;
}

static void conn_read_cb(void *data) {
    MalHttpConn *c = data;
    usize turn = 0;

    // A short read can yield to the codec: level-triggered re-arming still
    // reports unread bytes. Full staging buffers wait for codec read credit.
    bool first_read = true;
    while (turn < MAL_HTTP_READ_TURN) {
        if (c->rlen == c->rcap) conn_compact_read(c);
        if (c->rlen == c->rcap && c->rcap < MAL_HTTP_READ_TURN) {
            usize ncap = c->rcap * 2;
            if (ncap > MAL_HTTP_READ_TURN) ncap = MAL_HTTP_READ_TURN;
            char *nbuf = realloc(c->rbuf, ncap);
            if (nbuf == nullptr) {
                conn_close(c);
                return;
            }
            c->rbuf = nbuf;
            c->rcap = ncap;
        }
        usize available = c->rcap - c->rlen;
        if (available > MAL_HTTP_READ_TURN - turn) {
            available = MAL_HTTP_READ_TURN - turn;
        }
        if (available == 0) break;
        ssize_t n = conn_read(c, c->rbuf + c->rlen, available);
        if (n > 0) {
            usize count = (usize) n;
            if (first_read) c->read_start = c->rlen;
            first_read = false;
            if (c->timeout_phase == MAL_HTTP_TIMEOUT_KEEP_ALIVE) {
                conn_arm_headers_timeout(c);
                conn_refresh_inactivity_timeout(c);
            }
            c->rlen += count;
            turn += count;
            if (count < available) break;
            continue;
        }
        if (n == 0) { // peer finished its request side
            c->read_ended = true;
            c->keep_alive = false;
            break;
        }
        if (errno == EINTR) continue;
        if (errno == EAGAIN || errno == EWOULDBLOCK) {
            break;
        }
        conn_close_io_failed(c, "read");
        return;
    }

    // The application got this connection with its failed request.
    if (c->client_error_status != 0) conn_read_abandoned(c);
    else conn_process_stream(c);
}

/* Sends up to `available` bytes of the queue in one call; the result is writev()'s. */
static ssize_t conn_send_queued(MalHttpConn *c, usize available) {
    struct iovec iov[MAL_HTTP_WRITE_IOV];
    int iov_count = 0;
    for (MalHttpWireWrite *cursor = c->write_head;
         cursor != nullptr && cursor != c->held_head && available > 0
         && iov_count < MAL_HTTP_WRITE_IOV;
         cursor = cursor->next) {
        byte *parts[] = {
            cursor->prefix + cursor->prefix_offset,
            cursor->bytes == nullptr ? nullptr : cursor->bytes + cursor->offset,
            cursor->suffix + cursor->suffix_offset,
        };
        usize lengths[] = {
            cursor->prefix_length - cursor->prefix_offset,
            cursor->length - cursor->offset,
            cursor->suffix_length - cursor->suffix_offset,
        };
        for (int part = 0;
             part < 3 && available > 0 && iov_count < MAL_HTTP_WRITE_IOV;
             part++) {
            usize length = lengths[part] > available ? available : lengths[part];
            if (length == 0) continue;
            iov[iov_count++] = (struct iovec) {
                .iov_base = parts[part],
                .iov_len = length,
            };
            available -= length;
        }
    }
    ssize_t n = conn_writev(c, iov, iov_count);
    usize count = n > 0 ? (usize) n : 0;
    for (MalHttpWireWrite *cursor = c->write_head;
         cursor != nullptr && count > 0; cursor = cursor->next) {
        usize prefix = cursor->prefix_length - cursor->prefix_offset;
        usize consumed = prefix > count ? count : prefix;
        cursor->prefix_offset += consumed;
        count -= consumed;

        usize body = cursor->length - cursor->offset;
        consumed = body > count ? count : body;
        cursor->offset += consumed;
        if (cursor->plain_length > 0) c->queued_plain_bytes -= consumed;
        count -= consumed;

        usize suffix = cursor->suffix_length - cursor->suffix_offset;
        consumed = suffix > count ? count : suffix;
        cursor->suffix_offset += consumed;
        count -= consumed;
    }
    return n;
}

static void conn_write_cb(void *data) {
    MalHttpConn *c = data;
    usize turn = 0;
    if (c->tls != nullptr && !c->server->tls->drain(c)) return;
    while (c->write_head != nullptr && c->write_head != c->held_head) {
        MalHttpWireWrite *write = c->write_head;
        if (write->prefix_offset == write->prefix_length
            && write->offset == write->length
            && write->suffix_offset == write->suffix_length) {
            // A response is complete only once its records have reached the socket.
            if (c->tls != nullptr && !c->server->tls->drain(c)) return;
            c->write_head = write->next;
            if (c->write_head == nullptr) c->write_tail = nullptr;
            bool final = write->final;
            bool notify = write->notify;
            bool raw = write->raw;
            u64 token = write->token;
            conn_wire_write_free(write);
            if (notify && raw && c->raw_write_callback != nullptr) {
                c->raw_write_callback(c->raw_write_data, token);
            } else if (notify && !raw && c->write_callback != nullptr) {
                /* The response queues its next writes here, so the socket keeps its
                 * write interest while the response has bytes left, as libuv's queue
                 * holds a whole Node write. Writes that refill a drained queue start
                 * the next turn, with its full first send. */
                bool drained = c->write_head == nullptr;
                c->acknowledging = true;
                c->write_callback(c->write_data, token);
                c->acknowledging = false;
                if (drained && !final && c->write_head != nullptr) break;
            }
            if (!final) continue;
            if (c->client_error_default) {
                conn_close(c);
                return;
            }

            c->response_started = false;
            c->response_chunked = false;
            c->response_ended = false;
            c->response_remaining = 0;
            c->response_finished = true;
            if (c->response_trailers != nullptr) mal_http_conn_set_response_trailers(c, nullptr, 0);
            MalHttpResponseCompleteCallback response_callback = c->response_callback;
            void *response_data = c->response_data;
            c->response_callback = nullptr;
            c->response_data = nullptr;
            c->write_callback = nullptr;
            c->write_data = nullptr;
            c->in_handler = true;
            if (response_callback != nullptr) response_callback(response_data, MAL_HTTP_RESPONSE_SENT, (MalHttpSocketFailure) {0});
            c->in_handler = false;
            if (c->close_pending) {
                conn_close(c);
                return;
            }
            if (c->client_error_status != 0) continue;
            // A response may finish before its request body. Even when the peer
            // asked for Connection: close, keep the read side alive until the
            // application consumes or discards the declared body; closing here
            // races a client that submits the remainder from its response
            // callback.
            if (!c->request_message_complete) {
                // A client that was never told to continue has no body to send.
                if (c->continue_pending) {
                    conn_close(c);
                    return;
                }
                conn_process_stream(c);
                return;
            }
            if (!c->request_released) return;
            if (!c->keep_alive || c->server->closing) {
                conn_close(c);
                return;
            }
            conn_stream_reset_request(c);
            conn_arm_keep_alive_timeout(c);
            conn_process_stream(c);
            return;
        }

        if (turn >= MAL_HTTP_WRITE_TURN) break;
        // Let the first send try the queued HTTP response in one call. The byte
        // budget then yields before a second large send on this connection.
        usize available = MAL_HTTP_WRITE_TURN - turn;
        if (turn == 0 && c->tls == nullptr)
            available = !write->raw && c->response_started ? INT32_MAX : MAL_HTTP_WRITE_MAX;
        ssize_t n = conn_send_queued(c, available);
        if (n > 0) {
            turn += (usize) n;
            continue;
        }
        if (n < 0 && errno == EINTR) continue;
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            if (c->client_error_default || c->close_idle_after_write) {
                conn_close(c);
                return;
            }
            if (!conn_arm_write(c)) { // socket buffer full: finish later
                conn_close(c);
            }
            return;
        }
        if (n == 0) errno = EIO;
        conn_close_io_failed(c, "write");
        return;
    }
    if (c->close_idle_after_write) {
        conn_close(c);
        return;
    }
    if (c->write_head == nullptr && c->end_after_flush) {
        conn_end_flushed(c);
        return;
    }
    // A turn that ends with writes queued continues from write readiness, keeping the
    // socket's write interest.
    if (c->write_head != nullptr && c->write_head != c->held_head && !c->write_op.active
        && !conn_arm_write(c)) {
        conn_close(c);
    }
}

static void server_accept_cb(void *data);

static void server_arm_accept(MalHttpServer *server) {
    MalReactor *reactor = &mal_host(server->vm)->reactor;
    server->accept_op.fd = server->listen_fd;
    server->accept_op.interest = MAL_IO_READ;
    server->accept_op.waker = (MalWaker) {.fn = server_accept_cb, .data = server};
    if (!mal_reactor_add_op(reactor, &server->accept_op)) {
        (void) mal_reactor_cancel_op(reactor, &server->accept_op);
        mal_net_close(server->listen_fd);
        server->listen_fd = -1;
    }
}

static void server_accept_resume(void *data) {
    server_arm_accept(data);
}

static void server_accept_cb(void *data) {
    MalHttpServer *server = data;

    if (server->closing) {
        return;
    }

    // Drain the backlog (one-shot: accept until EAGAIN), then re-arm.
    for (;;) {
        int fd = mal_net_accept(server->listen_fd);
        if (fd < 0) {
            i64 backoff_ns = mal_net_accept_backoff_ns(errno, server->accept_backoff_ns);
            if (backoff_ns == 0) break;
            server->accept_backoff_ns = backoff_ns;
            server->accept_backoff.waker = (MalWaker) {.fn = server_accept_resume, .data = server};
            MalReactor *reactor = &mal_host(server->vm)->reactor;
            mal_reactor_rearm_timer(reactor, &server->accept_backoff,
                mal_reactor_loop_now_ns(reactor) + backoff_ns);
            return;
        }
        server->accept_backoff_ns = 0;
        if (server->connection_count >= server->max_connections) {
            mal_net_close(fd);
            continue;
        }
        MalHttpConn *c = calloc(1, sizeof(MalHttpConn));
        if (c == nullptr) {
            mal_net_close(fd);
            continue;
        }
        c->vm = server->vm;
        c->fd = fd;
        c->rbuf = malloc(MAL_HTTP_RBUF_INIT);
        if (c->rbuf == nullptr) {
            mal_net_close(fd);
            free(c);
            continue;
        }
        c->rcap = MAL_HTTP_RBUF_INIT;
        c->rlen = 0;
        c->server = server;
        c->timeout.heap_index = -1;
        c->inactivity_timeout.heap_index = -1;
        c->inactivity_timeout_ms = server->inactivity_timeout_ms;
        if (!mal_http_codec_init(&c->codec, HTTP_REQUEST)) {
            mal_net_close(fd);
            free(c->rbuf);
            free(c);
            continue;
        }
        c->codec_initialized = true;
        mal_http_codec_set_max_header_size(&c->codec, server->max_header_size);
        mal_http_codec_set_max_header_fields(&c->codec, server->max_header_fields);
        if (server->tls != nullptr && server->tls->conn_start(server, c) != MAL_TLS_STATUS_OK) {
            mal_http_codec_free(&c->codec);
            mal_net_close(fd);
            free(c->rbuf);
            free(c);
            continue;
        }
        c->next = server->connections;
        server->connections = c;
        server->connection_count++;
        if (server->accept_callback != nullptr) server->accept_callback(server->accept_data, c);
        conn_arm_headers_timeout(c);
        conn_refresh_inactivity_timeout(c);
        if (!conn_arm_read(c)) {
            conn_close(c);
        }
    }

    server_arm_accept(server);
}

MalHttpServer *mal_http_server_start_address(
    MalVm *vm, const struct sockaddr *address, socklen_t length, int backlog, bool ipv6_only,
    MalHttpServerStreamHandler stream_handler, void *handler_data) {
    if (stream_handler == nullptr) return nullptr;
    int fd = mal_net_listen_address(address, length, backlog, ipv6_only);
    if (fd < 0) {
        return nullptr;
    }
    MalHttpServer *server = calloc(1, sizeof(MalHttpServer));
    if (server == nullptr) {
        mal_net_close(fd);
        return nullptr;
    }
    server->vm = vm;
    server->listen_fd = fd;
    server->accept_backoff.heap_index = -1;
    server->stream_handler = stream_handler;
    server->handler_data = handler_data;
    server->headers_timeout_ns = server_timeout_ns(0, MAL_HTTP_DEFAULT_HEADERS_TIMEOUT_MS);
    server->request_timeout_ns = server_timeout_ns(0, MAL_HTTP_DEFAULT_REQUEST_TIMEOUT_MS);
    server->keep_alive_timeout_ns = server_timeout_ns(
        0, MAL_HTTP_DEFAULT_KEEP_ALIVE_TIMEOUT_MS);
    server->max_connections = MAL_HTTP_DEFAULT_MAX_CONNECTIONS;
    server->max_header_fields = MAL_HTTP_DEFAULT_MAX_HEADER_FIELDS;
    server->accept_op.fd = fd;
    server->accept_op.interest = MAL_IO_READ;
    server->accept_op.waker = (MalWaker) {.fn = server_accept_cb, .data = server};
    if (!mal_reactor_add_op(&mal_host(vm)->reactor, &server->accept_op)) {
        mal_net_close(fd);
        free(server);
        return nullptr;
    }
    MalHost *host = mal_host(vm);
    server->next = host->http_servers;
    host->http_servers = server;
    host->http_servers_exit = servers_send_before_exit;
    return server;
}

/* Transport smoke-test handler: echoes the request line so the accept → parse →
 * respond → keep-alive loop can be driven by a real HTTP client without a VM. */
static void server_fixed_handler(
    void *data, MalVm *vm, MalHttpConn *conn, const MalHttpCodecHead *head) {
    (void) data;
    (void) vm;
    char msg[512];
    int n = snprintf(
        msg, sizeof(msg), "Maligator: %.*s %.*s\n",
        (int) head->method_length, (const char *) mal_http_codec_head_method(head),
        (int) head->target_length, (const char *) mal_http_codec_head_target(head));
    mal_http_conn_respond(conn, 200, "OK", nullptr, 0, msg, n > 0 ? (usize) n : 0);
}

MalHttpServer *mal_http_server_start(MalVm *vm, const char *host, u16 port) {
    return mal_http_server_start_stream_handler(vm, host, port, 128, false, server_fixed_handler, nullptr);
}

MalHttpServer *mal_http_server_start_stream_handler(
    MalVm *vm,
    const char *host,
    u16 port,
    int backlog,
    bool ipv6_only,
    MalHttpServerStreamHandler handler,
    void *data) {
    struct sockaddr_storage address;
    socklen_t length;
    const char *numeric_host = host == nullptr || host[0] == '\0' ? "0.0.0.0" : host;
    if (!mal_net_parse_ip(numeric_host, port, &address, &length)) { errno = EINVAL; return nullptr; }
    return mal_http_server_start_address(vm, (const struct sockaddr *) &address, length, backlog, ipv6_only,
        handler, data);
}

bool mal_http_server_configure_limits(
    MalHttpServer *server, const MalHttpServerLimits *limits) {
    if (server == nullptr || limits == nullptr || server->closing) {
        return false;
    }
    server->headers_timeout_ns = server_timeout_ns(
        limits->headers_timeout_ms, MAL_HTTP_DEFAULT_HEADERS_TIMEOUT_MS);
    server->request_timeout_ns = server_timeout_ns(
        limits->request_timeout_ms, MAL_HTTP_DEFAULT_REQUEST_TIMEOUT_MS);
    server->keep_alive_timeout_ns = server_timeout_ns(
        limits->keep_alive_timeout_ms, MAL_HTTP_DEFAULT_KEEP_ALIVE_TIMEOUT_MS);
    server->max_connections = limits->max_connections == 0
        ? MAL_HTTP_DEFAULT_MAX_CONNECTIONS : limits->max_connections;
    server->max_header_size = limits->max_header_size;
    server->max_header_fields = limits->max_header_fields == 0
        ? MAL_HTTP_DEFAULT_MAX_HEADER_FIELDS : limits->max_header_fields;
    return true;
}

bool mal_http_server_set_tls(
    MalHttpServer *server, MalTlsServerConfig *config,
    MalHttpServerTlsCallback callback, void *data) {
    if (server == nullptr || server->tls_config != nullptr) return false;
    server->tls_config = config;
    server->tls = &server_tls;
    server->tls_callback = callback;
    server->tls_data = data;
    return true;
}

bool mal_http_server_replace_tls(MalHttpServer *server, MalTlsServerConfig *config) {
    if (server == nullptr || server->tls_config == nullptr || config == nullptr) return false;
    mal_tls_server_config_free(&server->tls_config);
    server->tls_config = config;
    return true;
}

const MalTlsClient *mal_http_conn_tls_session(const MalHttpConn *conn) {
    return conn == nullptr ? nullptr : conn->tls;
}

void mal_http_conn_tls_failure(const MalHttpConn *conn, char *out, usize capacity) {
    if (capacity == 0) return;
    out[0] = '\0';
    if (conn == nullptr || conn->tls == nullptr) return;
    intptr_t length = mal_tls_session_info(conn->tls, MAL_TLS_INFO_FAILURE, (uint8_t *) out, capacity - 1);
    out[length > 0 && (usize) length < capacity ? (usize) length : 0] = '\0';
}

void mal_http_server_set_tls_hello(MalHttpServer *server, MalHttpServerTlsHelloCallback callback) {
    if (server != nullptr) server->tls_hello = callback;
}

bool mal_http_conn_tls_select(MalHttpConn *c, const MalTlsServerConfig *config) {
    if (c == nullptr || c->tls_acceptor == nullptr || !c->tls_selecting) return false;
    if (config == nullptr) config = c->server->tls_config;
    int status = config == nullptr ? MAL_TLS_STATUS_INVALID_ARGUMENT
        : mal_tls_acceptor_accept(c->tls_acceptor, config, &c->tls);
    mal_tls_acceptor_free(&c->tls_acceptor);
    c->tls_selecting = false;
    if (status != MAL_TLS_STATUS_OK) {
        c->tls_error = EPROTO;
        conn_close(c);
        return false;
    }
    bool flushed = conn_tls_flush(c);
    if (!flushed && ((errno != EAGAIN && errno != EWOULDBLOCK) || (!c->write_op.active && !conn_arm_write(c)))) {
        conn_close(c);
        return false;
    }
    if (!c->read_op.active && !conn_arm_read(c)) {
        conn_close(c);
        return false;
    }
    return true;
}

void mal_http_conn_tls_mark_reported(MalHttpConn *conn) {
    if (conn != nullptr) conn->tls_secure = true;
}

bool mal_http_conn_is_tls(const MalHttpConn *conn) {
    return conn != nullptr && (conn->tls != nullptr || conn->tls_acceptor != nullptr);
}

u16 mal_http_server_port(const MalHttpServer *server) {
    return server == nullptr || server->listen_fd < 0
        ? 0 : mal_net_local_port(server->listen_fd);
}

bool mal_http_server_local_endpoint(const MalHttpServer *server, MalNetEndpoint *out) {
    return server != nullptr && server->listen_fd >= 0
        && mal_net_local_endpoint(server->listen_fd, out);
}

void mal_http_server_set_response_ended_probe(
    MalHttpServer *server, bool (*ended)(const void *response_data)) {
    server->response_ended_probe = ended;
}

static bool conn_is_idle(const MalHttpConn *c) {
    if (c->upgrade_accepted) return false;
    if (c->server->response_ended_probe != nullptr) {
        return !c->request_stream_open && !c->pipeline_head_started
            && c->codec.head == nullptr && c->client_error_status == 0
            && (c->response_callback == nullptr || c->server->response_ended_probe(c->response_data));
    }
    return !c->awaiting_response && c->write_head == nullptr && !c->response_started
        && !c->request_stream_open && !(c->request_message_complete && !c->request_released);
}

static void conn_close_idle(MalHttpConn *c) {
    if (c->write_head == c->held_head) {
        conn_close(c);
        return;
    }
    // Give end() one send attempt, even if an earlier partial write is waiting
    // for a peer that has stopped reading.
    c->close_idle_after_write = true;
    c->keep_alive = false;
    if (!mal_reactor_cancel_op(conn_reactor(c), &c->write_op) || !conn_defer_write(c))
        conn_close(c);
}

void mal_http_server_close(
    MalHttpServer *server, MalHttpServerCloseCallback callback, void *data) {
    if (server == nullptr || server->closing) {
        return;
    }
    server->closing = true;
    server->close_callback = callback;
    server->close_data = data;
    (void) mal_reactor_cancel_op(&mal_host(server->vm)->reactor, &server->accept_op);
    mal_reactor_cancel_timer(&mal_host(server->vm)->reactor, &server->accept_backoff);
    mal_net_close(server->listen_fd);
    server->listen_fd = -1;
    MalHttpConn *conn = server->connections;
    while (conn != nullptr) {
        MalHttpConn *next = conn->next;
        if (conn_is_idle(conn)) {
            if (server->connection_count == 1) {
                conn_close_idle(conn);
                return;
            }
            conn_close_idle(conn);
        }
        conn = next;
    }
    if (server->connection_count == 0) {
        server_finish_close(server);
    }
}

void mal_http_server_close_connections(MalHttpServer *server, bool idle_only) {
    if (server == nullptr) return;
    MalHttpConn *conn = server->connections;
    while (conn != nullptr) {
        MalHttpConn *next = conn->next;
        if (!idle_only || conn_is_idle(conn)) {
            bool finishes_server = server->closing && server->connection_count == 1;
            if (idle_only) conn_close_idle(conn);
            else mal_http_conn_abort(conn);
            if (finishes_server) return;
        }
        conn = next;
    }
}

void mal_http_server_stop(MalHttpServer *server) {
    mal_http_server_close(server, nullptr, nullptr);
}
