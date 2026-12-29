#include "http_client.h"

#include <arpa/inet.h>
#include <errno.h>
#include <netdb.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "host.h"
#include "http2.h"
#include "http_framing.h"
#include "net.h"
#include "tcp.h"
#include "dns.h"
#include "mal_tls.h"
#include "reactor.h"

#define MAL_HTTP_CLIENT_IO_TURN (64 * 1024)
#define MAL_HTTP_CLIENT_READ_INIT 4096
#define MAL_HTTP_CLIENT_READ_MAX (256 * 1024)
#define MAL_HTTP_CLIENT_WRITE_MAX (256 * 1024)
/* A request may flush its whole write queue in one writable turn. Slicing an upload
 * into IO_TURN pieces cost a reactor round trip per slice, which doubled the kernel
 * time of a loopback upload. */
#define MAL_HTTP_CLIENT_WRITE_TURN MAL_HTTP_CLIENT_WRITE_MAX
#define MAL_HTTP_CLIENT_WRITE_IOV 16
/* Plaintext encrypted before the records go out. Rustls refuses plaintext once 64 KiB
 * of records wait, so a batch stays well under that, and its records share one send. */
#define MAL_HTTP_CLIENT_TLS_BATCH (32 * 1024)
#define MAL_HTTP_CLIENT_TLS_FLUSH (64 * 1024)
#define MAL_HTTP_CLIENT_IDLE_MAX 16
#define MAL_HTTP_CLIENT_IDLE_NS 5000000000LL
// TCP keep-alive on pooled HTTP/2 connections: probe after this much silence,
// then every interval, and drop the connection after `count` missed probes.
#define MAL_HTTP2_KEEP_ALIVE_DELAY_S 60
#define MAL_HTTP2_KEEP_ALIVE_INTERVAL_S 15
#define MAL_HTTP2_KEEP_ALIVE_COUNT 4
/* A pooled connection silent this long may have lost its peer, so the next exchange
 * waits for a PING to come back before its stream opens, and moves to a new connection
 * when nothing arrives in time. Chromium's session health check uses both intervals. */
#define MAL_HTTP2_PING_IDLE_NS 10000000000LL
#define MAL_HTTP2_PING_TIMEOUT_NS 10000000000LL
// Receive windows sized for throughput on high-latency links; each stream still
// buffers at most its window while its consumer withholds read credit.
#define MAL_HTTP2_STREAM_WINDOW (1024 * 1024)
#define MAL_HTTP2_CONNECTION_WINDOW (16 * 1024 * 1024)
// Uploads stop framing while this much output waits for the transport, so a large
// peer window cannot turn the session buffer into an unbounded copy of the body.
#define MAL_HTTP2_OUTPUT_HIGH (64 * 1024)

typedef struct MalHttpClientWireWrite {
    byte prefix[32];
    usize prefix_length;
    usize prefix_offset;
    byte *bytes;
    usize length;
    usize offset;
    byte suffix[8];
    usize suffix_length;
    usize suffix_offset;
    /* What the application handed over, which completion reports; zero keeps a write out of
     * the queued bytes. */
    usize plain_length;
    u64 token;
    MalHostHandle raw_operation;
    bool notify;
    bool end_stream;
    // The caller owns `bytes` and keeps them until the write completes or the exchange
    // ends; the transport never frees or hands them on.
    bool borrowed;
    struct MalHttpClientWireWrite *next;
} MalHttpClientWireWrite;

typedef struct MalHttpClientDns MalHttpClientDns;

typedef struct MalHttpClient {
    MalHost *host;
    MalHostHandle operation;
    int fd;
    MalHttpClientDns *resolution;
    MalNetAddress *connect_addresses;
    usize address_count;
    MalHttpConnectFailure *attempts;
    bool awaiting_addresses;
    MalTimer attempt_timer;
    u32 attempt_timeout_ms;
    usize next_address;
    bool tls_read_retry;
    const char *tls_error;
    MalHttpClientFailure tls_failure;
    const struct MalHttpClientTls *tls_operations;
    /* Set while the exchange starts: reuse matches by it, and only an exchange that needs a
     * connection of its own creates `tls` from it. */
    MalTlsClientConfig *tls_config;
    MalTlsClient *tls;
    byte *tls_input;
    usize tls_input_length;
    usize tls_input_offset;
    byte *tls_ciphertext;
    usize tls_ciphertext_length;
    usize tls_ciphertext_offset;
    MalOp read_op;
    MalOp write_op;
    // An Agent socket's inactivity deadline, or a standalone exchange's current phase deadline.
    MalTimer timeout;
    i64 timeout_ns;
    MalHttpClientDeadlines deadlines;
    MalHttpClientDeadline deadline;

    MalHttpCodec codec;
    byte *read_buffer;
    usize read_length;
    usize read_offset;
    usize read_capacity;
    usize read_credit;

    MalHttpClientWireWrite *write_head;
    MalHttpClientWireWrite *write_tail;
    usize queued_plain_bytes;
    i64 request_remaining;
    byte *request_trailers;
    usize request_trailers_length;

    bool connecting;
    bool notify_secure;
    bool awaiting_identity;
    bool read_ended;
    bool read_failed;
    int read_error;
    // A connect that failed before the operation went live, reported from the timer.
    int connect_error;
    bool request_chunked;
    bool request_final_queued;
    bool request_complete;
    bool response_head_seen;
    bool response_has_body;
    bool response_complete;
    bool response_waiting_for_credit;
    bool unref_when_read_blocked;
    bool head_request;
    /* Every answer to an Agent's CONNECT request ends HTTP's part of the connection. */
    bool connect_request;
    /* Such an answer or an accepted upgrade arrived. The bytes after its head are not HTTP's,
     * so nothing is parsed or read until mal_http_agent_detach or a cancel. */
    bool upgraded;
    bool retained_work;
    bool keep_alive;
    bool agent_managed;
    bool no_delay;
    struct {
        MalNetKeepAlive options;
        bool applied;
    } tcp_keep_alive;
    MalHttpAgentSocket *socket;
    bool supplied_stream;
    /* The stream's owner has the first queued write and has not reported it written. */
    bool stream_writing;
    char *local_address;
    bool response_reusable;
    char *host_name;
    u16 port;
    struct MalHttpClient *next;

    // A TLS exchange that offered h2 checks the negotiated protocol once the
    // handshake ends. Over HTTP/2 the connection owns the transport and this
    // exchange is one stream; `h2_stream` stays 0 until its head is framed.
    bool h2_offered;
    bool h2_remote_ended;
    u32 h2_stream;
    struct MalHttp2Connection *h2;
    struct MalHttpClient *h2_next;
    // An exchange that offered h2 to an origin another exchange is already
    // connecting to waits for that handshake instead of opening its own
    // connection. `h2_leader` is the exchange it waits on and `h2_followers`
    // a leader's waiters, linked through `h2_next`.
    bool h2_parked;
    struct MalHttpClient *h2_leader;
    struct MalHttpClient *h2_followers;
    // Start order, so exchanges that share a connection open streams first come first served.
    u64 sequence;
    // Received DATA events waiting for read credit, oldest first.
    MalH2Event *h2_body;
    MalH2Event *h2_body_tail;
    usize h2_body_offset;
} MalHttpClient;

typedef struct MalHttpClientTls {
    typeof(mal_tcp_tls_create_client_config) *create_config;
    typeof(mal_tls_client_from_config) *from_config;
    typeof(mal_tls_client_config_free) *free_config;
    typeof(mal_tls_client_free) *free;
    typeof(mal_tls_client_can_reuse) *can_reuse;
    typeof(mal_tls_client_config_reuses) *config_reuses;
    typeof(mal_tls_client_is_handshaking) *is_handshaking;
    typeof(mal_tls_session_info) *session_info;
    void (*pending_session)(MalHttpClient *, MalHttpClientProgress *);
    bool (*clean)(MalHttpClient *);
    int (*flush)(MalHttpClient *);
    ssize_t (*read)(MalHttpClient *, byte *, usize);
    ssize_t (*write)(MalHttpClient *, const byte *, usize);
    bool (*detach)(MalHttpClient *, MalNetTransfer *);
} MalHttpClientTls;

typedef struct MalHttpClientIdle {
    MalHttpClient transport;
    i64 expires_ns;
    void (*on_close)(void);
    struct MalHttpClientIdle *next;
} MalHttpClientIdle;

/* An HTTP/2 connection to one origin. The embedded transport has no operation:
 * every exchange keeps its own MalHttpClient as the operation owner and its own
 * work reference, so idle connections never hold the loop open. */
typedef struct MalHttp2Connection {
    MalHttpClient transport;
    MalH2Session *session;
    // Exchanges in start order, so queued requests open streams first come first served.
    MalHttpClient *clients;
    // Deferred servicing for exchange calls that must not re-enter the frame loop.
    MalTimer service_timer;
    // Retires the connection when the pool holds too many idle ones.
    MalTimer idle_timer;
    // Gives up on a peer that has not answered the PING sent on reuse.
    MalTimer ping_timer;
    // When the last exchange left, or 0 while exchanges use the connection.
    i64 idle_since;
    // When the peer last sent anything.
    i64 received_at;
    // Exchanges hold their streams until the peer answers the PING sent on reuse.
    bool ping_pending;
    // No new streams: a GOAWAY went either way, or the session or transport failed.
    bool closing;
    const char *error;
    struct MalHttp2Connection *next;
} MalHttp2Connection;

struct MalHttpClientDns {
    MalHost *host;
    MalHostHandle operation;
    MalHttpClient *client;
    MalHttpClientDns *next;
};

static MalHttpClientDns *client_resolutions;
static atomic_ullong client_sequence;

static void client_read_ready(void *data);
static void client_write_ready(void *data);
static bool client_finish_write(MalHttpClient *client, MalHttpClientWireWrite *write);
static void client_process_response(MalHttpClient *client);
static ssize_t client_transport_read(MalHttpClient *client, byte *bytes, usize length);
static bool client_negotiated_h2(MalHttpClient *client);
static void h2_adopt(MalHttpClient *client);
static void h2_detach(MalHttpClient *client);
static void h2_kick(MalHttp2Connection *conn);
static void h2_deliver(MalHttpClient *client);
static bool h2_join(MalHttpClient *client);
static void h2_release_followers(MalHttpClient *leader);
static void h2_unpark(MalHttpClient *client);

static bool client_tls_clean(MalHttpClient *client) {
    bool raw_pending = client->write_head != nullptr && client->write_head->raw_operation != 0;
    return client->tls_input_offset == client->tls_input_length && (raw_pending || client->tls_ciphertext == nullptr)
        && mal_tls_client_peer_closed(client->tls) == 0
        && mal_tls_client_is_handshaking(client->tls) == 0
        && mal_tls_client_has_pending_input(client->tls) == 0
        && (raw_pending || mal_tls_client_wants_write(client->tls) == 0);
}

static bool client_transport_clean(MalHttpClient *client) {
    byte probe;
    ssize_t count;
    do { count = client_transport_read(client, &probe, 1); } while (count < 0 && errno == EINTR);
    if (count >= 0 || (errno != EAGAIN && errno != EWOULDBLOCK)) return false;
    return client->tls == nullptr || client->tls_operations->clean(client);
}

static void client_release_tls(MalHttpClient *client) {
    if (client->tls != nullptr) client->tls_operations->free(&client->tls);
}

static bool client_tls_reuses(MalHttpClient *client, MalTlsClient *other) {
    if (other == nullptr) return false;
    if (client->tls != nullptr) return client->tls_operations->can_reuse(client->tls, other);
    return client->tls_config != nullptr && client->tls_operations->config_reuses(client->tls_config, other);
}

static bool client_matches_idle(MalHttpClient *client, MalHttpClientIdle *idle) {
    return idle->transport.port == client->port && strcmp(idle->transport.host_name, client->host_name) == 0
        && (client->tls_operations == nullptr ? idle->transport.tls == nullptr
                                              : client_tls_reuses(client, idle->transport.tls));
}

static void client_drop_writes(MalHttpClient *client) {
    while (client->write_head != nullptr) {
        MalHttpClientWireWrite *write = client->write_head;
        client->write_head = write->next;
        if (write->raw_operation != 0)
            mal_host_operation_cancel(&client->host->tasks, write->raw_operation);
        if (!write->borrowed) free(write->bytes);
        free(write);
    }
    client->write_tail = nullptr;
}

// A released request has finished its framed upload. Its socket can still own raw
// writes, including TLS records partially flushed to the descriptor.
static void client_transfer_writes(MalHttpClient *to, MalHttpClient *from) {
    mal_reactor_cancel_op(&from->host->reactor, &from->write_op);
    to->write_head = from->write_head;
    to->write_tail = from->write_tail;
    from->write_head = from->write_tail = nullptr;
    to->tls_ciphertext = from->tls_ciphertext;
    to->tls_ciphertext_length = from->tls_ciphertext_length;
    to->tls_ciphertext_offset = from->tls_ciphertext_offset;
    from->tls_ciphertext = nullptr;
}

static bool client_arm_write(MalHttpClient *client);

static void client_idle_unwatch(MalHttpClientIdle *idle) {
    MalOp *op = &idle->transport.read_op;
    mal_reactor_cancel_op(&idle->transport.host->reactor, op);
}

static void client_idle_ready(void *data) {
    MalHttpClientIdle *idle = data;
    client_idle_unwatch(idle);
    mal_reactor_cancel_op(&idle->transport.host->reactor, &idle->transport.write_op);
    client_drop_writes(&idle->transport);
    mal_net_close(idle->transport.fd);
    idle->transport.fd = -1;
    idle->on_close();
}

void mal_http_agent_idle_destroy(MalHttpClientIdle *idle) {
    if (idle->transport.fd < 0) return;
    client_idle_ready(idle);
}

bool mal_http_agent_idle_closed(MalHttpClientIdle *idle) {
    return idle->transport.fd < 0;
}

void mal_http_agent_idle_free(MalHttpClientIdle *idle) {
    if (idle == nullptr) return;
    if (idle->transport.socket != nullptr) mal_http_agent_socket_unbind(idle->transport.socket);
    client_idle_unwatch(idle);
    mal_reactor_cancel_op(&idle->transport.host->reactor, &idle->transport.write_op);
    mal_net_close(idle->transport.fd);
    client_drop_writes(&idle->transport);
    free(idle->transport.tls_ciphertext);
    client_release_tls(&idle->transport);
    free(idle->transport.tls_input);
    free(idle->transport.host_name);
    free(idle);
}

void mal_http_client_close_idle(MalHost *host) {
    if (host == nullptr) return;
    while (host->http_idle_clients != nullptr) {
        MalHttpClientIdle *idle = host->http_idle_clients;
        host->http_idle_clients = idle->next;
        mal_http_agent_idle_free(idle);
    }
}

/* Drops expired connections and those past the cap. Whether a connection is still clean is
 * probed only when it is about to be taken: probing the whole pool here cost every request a
 * read for each idle connection. */
static void client_idle_prune(MalHost *host) {
    MalHttpClientIdle **link = &host->http_idle_clients;
    i64 now = mal_reactor_now_ns();
    usize count = 0;
    while (*link != nullptr) {
        MalHttpClientIdle *idle = *link;
        if (idle->expires_ns <= now || count >= MAL_HTTP_CLIENT_IDLE_MAX) {
            *link = idle->next;
            mal_http_agent_idle_free(idle);
        } else { count++; link = &idle->next; }
    }
}

static void client_take_transport(MalHttpClient *client, MalHttpClientIdle *idle) {
    client_idle_unwatch(idle);
    client_release_tls(client);
    if (idle->transport.write_head != nullptr) client_transfer_writes(client, &idle->transport);
    if (idle->transport.socket != nullptr) mal_http_agent_socket_unbind(idle->transport.socket);
    client->no_delay = idle->transport.no_delay;
    client->tcp_keep_alive = idle->transport.tcp_keep_alive;
    client->fd = idle->transport.fd;
    client->tls = idle->transport.tls;
    client->tls_input = idle->transport.tls_input;
    client->tls_input_length = idle->transport.tls_input_length;
    client->tls_input_offset = idle->transport.tls_input_offset;
    idle->transport.fd = -1;
    idle->transport.tls = nullptr;
    idle->transport.tls_input = nullptr;
}

static bool client_idle_take(MalHttpClient *client) {
    client_idle_prune(client->host);
    MalHttpClientIdle **link = &client->host->http_idle_clients;
    while (*link != nullptr) {
        MalHttpClientIdle *idle = *link;
        if (!client_matches_idle(client, idle)) {
            link = &idle->next;
            continue;
        }
        *link = idle->next;
        if (!client_transport_clean(&idle->transport)) {
            mal_http_agent_idle_free(idle);
            continue;
        }
        client_take_transport(client, idle);
        free(idle->transport.host_name);
        free(idle);
        return true;
    }
    return false;
}

