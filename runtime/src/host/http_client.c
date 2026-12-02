#include "http_client.h"

#include <arpa/inet.h>
#include <errno.h>
#include <netdb.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "host.h"
#include "net.h"
#include "tcp.h"
#include "dns.h"
#include "mal_tls.h"
#include "reactor.h"

#define MAL_HTTP_CLIENT_IO_TURN (64 * 1024)
#define MAL_HTTP_CLIENT_READ_INIT 4096
#define MAL_HTTP_CLIENT_READ_MAX (256 * 1024)
#define MAL_HTTP_CLIENT_WRITE_MAX (256 * 1024)
#define MAL_HTTP_CLIENT_IDLE_MAX 16
#define MAL_HTTP_CLIENT_IDLE_NS 5000000000LL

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
    usize plain_length;
    u64 token;
    MalHostHandle raw_operation;
    bool notify;
    bool end_stream;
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
    MalTlsClient *tls;
    byte *tls_input;
    usize tls_input_length;
    usize tls_input_offset;
    byte *tls_ciphertext;
    usize tls_ciphertext_length;
    usize tls_ciphertext_offset;
    MalOp read_op;
    MalOp write_op;
    MalTimer timeout;
    i64 timeout_ns;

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
    bool retained_work;
    bool keep_alive;
    bool agent_managed;
    bool no_delay;
    MalNetKeepAlive tcp_keep_alive;
    MalHttpAgentSocket *socket;
    bool supplied_stream;
    char *local_address;
    bool response_reusable;
    char *host_name;
    u16 port;
    struct MalHttpClient *next;
} MalHttpClient;

typedef struct MalHttpClientTls {
    typeof(mal_tcp_tls_create_client) *create;
    typeof(mal_tls_client_free) *free;
    typeof(mal_tls_client_can_reuse) *can_reuse;
    typeof(mal_tls_client_is_handshaking) *is_handshaking;
    void (*pending_session)(MalHttpClient *, MalHttpClientProgress *);
    bool (*clean)(MalHttpClient *);
    int (*flush)(MalHttpClient *);
    ssize_t (*read)(MalHttpClient *, byte *, usize);
    ssize_t (*write)(MalHttpClient *, const byte *, usize);
} MalHttpClientTls;

typedef struct MalHttpClientIdle {
    MalHttpClient transport;
    i64 expires_ns;
    void (*on_close)(void);
    struct MalHttpClientIdle *next;
} MalHttpClientIdle;

struct MalHttpClientDns {
    MalHost *host;
    MalHostHandle operation;
    MalHttpClient *client;
    MalHttpClientDns *next;
};

static MalHttpClientDns *client_resolutions;

static void client_read_ready(void *data);
static void client_write_ready(void *data);
static void client_process_response(MalHttpClient *client);
static ssize_t client_transport_read(MalHttpClient *client, byte *bytes, usize length);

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

static bool client_matches_idle(MalHttpClient *client, MalHttpClientIdle *idle) {
    return idle->transport.port == client->port && strcmp(idle->transport.host_name, client->host_name) == 0
        && (client->tls == nullptr ? idle->transport.tls == nullptr :
            idle->transport.tls != nullptr && client->tls_operations->can_reuse(client->tls, idle->transport.tls));
}