static MalHttpClientIdle *client_detach_transport(MalHttpClient *client) {
    if (!client->keep_alive || !client->response_reusable || client->fd < 0
        || client->read_length != 0 || client->read_ended || client->read_failed
        || (client->write_head != nullptr && client->write_head->raw_operation == 0)) return nullptr;
    // Plain Fetch connections are checked before reuse. An Agent watches its idle socket
    // immediately, and TLS must also check for buffered records before it is detached.
    if ((client->agent_managed || client->tls != nullptr) && !client_transport_clean(client)) return nullptr;
    MalHttpClientIdle *idle = calloc(1, sizeof(*idle));
    if (idle == nullptr) return nullptr;
    idle->transport.host = client->host;
    if (client->write_head != nullptr) client_transfer_writes(&idle->transport, client);
    idle->transport.fd = client->fd;
    idle->transport.no_delay = client->no_delay;
    idle->transport.tcp_keep_alive = client->tcp_keep_alive;
    idle->transport.socket = client->socket;
    if (client->socket != nullptr) client->socket->transport = &idle->transport;
    client->socket = nullptr;
    idle->transport.tls_operations = client->tls_operations;
    idle->transport.tls = client->tls;
    idle->transport.tls_input = client->tls_input;
    idle->transport.tls_input_length = client->tls_input_length;
    idle->transport.tls_input_offset = client->tls_input_offset;
    idle->transport.host_name = client->host_name;
    idle->transport.port = client->port;
    idle->expires_ns = mal_reactor_now_ns() + MAL_HTTP_CLIENT_IDLE_NS;
    client->fd = -1;
    client->tls = nullptr;
    client->tls_input = nullptr;
    client->host_name = nullptr;
    return idle;
}

static void client_idle_put(MalHttpClient *client) {
    MalHttpClientIdle *idle = client_detach_transport(client);
    if (idle == nullptr) return;
    idle->next = client->host->http_idle_clients;
    client->host->http_idle_clients = idle;
    client_idle_prune(client->host);
}

static char *client_copy(const char *bytes, usize length) {
    char *copy = malloc(length + 1);
    if (copy == nullptr) return nullptr;
    memcpy(copy, bytes, length);
    copy[length] = '\0';
    return copy;
}

void mal_http_client_result_free(void *data) {
    MalHttpClientResult *result = data;
    if (result == nullptr) return;
    free(result->attempts);
    free(result->error);
    free(result);
}

void mal_http_client_progress_free(void *data) {
    MalHttpClientProgress *progress = data;
    if (progress == nullptr) return;
    if (progress->ticket != nullptr) progress->release_ticket(progress->ticket);
    mal_http_codec_head_free(progress->head);
    free(progress->bytes);
    free(progress);
}

static MalHttpClient *client_find(MalHost *host, MalHostHandle operation) {
    if (host == nullptr || operation == 0) return nullptr;
    return mal_host_operation_owner(&host->tasks, operation);
}

static void client_destroy(MalHttpClient *client) {
    if (client == nullptr) return;
    if (client->socket != nullptr) mal_http_agent_socket_unbind(client->socket);
    if (client->h2 != nullptr) h2_detach(client);
    if (client->h2_leader != nullptr) {
        MalHttpClient **link = &client->h2_leader->h2_followers;
        while (*link != client) link = &(*link)->h2_next;
        *link = client->h2_next;
    }
    h2_release_followers(client);
    mal_host_operation_unbind(
        &client->host->tasks, client->operation, client);
    MalHttpClient **link = &client->host->http_clients;
    while (*link != nullptr && *link != client) link = &(*link)->next;
    if (*link == client) *link = client->next;
    // The single teardown path for every terminal, cancel and failed-start route,
    // so the deadline can never outlive the transport it was guarding.
    mal_reactor_cancel_timer(&client->host->reactor, &client->attempt_timer);
    mal_reactor_cancel_timer(&client->host->reactor, &client->timeout);
    (void) mal_reactor_cancel_op(&client->host->reactor, &client->read_op);
    (void) mal_reactor_cancel_op(&client->host->reactor, &client->write_op);
    if (client->resolution != nullptr) {
        // The DNS terminal still owns its task identity after transport cancellation.
        client->resolution->client = nullptr;
        mal_dns_cancel(client->host, client->resolution->operation);
    }
    if (client->fd >= 0) mal_net_close(client->fd);
    free(client->attempts);
    free(client->connect_addresses);
    if (client->tls_config != nullptr) client->tls_operations->free_config(&client->tls_config);
    client_release_tls(client);
    free(client->tls_input);
    free(client->tls_ciphertext);
    free(client->local_address);
    free(client->host_name);
    free(client->request_trailers);
    mal_http_codec_free(&client->codec);
    free(client->read_buffer);
    client_drop_writes(client);
    if (client->retained_work) {
        (void) mal_reactor_release_work(&client->host->reactor);
    }
    free(client);
}

static void client_complete(
    MalHttpClient *client, MalHostTerminalResult terminal,
    MalHttpClientResult *result) {
    if (!mal_host_operation_complete(
            &client->host->tasks, client->operation, terminal, result,
            mal_http_client_result_free)) {
        mal_http_client_result_free(result);
    }
    client_destroy(client);
}

static MalHttpClientResult *client_result(
    const char *message, MalHttpClientFailure failure) {
    MalHttpClientResult *result = calloc(1, sizeof(*result));
    if (result != nullptr) {
        result->error = client_copy(message, strlen(message));
        result->failure = failure;
    }
    return result;
}

static void client_fail_as(
    MalHttpClient *client, const char *message, MalHttpClientFailure failure) {
    if (client->operation == 0) mal_http_agent_idle_destroy((MalHttpClientIdle *) client);
    else client_complete(client, MAL_HOST_TERMINAL_ERROR, client_result(message, failure));
}

static void client_fail(MalHttpClient *client, const char *message) {
    client_fail_as(client, message, MAL_HTTP_CLIENT_FAILURE_OTHER);
}

static void client_fail_socket(
    MalHttpClient *client, const char *message, const char *syscall, int error) {
    if (client->operation == 0) { mal_http_agent_idle_destroy((MalHttpClientIdle *) client); return; }
    MalHttpClientResult *result = client_result(message, MAL_HTTP_CLIENT_FAILURE_SOCKET);
    if (result != nullptr) {
        result->error_number = error;
        result->syscall = syscall;
    }
    client_complete(client, MAL_HOST_TERMINAL_ERROR, result);
}

static void client_fail_verify(MalHttpClient *client) {
    MalHttpClientResult *result = client_result(client->tls_error, MAL_HTTP_CLIENT_FAILURE_TLS_VERIFY);
    if (result != nullptr) {
        intptr_t length = client->tls_operations->session_info(client->tls, MAL_TLS_INFO_AUTHORIZATION_ERROR,
            (uint8_t *) result->verify_code, sizeof(result->verify_code) - 1);
        result->verify_code[length > 0 && (usize) length < sizeof(result->verify_code) ? length : 0] = '\0';
    }
    client_complete(client, MAL_HOST_TERMINAL_ERROR, result);
}

static void client_fail_read(MalHttpClient *client) {
    if (client->agent_managed && client->read_ended && !client->response_head_seen
        && client->tls != nullptr && !client->tls_operations->is_handshaking(client->tls)) {
        client_fail_as(client, "HTTP peer closed before responding", MAL_HTTP_CLIENT_FAILURE_PEER_CLOSED);
    } else if (client->tls_failure == MAL_HTTP_CLIENT_FAILURE_TLS_VERIFY && client->operation != 0) {
        client_fail_verify(client);
    } else if (client->tls_error != nullptr) {
        client_fail_as(client, client->tls_error, client->tls_failure);
    } else {
        client_fail_socket(client, "HTTP response read failed", "read", client->read_error);
    }
}

static void client_fail_connect(MalHttpClient *client, int error) {
    MalHttpClientResult *result = client_result(
        "HTTP connection failed", MAL_HTTP_CLIENT_FAILURE_CONNECT);
    if (result != nullptr) {
        result->error_number = error;
        result->syscall = "connect";
        const char *address = client->next_address == 0 ? client->host_name
            : client->connect_addresses[client->next_address - 1].text;
        snprintf(result->address, sizeof result->address, "%s", address);
        result->port = client->port;
        result->attempts = client->attempts;
        result->attempt_count = client->attempts == nullptr ? 0 : client->next_address;
        client->attempts = nullptr;
    }
    client_complete(client, MAL_HOST_TERMINAL_ERROR, result);
}

static void client_fail_resolution(MalHttpClient *client, MalDnsError error) {
    MalHttpClientResult *result = client_result(
        "HTTP hostname resolution failed", MAL_HTTP_CLIENT_FAILURE_RESOLUTION);
    if (result != nullptr) result->resolution = error;
    client_complete(client, MAL_HOST_TERMINAL_ERROR, result);
}

static bool client_connect(
    MalHttpClient *client, const struct sockaddr *address, socklen_t length) {
    client->fd = mal_net_connect_bound(address, length, client->local_address);
    if (client->fd >= 0 && client->agent_managed && !client->no_delay)
        (void) mal_net_no_delay(client->fd, false);
    client->tcp_keep_alive.applied = client->fd >= 0 && client->tcp_keep_alive.options.enabled
        && mal_net_keep_alive(client->fd, client->tcp_keep_alive.options);
    client->connect_error = client->fd < 0 ? errno : 0;
    return client->fd >= 0;
}

static bool client_arm_write(MalHttpClient *client);

static void client_record_failure(MalHttpClient *client, int error) {
    client->connect_error = error;
    if (client->attempts == nullptr) return;
    usize i = client->next_address - 1;
    client->attempts[i].error = error;
    memcpy(client->attempts[i].address, client->connect_addresses[i].text, sizeof client->attempts[i].address);
}

static void client_connect_next(MalHttpClient *client) {
    mal_reactor_cancel_timer(&client->host->reactor, &client->attempt_timer);
    (void) mal_reactor_cancel_op(&client->host->reactor, &client->write_op);
    mal_net_close(client->fd);
    client->fd = -1;
    while (client->next_address < client->address_count && client->connect_error != ECANCELED) {
        const MalNetAddress *address = &client->connect_addresses[client->next_address++];
        if (!client_connect(client, (const struct sockaddr *) &address->storage, address->length)) {
            client_record_failure(client, client->connect_error);
            continue;
        }
        if (client->next_address < client->address_count)
            mal_reactor_rearm_timer(&client->host->reactor, &client->attempt_timer,
                mal_reactor_now_ns() + (i64) client->attempt_timeout_ms * 1000000);
        if (!client_arm_write(client)) client_fail(client, "Failed to wait for HTTP connection");
        return;
    }
    client_fail_connect(client, client->connect_error);
}

static void client_attempt_timeout(void *data) {
    MalHttpClient *client = data;
    if (client->h2_parked) {
        h2_unpark(client);
        return;
    }
    client_record_failure(client, ETIMEDOUT);
    client_connect_next(client);
}

bool mal_http_client_awaiting_addresses(MalHost *host, MalHostHandle operation) {
    MalHttpClient *client = client_find(host, operation);
    return client != nullptr && client->awaiting_addresses;
}

void mal_http_client_resolved(MalHost *host, MalHostHandle operation, MalNetAddress *addresses, usize count) {
    MalHttpClient *client = client_find(host, operation);
    if (client == nullptr || !client->awaiting_addresses) { free(addresses); return; }
    client->awaiting_addresses = false;
    client->connect_addresses = addresses;
    client->address_count = count;
    if (count == 0) {
        client_fail_resolution(client, (MalDnsError) {.kind = MAL_DNS_ERROR_RESOLVER, .resolver_code = EAI_NONAME});
        return;
    }
    if (!client->retained_work && !client->read_op.unreferenced) {
        if (!mal_reactor_retain_work(&host->reactor)) {
            client_fail(client, "Failed to retain HTTP connection");
            return;
        }
        client->retained_work = true;
    }
    if (count > 1) {
        client->attempts = calloc(count, sizeof(*client->attempts));
        if (client->attempts == nullptr) { client_fail(client, "Failed to allocate HTTP connection attempts"); return; }
    }
    // A parked exchange connects with these addresses only if its leader releases it.
    if (client->h2_parked || h2_join(client)) return;
    client_connect_next(client);
}

/*
 * An Agent socket's inactivity deadline covers the whole exchange: the connect handshake,
 * the wait for response headers, and every gap between response body reads. Socket
 * progress in either direction re-arms it, so a transfer that is merely large stays
 * alive while a peer that accepts the connection and then goes silent does not.
 */
static void client_arm_timeout(MalHttpClient *client) {
    if (client->operation == 0) return;
    if (client->timeout_ns == 0) {
        mal_reactor_cancel_timer(&client->host->reactor, &client->timeout);
        return;
    }
    i64 now = mal_reactor_now_ns();
    mal_reactor_rearm_timer(
        &client->host->reactor, &client->timeout,
        client->timeout_ns > INT64_MAX - now ? INT64_MAX : now + client->timeout_ns);
}

/*
 * A standalone exchange follows undici's timeouts instead: one deadline per phase, as
 * MalHttpClientDeadline describes. The body deadline stops while the consumer withholds
 * read credit, because only the consumer can end that wait. Like undici's, the timer
 * never holds the loop open; the exchange's own work reference does while it waits.
 */
static void client_arm_deadline(MalHttpClient *client) {
    if (client->agent_managed || client->operation == 0) return;
    u32 window = client->deadline == MAL_HTTP_CLIENT_DEADLINE_CONNECT ? client->deadlines.connect_ms
        : client->deadline == MAL_HTTP_CLIENT_DEADLINE_HEADERS ? client->deadlines.headers_ms
        : client->deadline == MAL_HTTP_CLIENT_DEADLINE_BODY && client->read_credit > 0 ? client->deadlines.body_ms
        : 0;
    if (window == 0) {
        mal_reactor_cancel_timer(&client->host->reactor, &client->timeout);
        return;
    }
    mal_reactor_rearm_timer(&client->host->reactor, &client->timeout,
        mal_reactor_now_ns() + (i64) window * 1000000);
}

static void client_enter_deadline(MalHttpClient *client, MalHttpClientDeadline deadline) {
    client->deadline = deadline;
    client_arm_deadline(client);
}

/* The connection can carry the request: connected and past any TLS handshake. */
static void client_established(MalHttpClient *client) {
    free(client->connect_addresses);
    client->connect_addresses = nullptr;
    client_enter_deadline(client, MAL_HTTP_CLIENT_DEADLINE_HEADERS);
}

/* Socket progress. Response bytes before the head never extend undici's headers deadline,
 * or a peer could trickle the head forever. */
static void client_activity(MalHttpClient *client, bool upload) {
    if (client->agent_managed) client_arm_timeout(client);
    else if (upload && client->deadline == MAL_HTTP_CLIENT_DEADLINE_HEADERS) client_arm_deadline(client);
}

static void client_fail_deadline(MalHttpClient *client) {
    static const char *messages[] = {
        [MAL_HTTP_CLIENT_DEADLINE_CONNECT] = "HTTP connection timed out",
        [MAL_HTTP_CLIENT_DEADLINE_HEADERS] = "HTTP response head timed out",
        [MAL_HTTP_CLIENT_DEADLINE_BODY] = "HTTP response body timed out",
    };
    MalHttpClientResult *result = client_result(messages[client->deadline], MAL_HTTP_CLIENT_FAILURE_TIMEOUT);
    if (result != nullptr) {
        result->deadline = client->deadline;
        result->port = client->port;
        snprintf(result->address, sizeof result->address, "%s", client->host_name);
        if (client->deadline == MAL_HTTP_CLIENT_DEADLINE_CONNECT && client->address_count > 1
            && client->connect_addresses != nullptr && client->next_address > 0
            && (result->attempts = calloc(client->next_address, sizeof(*result->attempts))) != nullptr) {
            result->attempt_count = client->next_address;
            for (usize i = 0; i < client->next_address; i++)
                memcpy(result->attempts[i].address, client->connect_addresses[i].text, sizeof result->attempts[i].address);
        }
    }
    client_complete(client, MAL_HOST_TERMINAL_ERROR, result);
}

static bool client_progress(
    MalHttpClient *client, MalHttpClientProgress *progress) {
    if (mal_host_operation_progress(
            &client->host->tasks, client->operation, progress,
            mal_http_client_progress_free)) {
        return true;
    }
    mal_http_client_progress_free(progress);
    return false;
}

static void client_timeout_cb(void *data) {
    MalHttpClient *client = data;
    if (client->connect_error != 0) {
        client_fail_connect(client, client->connect_error);
        return;
    }
    if (client->agent_managed) {
        MalHttpClientProgress *progress = calloc(1, sizeof(*progress));
        if (progress != nullptr) progress->kind = MAL_HTTP_CLIENT_PROGRESS_SOCKET_TIMEOUT;
        if (progress == nullptr || !client_progress(client, progress)) client_fail(client, "Failed to notify socket timeout");
        return;
    }
    if (client->deadline == MAL_HTTP_CLIENT_DEADLINE_NONE) return;
    // undici lets a request body source take its time: the headers deadline fails only
    // an upload the socket holds up, or one that has ended.
    if (client->deadline == MAL_HTTP_CLIENT_DEADLINE_HEADERS && !client->request_complete && client->write_head == nullptr)
        return;
    client_fail_deadline(client);
}

static void client_maybe_complete(MalHttpClient *client) {
    if (client->request_complete && client->response_complete) {
        if (client->agent_managed) {
            mal_reactor_cancel_timer(&client->host->reactor, &client->timeout);
            if (client->retained_work) {
                mal_reactor_release_work(&client->host->reactor);
                client->retained_work = false;
            }
            return;
        }
        client_idle_put(client);
        client_complete(client, MAL_HOST_TERMINAL_OK, nullptr);
    }
}

MalHttpClientIdle *mal_http_agent_release(MalHost *host, MalHostHandle operation, bool retain, void (*on_close)(void)) {
    MalHttpClient *client = client_find(host, operation);
    if (client == nullptr || !client->agent_managed || !client->request_complete || !client->response_complete)
        return nullptr;
    MalHttpClientIdle *idle = retain ? client_detach_transport(client) : nullptr;
    client_complete(client, MAL_HOST_TERMINAL_OK, nullptr);
    if (idle != nullptr) {
        if (idle->transport.write_head != nullptr && !client_arm_write(&idle->transport)) {
            mal_http_agent_idle_free(idle);
            return nullptr;
        }
        idle->on_close = on_close;
        idle->transport.read_op = (MalOp) {.unreferenced = true, .fd = idle->transport.fd, .interest = MAL_IO_READ,
            .waker = {.fn = client_idle_ready, .data = idle}};
        if (!mal_reactor_add_op(&host->reactor, &idle->transport.read_op)) {
            mal_http_agent_idle_free(idle);
            return nullptr;
        }
    }
    return idle;
}

void mal_http_agent_socket_bind(MalHost *host, MalHostHandle operation, MalHttpAgentSocket *socket) {
    socket->transport = client_find(host, operation);
    if (socket->transport != nullptr) socket->transport->socket = socket;
}

void mal_http_agent_socket_unbind(MalHttpAgentSocket *socket) {
    if (socket->transport != nullptr) socket->transport->socket = nullptr;
    socket->transport = nullptr;
}

void mal_http_agent_socket_ref(MalHttpAgentSocket *socket, bool referenced) {
    MalHttpClient *client = socket->transport;
    if (client == nullptr) return;
    mal_reactor_op_set_referenced(&client->read_op, referenced);
    // Idle watches have no exchange, deadline or retained work.
    if (client->operation == 0) return;
    MalReactor *reactor = &client->host->reactor;
    mal_reactor_timer_set_referenced(reactor, &client->timeout, referenced);
    if (!referenced && client->retained_work) {
        mal_reactor_release_work(reactor);
        client->retained_work = false;
    } else if (referenced && !client->retained_work && !client->awaiting_addresses
            && !(client->request_complete && (client->response_complete ||
                (client->response_waiting_for_credit && client->unref_when_read_blocked)))) {
        client->retained_work = mal_reactor_retain_work(reactor);
    }
}

void mal_http_agent_socket_no_delay(MalHttpAgentSocket *socket, bool enabled) {
    MalHttpClient *client = socket->transport;
    if (client == nullptr) return;
    client->no_delay = enabled;
    if (client->fd >= 0) (void) mal_net_no_delay(client->fd, enabled);
}

void mal_http_agent_socket_keep_alive(MalHttpAgentSocket *socket, MalNetKeepAlive options) {
    MalHttpClient *client = socket->transport;
    if (client == nullptr) return;
    MalNetKeepAlive previous = client->tcp_keep_alive.options;
    if (client->tcp_keep_alive.applied && previous.enabled == options.enabled
        && previous.delay == options.delay && previous.interval == options.interval
        && previous.count == options.count) return;
    client->tcp_keep_alive.options = options;
    client->tcp_keep_alive.applied = client->fd >= 0 && mal_net_keep_alive(client->fd, options);
}

bool mal_http_agent_endpoints(MalHost *host, MalHostHandle operation, MalNetEndpoint *local, MalNetEndpoint *remote) {
    MalHttpClient *client = client_find(host, operation);
    return client != nullptr && mal_net_local_endpoint(client->fd, local) && mal_net_remote_endpoint(client->fd, remote);
}

static void client_unref_if_read_blocked(MalHttpClient *client) {
    if (!client->unref_when_read_blocked || !client->response_waiting_for_credit
        || !client->request_complete) return;
    // A paused response has no socket work until its consumer grants more credit.
    (void) mal_reactor_cancel_op(&client->host->reactor, &client->read_op);
    if (client->retained_work) {
        (void) mal_reactor_release_work(&client->host->reactor);
        client->retained_work = false;
    }
}

static bool client_arm_read(MalHttpClient *client) {
    if ((client->awaiting_identity && !client->tls_operations->is_handshaking(client->tls))
        || client->read_op.active || client->fd < 0 || client->read_ended || client->upgraded
        || (client->response_complete && client->request_complete)) {
        return true;
    }
    client->read_op = (MalOp) {
        .fd = client->fd,
        .interest = MAL_IO_READ,
        .unreferenced = client->read_op.unreferenced,
        .waker = {.fn = client_read_ready, .data = client},
    };
    return (client->tls_read_retry || client->tls_input_offset < client->tls_input_length)
        ? mal_reactor_defer_op(&client->host->reactor, &client->read_op)
        : mal_reactor_add_op(&client->host->reactor, &client->read_op);
}

static bool client_schedule_write(MalHttpClient *client, bool ready) {
    if (client->write_op.active || client->fd < 0) return true;
    client->write_op = (MalOp) {
        .fd = client->fd,
        .interest = MAL_IO_WRITE,
        .waker = {.fn = client_write_ready, .data = client},
    };
    return ready ? mal_reactor_defer_op(&client->host->reactor, &client->write_op)
                 : mal_reactor_add_op(&client->host->reactor, &client->write_op);
}

static bool client_arm_write(MalHttpClient *client) {
    return client_schedule_write(client, false);
}

static void client_queue_write(
    MalHttpClient *client, MalHttpClientWireWrite *write) {
    if (client->socket != nullptr)
        client->socket->bytes_written += write->prefix_length + write->length + write->suffix_length;
    if (client->write_tail == nullptr) client->write_head = write;
    else client->write_tail->next = write;
    client->write_tail = write;
}

static bool client_publish_head(
    MalHttpClient *client, MalHttpCodecHead *head) {
    MalHttpClientProgress *progress = calloc(1, sizeof(*progress));
    if (progress == nullptr) return false;
    progress->kind = MAL_HTTP_CLIENT_PROGRESS_RESPONSE_HEAD;
    progress->head = head;
    if (!client_progress(client, progress)) return false;
    client->response_head_seen = true;
    client->response_has_body = !client->head_request
        && !((head->status_code >= 100 && head->status_code < 200)
             || head->status_code == 204 || head->status_code == 304);
    client->response_reusable = head->keep_alive && !head->upgrade
        && (!client->response_has_body || head->chunked || head->content_length >= 0);
    client_enter_deadline(client, MAL_HTTP_CLIENT_DEADLINE_BODY);
    return true;
}

static bool client_handle_response_event(MalHttpClient *client) {
    MalHttpCodecEventKind event = mal_http_codec_event(&client->codec);
    if (event == MAL_HTTP_CODEC_EVENT_HEAD) {
        MalHttpCodecHead *head = mal_http_codec_take_head(&client->codec);
        if (head == nullptr || (!client->agent_managed && (head->upgrade || head->status_code == 101))) {
            mal_http_codec_head_free(head);
            return false;
        }
        if (head->upgrade || client->connect_request) {
            head->upgrade = true;
            client->upgraded = true;
            return client_publish_head(client, head);
        }
        // A 101 that names no protocol is an ordinary final answer to Node.
        if (head->status_code >= 100 && head->status_code < 200 && head->status_code != 101) {
            // Only the final head sets response_head_seen, so the COMPLETE event that ends
            // this interim message is dropped below and the exchange waits for the next head.
            if (!client->agent_managed) {
                mal_http_codec_head_free(head);
                return true;
            }
            MalHttpClientProgress *progress = calloc(1, sizeof(*progress));
            if (progress == nullptr) {
                mal_http_codec_head_free(head);
                return false;
            }
            progress->kind = MAL_HTTP_CLIENT_PROGRESS_INFORMATION;
            progress->head = head;
            return client_progress(client, progress);
        }
        return client_publish_head(client, head);
    }
    if (event == MAL_HTTP_CODEC_EVENT_BODY) {
        MalHttpCodecBody body = mal_http_codec_take_body(&client->codec);
        if (body.bytes == nullptr || !client->response_head_seen
            || body.length > client->read_credit) {
            free(body.bytes);
            return false;
        }
        client->read_credit -= body.length;
        client_arm_deadline(client);
        MalHttpClientProgress *progress = calloc(1, sizeof(*progress));
        if (progress == nullptr) {
            free(body.bytes);
            return false;
        }
        progress->kind = MAL_HTTP_CLIENT_PROGRESS_RESPONSE_BODY;
        progress->bytes = body.bytes;
        progress->length = body.length;
        return client_progress(client, progress);
    }
    if (event == MAL_HTTP_CODEC_EVENT_COMPLETE) {
        mal_http_codec_clear_event(&client->codec);
        if (!client->response_head_seen) return true;
        MalHttpClientProgress *progress = calloc(1, sizeof(*progress));
        if (progress == nullptr) return false;
        progress->kind = MAL_HTTP_CLIENT_PROGRESS_RESPONSE_COMPLETE;
        progress->head = mal_http_codec_take_trailers(&client->codec);
        if (!client_progress(client, progress)) return false;
        client->response_complete = true;
        client_enter_deadline(client, MAL_HTTP_CLIENT_DEADLINE_NONE);
        return true;
    }
    return true;
}

static void client_process_response(MalHttpClient *client) {
    if (client->h2 != nullptr) {
        MalHttp2Connection *conn = client->h2;
        h2_deliver(client);
        // Consumed DATA can owe the peer a WINDOW_UPDATE.
        h2_kick(conn);
        return;
    }
    usize turn = 0;
    while (!client->response_complete && !client->upgraded) {
        if (mal_http_codec_event(&client->codec) != MAL_HTTP_CODEC_EVENT_NONE) {
            if (!client_handle_response_event(client)) {
                client_fail(client, "Malformed HTTP response");
                return;
            }
            if (client->response_complete) {
                if (client->request_complete) {
                    client_maybe_complete(client);
                }
                return;
            }
            continue;
        }
        // The decoder can already have seen the end of the body at the credit limit.
        if (!client->codec.complete_pending) {
            if (client->response_head_seen && client->response_has_body && client->read_credit == 0) {
                client->response_waiting_for_credit = true;
                client_unref_if_read_blocked(client);
                return;
            }
            if (turn == MAL_HTTP_CLIENT_IO_TURN) {
                if (!client->supplied_stream) break;
                turn = 0;
            }
        }
        usize supplied = client->read_length;
        if (supplied > MAL_HTTP_CODEC_BODY_MAX) supplied = MAL_HTTP_CODEC_BODY_MAX;
        if (supplied > MAL_HTTP_CLIENT_IO_TURN - turn) {
            supplied = MAL_HTTP_CLIENT_IO_TURN - turn;
        }
        if (client->response_head_seen && client->response_has_body
            && supplied > client->read_credit) {
            supplied = client->read_credit;
        }
        usize consumed = 0;
        MalHttpCodecResult result = mal_http_codec_execute(
            &client->codec, supplied ? client->read_buffer + client->read_offset : nullptr, supplied, &consumed);
        if (consumed > supplied) {
            client_fail(client, "Malformed HTTP response");
            return;
        }
        client->read_length -= consumed;
        client->read_offset = client->read_length ? client->read_offset + consumed : 0;
        turn += consumed;
        if (result == MAL_HTTP_CODEC_ERROR) {
            if (client->codec.header_overflow) {
                client_fail_as(client, "Parse Error: Header overflow",
                    MAL_HTTP_CLIENT_FAILURE_HEADER_OVERFLOW);
            } else {
                client_fail(client, "Malformed HTTP response");
            }
            return;
        }
        if (result == MAL_HTTP_CODEC_EVENT || consumed > 0) continue;
        if (client->read_failed) {
            client_fail_read(client);
            return;
        }
        if (client->read_ended) {
            result = mal_http_codec_finish(&client->codec);
            if (result == MAL_HTTP_CODEC_EVENT) continue;
            client_fail_as(client, client->response_head_seen
                    ? "Truncated HTTP response" : "HTTP peer closed before responding",
                MAL_HTTP_CLIENT_FAILURE_PEER_CLOSED);
            return;
        }
        if (!client_arm_read(client)) {
            client_fail(client, "Failed to wait for HTTP response");
        }
        return;
    }
    if (!client->response_complete && !client_arm_read(client)) {
        client_fail(client, "Failed to continue HTTP response");
    }
}

/* Appends what is left of one piece of a queued write. Without anything pending `out` is null. */
static byte *client_take_piece(byte *out, const byte *bytes, usize offset, usize length) {
    if (offset == length) return out;
    memcpy(out, bytes + offset, length - offset);
    return out + (length - offset);
}

bool mal_http_agent_detach(MalHost *host, MalHostHandle operation, MalNetTransfer *transfer) {
    *transfer = (MalNetTransfer) {.fd = -1};
    MalHttpClient *client = client_find(host, operation);
    if (client == nullptr || !client->upgraded) return false;
    MalHttpClientWireWrite *first = client->write_head;
    if (client->stream_writing) first = first->next;
    usize pending = 0;
    for (MalHttpClientWireWrite *write = first; write != nullptr; write = write->next)
        pending += write->prefix_length - write->prefix_offset + write->length - write->offset
            + write->suffix_length - write->suffix_offset;
    if ((pending > 0 && (transfer->pending = malloc(pending)) == nullptr)
        || (client->read_length > 0 && (transfer->head = malloc(client->read_length)) == nullptr)
        || (client->tls != nullptr && !client->tls_operations->detach(client, transfer))) {
        free(transfer->pending);
        free(transfer->head);
        *transfer = (MalNetTransfer) {.fd = -1};
        return false;
    }
    transfer->unreferenced = client->read_op.unreferenced;
    if (client->socket != nullptr) {
        transfer->bytes_read = client->socket->bytes_read;
        transfer->bytes_written = client->socket->bytes_written;
    }
    if (client->read_length > 0) memcpy(transfer->head, client->read_buffer + client->read_offset, client->read_length);
    transfer->head_length = client->read_length;
    transfer->pending_length = pending;
    byte *out = transfer->pending;
    for (MalHttpClientWireWrite *write = first; write != nullptr; write = write->next) {
        out = client_take_piece(out, write->prefix, write->prefix_offset, write->prefix_length);
        out = client_take_piece(out, write->bytes, write->offset, write->length);
        out = client_take_piece(out, write->suffix, write->suffix_offset, write->suffix_length);
    }
    (void) mal_reactor_cancel_op(&host->reactor, &client->read_op);
    (void) mal_reactor_cancel_op(&host->reactor, &client->write_op);
    transfer->fd = client->fd;
    client->fd = -1;
    // The writes' owners learn that they were sent, and then that the exchange is over.
    while (client->write_head != nullptr) {
        (void) client_finish_write(client, client->write_head);
        if (client_find(host, operation) != client) {
            mal_net_transfer_drop(transfer);
            return false;
        }
    }
    client_complete(client, MAL_HOST_TERMINAL_OK, nullptr);
    return true;
}

/* Moves the session and the records on either side of it. False leaves the client as it was. */
static bool client_tls_detach(MalHttpClient *client, MalNetTransfer *transfer) {
    usize input = client->tls_input_length - client->tls_input_offset;
    if (input > 0) {
        if ((transfer->input = malloc(input)) == nullptr) return false;
        memcpy(transfer->input, client->tls_input + client->tls_input_offset, input);
        transfer->input_length = input;
    }
    if (client->tls_ciphertext != nullptr) {
        usize output = client->tls_ciphertext_length - client->tls_ciphertext_offset;
        memmove(client->tls_ciphertext, client->tls_ciphertext + client->tls_ciphertext_offset, output);
        transfer->output = client->tls_ciphertext;
        transfer->output_length = output;
    }
    transfer->socket_ended = client->read_ended && mal_tls_client_peer_closed(client->tls) == 0;
    transfer->tls = client->tls;
    client->tls = nullptr;
    client->tls_ciphertext = nullptr;
    return true;
}