static void client_drop_writes(MalHttpClient *client) {
    while (client->write_head != nullptr) {
        MalHttpClientWireWrite *write = client->write_head;
        client->write_head = write->next;
        if (write->raw_operation != 0)
            mal_host_operation_cancel(&client->host->tasks, write->raw_operation);
        free(write->bytes);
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
    mal_reactor_cancel_op(&idle->transport.host->reactor, &idle->transport.write_op);
    client_drop_writes(&idle->transport);
    mal_net_close(idle->transport.fd);
    idle->transport.fd = -1;
    idle->on_close();
}

void mal_http_agent_idle_destroy(MalHttpClientIdle *idle) {
    if (idle->transport.fd < 0) return;
    client_idle_unwatch(idle);
    client_idle_ready(idle);
}

bool mal_http_agent_idle_closed(MalHttpClientIdle *idle) {
    return idle->transport.fd < 0;
}

void mal_http_agent_idle_free(MalHttpClientIdle *idle) {
    if (idle == nullptr) return;
    if (idle->transport.socket != nullptr) mal_http_agent_socket_unbind(idle->transport.socket);
    client_idle_unwatch(idle);
    mal_net_close(idle->transport.fd);
    mal_reactor_cancel_op(&idle->transport.host->reactor, &idle->transport.write_op);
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

static void client_idle_prune(MalHost *host) {
    MalHttpClientIdle **link = &host->http_idle_clients;
    i64 now = mal_reactor_now_ns();
    usize count = 0;
    while (*link != nullptr) {
        MalHttpClientIdle *idle = *link;
        if (idle->expires_ns <= now || count >= MAL_HTTP_CLIENT_IDLE_MAX
            || !client_transport_clean(&idle->transport)) {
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
        if (client_matches_idle(client, idle)) {
            *link = idle->next;
            client_take_transport(client, idle);
            free(idle->transport.host_name);
            free(idle);
            return true;
        }
        link = &idle->next;
    }
    return false;
}

static MalHttpClientIdle *client_detach_transport(MalHttpClient *client) {
    if (!client->keep_alive || !client->response_reusable || client->fd < 0
        || client->read_length != 0 || client->read_ended || client->read_failed
        || (client->write_head != nullptr && client->write_head->raw_operation == 0) || !client_transport_clean(client)) return nullptr;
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
    client_release_tls(client);
    free(client->tls_input);
    free(client->tls_ciphertext);
    free(client->local_address);
    free(client->host_name);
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

static void client_fail_read(MalHttpClient *client) {
    if (client->agent_managed && client->read_ended && !client->response_head_seen
        && client->tls != nullptr && !client->tls_operations->is_handshaking(client->tls)) {
        client_fail_as(client, "HTTP peer closed before responding", MAL_HTTP_CLIENT_FAILURE_PEER_CLOSED);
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
    if (client->fd >= 0 && client->tcp_keep_alive.enabled)
        (void) mal_net_keep_alive(client->fd, client->tcp_keep_alive);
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
    client_connect_next(client);
}

/*
 * A configured inactivity deadline covers the whole exchange: the connect handshake, the
 * wait for response headers, and every gap between response body reads. Socket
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
    client_fail_as(client, "HTTP request timed out", MAL_HTTP_CLIENT_FAILURE_TIMEOUT);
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
    client->tcp_keep_alive = options;
    if (client->fd >= 0) (void) mal_net_keep_alive(client->fd, options);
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
        || client->read_op.active || client->fd < 0 || client->read_ended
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

static bool client_arm_write(MalHttpClient *client) {
    if (client->write_op.active || client->fd < 0) return true;
    client->write_op = (MalOp) {
        .fd = client->fd,
        .interest = MAL_IO_WRITE,
        .waker = {.fn = client_write_ready, .data = client},
    };
    return mal_reactor_add_op(&client->host->reactor, &client->write_op);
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
    return true;
}

static bool client_handle_response_event(MalHttpClient *client) {
    MalHttpCodecEventKind event = mal_http_codec_event(&client->codec);
    if (event == MAL_HTTP_CODEC_EVENT_HEAD) {
        MalHttpCodecHead *head = mal_http_codec_take_head(&client->codec);
        if (head == nullptr || head->upgrade || head->status_code == 101) {
            mal_http_codec_head_free(head);
            return false;
        }
        if (head->status_code >= 100 && head->status_code < 200) {
            mal_http_codec_head_free(head);
            return true;
        }
        return client_publish_head(client, head);
    }
    if (event == MAL_HTTP_CODEC_EVENT_BODY) {
        usize length = 0;
        byte *bytes = mal_http_codec_take_body(&client->codec, &length);
        if (bytes == nullptr || !client->response_head_seen
            || length > client->read_credit) {
            free(bytes);
            return false;
        }
        client->read_credit -= length;
        MalHttpClientProgress *progress = calloc(1, sizeof(*progress));
        if (progress == nullptr) {
            free(bytes);
            return false;
        }
        progress->kind = MAL_HTTP_CLIENT_PROGRESS_RESPONSE_BODY;
        progress->bytes = bytes;
        progress->length = length;
        return client_progress(client, progress);
    }
    if (event == MAL_HTTP_CODEC_EVENT_COMPLETE) {
        mal_http_codec_clear_event(&client->codec);
        if (!client->response_head_seen) return true;
        MalHttpClientProgress *progress = calloc(1, sizeof(*progress));
        if (progress == nullptr) return false;
        progress->kind = MAL_HTTP_CLIENT_PROGRESS_RESPONSE_COMPLETE;
        if (!client_progress(client, progress)) return false;
        client->response_complete = true;
        return true;
    }
    return true;
}

static void client_process_response(MalHttpClient *client) {
    usize turn = 0;
    while (!client->response_complete) {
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

static int client_flush_tls(MalHttpClient *client) {
    usize turn = 0;
    while (turn < MAL_HTTP_CLIENT_IO_TURN) {
        if (client->tls_ciphertext == nullptr) {
            if (mal_tls_client_wants_write(client->tls) <= 0) return 1;
            byte *bytes = malloc(16384);
            usize produced = 0;
            if (bytes == nullptr) { errno = ENOMEM; return -1; }
            if (mal_tls_client_write_ciphertext(client->tls, (uint8_t *)bytes,
                    16384, &produced) != MAL_TLS_STATUS_OK) {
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
            client_arm_timeout(client);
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
            if (status != MAL_TLS_STATUS_OK || consumed > available || consumed == 0) {
                if (status == MAL_TLS_STATUS_NAME_MISMATCH) client->tls_failure = MAL_HTTP_CLIENT_FAILURE_TLS_NAME;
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
            client_arm_timeout(client);
            client->tls_input_length = (usize)count;
            client->tls_input_offset = 0;
            turn += (usize)count;
            continue;
        }
        if (count < 0 && errno == EINTR) continue;
        if (count == 0) {
            client->read_ended = true;
            usize consumed = 0;
            if (mal_tls_client_read_ciphertext(client->tls, nullptr, 0, &consumed) != MAL_TLS_STATUS_OK
                || mal_tls_client_read_plaintext(client->tls, (uint8_t *)bytes, length, &produced) != MAL_TLS_STATUS_OK) {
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
                client_arm_timeout(client);
                continue;
            }
            if (count == 0) {
                client_fail(
                    client, "HTTP peer closed before request upload completed");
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
            client_arm_timeout(client);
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
    free(write->bytes);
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
    if (write == nullptr) return;
    MalHttpClientProgress *progress = calloc(1, sizeof(*progress));
    if (progress == nullptr) {
        client_fail(client, "HTTP stream write allocation failed");
        return;
    }
    progress->kind = MAL_HTTP_CLIENT_PROGRESS_STREAM_WRITE;
    progress->length = write->prefix_length + write->length + write->suffix_length;
    if (write->prefix_length == 0 && write->suffix_length == 0) {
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
    if (!client_progress(client, progress)) client_fail(client, "Failed to queue HTTP stream write");
}

void mal_http_client_stream_written(MalHost *host, MalHostHandle operation) {
    MalHttpClient *client = client_find(host, operation);
    if (client == nullptr || !client->supplied_stream || client->write_head == nullptr) return;
    client->queued_plain_bytes -= client->write_head->plain_length;
    if (client_finish_write(client, client->write_head)) client_stream_write(client);
}

bool mal_http_client_stream_blocked(MalHost *host, MalHostHandle operation) {
    MalHttpClient *client = client_find(host, operation);
    return client != nullptr && client->response_waiting_for_credit;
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
    else if (!client->request_complete) client_fail(client, "HTTP peer closed before request upload completed");
    if (!had_head) return MAL_HTTP_STREAM_NO_RESPONSE;
    return !had_response && client_find(host, operation) == nullptr ? MAL_HTTP_STREAM_TRUNCATED : MAL_HTTP_STREAM_END;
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
        free(client->connect_addresses);
        client->connect_addresses = nullptr;
        client->connecting = false;
        if (client->agent_managed) {
            MalHttpClientProgress *progress = calloc(1, sizeof(*progress));
            if (progress != nullptr) progress->kind = MAL_HTTP_CLIENT_PROGRESS_CONNECTED;
            if (progress == nullptr || !client_progress(client, progress)) {
                client_fail(client, "Failed to notify HTTP connection");
                return;
            }
        }
        client_arm_timeout(client);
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
        if (client->write_head == nullptr) break;
        MalHttpClientWireWrite *write = client->write_head;
        byte *bytes;
        usize available;
        bool body = false;
        if (write->prefix_offset < write->prefix_length) {
            bytes = write->prefix + write->prefix_offset;
            available = write->prefix_length - write->prefix_offset;
        } else if (write->offset < write->length) {
            bytes = write->bytes + write->offset;
            available = write->length - write->offset;
            body = write->plain_length > 0;
        } else if (write->suffix_offset < write->suffix_length) {
            bytes = write->suffix + write->suffix_offset;
            available = write->suffix_length - write->suffix_offset;
        } else {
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
        if (turn >= MAL_HTTP_CLIENT_IO_TURN) break;
        if (available > MAL_HTTP_CLIENT_IO_TURN - turn) {
            available = MAL_HTTP_CLIENT_IO_TURN - turn;
        }
        ssize_t count = client_transport_write(client, bytes, available);
        if (count > 0) {
            usize length = (usize) count;
            turn += length;
            client_arm_timeout(client);
            if (write->prefix_offset < write->prefix_length) {
                write->prefix_offset += length;
            } else if (body) {
                write->offset += length;
                client->queued_plain_bytes -= length;
            } else if (write->offset < write->length) {
                write->offset += length;
            } else {
                write->suffix_offset += length;
            }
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

static void client_shutdown(MalHost *host);

byte *mal_http_client_encode_head(const byte *request_head, usize request_head_len,
    i64 content_length, bool keep_alive, usize *length) {
    const char *connection = keep_alive ? "keep-alive" : "close";
    char framing[128];
    int framing_length = content_length < 0
        ? snprintf(framing, sizeof(framing),
            "Transfer-Encoding: chunked\r\nConnection: %s\r\n\r\n", connection)
        : snprintf(
            framing, sizeof(framing),
            "Content-Length: %lld\r\nConnection: %s\r\n\r\n",
            (long long) content_length, connection);
    if (framing_length < 0
        || request_head_len > SIZE_MAX - (usize) framing_length) {
        return nullptr;
    }
    usize head_length = request_head_len + (usize) framing_length;
    byte *head_bytes = malloc(head_length);
    if (head_bytes == nullptr) return nullptr;
    memcpy(head_bytes, request_head, request_head_len);
    memcpy(
        head_bytes + request_head_len,
        framing,
        (usize) framing_length);
    *length = head_length;
    return head_bytes;
}

static bool client_queue_head(MalHttpClient *client, const byte *request_head, usize request_head_len,
    i64 content_length, bool keep_alive) {
    MalHttpClientWireWrite *head = calloc(1, sizeof(*head));
    if (head == nullptr) return false;
    head->bytes = mal_http_client_encode_head(request_head, request_head_len, content_length, keep_alive, &head->length);
    if (head->bytes == nullptr) { free(head); return false; }
    client->request_chunked = content_length < 0;
    client->request_remaining = content_length;
    client->keep_alive = keep_alive;
    client_queue_write(client, head);

    return true;
}

bool mal_http_agent_send_head(MalHost *host, MalHostHandle operation, const byte *bytes, usize length,
    i64 content_length, bool keep_alive) {
    MalHttpClient *client = client_find(host, operation);
    if (client == nullptr || !client_queue_head(client, bytes, length, content_length, keep_alive)) return false;
    if (client->supplied_stream) { client_stream_write(client); return true; }
    return client->fd < 0 || client_arm_write(client);
}

static bool client_start(
    MalHost *host, const char *host_name, u16 port, const MalHttpClientTls *tls,
    const byte *ca_pem, usize ca_pem_length, const MalTlsClientOptions *tls_options,
    bool keep_alive, byte *request_head,
    usize request_head_len, i64 content_length, bool head_request,
    u32 timeout_ms, usize max_header_size, u32 attempt_timeout_ms, bool external_lookup,
    MalHostHandle *operation, bool *reused_out, const MalHttpAgentConnect *agent) {
    if (host == nullptr || host_name == nullptr || (agent == nullptr && (request_head == nullptr || request_head_len == 0)) || content_length < -1 || operation == nullptr
        || reused_out == nullptr || !mal_host_operation_start(&host->tasks, operation)) {
        return false;
    }
    MalHttpClient *client = calloc(1, sizeof(*client));
    if (client == nullptr) goto fail;
    client->host = host;
    client->operation = *operation;
    client->fd = -1;
    client->timeout.heap_index = -1;
    client->attempt_timeout_ms = attempt_timeout_ms;
    client->attempt_timer = (MalTimer) {.heap_index = -1, .waker = {.fn = client_attempt_timeout, .data = client}};
    client->keep_alive = keep_alive;
    client->agent_managed = agent != nullptr;
    if (agent != nullptr) {
        client->supplied_stream = agent->supplied_stream;
        client->tcp_keep_alive = (MalNetKeepAlive) {.enabled = agent->keep_alive, .delay = agent->keep_alive_msecs / 1000};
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
    client->timeout_ns = (i64) timeout_ms * 1000000;
    client->head_request = head_request;
    client->tls_operations = tls;
    if (tls != nullptr) {
        const char *verify_name = agent != nullptr && agent->server_name != nullptr ? agent->server_name : host_name;
        int status = tls->create((const byte *)verify_name, strlen(verify_name),
                ca_pem, ca_pem_length, (const byte *)"http/1.1", 8, tls_options, agent != nullptr && agent->insecure, &client->tls);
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

    if (request_head != nullptr && !client_queue_head(client, request_head, request_head_len, content_length, keep_alive))
        goto fail_client;
    bool reused = false;
    if (agent == nullptr) {
        reused = keep_alive && client_idle_take(client);
    } else if (agent->idle != nullptr && agent->idle->transport.fd >= 0
        && client_matches_idle(client, agent->idle)
        && client_transport_clean(&agent->idle->transport)) {
        client_take_transport(client, agent->idle);
        reused = true;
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
    client_arm_timeout(client);
    struct sockaddr_storage address;
    socklen_t address_length;
    if (client->supplied_stream) {
        /* The stream already owns its connection and event-loop reference. */
    } else if (reused) {
        if (!client_arm_write(client) || !client_arm_read(client)) goto fail_linked;
    } else if (mal_net_parse_ip(host_name, port, &address, &address_length)) {
        if (client_connect(client, (const struct sockaddr *) &address, address_length)
            && !client_arm_write(client)) {
            goto fail_linked;
        }
    } else if (external_lookup) {
        // A JS lookup may never invoke its callback. Its own work keeps the loop alive.
        client->awaiting_addresses = true;
        mal_reactor_release_work(&host->reactor);
        client->retained_work = false;
    } else {
        client->awaiting_addresses = true;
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
    free(request_head);
    *reused_out = reused;
    return true;

fail_linked:
    client_destroy(client);
    (void) mal_host_operation_abort_start(&host->tasks, *operation);
    return false;
fail_client:
    client_destroy(client);
fail:
    (void) mal_host_operation_abort_start(&host->tasks, *operation);
    return false;
}

static const MalHttpClientTls client_tls_operations = {
    .create = mal_tcp_tls_create_client,
    .free = mal_tls_client_free,
    .can_reuse = mal_tls_client_can_reuse,
    .is_handshaking = mal_tls_client_is_handshaking,
    .pending_session = client_tls_pending_session,
    .clean = client_tls_clean,
    .flush = client_flush_tls,
    .read = client_read_tls,
    .write = client_write_tls,
};

bool mal_http_client_start(
    MalHost *host, const char *host_name, u16 port,
    const byte *ca_pem, usize ca_pem_length, const MalTlsClientOptions *tls_options,
    bool keep_alive, byte *request_head, usize request_head_len, i64 content_length,
    bool head_request, u32 timeout_ms, usize max_header_size, u32 attempt_timeout_ms, bool external_lookup,
    MalHostHandle *operation, bool *reused_out) {
    return client_start(host, host_name, port, nullptr, ca_pem, ca_pem_length, tls_options,
        keep_alive, request_head, request_head_len, content_length, head_request,
        timeout_ms, max_header_size, attempt_timeout_ms, external_lookup, operation, reused_out, nullptr);
}

bool mal_http_client_start_tls(
    MalHost *host, const char *host_name, u16 port,
    const byte *ca_pem, usize ca_pem_length, const MalTlsClientOptions *tls_options,
    bool keep_alive, byte *request_head, usize request_head_len, i64 content_length,
    bool head_request, u32 timeout_ms, usize max_header_size, u32 attempt_timeout_ms, bool external_lookup,
    MalHostHandle *operation, bool *reused_out) {
    return client_start(host, host_name, port, &client_tls_operations, ca_pem, ca_pem_length, tls_options,
        keep_alive, request_head, request_head_len, content_length, head_request,
        timeout_ms, max_header_size, attempt_timeout_ms, external_lookup, operation, reused_out, nullptr);
}

static bool client_agent_connect(MalHost *host, const MalHttpAgentConnect *options, const MalHttpClientTls *tls,
    MalHostHandle *operation, bool *reused) {
    return client_start(host, options->host_name, options->port, tls, options->ca, options->ca_length,
        options->tls_options, options->keep_alive, nullptr, 0, 0, options->head_request, options->timeout_ms,
        options->max_header_size, options->attempt_timeout_ms, true, operation, reused, options);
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

MalHttpClientWriteResult mal_http_client_write_frame_owned(
    MalHost *host, MalHostHandle operation, byte *bytes, usize length,
    u64 token, bool end_stream, usize frame_length, bool frame_end) {
    MalHttpClient *client = client_find(host, operation);
    if (client == nullptr || bytes == nullptr || client->request_final_queued) {
        return MAL_HTTP_CLIENT_WRITE_CLOSED;
    }
    if (length > MAL_HTTP_CLIENT_WRITE_MAX - client->queued_plain_bytes) {
        return MAL_HTTP_CLIENT_WRITE_WOULD_BLOCK;
    }
    if (client->request_remaining >= 0
        && ((u64) length > (u64) client->request_remaining
            || (end_stream && (u64) length != (u64) client->request_remaining))) {
        return MAL_HTTP_CLIENT_WRITE_CLOSED;
    }
    MalHttpClientWireWrite *write = calloc(1, sizeof(*write));
    if (write == nullptr) return MAL_HTTP_CLIENT_WRITE_WOULD_BLOCK;
    write->bytes = bytes;
    write->length = length;
    write->plain_length = length;
    write->token = token;
    write->notify = true;
    write->end_stream = end_stream;
    if (client->request_chunked) {
        if (frame_length > 0) {
            int prefix_length = snprintf(
                (char *) write->prefix, sizeof(write->prefix), "%zx\r\n", frame_length);
            if (prefix_length < 0 || (usize) prefix_length >= sizeof(write->prefix)) {
                write->bytes = nullptr;
                free(write);
                return MAL_HTTP_CLIENT_WRITE_CLOSED;
            }
            write->prefix_length = (usize) prefix_length;
        }
        if (frame_end) {
            const char *suffix = end_stream ? "\r\n0\r\n\r\n" : "\r\n";
            write->suffix_length = end_stream ? 7 : 2;
            memcpy(write->suffix, suffix, write->suffix_length);
        } else if (end_stream) {
            memcpy(write->suffix, "0\r\n\r\n", 5);
            write->suffix_length = 5;
        }
    }
    client->queued_plain_bytes += length;
    if (client->request_remaining >= 0) client->request_remaining -= (i64) length;
    if (end_stream) client->request_final_queued = true;
    bool was_empty = client->write_tail == nullptr;
    client_queue_write(client, write);
    if (was_empty && !client->connecting) {
        if (client->supplied_stream) client_stream_write(client);
        else client_write_ready(client);
    }
    return MAL_HTTP_CLIENT_WRITE_ACCEPTED;
}

MalHttpClientWriteResult mal_http_client_write_owned(
    MalHost *host, MalHostHandle operation, byte *bytes, usize length, u64 token, bool end_stream) {
    return mal_http_client_write_frame_owned(host, operation, bytes, length, token, end_stream, length, length != 0);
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
    client->read_credit += bytes;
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
    if (client->read_ended) {
        client_fail(client, "HTTP peer closed before request upload completed");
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
    MalHttpClientDns **link = &client_resolutions;
    while (*link != nullptr) {
        MalHttpClientDns *resolution = *link;
        if (resolution->host != host) { link = &resolution->next; continue; }
        *link = resolution->next;
        free(resolution);
    }
}