static int client_flush_tls(MalHttpClient *client) {
    usize turn = 0;
    while (turn < MAL_HTTP_CLIENT_WRITE_TURN) {
        if (client->tls_ciphertext == nullptr) {
            if (mal_tls_client_wants_write(client->tls) <= 0) return 1;
            byte *bytes = malloc(MAL_HTTP_CLIENT_TLS_FLUSH);
            usize produced = 0;
            if (bytes == nullptr) { errno = ENOMEM; return -1; }
            if (mal_tls_client_write_ciphertext(client->tls, (uint8_t *)bytes,
                    MAL_HTTP_CLIENT_TLS_FLUSH, &produced) != MAL_TLS_STATUS_OK) {
                free(bytes); errno = EPROTO; return -1;
            }
            if (produced == 0) { free(bytes); return 1; }
            client->tls_ciphertext = bytes;
            client->tls_ciphertext_length = produced;
            client->tls_ciphertext_offset = 0;
        }
        ssize_t count = mal_net_write(client->fd,
            client->tls_ciphertext + client->tls_ciphertext_offset,
            client->tls_ciphertext_length - client->tls_ciphertext_offset);
        if (count > 0) {
            client->tls_ciphertext_offset += (usize)count;
            turn += (usize)count;
            client_activity(client, true);
            if (client->tls_ciphertext_offset == client->tls_ciphertext_length) {
                free(client->tls_ciphertext);
                client->tls_ciphertext = nullptr;
                client->tls_ciphertext_length = client->tls_ciphertext_offset = 0;
            }
            continue;
        }
        if (count < 0 && errno == EINTR) continue;
        if (count < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) return 0;
        return -1;
    }
    return 0;
}

static void client_tls_pending_session(MalHttpClient *client, MalHttpClientProgress *progress) {
    // Node holds the last pre-verification session and emits it directly after secureConnect.
    const MalTlsTicket *ticket;
    while ((ticket = mal_tls_client_next_ticket(client->tls)) != nullptr) {
        mal_tls_ticket_free(progress->ticket);
        progress->ticket = ticket;
    }
    progress->release_ticket = mal_tls_ticket_free;
}

static ssize_t client_read_tls(MalHttpClient *client, byte *bytes, usize length) {
    usize turn = 0;
    while (turn < MAL_HTTP_CLIENT_IO_TURN) {
        if (client->awaiting_identity && !mal_tls_client_is_handshaking(client->tls)) {
            client->tls_read_retry = true;
            errno = EAGAIN;
            return -1;
        }
        if (client->agent_managed && !client->awaiting_identity) {
            const MalTlsTicket *ticket;
            while ((ticket = mal_tls_client_next_ticket(client->tls)) != nullptr) {
                MalHttpClientProgress *progress = calloc(1, sizeof(*progress));
                if (progress == nullptr) { mal_tls_ticket_free(ticket); errno = ENOMEM; return -1; }
                progress->kind = MAL_HTTP_CLIENT_PROGRESS_TLS_SESSION;
                progress->ticket = ticket;
                progress->release_ticket = mal_tls_ticket_free;
                if (!client_progress(client, progress)) { errno = ENOMEM; return -1; }
            }
        }
        usize produced = 0;
        if (mal_tls_client_read_plaintext(client->tls, (uint8_t *)bytes,
                length, &produced) != MAL_TLS_STATUS_OK) { client->tls_error="TLS plaintext read failed"; errno = EPROTO; return -1; }
        if (produced > 0) { client->tls_read_retry = true; return (ssize_t)produced; }
        client->tls_read_retry = false;
        if (mal_tls_client_peer_closed(client->tls) != 0) return 0;
        if (client->tls_input_offset < client->tls_input_length) {
            usize consumed = 0;
            usize available = client->tls_input_length - client->tls_input_offset;
            int status = mal_tls_client_read_ciphertext(client->tls,
                    (const uint8_t *)client->tls_input + client->tls_input_offset,
                    available, &consumed);
            if (status < 0 || consumed > available || consumed == 0) {
                if (status == MAL_TLS_STATUS_NAME_MISMATCH) client->tls_failure = MAL_HTTP_CLIENT_FAILURE_TLS_NAME;
                else if (client->tls_operations->session_info(client->tls, MAL_TLS_INFO_AUTHORIZATION_ERROR, nullptr, 0) > 0)
                    client->tls_failure = MAL_HTTP_CLIENT_FAILURE_TLS_VERIFY;
                client->tls_error = "TLS record or certificate verification failed";
                errno = EPROTO; return -1;
            }
            client->tls_input_offset += consumed;
            continue;
        }
        if (client->tls_input == nullptr) {
            client->tls_input = malloc(16384);
            if (client->tls_input == nullptr) { errno = ENOMEM; return -1; }
        }
        ssize_t count = read(client->fd, client->tls_input, 16384);
        if (count > 0) {
            client_activity(client, false);
            client->tls_input_length = (usize)count;
            client->tls_input_offset = 0;
            turn += (usize)count;
            continue;
        }
        if (count < 0 && errno == EINTR) continue;
        if (count == 0) {
            client->read_ended = true;
            usize consumed = 0;
            bool secured = !mal_tls_client_is_handshaking(client->tls);
            if (mal_tls_client_read_ciphertext(client->tls, nullptr, 0, &consumed) < 0) { errno = EPROTO; return -1; }
            // Servers often close without a close_notify, which the session reports as an
            // error. Node takes it for the end, and HTTP tells whether the message was cut.
            if (mal_tls_client_read_plaintext(client->tls, (uint8_t *)bytes, length, &produced) != MAL_TLS_STATUS_OK
                && !secured) {
                errno = EPROTO; return -1;
            }
            return (ssize_t)produced;
        }
        return count;
    }
    errno = EAGAIN;
    return -1;
}

static ssize_t client_transport_read(MalHttpClient *client, byte *bytes, usize length) {
    return client->tls == nullptr ? read(client->fd, bytes, length)
        : client->tls_operations->read(client, bytes, length);
}

static ssize_t client_write_tls(MalHttpClient *client, const byte *bytes, usize length) {
    usize consumed = 0;
    if (length > 16384) length = 16384;
    if (mal_tls_client_write_plaintext(client->tls, (const uint8_t *)bytes,
            length, &consumed) != MAL_TLS_STATUS_OK || consumed == 0) {
        errno = EPROTO; return -1;
    }
    return (ssize_t)consumed;
}

static ssize_t client_transport_write(MalHttpClient *client, const byte *bytes, usize length) {
    return client->tls == nullptr ? mal_net_write(client->fd, bytes, length)
        : client->tls_operations->write(client, bytes, length);
}

static bool client_socket_read(MalHttpClient *client, const byte *bytes, usize length) {
    if (client->socket == nullptr) return true;
    client->socket->bytes_read += length;
    if (!client->socket->observe_data) return true;
    MalHttpClientProgress *progress = calloc(1, sizeof(*progress));
    if (progress == nullptr || (progress->bytes = malloc(length)) == nullptr) {
        free(progress);
        return false;
    }
    memcpy(progress->bytes, bytes, length);
    progress->length = length;
    progress->kind = MAL_HTTP_CLIENT_PROGRESS_SOCKET_DATA;
    return client_progress(client, progress);
}

static void client_read_ready(void *data) {
    MalHttpClient *client = data;
    if (client->response_complete) {
        byte discard[4096];
        usize turn = 0;
        while (turn < MAL_HTTP_CLIENT_IO_TURN) {
            ssize_t count = client_transport_read(client, discard, sizeof(discard));
            if (count > 0) {
                if (!client_socket_read(client, discard, (usize) count)) {
                    client_fail(client, "Socket read delivery failed");
                    return;
                }
                client->response_reusable = false;
                turn += (usize) count;
                client_activity(client, false);
                continue;
            }
            if (count == 0) {
                client_fail_as(client, "HTTP peer closed before request upload completed",
                    MAL_HTTP_CLIENT_FAILURE_PEER_CLOSED);
                return;
            }
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) {
                if (!client_arm_read(client)) {
                    client_fail(client, "Failed to monitor HTTP peer");
                }
                return;
            }
            client->read_error = errno;
            client_fail_read(client);
            return;
        }
        if (!client_arm_read(client)) {
            client_fail(client, "Failed to monitor HTTP peer");
        }
        return;
    }
    if (client->read_offset) {
        memmove(client->read_buffer, client->read_buffer + client->read_offset, client->read_length);
        client->read_offset = 0;
    }
    // A short plaintext read can contain the whole response. Let the codec rearm
    // the socket for a partial head before probing for more data.
    bool awaiting_plain_head = client->tls == nullptr && !client->response_head_seen;
    usize turn = 0;
    while (turn < MAL_HTTP_CLIENT_IO_TURN) {
        if (client->read_length == client->read_capacity) {
            usize capacity = client->read_capacity == 0
                ? MAL_HTTP_CLIENT_READ_INIT : client->read_capacity * 2;
            if (capacity > MAL_HTTP_CLIENT_IO_TURN) capacity = MAL_HTTP_CLIENT_IO_TURN;
            if (capacity <= client->read_capacity) {
                client_fail(client, "HTTP response staging limit exceeded");
                return;
            }
            byte *grown = realloc(client->read_buffer, capacity);
            if (grown == nullptr) {
                client_fail(client, "HTTP response allocation failed");
                return;
            }
            client->read_buffer = grown;
            client->read_capacity = capacity;
        }
        usize available = client->read_capacity - client->read_length;
        if (turn >= MAL_HTTP_CLIENT_IO_TURN) break;
        if (available > MAL_HTTP_CLIENT_IO_TURN - turn) {
            available = MAL_HTTP_CLIENT_IO_TURN - turn;
        }
        ssize_t count = client_transport_read(
            client, client->read_buffer + client->read_length, available);
        if (count > 0) {
            usize length = (usize) count;
            client->read_length += length;
            turn += length;
            client_activity(client, false);
            if (awaiting_plain_head && length < available) break;
            continue;
        }
        if (count == 0) {
            client->read_ended = true;
            break;
        }
        if (errno == EINTR) continue;
        if (errno == EAGAIN || errno == EWOULDBLOCK) break;
        client->read_failed = true;
        client->read_error = errno;
        break;
    }
    if (client_negotiated_h2(client)) {
        h2_adopt(client);
        return;
    }
    MalHost *host = client->host;
    MalHostHandle operation = client->operation;
    if (turn && !client_socket_read(client, client->read_buffer + client->read_length - turn, turn)) {
        client_fail(client, "Socket read allocation failed");
        return;
    }
    client_process_response(client);
    if (client_find(host, operation) != client) return;
    if (client->tls != nullptr)
        client_write_ready(client);
}

static bool client_finish_write(MalHttpClient *client, MalHttpClientWireWrite *write) {
    client->write_head = write->next;
    if (client->write_head == nullptr) client->write_tail = nullptr;
    bool notify = write->notify;
    bool end_stream = write->end_stream;
    u64 token = write->token;
    usize plain_length = write->plain_length;
    if (write->raw_operation != 0)
        mal_host_operation_complete(&client->host->tasks, write->raw_operation, MAL_HOST_TERMINAL_OK, nullptr, nullptr);
    if (!write->borrowed) free(write->bytes);
    free(write);
    if (notify) {
        MalHttpClientProgress *progress = calloc(1, sizeof(*progress));
        if (progress == nullptr) {
            client_fail(client, "HTTP write completion allocation failed");
            return false;
        }
        progress->kind = MAL_HTTP_CLIENT_PROGRESS_WRITE_COMPLETE;
        progress->token = token;
        progress->length = plain_length;
        progress->end_stream = end_stream;
        if (!client_progress(client, progress)) {
            client_fail(client, "HTTP write completion queue failed");
            return false;
        }
    }
    if (end_stream) {
        client->request_complete = true;
        client_unref_if_read_blocked(client);
        bool has_more = client->agent_managed && client->write_head != nullptr;
        client_maybe_complete(client);
        return has_more;
    }
    return true;
}

/* Only one write is outstanding on the Duplex. Its callback acknowledges the
 * entire framed segment, including the chunk prefix and terminator. */
static void client_stream_write(MalHttpClient *client) {
    MalHttpClientWireWrite *write = client->write_head;
    // mal_http_agent_detach hands over what an upgraded exchange has not given the stream.
    if (write == nullptr || client->upgraded) return;
    MalHttpClientProgress *progress = calloc(1, sizeof(*progress));
    if (progress == nullptr) {
        client_fail(client, "HTTP stream write allocation failed");
        return;
    }
    progress->kind = MAL_HTTP_CLIENT_PROGRESS_STREAM_WRITE;
    progress->length = write->prefix_length + write->length + write->suffix_length;
    // The stream's write owns its bytes, so a borrowed body goes out as a copy.
    if (write->prefix_length == 0 && write->suffix_length == 0 && !write->borrowed) {
        progress->bytes = write->bytes;
        write->bytes = nullptr;
    } else {
        progress->bytes = malloc(progress->length);
        if (progress->bytes == nullptr) {
            free(progress);
            client_fail(client, "HTTP stream framing allocation failed");
            return;
        }
        byte *dest = progress->bytes;
        memcpy(dest, write->prefix, write->prefix_length);
        if (write->length) memcpy(dest + write->prefix_length, write->bytes, write->length);
        memcpy(dest + write->prefix_length + write->length, write->suffix, write->suffix_length);
    }
    if (client_progress(client, progress)) client->stream_writing = true;
    else client_fail(client, "Failed to queue HTTP stream write");
}

void mal_http_client_stream_written(MalHost *host, MalHostHandle operation) {
    MalHttpClient *client = client_find(host, operation);
    if (client == nullptr || !client->supplied_stream || client->write_head == nullptr) return;
    client->stream_writing = false;
    if (client->write_head->plain_length > 0) client->queued_plain_bytes -= client->write_head->length;
    if (client_finish_write(client, client->write_head)) client_stream_write(client);
}

bool mal_http_client_stream_blocked(MalHost *host, MalHostHandle operation) {
    MalHttpClient *client = client_find(host, operation);
    return client != nullptr && (client->response_waiting_for_credit || client->upgraded);
}

bool mal_http_client_stream_reusable(MalHost *host, MalHostHandle operation) {
    MalHttpClient *client = client_find(host, operation);
    return client != nullptr && client->response_reusable && !client->read_ended && !client->read_length;
}

void mal_http_client_stream_input(MalHost *host, MalHostHandle operation, byte *bytes, usize length) {
    MalHttpClient *client = client_find(host, operation);
    if (client == nullptr || !client->supplied_stream) { free(bytes); return; }
    if (client->response_complete) {
        if (length) client->response_reusable = false;
        free(bytes);
        return;
    }
    if (length && client->read_length) {
        usize pending = client->read_length;
        byte *joined = length > SIZE_MAX - pending ? nullptr : malloc(pending + length);
        if (joined == nullptr) {
            free(bytes);
            client_fail(client, "HTTP response allocation failed");
            return;
        }
        memcpy(joined, client->read_buffer + client->read_offset, pending);
        memcpy(joined + pending, bytes, length);
        free(bytes);
        bytes = joined;
        length += pending;
    }
    if (bytes != nullptr && length) {
        free(client->read_buffer);
        client->read_buffer = bytes;
        client->read_offset = 0;
        client->read_length = length;
    } else free(bytes);
    client_process_response(client);
}

MalHttpStreamEnd mal_http_client_stream_end(MalHost *host, MalHostHandle operation) {
    MalHttpClient *client = client_find(host, operation);
    if (client == nullptr || !client->supplied_stream || client->read_ended) return MAL_HTTP_STREAM_END;
    bool had_head = client->response_head_seen;
    bool had_response = client->response_complete;
    client->read_ended = true;
    if (!client->response_complete) client_process_response(client);
    else if (!client->request_complete) client_fail_as(client,
        "HTTP peer closed before request upload completed", MAL_HTTP_CLIENT_FAILURE_PEER_CLOSED);
    if (!had_head) return MAL_HTTP_STREAM_NO_RESPONSE;
    return !had_response && client_find(host, operation) == nullptr ? MAL_HTTP_STREAM_TRUNCATED : MAL_HTTP_STREAM_END;
}

/* Gathers the unsent pieces of the queued writes, from the head on, up to `limit` bytes
 * and `capacity` pieces. A chunked write's size line, body and terminator are three
 * pieces, and sending them in separate calls cost two tiny segments per chunk. The
 * gather stops after a raw or final write, whose completion the loop handles first. */
static int client_gather_writes(MalHttpClient *client, struct iovec *iov, int capacity, usize limit) {
    int count = 0;
    usize total = 0;
    for (MalHttpClientWireWrite *write = client->write_head; write != nullptr; write = write->next) {
        if (write != client->write_head && write->raw_operation != 0) break;
        struct { byte *bytes; usize length; } pieces[] = {
            {write->prefix + write->prefix_offset, write->prefix_length - write->prefix_offset},
            {write->bytes, write->length - write->offset},
            {write->suffix + write->suffix_offset, write->suffix_length - write->suffix_offset},
        };
        for (usize i = 0; i < countof(pieces); i++) {
            if (pieces[i].length == 0) continue;
            if (count == capacity || total == limit) return count;
            usize length = pieces[i].length < limit - total ? pieces[i].length : limit - total;
            byte *bytes = i == 1 ? pieces[i].bytes + write->offset : pieces[i].bytes;
            iov[count++] = (struct iovec) {.iov_base = bytes, .iov_len = length};
            total += length;
        }
        if (write->raw_operation != 0 || write->end_stream) break;
    }
    return count;
}

/* Advances the queued writes past `length` bytes the transport took. */
static void client_advance_writes(MalHttpClient *client, usize length) {
    for (MalHttpClientWireWrite *write = client->write_head; length > 0 && write != nullptr; write = write->next) {
        usize step = write->prefix_length - write->prefix_offset;
        if (step > length) step = length;
        write->prefix_offset += step;
        length -= step;
        step = write->length - write->offset;
        if (step > length) step = length;
        write->offset += step;
        if (write->plain_length > 0) client->queued_plain_bytes -= step;
        length -= step;
        step = write->suffix_length - write->suffix_offset;
        if (step > length) step = length;
        write->suffix_offset += step;
        length -= step;
    }
}

static void client_write_ready(void *data) {
    MalHttpClient *client = data;
    if (client->connecting) {
        if (client->attempt_timer.heap_index >= 0 && mal_reactor_now_ns() >= client->attempt_timer.deadline_ns) {
            client_attempt_timeout(client);
            return;
        }
        int error = mal_net_socket_error(client->fd);
        if (error != 0) {
            client_record_failure(client, error);
            client_connect_next(client);
            return;
        }
        mal_reactor_cancel_timer(&client->host->reactor, &client->attempt_timer);
        free(client->attempts);
        client->attempts = nullptr;
        // A standalone exchange names its attempted addresses if the TLS handshake times out.
        if (client->agent_managed) {
            free(client->connect_addresses);
            client->connect_addresses = nullptr;
        }
        client->connecting = false;
        if (client->agent_managed) {
            MalHttpClientProgress *progress = calloc(1, sizeof(*progress));
            if (progress != nullptr) progress->kind = MAL_HTTP_CLIENT_PROGRESS_CONNECTED;
            if (progress == nullptr || !client_progress(client, progress)) {
                client_fail(client, "Failed to notify HTTP connection");
                return;
            }
        }
        client_activity(client, false);
        if (!client_arm_read(client)) {
            client_fail(client, "Failed to wait for HTTP response");
            return;
        }
    }
    usize turn = 0;
    bool advanced_raw = false;
    while (true) {
        int flushed = client->tls == nullptr ? 1 : client->tls_operations->flush(client);
        if (flushed < 0) { client_fail(client, "TLS request write failed"); return; }
        if (flushed == 0) {
            if (!client_arm_write(client)) client_fail(client, "Failed to continue TLS request");
            return;
        }
        if (client->tls != nullptr && client->tls_operations->is_handshaking(client->tls) != 0) return;
        if (client->notify_secure) {
            client->notify_secure = false;
            MalHttpClientProgress *progress = calloc(1, sizeof(*progress));
            if (progress != nullptr) {
                progress->kind = MAL_HTTP_CLIENT_PROGRESS_SECURE_CONNECTED;
                client->tls_operations->pending_session(client, progress);
            }
            if (progress == nullptr || !client_progress(client, progress)) {
                client_fail(client, "Failed to notify TLS connection");
                return;
            }
        }
        if (client->awaiting_identity) return;
        if (client->deadline == MAL_HTTP_CLIENT_DEADLINE_CONNECT) client_established(client);
        if (client_negotiated_h2(client)) {
            h2_adopt(client);
            return;
        }
        if (client->write_head == nullptr) break;
        MalHttpClientWireWrite *write = client->write_head;
        if (write->prefix_offset == write->prefix_length && write->offset == write->length
            && write->suffix_offset == write->suffix_length) {
            bool raw = write->raw_operation != 0;
            if (!client_finish_write(client, write)) return;
            if (raw && client->write_head != nullptr) {
                // A plain socket can flush the next buffered write synchronously before
                // its callback sees the queue. TLS submits the next record asynchronously.
                if (client->tls != nullptr) break;
                if (!advanced_raw) { turn = 0; advanced_raw = true; }
            }
            continue;
        }
        if (turn >= MAL_HTTP_CLIENT_WRITE_TURN) break;
        struct iovec iov[MAL_HTTP_CLIENT_WRITE_IOV];
        usize limit = MAL_HTTP_CLIENT_WRITE_TURN - turn;
        if (client->tls != nullptr) {
            if (limit > MAL_HTTP_CLIENT_TLS_BATCH) limit = MAL_HTTP_CLIENT_TLS_BATCH;
        } else if (turn == 0 && write->raw_operation == 0) {
            // Start an HTTP upload with one attempt at the queued data, then
            // give other connections a turn if the send consumed the budget.
            limit = INT32_MAX;
        }
        int pieces = client_gather_writes(client, iov, MAL_HTTP_CLIENT_WRITE_IOV, limit);
        ssize_t count;
        if (client->tls == nullptr) {
            count = mal_net_writev(client->fd, iov, pieces);
        } else {
            // Each piece is encrypted now; the flush at the top of the loop sends the records.
            count = 0;
            for (int i = 0; i < pieces; i++) {
                usize done = 0;
                while (done < iov[i].iov_len) {
                    ssize_t step = client_transport_write(client, (byte *) iov[i].iov_base + done, iov[i].iov_len - done);
                    if (step <= 0) break;
                    done += (usize) step;
                }
                count += (ssize_t) done;
                if (done < iov[i].iov_len) break;
            }
            if (count == 0) count = -1;
        }
        if (count > 0) {
            turn += (usize) count;
            client_activity(client, true);
            client_advance_writes(client, (usize) count);
            continue;
        }
        if (count < 0 && errno == EINTR) continue;
        if (count < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            if (!client_arm_write(client)) {
                client_fail(client, "Failed to continue HTTP request");
            }
            return;
        }
        // A TLS write only encrypts into a buffer; the socket write happens in the flush.
        if (client->tls != nullptr) {
            client_fail(client, "HTTP request write failed");
        } else {
            client_fail_socket(client, "HTTP request write failed", "write", errno);
        }
        return;
    }
    if (client->write_head != nullptr && !client_arm_write(client)) {
        client_fail(client, "Failed to continue HTTP request");
    }
}

const MalTlsClient *mal_http_agent_tls_session(MalHost *host, MalHostHandle operation) {
    MalHttpClient *client = client_find(host, operation);
    return client == nullptr ? nullptr : client->tls;
}

void mal_http_agent_tls_verified(MalHost *host, MalHostHandle operation) {
    MalHttpClient *client = client_find(host, operation);
    if (client == nullptr || !client->awaiting_identity) return;
    client->awaiting_identity = false;
    if (!client_arm_read(client)) client_fail(client, "Failed to wait for HTTPS response");
    else client_write_ready(client);
}

static bool client_negotiated_h2(MalHttpClient *client) {
    if (!client->h2_offered || client->tls == nullptr || client->tls_operations->is_handshaking(client->tls))
        return false;
    client->h2_offered = false;
    byte protocol[3];
    bool h2 = client->tls_operations->session_info(client->tls, MAL_TLS_INFO_ALPN, (uint8_t *) protocol, sizeof(protocol)) == 2
        && memcmp(protocol, "h2", 2) == 0;
    // h2_adopt takes the waiters along; over HTTP/1.1 each needs its own connection.
    if (!h2) h2_release_followers(client);
    return h2;
}

static void h2_read_ready(void *data);
static void h2_write_ready(void *data);
static void h2_service(MalHttp2Connection *conn);
static void h2_fail_all(MalHttp2Connection *conn, const char *message, MalHttpClientFailure failure);

static void h2_kick(MalHttp2Connection *conn) {
    mal_reactor_rearm_timer(&conn->transport.host->reactor, &conn->service_timer, mal_reactor_now_ns());
}

static void h2_service_due(void *data) {
    h2_service(data);
}

static void h2_close(MalHttp2Connection *conn) {
    MalHttpClient *transport = &conn->transport;
    MalReactor *reactor = &transport->host->reactor;
    MalHttp2Connection **link = &transport->host->http2_connections;
    while (*link != nullptr && *link != conn) link = &(*link)->next;
    if (*link == conn) *link = conn->next;
    while (conn->clients != nullptr) {
        MalHttpClient *client = conn->clients;
        (void) mal_host_operation_cancel(&client->host->tasks, client->operation);
        client_destroy(client);
    }
    mal_reactor_cancel_timer(reactor, &conn->service_timer);
    mal_reactor_cancel_timer(reactor, &conn->idle_timer);
    mal_reactor_cancel_timer(reactor, &conn->ping_timer);
    (void) mal_reactor_cancel_op(reactor, &transport->read_op);
    (void) mal_reactor_cancel_op(reactor, &transport->write_op);
    if (transport->fd >= 0) mal_net_close(transport->fd);
    client_release_tls(transport);
    free(transport->tls_input);
    free(transport->tls_ciphertext);
    free(transport->host_name);
    mal_h2_session_free(conn->session);
    free(conn);
}

static void h2_idle_due(void *data) {
    MalHttp2Connection *conn = data;
    if (conn->clients != nullptr) return;
    conn->closing = true;
    (void) mal_h2_session_submit_goaway(conn->session, MAL_H2_NO_ERROR, nullptr, 0);
    h2_service(conn);
}

// No frame answered the PING: the requests it held were never sent, so they replay elsewhere.
static void h2_ping_due(void *data) {
    MalHttp2Connection *conn = data;
    if (!conn->ping_pending) return;
    conn->ping_pending = false;
    h2_fail_all(conn, "HTTP/2 connection did not answer a PING", MAL_HTTP_CLIENT_FAILURE_UNPROCESSED);
    h2_close(conn);
}

/* Reusing a connection that has been silent for a while first checks that its peer
 * is still there; a peer that vanished without closing is otherwise only noticed by
 * TCP keep-alive, minutes later. */
static void h2_check_peer(MalHttp2Connection *conn) {
    i64 now = mal_reactor_now_ns();
    if (conn->ping_pending || conn->clients != nullptr || now - conn->received_at < MAL_HTTP2_PING_IDLE_NS) return;
    byte payload[8];
    u64 sequence = atomic_fetch_add_explicit(&client_sequence, 1, memory_order_relaxed);
    memcpy(payload, &sequence, sizeof payload);
    if (!mal_h2_session_submit_ping(conn->session, payload)) return;
    conn->ping_pending = true;
    mal_reactor_rearm_timer(&conn->transport.host->reactor, &conn->ping_timer, now + MAL_HTTP2_PING_TIMEOUT_NS);
}

/*
 * Idle HTTP/2 connections stay pooled until the server closes them: services such
 * as APNs expect one long-lived connection and treat reconnecting as abuse, and
 * servers retire idle connections themselves with GOAWAY. Pooled connections never
 * hold the loop open. Past MAL_HTTP_CLIENT_IDLE_MAX idle connections, the one idle
 * longest is retired so a program that visits many origins keeps bounded sockets.
 */
static void h2_prune_idle(MalHost *host) {
    usize idle = 0;
    MalHttp2Connection *oldest = nullptr;
    for (MalHttp2Connection *conn = host->http2_connections; conn != nullptr; conn = conn->next) {
        if (conn->closing || conn->clients != nullptr || conn->idle_since == 0) continue;
        idle++;
        if (oldest == nullptr || conn->idle_since < oldest->idle_since) oldest = conn;
    }
    if (idle > MAL_HTTP_CLIENT_IDLE_MAX && oldest->idle_timer.heap_index < 0)
        mal_reactor_rearm_timer(&host->reactor, &oldest->idle_timer, mal_reactor_now_ns());
}

static MalHttp2Connection *h2_find(MalHttpClient *client) {
    for (MalHttp2Connection *conn = client->host->http2_connections; conn != nullptr; conn = conn->next) {
        if (!conn->closing && conn->transport.port == client->port
            && strcmp(conn->transport.host_name, client->host_name) == 0
            && client_tls_reuses(client, conn->transport.tls))
            return conn;
    }
    return nullptr;
}

static void h2_attach(MalHttp2Connection *conn, MalHttpClient *client) {
    // The exchange no longer needs its own lookup. A JS lookup kept the loop alive
    // in its place, so the exchange now retains the work itself.
    if (client->awaiting_addresses) {
        client->awaiting_addresses = false;
        if (client->resolution != nullptr) {
            client->resolution->client = nullptr;
            mal_dns_cancel(client->host, client->resolution->operation);
            client->resolution = nullptr;
        }
        if (!client->retained_work && !client->read_op.unreferenced)
            client->retained_work = mal_reactor_retain_work(&client->host->reactor);
    }
    h2_check_peer(conn);
    // An exchange whose lookup finished late still queues behind earlier ones.
    MalHttpClient **link = &conn->clients;
    while (*link != nullptr && (*link)->sequence < client->sequence) link = &(*link)->h2_next;
    client->h2_next = *link;
    *link = client;
    client->h2 = conn;
    client->connecting = false;
    client_established(client);
    conn->idle_since = 0;
    mal_reactor_cancel_timer(&conn->transport.host->reactor, &conn->idle_timer);
    // The stream opens on the next turn, after the caller has queued what it
    // uploads synchronously, so a request without a body ends with its HEADERS.
    h2_kick(conn);
}

/* A leader is still resolving or already connecting; either way its connection is
 * the one the origin's exchanges share. */
static bool h2_park(MalHttpClient *client) {
    for (MalHttpClient *leader = client->host->http_clients; leader != nullptr; leader = leader->next) {
        if (leader == client || !leader->h2_offered || leader->h2_parked
            || (leader->fd < 0 && !leader->awaiting_addresses) || !leader->keep_alive
            || leader->port != client->port || strcmp(leader->host_name, client->host_name) != 0
            || !client_tls_reuses(client, leader->tls))
            continue;
        MalHttpClient **link = &leader->h2_followers;
        while (*link != nullptr) link = &(*link)->h2_next;
        *link = client;
        client->h2_next = nullptr;
        client->h2_leader = leader;
        client->h2_parked = true;
        return true;
    }
    return false;
}

static void h2_release_followers(MalHttpClient *leader) {
    while (leader->h2_followers != nullptr) {
        MalHttpClient *follower = leader->h2_followers;
        leader->h2_followers = follower->h2_next;
        follower->h2_next = nullptr;
        follower->h2_leader = nullptr;
        // Deferred to the follower's own timer, so a leader's teardown never starts
        // connections from inside its frame.
        mal_reactor_rearm_timer(&follower->host->reactor, &follower->attempt_timer, mal_reactor_now_ns());
    }
}

static void h2_attach_followers(MalHttp2Connection *conn, MalHttpClient *leader) {
    while (leader->h2_followers != nullptr) {
        MalHttpClient *follower = leader->h2_followers;
        leader->h2_followers = follower->h2_next;
        follower->h2_parked = false;
        follower->h2_leader = nullptr;
        follower->h2_offered = false;
        client_release_tls(follower);
        h2_attach(conn, follower);
    }
}

/* Before connecting, an exchange that offered h2 joins its origin's pooled
 * connection, or waits for the one another exchange is establishing. */
static bool h2_join(MalHttpClient *client) {
    if (!client->h2_offered || !client->keep_alive) return false;
    MalHttp2Connection *shared = h2_find(client);
    if (shared == nullptr) return h2_park(client);
    client_release_tls(client);
    client->h2_offered = false;
    h2_attach(shared, client);
    // A leader whose lookup ended after another exchange pooled the origin brings its waiters.
    h2_attach_followers(shared, client);
    return true;
}

static void h2_unpark(MalHttpClient *client) {
    client->h2_parked = false;
    if (h2_join(client)) return;
    if (client->connect_addresses != nullptr) {
        client_connect_next(client);
        return;
    }
    // Its own lookup connects it once it ends.
    if (client->awaiting_addresses) return;
    // Only an IP literal parks without resolved addresses or a running lookup.
    struct sockaddr_storage address;
    socklen_t address_length;
    if (!mal_net_parse_ip(client->host_name, client->port, &address, &address_length)) {
        client_fail(client, "HTTP connection address missing");
    } else if (!client_connect(client, (const struct sockaddr *) &address, address_length)) {
        client_fail_connect(client, client->connect_error);
    } else if (!client_arm_write(client)) {
        client_fail(client, "Failed to wait for HTTP connection");
    }
}

static void h2_detach(MalHttpClient *client) {
    MalHttp2Connection *conn = client->h2;
    MalHttpClient **link = &conn->clients;
    while (*link != client) link = &(*link)->h2_next;
    *link = client->h2_next;
    client->h2 = nullptr;
    if (client->h2_stream != 0 && mal_h2_session_stream_exists(conn->session, client->h2_stream))
        mal_h2_session_submit_reset(conn->session, client->h2_stream, MAL_H2_CANCEL);
    while (client->h2_body != nullptr) {
        MalH2Event *chunk = client->h2_body;
        client->h2_body = chunk->next;
        mal_h2_event_free(chunk);
    }
    client->h2_body_offset = 0;
    client->h2_body_tail = nullptr;
    h2_kick(conn);
}

static void h2_adopt(MalHttpClient *client) {
    MalHost *host = client->host;
    MalH2Options options = mal_h2_default_options(false);
    options.settings.initial_window_size = MAL_HTTP2_STREAM_WINDOW;
    options.connection_window = MAL_HTTP2_CONNECTION_WINDOW;
    MalHttp2Connection *conn = calloc(1, sizeof(*conn));
    char *host_name = client_copy(client->host_name, strlen(client->host_name));
    MalH2Session *session = conn == nullptr || host_name == nullptr ? nullptr : mal_h2_session_new(&options);
    if (session == nullptr) {
        free(conn);
        free(host_name);
        client_fail(client, "HTTP/2 connection allocation failed");
        return;
    }
    (void) mal_reactor_cancel_op(&host->reactor, &client->read_op);
    (void) mal_reactor_cancel_op(&host->reactor, &client->write_op);
    conn->session = session;
    MalHttpClient *transport = &conn->transport;
    transport->host = host;
    transport->host_name = host_name;
    transport->port = client->port;
    transport->timeout.heap_index = -1;
    transport->attempt_timer.heap_index = -1;
    transport->fd = client->fd;
    // Detects a peer that vanished while the connection sat idle, and keeps NAT
    // state alive across idle gaps.
    (void) mal_net_keep_alive(transport->fd, (MalNetKeepAlive) {.enabled = true,
        .delay = MAL_HTTP2_KEEP_ALIVE_DELAY_S, .interval = MAL_HTTP2_KEEP_ALIVE_INTERVAL_S,
        .count = MAL_HTTP2_KEEP_ALIVE_COUNT});
    transport->tls_operations = client->tls_operations;
    transport->tls = client->tls;
    transport->tls_read_retry = client->tls_read_retry;
    transport->tls_input = client->tls_input;
    transport->tls_input_length = client->tls_input_length;
    transport->tls_input_offset = client->tls_input_offset;
    transport->tls_ciphertext = client->tls_ciphertext;
    transport->tls_ciphertext_length = client->tls_ciphertext_length;
    transport->tls_ciphertext_offset = client->tls_ciphertext_offset;
    transport->read_ended = client->read_ended;
    transport->read_failed = client->read_failed;
    transport->read_error = client->read_error;
    transport->tls_error = client->tls_error;
    transport->tls_failure = client->tls_failure;
    client->fd = -1;
    client->tls = nullptr;
    client->tls_input = nullptr;
    client->tls_ciphertext = nullptr;
    client->read_ended = client->read_failed = false;
    conn->service_timer = (MalTimer) {.heap_index = -1, .unreferenced = true, .waker = {.fn = h2_service_due, .data = conn}};
    conn->idle_timer = (MalTimer) {.heap_index = -1, .unreferenced = true, .waker = {.fn = h2_idle_due, .data = conn}};
    conn->ping_timer = (MalTimer) {.heap_index = -1, .unreferenced = true, .waker = {.fn = h2_ping_due, .data = conn}};
    conn->received_at = mal_reactor_now_ns();
    conn->next = host->http2_connections;
    host->http2_connections = conn;
    conn->clients = client;
    client->h2 = conn;
    client->h2_next = nullptr;
    if (client->deadline == MAL_HTTP_CLIENT_DEADLINE_CONNECT) client_established(client);
    h2_attach_followers(conn, client);
    // The server may have sent its SETTINGS in the flight that ended the handshake.
    // A protocol error surfaces as a connection error event.
    if (client->read_length != 0)
        (void) mal_h2_session_receive(session, client->read_buffer + client->read_offset, client->read_length);
    client->read_length = client->read_offset = 0;
    h2_service(conn);
}

static bool h2_named(const byte *name, usize length, const char *expected) {
    return length == strlen(expected) && memcmp(name, expected, length) == 0;
}

/* RFC 9113 section 8.2.2: connection-specific fields have no meaning over HTTP/2
 * and make the request malformed, and `host` becomes `:authority`. */
static bool h2_connection_field(const byte *name, usize length, const byte *value, usize value_length) {
    if (h2_named(name, length, "te")) return !(value_length == 8 && memcmp(value, "trailers", 8) == 0);
    return h2_named(name, length, "connection") || h2_named(name, length, "keep-alive")
        || h2_named(name, length, "proxy-connection") || h2_named(name, length, "transfer-encoding")
        || h2_named(name, length, "upgrade") || h2_named(name, length, "host");
}

/*
 * Turns the HTTP/1.1 head the exchange was started with into an HTTP/2 field list
 * that borrows `bytes`, lowercasing field names in place. The head is
 * `METHOD SP target SP HTTP/1.1 CRLF`, then `name: value CRLF` lines and an empty
 * line, as client_frame_head produces it.
 */
static MalH2Field *h2_request_fields(MalHttpClient *client, byte *bytes, usize length, bool has_body, usize *count) {
    usize lines = 0;
    for (usize i = 0; i + 1 < length; i++) lines += bytes[i] == '\r' && bytes[i + 1] == '\n';
    MalH2Field *fields = calloc(lines + 4, sizeof(*fields));
    if (fields == nullptr) return nullptr;
    byte *end = bytes + length;
    byte *line_end = memchr(bytes, '\r', length);
    byte *method_end = line_end == nullptr ? nullptr : memchr(bytes, ' ', (usize) (line_end - bytes));
    byte *target_end = method_end == nullptr ? nullptr
        : memchr(method_end + 1, ' ', (usize) (line_end - method_end - 1));
    if (target_end == nullptr) {
        free(fields);
        return nullptr;
    }
    fields[0] = (MalH2Field) {.name = (const byte *) ":method", .name_length = 7,
        .value = bytes, .value_length = (u32) (method_end - bytes)};
    fields[1] = (MalH2Field) {.name = (const byte *) ":scheme", .name_length = 7,
        .value = (const byte *) "https", .value_length = 5};
    fields[2] = (MalH2Field) {.name = (const byte *) ":authority", .name_length = 10,
        .value = (const byte *) client->host_name, .value_length = (u32) strlen(client->host_name)};
    fields[3] = (MalH2Field) {.name = (const byte *) ":path", .name_length = 5,
        .value = method_end + 1, .value_length = (u32) (target_end - method_end - 1)};
    bool bodiless_method = fields[0].value_length <= 4
        && (h2_named(bytes, fields[0].value_length, "GET") || h2_named(bytes, fields[0].value_length, "HEAD"));
    usize used = 4;
    for (byte *line = line_end + 2; line < end; ) {
        byte *stop = memchr(line, '\r', (usize) (end - line));
        if (stop == nullptr || stop == line) break;
        byte *colon = memchr(line, ':', (usize) (stop - line));
        if (colon != nullptr) {
            for (byte *c = line; c < colon; c++) if (*c >= 'A' && *c <= 'Z') *c = (byte) (*c + 'a' - 'A');
            byte *value = colon + 1;
            while (value < stop && (*value == ' ' || *value == '\t')) value++;
            usize name_length = (usize) (colon - line);
            usize value_length = (usize) (stop - value);
            if (h2_named(line, name_length, "host")) {
                fields[2].value = value;
                fields[2].value_length = (u32) value_length;
            } else if (h2_named(line, name_length, "content-length") && !has_body && bodiless_method) {
                // A body-less GET states nothing by announcing zero bytes.
            } else if (!h2_connection_field(line, name_length, value, value_length)) {
                fields[used++] = (MalH2Field) {.name = line, .name_length = (u32) name_length,
                    .value = value, .value_length = (u32) value_length,
                    .sensitive = h2_named(line, name_length, "authorization")
                        || h2_named(line, name_length, "proxy-authorization")};
            }
        }
        line = stop + 2;
    }
    *count = used;
    return fields;
}

static void h2_fail(MalHttpClient *client, u32 code, const char *message, MalHttpClientFailure failure) {
    MalH2Session *session = client->h2->session;
    if (client->h2_stream != 0 && code != MAL_H2_CANCEL && mal_h2_session_stream_exists(session, client->h2_stream))
        mal_h2_session_submit_reset(session, client->h2_stream, code);
    client_fail_as(client, message, failure);
}

static void h2_open(MalHttpClient *client) {
    MalH2Session *session = client->h2->session;
    MalHttpClientWireWrite *head = client->write_head;
    if (head == nullptr || head->notify) {
        client_fail(client, "HTTP/2 request head missing");
        return;
    }
    MalHttpClientWireWrite *first = head->next;
    bool bodiless = first != nullptr && first->length == 0 && first->end_stream;
    usize count = 0;
    MalH2Field *fields = h2_request_fields(client, head->bytes, head->length, !bodiless, &count);
    if (fields == nullptr) {
        client_fail(client, "HTTP/2 request head conversion failed");
        return;
    }
    bool opened = mal_h2_session_submit_request(session, fields, count, bodiless, &client->h2_stream);
    free(fields);
    if (!opened) {
        client_fail_as(client, "HTTP/2 connection cannot open a stream", MAL_HTTP_CLIENT_FAILURE_UNPROCESSED);
        return;
    }
    client->write_head = first;
    if (first == nullptr) client->write_tail = nullptr;
    free(head->bytes);
    free(head);
    if (bodiless) (void) client_finish_write(client, first);
}

static void h2_dispatch(MalHttp2Connection *conn) {
    for (MalHttpClient *client = conn->clients, *next; client != nullptr; client = next) {
        next = client->h2_next;
        if (client->h2_stream != 0) continue;
        if (conn->closing) {
            client_fail_as(client, "HTTP/2 connection closed before the request was sent",
                MAL_HTTP_CLIENT_FAILURE_UNPROCESSED);
            continue;
        }
        if (conn->ping_pending || !mal_h2_session_can_open_stream(conn->session)) return;
        h2_open(client);
    }
}

/* Frames queued request bodies while flow control and the output budget allow.
 * Returns whether anything was framed. */
static bool h2_pump(MalHttp2Connection *conn) {
    bool framed = false;
    for (MalHttpClient *client = conn->clients, *next; client != nullptr; client = next) {
        next = client->h2_next;
        if (client->h2_stream == 0) continue;
        while (client->write_head != nullptr
            && mal_h2_session_output_pending(conn->session) < MAL_HTTP2_OUTPUT_HIGH) {
            MalHttpClientWireWrite *write = client->write_head;
            usize remaining = write->length - write->offset;
            // An empty borrowed write may have no buffer to offset into.
            const byte *bytes = remaining == 0 ? nullptr : write->bytes + write->offset;
            // A stream that can no longer send settles through its reset event.
            i64 sent = mal_h2_session_submit_data(
                conn->session, client->h2_stream, bytes, remaining, write->end_stream);
            if (sent < 0) break;
            write->offset += (usize) sent;
            client->queued_plain_bytes -= (usize) sent;
            if (sent > 0) client_activity(client, true);
            // An empty final write frames a bare END_STREAM.
            framed |= sent > 0 || remaining == 0;
            if ((usize) sent < remaining) break;
            bool end_stream = write->end_stream;
            // Ending the upload can complete, and so free, the exchange.
            if (!client_finish_write(client, write) || end_stream) break;
        }
    }
    return framed;
}

static void h2_deliver(MalHttpClient *client) {
    MalH2Session *session = client->h2->session;
    while (client->h2_body != nullptr) {
        if (client->read_credit == 0) {
            client->response_waiting_for_credit = true;
            client_unref_if_read_blocked(client);
            return;
        }
        MalH2Event *chunk = client->h2_body;
        usize length = chunk->length - client->h2_body_offset;
        if (length > client->read_credit) length = client->read_credit;
        if (length > MAL_HTTP_CODEC_BODY_MAX) length = MAL_HTTP_CODEC_BODY_MAX;
        MalHttpClientProgress *progress = calloc(1, sizeof(*progress));
        byte *bytes = nullptr;
        if (progress != nullptr && client->h2_body_offset == 0 && length == chunk->length) {
            bytes = chunk->bytes;
            chunk->bytes = nullptr;
        } else if (progress != nullptr && (bytes = malloc(length)) != nullptr) {
            memcpy(bytes, chunk->bytes + client->h2_body_offset, length);
        }
        if (bytes == nullptr) {
            free(progress);
            client_fail(client, "HTTP response allocation failed");
            return;
        }
        progress->kind = MAL_HTTP_CLIENT_PROGRESS_RESPONSE_BODY;
        progress->bytes = bytes;
        progress->length = length;
        client->read_credit -= length;
        client_arm_deadline(client);
        client->h2_body_offset += length;
        mal_h2_session_consume(session, client->h2_stream, length);
        if (client->h2_body_offset == chunk->length) {
            client->h2_body = chunk->next;
            if (client->h2_body == nullptr) client->h2_body_tail = nullptr;
            client->h2_body_offset = 0;
            mal_h2_event_free(chunk);
        }
        if (!client_progress(client, progress)) {
            client_fail(client, "HTTP response delivery failed");
            return;
        }
    }
    if (!client->h2_remote_ended || !client->response_head_seen || client->response_complete) return;
    MalHttpClientProgress *progress = calloc(1, sizeof(*progress));
    if (progress == nullptr) {
        client_fail(client, "HTTP response allocation failed");
        return;
    }
    progress->kind = MAL_HTTP_CLIENT_PROGRESS_RESPONSE_COMPLETE;
    if (!client_progress(client, progress)) {
        client_fail(client, "HTTP response delivery failed");
        return;
    }
    client->response_complete = true;
    client_enter_deadline(client, MAL_HTTP_CLIENT_DEADLINE_NONE);
    client_maybe_complete(client);
}

/* An HTTP/2 response head as the codec would have parsed it: no reason phrase,
 * pseudo-header fields left out. Returns null for a malformed head. */
static MalHttpCodecHead *h2_response_head(const MalH2Event *event, int *status) {
    *status = -1;
    usize arena = 0;
    usize count = 0;
    for (usize i = 0; i < event->field_count; i++) {
        const MalH2Field *field = &event->fields[i];
        if (field->name_length > 0 && field->name[0] == ':') {
            if (!h2_named(field->name, field->name_length, ":status") || field->value_length != 3 || *status >= 0)
                return nullptr;
            *status = 0;
            for (u32 d = 0; d < 3; d++) {
                if (field->value[d] < '0' || field->value[d] > '9') return nullptr;
                *status = *status * 10 + (field->value[d] - '0');
            }
            continue;
        }
        for (u32 c = 0; c < field->value_length; c++)
            if (field->value[c] == '\0' || field->value[c] == '\r' || field->value[c] == '\n') return nullptr;
        arena += field->name_length + field->value_length;
        count++;
    }
    if (*status < 100) return nullptr;
    if (*status < 200) return nullptr;
    MalHttpCodecHead *head = calloc(1, sizeof(*head));
    if (head == nullptr) return nullptr;
    head->arena = arena <= sizeof(head->inline_arena) ? head->inline_arena : malloc(arena);
    head->fields = count <= countof(head->inline_fields) ? head->inline_fields : malloc(count * sizeof(*head->fields));
    if (head->arena == nullptr || head->fields == nullptr) {
        mal_http_codec_head_free(head);
        return nullptr;
    }
    head->arena_capacity = arena;
    head->field_capacity = count;
    head->status_code = *status;
    head->major_version = 2;
    head->keep_alive = true;
    head->content_length = -1;
    for (usize i = 0; i < event->field_count; i++) {
        const MalH2Field *field = &event->fields[i];
        if (field->name_length > 0 && field->name[0] == ':') continue;
        MalHttpCodecField *out = &head->fields[head->field_count++];
        out->name_offset = head->arena_length;
        out->name_length = field->name_length;
        memcpy(head->arena + head->arena_length, field->name, field->name_length);
        head->arena_length += field->name_length;
        out->value_offset = head->arena_length;
        out->value_length = field->value_length;
        memcpy(head->arena + head->arena_length, field->value, field->value_length);
        head->arena_length += field->value_length;
        if (h2_named(field->name, field->name_length, "content-length") && field->value_length > 0
            && field->value_length <= 18) {
            i64 value = 0;
            for (u32 d = 0; d < field->value_length && value >= 0; d++) {
                byte digit = field->value[d];
                value = digit >= '0' && digit <= '9' ? value * 10 + (digit - '0') : -1;
            }
            head->content_length = value;
        }
    }
    return head;
}

static void h2_on_headers(MalHttpClient *client, const MalH2Event *event) {
    client_activity(client, false);
    if (client->response_head_seen) {
        // Trailers: fetch does not expose them.
        client->h2_remote_ended |= event->end_stream;
        h2_deliver(client);
        return;
    }
    int status;
    MalHttpCodecHead *head = h2_response_head(event, &status);
    if (head == nullptr) {
        if (status >= 100 && status < 200 && status != 101 && !event->end_stream) return;
        h2_fail(client, MAL_H2_PROTOCOL_ERROR, "Malformed HTTP response", MAL_HTTP_CLIENT_FAILURE_OTHER);
        return;
    }
    if (!client_publish_head(client, head)) {
        client_fail(client, "HTTP response delivery failed");
        return;
    }
    client->h2_remote_ended = event->end_stream;
    h2_deliver(client);
}

static void h2_on_data(MalHttpClient *client, MalH2Event *event) {
    client_activity(client, false);
    MalH2Session *session = client->h2->session;
    if (!client->response_head_seen) {
        mal_h2_session_consume(session, event->stream_id, event->length);
        mal_h2_event_free(event);
        h2_fail(client, MAL_H2_PROTOCOL_ERROR, "Malformed HTTP response", MAL_HTTP_CLIENT_FAILURE_OTHER);
        return;
    }
    client->h2_remote_ended |= event->end_stream;
    if (event->length == 0 || !client->response_has_body) {
        mal_h2_session_consume(session, event->stream_id, event->length);
        mal_h2_event_free(event);
    } else {
        event->next = nullptr;
        if (client->h2_body_tail == nullptr) client->h2_body = event;
        else client->h2_body_tail->next = event;
        client->h2_body_tail = event;
    }
    h2_deliver(client);
}

static void h2_on_reset(MalHttpClient *client, const MalH2Event *event) {
    if (event->kind == MAL_H2_EVENT_STREAM_RESET && event->error_code == MAL_H2_NO_ERROR && client->h2_remote_ended) {
        // RFC 9113 section 8.1: a server that has responded in full may stop the
        // request body; the exchange is complete without it.
        client_drop_writes(client);
        client->queued_plain_bytes = 0;
        client->request_final_queued = client->request_complete = true;
        if (client->response_complete) client_maybe_complete(client);
        else h2_deliver(client);
        return;
    }
    if (event->kind == MAL_H2_EVENT_STREAM_ERROR) {
        client_fail(client, event->message);
    } else if (event->error_code == MAL_H2_REFUSED_STREAM) {
        client_fail_as(client, "HTTP/2 server refused the stream", MAL_HTTP_CLIENT_FAILURE_UNPROCESSED);
    } else {
        char message[64];
        snprintf(message, sizeof(message), "HTTP/2 stream reset by the server (code %u)", event->error_code);
        client_fail(client, message);
    }
}

static void h2_on_goaway(MalHttp2Connection *conn, u32 last_stream) {
    conn->closing = true;
    for (MalHttpClient *client = conn->clients, *next; client != nullptr; client = next) {
        next = client->h2_next;
        if (client->h2_stream > last_stream || client->h2_stream == 0)
            client_fail_as(client, "HTTP/2 server closed the connection before processing the request",
                MAL_HTTP_CLIENT_FAILURE_UNPROCESSED);
    }
}

static MalHttpClient *h2_client(MalHttp2Connection *conn, u32 stream_id) {
    for (MalHttpClient *client = conn->clients; client != nullptr; client = client->h2_next)
        if (client->h2_stream == stream_id) return client;
    return nullptr;
}

static void h2_events(MalHttp2Connection *conn) {
    MalH2Event *event;
    while ((event = mal_h2_session_next_event(conn->session)) != nullptr) {
        // Any frame shows the peer is alive, the PING's acknowledgement included.
        if (conn->ping_pending) {
            conn->ping_pending = false;
            mal_reactor_cancel_timer(&conn->transport.host->reactor, &conn->ping_timer);
        }
        MalHttpClient *client = event->stream_id == 0 ? nullptr : h2_client(conn, event->stream_id);
        switch (event->kind) {
            case MAL_H2_EVENT_HEADERS:
                if (client != nullptr) h2_on_headers(client, event);
                break;
            case MAL_H2_EVENT_DATA:
                if (client == nullptr) break;
                h2_on_data(client, event);
                event = nullptr;
                break;
            case MAL_H2_EVENT_STREAM_RESET:
            case MAL_H2_EVENT_STREAM_ERROR:
                if (client != nullptr) h2_on_reset(client, event);
                break;
            case MAL_H2_EVENT_GOAWAY:
                h2_on_goaway(conn, event->stream_id);
                break;
            case MAL_H2_EVENT_CONNECTION_ERROR:
                conn->closing = true;
                conn->error = event->message;
                break;
            default:
                break;
        }
        mal_h2_event_free(event);
    }
}

/* Writes queued session output. Returns 1 when drained, 0 when the transport
 * blocks or the turn ends, and -1 on a write failure. */
static int h2_flush(MalHttp2Connection *conn, usize *turn) {
    MalHttpClient *transport = &conn->transport;
    while (true) {
        int flushed = transport->tls == nullptr ? 1 : transport->tls_operations->flush(transport);
        if (flushed <= 0) return flushed;
        usize length = 0;
        const byte *output = mal_h2_session_output(conn->session, &length);
        if (length == 0) return 1;
        if (*turn >= MAL_HTTP_CLIENT_IO_TURN) return 0;
        if (length > MAL_HTTP_CLIENT_IO_TURN - *turn) length = MAL_HTTP_CLIENT_IO_TURN - *turn;
        ssize_t count = client_transport_write(transport, output, length);
        if (count > 0) {
            mal_h2_session_wrote(conn->session, (usize) count);
            *turn += (usize) count;
            continue;
        }
        if (count < 0 && errno == EINTR) continue;
        if (count < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) return 0;
        return -1;
    }
}

static bool h2_arm(MalHttp2Connection *conn, MalOp *op, MalIoInterest interest, void (*ready)(void *)) {
    MalHttpClient *transport = &conn->transport;
    if (op->active) return true;
    *op = (MalOp) {.fd = transport->fd, .interest = interest, .unreferenced = true,
        .waker = {.fn = ready, .data = conn}};
    bool buffered = interest == MAL_IO_READ
        && (transport->tls_read_retry || transport->tls_input_offset < transport->tls_input_length);
    return buffered ? mal_reactor_defer_op(&transport->host->reactor, op)
        : mal_reactor_add_op(&transport->host->reactor, op);
}

static void h2_fail_all(MalHttp2Connection *conn, const char *message, MalHttpClientFailure failure) {
    conn->closing = true;
    while (conn->clients != nullptr) {
        MalHttpClient *client = conn->clients;
        client_fail_as(client, message, client->h2_stream == 0 ? MAL_HTTP_CLIENT_FAILURE_UNPROCESSED : failure);
    }
}

/* The single place that advances a connection and the only one that frees it,
 * called from reactor callbacks so no caller frame outlives the connection. */
static void h2_service(MalHttp2Connection *conn) {
    MalHttpClient *transport = &conn->transport;
    h2_events(conn);
    // A transport that already ended or failed must not take new streams: requests
    // that joined the pooled connection meanwhile are replayed on a new one.
    if (mal_h2_session_goaway_received(conn->session) || transport->read_ended || transport->read_failed)
        conn->closing = true;
    h2_dispatch(conn);
    usize turn = 0;
    int flushed;
    do {
        bool framed = h2_pump(conn);
        flushed = h2_flush(conn, &turn);
        if (!framed) break;
    } while (flushed == 1);
    if (flushed < 0) {
        int error = errno;
        while (conn->clients != nullptr)
            client_fail_socket(conn->clients, "HTTP request write failed", "write", error);
        h2_close(conn);
        return;
    }
    if (transport->read_failed) {
        h2_fail_all(conn, transport->tls_error != nullptr ? transport->tls_error : "HTTP response read failed",
            transport->tls_error != nullptr ? transport->tls_failure : MAL_HTTP_CLIENT_FAILURE_SOCKET);
        h2_close(conn);
        return;
    }
    if (conn->error != nullptr || transport->read_ended) {
        // The flush above already offered the GOAWAY a session error queues.
        h2_fail_all(conn, conn->error != nullptr ? conn->error : "HTTP/2 connection closed before the response completed",
            MAL_HTTP_CLIENT_FAILURE_PEER_CLOSED);
        h2_close(conn);
        return;
    }
    if (conn->clients == nullptr && conn->closing && flushed == 1) {
        h2_close(conn);
        return;
    }
    if (conn->clients == nullptr && !conn->closing && conn->idle_since == 0) {
        conn->idle_since = mal_reactor_now_ns();
        h2_prune_idle(transport->host);
    }
    if ((flushed == 0 && !h2_arm(conn, &transport->write_op, MAL_IO_WRITE, h2_write_ready))
        || !h2_arm(conn, &transport->read_op, MAL_IO_READ, h2_read_ready)) {
        h2_fail_all(conn, "Failed to wait for HTTP/2 connection", MAL_HTTP_CLIENT_FAILURE_OTHER);
        h2_close(conn);
    }
}

static void h2_read_ready(void *data) {
    MalHttp2Connection *conn = data;
    MalHttpClient *transport = &conn->transport;
    byte buffer[16384];
    usize turn = 0;
    while (turn < MAL_HTTP_CLIENT_IO_TURN && !mal_h2_session_failed(conn->session)) {
        ssize_t count = client_transport_read(transport, buffer, sizeof(buffer));
        if (count > 0) {
            turn += (usize) count;
            conn->received_at = mal_reactor_now_ns();
            if (!mal_h2_session_receive(conn->session, buffer, (usize) count)) break;
            continue;
        }
        if (count == 0) {
            transport->read_ended = true;
            break;
        }
        if (errno == EINTR) continue;
        if (errno == EAGAIN || errno == EWOULDBLOCK) break;
        transport->read_failed = true;
        transport->read_error = errno;
        break;
    }
    h2_service(conn);
}

static void h2_write_ready(void *data) {
    h2_service(data);
}

static void client_shutdown(MalHost *host);

/* MAL_FETCH_HTTP2=0 keeps fetch on HTTP/1.1, for servers whose HTTP/2 support
 * misbehaves. The environment is read once per process. */
static bool client_fetch_offers_h2(void) {
    static atomic_int offered = -1;
    int value = atomic_load_explicit(&offered, memory_order_relaxed);
    if (value < 0) {
        const char *setting = getenv("MAL_FETCH_HTTP2");
        value = setting == nullptr || strcmp(setting, "0") != 0;
        atomic_store_explicit(&offered, value, memory_order_relaxed);
    }
    return value != 0;
}

static byte *client_frame_head(byte *head, usize *length, usize capacity,
    i64 content_length, bool keep_alive) {
    byte fields[MAL_HTTP_FRAME_FIELDS_MAX];
    usize fields_length = 0;
    if (content_length == MAL_HTTP_CLIENT_CHUNKED) mal_http_frame_chunked(fields, &fields_length);
    else if (content_length != MAL_HTTP_CLIENT_NO_CONTENT_LENGTH)
        mal_http_frame_content_length(fields, &fields_length, (u64) content_length);
    mal_http_frame_connection(fields, &fields_length, keep_alive, 0);
    mal_http_frame_text(fields, &fields_length, "\r\n");
    if (*length > SIZE_MAX - fields_length) return nullptr;
    usize head_length = *length + fields_length;
    if (head_length > capacity) {
        head = realloc(head, head_length);
        if (head == nullptr) return nullptr;
    }
    memcpy(head + *length, fields, fields_length);
    *length = head_length;
    return head;
}

/* An exchange that offered h2 waits behind its origin's leader from its start rather
 * than from the end of its own lookup, so a slow lookup cannot reorder the streams
 * the shared connection opens. The lookup still runs in case the leader releases it. */
static void client_queue_behind_leader(MalHttpClient *client) {
    if (client->h2_offered && client->keep_alive) (void) h2_park(client);
}

/* Takes ownership of `bytes`, the complete head. */
static bool client_queue_head_bytes(MalHttpClient *client, byte *bytes, usize length,
    i64 content_length, bool chunked, bool keep_alive) {
    MalHttpClientWireWrite *head = calloc(1, sizeof(*head));
    if (head == nullptr) {
        free(bytes);
        return false;
    }
    head->bytes = bytes;
    head->length = length;
    client->request_chunked = chunked;
    client->request_remaining = content_length;
    client->keep_alive = keep_alive;
    client_queue_write(client, head);
    return true;
}

bool mal_http_agent_send_head(MalHost *host, MalHostHandle operation, byte *bytes, usize length,
    i64 content_length, bool chunked, bool keep_alive) {
    MalHttpClient *client = client_find(host, operation);
    if (client == nullptr) {
        free(bytes);
        return false;
    }
    if (!client_queue_head_bytes(client, bytes, length, content_length, chunked, keep_alive)) return false;
    if (client->supplied_stream) { client_stream_write(client); return true; }
    return client->fd < 0 || client_arm_write(client);
}

static bool client_start(
    MalHost *host, const char *host_name, u16 port, const MalHttpClientTls *tls,
    const byte *ca_pem, usize ca_pem_length, const MalTlsClientOptions *tls_options,
    bool keep_alive, byte *request_head,
    usize request_head_len, usize request_head_capacity, i64 content_length, bool head_request,
    u32 timeout_ms, const MalHttpClientDeadlines *deadlines, usize max_header_size, u32 attempt_timeout_ms,
    bool external_lookup, MalHostHandle *operation, bool *reused_out, const MalHttpAgentConnect *agent) {
    if (host == nullptr || host_name == nullptr
        || (agent == nullptr && (request_head == nullptr || request_head_len == 0 || request_head_len > request_head_capacity))
        || content_length < MAL_HTTP_CLIENT_NO_CONTENT_LENGTH || operation == nullptr
        || reused_out == nullptr || !mal_host_operation_start(&host->tasks, operation)) {
        free(request_head);
        return false;
    }
    MalHttpClient *client = calloc(1, sizeof(*client));
    if (client == nullptr) goto fail;
    client->host = host;
    client->operation = *operation;
    client->sequence = atomic_fetch_add_explicit(&client_sequence, 1, memory_order_relaxed);
    client->fd = -1;
    client->timeout.heap_index = -1;
    client->attempt_timeout_ms = attempt_timeout_ms;
    client->attempt_timer = (MalTimer) {.heap_index = -1, .waker = {.fn = client_attempt_timeout, .data = client}};
    client->keep_alive = keep_alive;
    client->agent_managed = agent != nullptr;
    if (agent != nullptr) {
        client->supplied_stream = agent->supplied_stream;
        client->tcp_keep_alive.options = (MalNetKeepAlive) {.enabled = agent->keep_alive, .delay = agent->keep_alive_msecs / 1000};
        client->no_delay = true;
        if (agent->local_address != nullptr) {
            client->local_address = client_copy(agent->local_address, strlen(agent->local_address));
            if (client->local_address == nullptr) goto fail_client;
        }
    }
    client->port = port;
    client->host_name = client_copy(host_name, strlen(host_name));
    if (client->host_name == nullptr) goto fail_client;
    client->timeout.waker = (MalWaker) {.fn = client_timeout_cb, .data = client};
    client->timeout.unreferenced = agent == nullptr;
    client->timeout_ns = (i64) timeout_ms * 1000000;
    if (deadlines != nullptr) client->deadlines = *deadlines;
    client->head_request = head_request;
    client->connect_request = agent != nullptr && agent->connect_request;
    client->tls_operations = tls;
    if (tls != nullptr) {
        const char *verify_name = agent != nullptr && agent->server_name != nullptr ? agent->server_name : host_name;
        // Agent connections serve node:https, whose sockets speak HTTP/1.1 only.
        static const byte h1[] = "\x08http/1.1";
        static const byte h2_or_h1[] = "\x02h2\x08http/1.1";
        client->h2_offered = agent == nullptr && client_fetch_offers_h2();
        int status = tls->create_config((const byte *)verify_name, strlen(verify_name), ca_pem, ca_pem_length,
                client->h2_offered ? h2_or_h1 : h1, client->h2_offered ? sizeof(h2_or_h1) - 1 : sizeof(h1) - 1,
                tls_options, agent != nullptr && agent->insecure, &client->tls_config);
        if (status != MAL_TLS_STATUS_OK) {
            if (agent != nullptr && agent->tls_status != nullptr) *agent->tls_status = status;
            goto fail_client;
        }
    }
    if (!client->supplied_stream) {
        if (!mal_reactor_retain_work(&host->reactor)) goto fail_client;
        client->retained_work = true;
    }
    if (!mal_http_codec_init(&client->codec, HTTP_RESPONSE)) goto fail_client;
    mal_http_codec_set_skip_body(&client->codec, head_request);
    mal_http_codec_set_max_header_size(&client->codec, max_header_size);

    if (request_head != nullptr) {
        byte *head = client_frame_head(request_head, &request_head_len, request_head_capacity,
            content_length, keep_alive);
        if (head == nullptr) goto fail_client;
        request_head = nullptr;
        i64 remaining = content_length == MAL_HTTP_CLIENT_NO_CONTENT_LENGTH ? 0 : content_length;
        if (!client_queue_head_bytes(client, head, request_head_len, remaining,
                content_length == MAL_HTTP_CLIENT_CHUNKED, keep_alive))
            goto fail_client;
    }
    bool reused = false;
    MalHttp2Connection *shared = client->h2_offered && keep_alive ? h2_find(client) : nullptr;
    if (shared != nullptr) {
        client_release_tls(client);
        client->h2_offered = false;
        reused = true;
    } else if (agent == nullptr) {
        reused = keep_alive && client_idle_take(client);
        if (reused) client->h2_offered = false;
    } else if (agent->idle != nullptr && agent->idle->transport.fd >= 0
        && client_matches_idle(client, agent->idle)
        && client_transport_clean(&agent->idle->transport)) {
        client_take_transport(client, agent->idle);
        reused = true;
    }
    if (tls != nullptr) {
        int status = reused ? MAL_TLS_STATUS_OK : tls->from_config(client->tls_config, &client->tls);
        tls->free_config(&client->tls_config);
        if (status != MAL_TLS_STATUS_OK) {
            if (agent != nullptr && agent->tls_status != nullptr) *agent->tls_status = status;
            goto fail_client;
        }
    }
    client->connecting = !reused && !client->supplied_stream;
    client->notify_secure = !reused && tls != nullptr && agent != nullptr;
    client->awaiting_identity = client->notify_secure;
    if (!mal_host_operation_bind(
            &host->tasks, *operation, client)) {
        goto fail_client;
    }
    client->next = host->http_clients;
    host->http_clients = client;
    host->http_client_shutdown = client_shutdown;
    if (shared != nullptr) h2_attach(shared, client);
    if (agent != nullptr) client_arm_timeout(client);
    else client_enter_deadline(client, reused ? MAL_HTTP_CLIENT_DEADLINE_HEADERS : MAL_HTTP_CLIENT_DEADLINE_CONNECT);
    struct sockaddr_storage address;
    socklen_t address_length;
    if (client->supplied_stream) {
        /* The stream already owns its connection and event-loop reference. */
    } else if (reused) {
        // A reused plain Fetch socket can try the wire queue at the next reactor
        // turn. The writer registers for readiness if the socket would block.
        if (!client_schedule_write(client, agent == nullptr && tls == nullptr) || !client_arm_read(client))
            goto fail_linked;
    } else if (mal_net_parse_ip(host_name, port, &address, &address_length)) {
        if (!h2_join(client) && client_connect(client, (const struct sockaddr *) &address, address_length)
            && !client_arm_write(client)) {
            goto fail_linked;
        }
    } else if (external_lookup) {
        // A JS lookup may never invoke its callback. Its own work keeps the loop alive.
        client->awaiting_addresses = true;
        mal_reactor_release_work(&host->reactor);
        client->retained_work = false;
        client_queue_behind_leader(client);
    } else {
        client->awaiting_addresses = true;
        client_queue_behind_leader(client);
        MalHttpClientDns *resolution = calloc(1, sizeof(*resolution));
        if (resolution == nullptr) goto fail_linked;
        char service[6];
        snprintf(service, sizeof(service), "%u", (unsigned)port);
        if (mal_dns_start(host, host_name, service, &resolution->operation) != MAL_DNS_START_OK) {
            free(resolution); goto fail_linked;
        }
        resolution->host = host;
        resolution->client = client;
        resolution->next = client_resolutions;
        client_resolutions = resolution;
        client->resolution = resolution;
    }
    if (!mal_host_operation_activate(&host->tasks, *operation)) {
        goto fail_linked;
    }
    // A refused connect is the request's failure, not its start's: the caller still
    // queues the body, so the deadline timer reports it on the next reactor turn.
    if (client->connect_error != 0) {
        mal_reactor_rearm_timer(&host->reactor, &client->timeout, mal_reactor_now_ns());
    }
    *reused_out = reused;
    return true;

fail_linked:
    client_destroy(client);
    (void) mal_host_operation_abort_start(&host->tasks, *operation);
    return false;
fail_client:
    client_destroy(client);
fail:
    free(request_head);
    (void) mal_host_operation_abort_start(&host->tasks, *operation);
    return false;
}

static const MalHttpClientTls client_tls_operations = {
    .create_config = mal_tcp_tls_create_client_config,
    .from_config = mal_tls_client_from_config,
    .free_config = mal_tls_client_config_free,
    .free = mal_tls_client_free,
    .can_reuse = mal_tls_client_can_reuse,
    .config_reuses = mal_tls_client_config_reuses,
    .is_handshaking = mal_tls_client_is_handshaking,
    .session_info = mal_tls_session_info,
    .pending_session = client_tls_pending_session,
    .clean = client_tls_clean,
    .flush = client_flush_tls,
    .read = client_read_tls,
    .write = client_write_tls,
    .detach = client_tls_detach,
};

bool mal_http_client_start(
    MalHost *host, const char *host_name, u16 port,
    const byte *ca_pem, usize ca_pem_length, const MalTlsClientOptions *tls_options,
    bool keep_alive, byte *request_head, usize request_head_len, usize request_head_capacity, i64 content_length,
    bool head_request, const MalHttpClientDeadlines *deadlines, usize max_header_size, u32 attempt_timeout_ms,
    bool external_lookup, MalHostHandle *operation, bool *reused_out) {
    return client_start(host, host_name, port, nullptr, ca_pem, ca_pem_length, tls_options,
        keep_alive, request_head, request_head_len, request_head_capacity, content_length, head_request,
        0, deadlines, max_header_size, attempt_timeout_ms, external_lookup, operation, reused_out, nullptr);
}

bool mal_http_client_start_tls(
    MalHost *host, const char *host_name, u16 port,
    const byte *ca_pem, usize ca_pem_length, const MalTlsClientOptions *tls_options,
    bool keep_alive, byte *request_head, usize request_head_len, usize request_head_capacity, i64 content_length,
    bool head_request, const MalHttpClientDeadlines *deadlines, usize max_header_size, u32 attempt_timeout_ms,
    bool external_lookup, MalHostHandle *operation, bool *reused_out) {
    return client_start(host, host_name, port, &client_tls_operations, ca_pem, ca_pem_length, tls_options,
        keep_alive, request_head, request_head_len, request_head_capacity, content_length, head_request,
        0, deadlines, max_header_size, attempt_timeout_ms, external_lookup, operation, reused_out, nullptr);
}

static bool client_agent_connect(MalHost *host, const MalHttpAgentConnect *options, const MalHttpClientTls *tls,
    MalHostHandle *operation, bool *reused) {
    return client_start(host, options->host_name, options->port, tls, options->ca, options->ca_length,
        options->tls_options, options->keep_alive, nullptr, 0, 0, 0, options->head_request, options->timeout_ms,
        nullptr, options->max_header_size, options->attempt_timeout_ms, true, operation, reused, options);
}

bool mal_http_agent_connect(MalHost *host, const MalHttpAgentConnect *options, MalHostHandle *operation, bool *reused) {
    return client_agent_connect(host, options, nullptr, operation, reused);
}

bool mal_https_agent_connect(MalHost *host, const MalHttpAgentConnect *options, MalHostHandle *operation, bool *reused) {
    return client_agent_connect(host, options, &client_tls_operations, operation, reused);
}

bool mal_http_client_drain_dns(MalHost *host) {
    MalHostTask task;
    if (!mal_host_peek_task(&host->tasks, &task)) return false;
    MalHttpClientDns **link = &client_resolutions;
    while (*link != nullptr && ((*link)->host != host || (*link)->operation != task.operation)) link = &(*link)->next;
    if (*link == nullptr || !mal_host_next_task(&host->tasks, &task)) return false;
    MalHttpClientDns *resolution = *link;
    *link = resolution->next;
    MalHttpClient *client = resolution->client;
    if (client != nullptr) {
        client->resolution = nullptr;
        const MalDnsResult *result = task.data;
        if (task.kind != MAL_HOST_TASK_TERMINAL || task.result != MAL_HOST_TERMINAL_OK
            || result == nullptr) {
            client_fail_resolution(client, mal_dns_result_error(result));
        } else {
            usize count = mal_dns_result_address_count(result);
            MalNetAddress *addresses = calloc(count, sizeof(*addresses));
            if (addresses != nullptr) {
                for (usize i = 0; i < count; i++) {
                    const struct sockaddr *addr = mal_dns_result_address(result, i, &addresses[i].length);
                    memcpy(&addresses[i].storage, addr, addresses[i].length);
                    const void *ip = addr->sa_family == AF_INET ? (const void *) &((const struct sockaddr_in *) addr)->sin_addr
                        : (const void *) &((const struct sockaddr_in6 *) addr)->sin6_addr;
                    inet_ntop(addr->sa_family, ip, addresses[i].text, sizeof addresses[i].text);
                }
            }
            if (addresses == nullptr || !mal_net_order_addresses(&addresses, &count)) {
                free(addresses);
                client_fail(client, "Failed to allocate HTTP connection attempts");
            } else mal_http_client_resolved(host, client->operation, addresses, count);
        }
    }
    mal_host_task_release(&host->tasks, &task);
    free(resolution);
    return true;
}

bool mal_http_agent_socket_write_pending(const MalHttpAgentSocket *socket) {
    return socket->transport != nullptr && socket->transport->write_head != nullptr;
}

bool mal_http_agent_socket_write(MalHttpAgentSocket *socket, byte *bytes, usize length, MalHostHandle *operation) {
    MalHttpClient *client = socket->transport;
    if (client == nullptr || (client->operation == 0 && client->fd < 0)) return false;
    MalHttpClientWireWrite *write = calloc(1, sizeof(*write));
    if (write == nullptr || !mal_host_operation_start(&client->host->tasks, operation)) {
        free(write);
        return false;
    }
    mal_host_operation_activate(&client->host->tasks, *operation);
    write->raw_operation = *operation;
    write->bytes = bytes;
    write->length = length;
    bool was_empty = client->write_head == nullptr;
    client_queue_write(client, write);
    if (was_empty && !client->connecting) client_write_ready(client);
    return true;
}

void mal_http_client_set_trailers(MalHost *host, MalHostHandle operation, byte *lines, usize length) {
    MalHttpClient *client = client_find(host, operation);
    if (client == nullptr) {
        free(lines);
        return;
    }
    free(client->request_trailers);
    client->request_trailers = lines;
    client->request_trailers_length = length;
}

MalHttpClientWriteResult mal_http_client_write_frame(
    MalHost *host, MalHostHandle operation, byte *bytes, usize length,
    u64 token, bool end_stream, usize frame_length, bool frame_end, bool borrowed) {
    MalHttpClient *client = client_find(host, operation);
    // An owned write without bytes is a failed allocation; an empty borrowed one needs none.
    if (client == nullptr || (bytes == nullptr && (!borrowed || length > 0)) || client->request_final_queued) {
        return MAL_HTTP_CLIENT_WRITE_CLOSED;
    }
    usize budget = MAL_HTTP_CLIENT_WRITE_MAX;
    if (length > budget && client->queued_plain_bytes <= budget
        && client->tls_operations == nullptr && !client->supplied_stream) {
        budget = client->queued_plain_bytes + INT32_MAX;
    }
    // An upgraded exchange takes all that the request wrote, for mal_http_agent_detach.
    if (length != 0 && !client->upgraded && (client->queued_plain_bytes >= budget || length > budget - client->queued_plain_bytes)) {
        return MAL_HTTP_CLIENT_WRITE_WOULD_BLOCK;
    }
    MalHttpClientWireWrite *write = calloc(1, sizeof(*write));
    if (write == nullptr) return MAL_HTTP_CLIENT_WRITE_WOULD_BLOCK;
    // A server reads what follows the declared length as another request, so the surplus
    // never leaves. It would take the next request for a missing rest, so a request that
    // ends short is the connection's last.
    usize submitted = length;
    if (client->request_remaining >= 0) {
        if ((u64) length > (u64) client->request_remaining) length = (usize) client->request_remaining;
        if (end_stream && (u64) length != (u64) client->request_remaining) client->keep_alive = false;
    }
    write->length = length;
    bool chunked = client->request_chunked && client->h2 == nullptr;
    if (chunked && end_stream && client->request_trailers != nullptr) {
        usize trailed_length;
        byte *trailed = mal_http_frame_trailers(bytes, length, frame_length, frame_end,
            client->request_trailers, client->request_trailers_length, &trailed_length);
        if (trailed == nullptr) {
            free(write);
            return MAL_HTTP_CLIENT_WRITE_WOULD_BLOCK;
        }
        if (!borrowed) free(bytes);
        bytes = trailed;
        write->length = trailed_length;
        borrowed = chunked = false;
    }
    write->bytes = bytes;
    write->plain_length = submitted;
    write->token = token;
    write->notify = true;
    write->end_stream = end_stream;
    write->borrowed = borrowed;
    if (chunked) {
        if (frame_length > 0) write->prefix_length = mal_http_frame_chunk_prefix(write->prefix, frame_length);
        write->suffix_length = mal_http_frame_chunk_suffix(write->suffix, frame_end, end_stream);
    }
    if (length > 0) client->queued_plain_bytes += write->length;
    if (client->request_remaining >= 0) client->request_remaining -= (i64) length;
    if (end_stream) client->request_final_queued = true;
    bool was_empty = client->write_tail == nullptr;
    client_queue_write(client, write);
    if (client->h2 != nullptr) h2_kick(client->h2);
    else if (was_empty && !client->connecting) {
        if (client->supplied_stream) client_stream_write(client);
        else client_write_ready(client);
    }
    return MAL_HTTP_CLIENT_WRITE_ACCEPTED;
}

MalHttpClientWriteResult mal_http_client_write_owned(
    MalHost *host, MalHostHandle operation, byte *bytes, usize length, u64 token, bool end_stream) {
    return mal_http_client_write_frame(host, operation, bytes, length, token, end_stream, length, length != 0, false);
}

MalHttpClientWriteResult mal_http_client_write_borrowed(
    MalHost *host, MalHostHandle operation, const byte *bytes, usize length, u64 token, bool end_stream) {
    // A borrowed write is only read: the transport sends it and never frees it.
    return mal_http_client_write_frame(
        host, operation, (byte *) bytes, length, token, end_stream, length, length != 0, true);
}

bool mal_http_client_set_timeout(
    MalHost *host, MalHostHandle operation, u32 timeout_ms) {
    MalHttpClient *client = client_find(host, operation);
    if (client == nullptr) return false;
    client->timeout_ns = (i64) timeout_ms * 1000000;
    // The timer also delivers a synchronous connect refusal on the next turn.
    if (client->connect_error == 0) client_arm_timeout(client);
    return true;
}

bool mal_http_client_read_credit(
    MalHost *host, MalHostHandle operation, usize bytes) {
    MalHttpClient *client = client_find(host, operation);
    if (client == nullptr || bytes == 0 || client->response_complete
        || bytes > MAL_HTTP_CLIENT_READ_MAX - client->read_credit) {
        return false;
    }
    if (!client->supplied_stream && !client->awaiting_addresses && !client->retained_work && !client->read_op.unreferenced) {
        if (!mal_reactor_retain_work(&host->reactor)) return false;
        client->retained_work = true;
    }
    client->response_waiting_for_credit = false;
    bool resumed = client->read_credit == 0;
    client->read_credit += bytes;
    if (resumed && client->deadline == MAL_HTTP_CLIENT_DEADLINE_BODY) client_arm_deadline(client);
    client_process_response(client);
    return true;
}

void mal_http_client_unref_when_read_blocked(MalHost *host, MalHostHandle operation) {
    MalHttpClient *client = client_find(host, operation);
    if (client == nullptr) return;
    client->unref_when_read_blocked = true;
    client_unref_if_read_blocked(client);
}

bool mal_http_client_response_complete_ack(
    MalHost *host, MalHostHandle operation) {
    MalHttpClient *client = client_find(host, operation);
    if (client == nullptr) return true;
    if (!client->response_complete || client->request_complete) return false;
    // An HTTP/2 stream keeps uploading after the response; the connection watches the peer.
    if (client->h2 != nullptr) return true;
    if (client->read_ended) {
        client_fail_as(client,
        "HTTP peer closed before request upload completed", MAL_HTTP_CLIENT_FAILURE_PEER_CLOSED);
        return true;
    }
    if (!client_arm_read(client)) {
        client_fail(client, "Failed to monitor HTTP peer");
    }
    return true;
}

bool mal_http_client_cancel(MalHost *host, MalHostHandle operation) {
    if (host == nullptr || operation == 0) return false;
    MalHttpClient *client = client_find(host, operation);
    if (client != nullptr) {
        if (!mal_host_operation_cancel(&host->tasks, operation)) return false;
        client_destroy(client);
        return true;
    }
    return mal_host_operation_cancel(&host->tasks, operation);
}

static void client_shutdown(MalHost *host) {
    mal_http_client_close_idle(host);
    while (host->http_clients != nullptr) {
        MalHttpClient *client = host->http_clients;
        (void) mal_host_operation_cancel(&host->tasks, client->operation);
        client_destroy(client);
    }
    while (host->http2_connections != nullptr) h2_close(host->http2_connections);
    MalHttpClientDns **link = &client_resolutions;
    while (*link != nullptr) {
        MalHttpClientDns *resolution = *link;
        if (resolution->host != host) { link = &resolution->next; continue; }
        *link = resolution->next;
        free(resolution);
    }
}
