#pragma once

#include <netinet/in.h>

#include "./defaults.h"
#include "dns.h"
#include "net.h"
#include "net_transfer.h"
#include "host_task.h"
#include "http_codec.h"

typedef struct MalTlsClient MalTlsClient;
typedef struct MalTlsClientOptions MalTlsClientOptions;

typedef struct MalHost MalHost;

/* The phases undici bounds with its connect, headers and body timeouts. */
typedef enum MalHttpClientDeadline {
    MAL_HTTP_CLIENT_DEADLINE_NONE = 0,
    /* Resolving, connecting and the TLS handshake; progress does not restart it. */
    MAL_HTTP_CLIENT_DEADLINE_CONNECT,
    /* From the established connection to the final response head. Upload progress
     * restarts it and the response bytes before the head do not. */
    MAL_HTTP_CLIENT_DEADLINE_HEADERS,
    /* Between response body chunks; it stops while the consumer withholds read credit
     * and restarts in full when credit returns. */
    MAL_HTTP_CLIENT_DEADLINE_BODY,
} MalHttpClientDeadline;

/* Windows for a standalone exchange's deadlines; zero leaves a phase unbounded. */
typedef struct MalHttpClientDeadlines {
    u32 connect_ms;
    u32 headers_ms;
    u32 body_ms;
} MalHttpClientDeadlines;

typedef enum MalHttpClientFailure {
    MAL_HTTP_CLIENT_FAILURE_OTHER = 0,
    /* A standalone exchange passed `deadline`. A connect deadline reports the addresses
     * it attempted in `attempts`, or the host in `address` when it had one or none.
     * Agent sockets report inactivity as progress instead. */
    MAL_HTTP_CLIENT_FAILURE_TIMEOUT,
    /* The peer closed the connection before the response completed. Before a head
     * arrives, a reused keep-alive connection meets this when the server closes it
     * meanwhile. */
    MAL_HTTP_CLIENT_FAILURE_PEER_CLOSED,
    /* A read or write on the connection failed with `error_number`; `syscall` names
     * the call. */
    MAL_HTTP_CLIENT_FAILURE_SOCKET,
    /* Connecting to `address`:`port` failed with `error_number`. */
    MAL_HTTP_CLIENT_FAILURE_CONNECT,
    /* Resolving the host name failed as `resolution` describes. */
    MAL_HTTP_CLIENT_FAILURE_RESOLUTION,
    /* The response head or trailers reached the request's header budget. */
    MAL_HTTP_CLIENT_FAILURE_HEADER_OVERFLOW,
    MAL_HTTP_CLIENT_FAILURE_TLS_NAME,
    /* The peer's certificate failed verification; `verify_code` is OpenSSL's code for it. */
    MAL_HTTP_CLIENT_FAILURE_TLS_VERIFY,
    /* The peer never processed the request: an HTTP/2 server refused the stream or
     * closed the connection before reaching it. Sending it again is safe. */
    MAL_HTTP_CLIENT_FAILURE_UNPROCESSED,
} MalHttpClientFailure;

typedef struct MalHttpConnectFailure {
    char address[MAL_NET_ADDRESS_MAX + IF_NAMESIZE];
    int error;
} MalHttpConnectFailure;

typedef struct MalHttpClientResult {
    MalHttpConnectFailure *attempts;
    usize attempt_count;
    char *error;
    MalHttpClientFailure failure;
    int error_number;
    const char *syscall;
    MalDnsError resolution;
    char address[MAL_NET_ADDRESS_MAX + IF_NAMESIZE];
    u16 port;
    char verify_code[48];
    MalHttpClientDeadline deadline;
} MalHttpClientResult;

typedef enum MalHttpClientProgressKind {
    MAL_HTTP_CLIENT_PROGRESS_RESPONSE_HEAD = 1,
    /* An interim 1xx head other than 101 on an Agent exchange; the final head follows.
     * Standalone exchanges serve fetch, which ignores interim responses, and never get one. */
    MAL_HTTP_CLIENT_PROGRESS_INFORMATION,
    MAL_HTTP_CLIENT_PROGRESS_RESPONSE_BODY,
    MAL_HTTP_CLIENT_PROGRESS_RESPONSE_COMPLETE,
    MAL_HTTP_CLIENT_PROGRESS_WRITE_COMPLETE,
    MAL_HTTP_CLIENT_PROGRESS_STREAM_WRITE,
    MAL_HTTP_CLIENT_PROGRESS_CONNECTED,
    MAL_HTTP_CLIENT_PROGRESS_SECURE_CONNECTED,
    MAL_HTTP_CLIENT_PROGRESS_TLS_SESSION,
    MAL_HTTP_CLIENT_PROGRESS_SOCKET_TIMEOUT,
    MAL_HTTP_CLIENT_PROGRESS_SOCKET_DATA,
} MalHttpClientProgressKind;

typedef struct MalHttpClientProgress {
    MalHttpClientProgressKind kind;
    MalHttpCodecHead *head;
    const struct MalTlsTicket *ticket;
    void (*release_ticket)(const struct MalTlsTicket *);
    /* A malloc'd block that mal_http_client_progress_free releases; a consumer takes it by
     * clearing the field. */
    byte *bytes;
    usize length;
    u64 token;
    bool end_stream;
} MalHttpClientProgress;

typedef enum MalHttpClientWriteResult {
    MAL_HTTP_CLIENT_WRITE_ACCEPTED = 1,
    MAL_HTTP_CLIENT_WRITE_WOULD_BLOCK,
    MAL_HTTP_CLIENT_WRITE_CLOSED,
} MalHttpClientWriteResult;

enum {
    MAL_HTTP_CLIENT_NO_CONTENT_LENGTH = -2,
    MAL_HTTP_CLIENT_CHUNKED = -1,
};

/* Start one streamed HTTP request; secure transport verifies the hostname and offers
 * HTTP/2 through ALPN unless MAL_FETCH_HTTP2=0, multiplexing requests to one origin
 * over a shared connection when the server accepts it. Concurrent requests to an
 * origin being connected wait for that handshake. The task protocol is the same for
 * both versions. The host takes ownership of request_head on entry, including on
 * failure. It appends framing in the supplied allocation and grows it if needed.
 * The framing constants select chunked or bodyless requests without a length
 * header. Nonnegative lengths are validated across accepted writes. keep_alive
 * permits bounded reuse only after a clean complete exchange; uploads are never replayed.
 * `reused` reports whether the request took an idle keep-alive connection.
 *
 * deadlines bound the connect, the wait for the response head and the gaps in its
 * body; null leaves them unbounded.
 * max_header_size bounds response header bytes as Node's maxHeaderSize; zero
 * selects 16 KiB. When external_lookup is set, a cache miss for a hostname
 * awaits mal_http_client_resolved. Each address except the last gets its own
 * attempt_timeout_ms, independent of the connect deadline. */
typedef bool MalHttpClientStart(
    MalHost *host,
    const char *host_name,
    u16 port,
    const byte *ca_pem,
    usize ca_pem_length,
    const MalTlsClientOptions *tls_options,
    bool keep_alive,
    byte *request_head,
    usize request_head_len,
    usize request_head_capacity,
    i64 content_length,
    bool head_request,
    const MalHttpClientDeadlines *deadlines,
    usize max_header_size,
    u32 attempt_timeout_ms,
    bool external_lookup,
    MalHostHandle *operation,
    bool *reused);

MalHttpClientStart mal_http_client_start;
MalHttpClientStart mal_http_client_start_tls;

typedef struct MalHttpClientIdle MalHttpClientIdle;
typedef struct MalHttpAgentConnect {
    const char *host_name;
    const char *server_name;
    const char *local_address;
    u16 port;
    const byte *ca;
    usize ca_length;
    const MalTlsClientOptions *tls_options;
    int *tls_status;
    u32 timeout_ms;
    u32 attempt_timeout_ms;
    u32 keep_alive_msecs;
    bool keep_alive;
    bool head_request;
    bool connect_request;
    usize max_header_size;
    bool supplied_stream;
    bool insecure;
    MalHttpClientIdle *idle;
} MalHttpAgentConnect;

/* An Agent assigns a connection before the request commits its mutable headers.
 * The caller releases its idle handle after connect, including on failure. */
typedef bool MalHttpAgentConnectFn(MalHost *, const MalHttpAgentConnect *, MalHostHandle *, bool *);
MalHttpAgentConnectFn mal_http_agent_connect;
MalHttpAgentConnectFn mal_https_agent_connect;
const MalTlsClient *mal_http_agent_tls_session(MalHost *host, MalHostHandle operation);
void mal_http_agent_tls_verified(MalHost *host, MalHostHandle operation);
/* Queues a request head on an Agent connection. The head is complete and owned: the
 * transport adds no field to it and frees it on failure. The body that follows is
 * `content_length` bytes long, or of unknown length when negative, in which case
 * `chunked` decides whether each write goes out as a chunk or as raw bytes. */
bool mal_http_agent_send_head(MalHost *, MalHostHandle, byte *head, usize length,
    i64 content_length, bool chunked, bool keep_alive);
/* A supplied stream owns its I/O. Feed one owned chunk,
 * acknowledge its write callbacks, and pause it while the codec waits for credit. */
void mal_http_client_stream_input(MalHost *, MalHostHandle, byte *bytes, usize length);
typedef enum MalHttpStreamEnd {
    MAL_HTTP_STREAM_END, MAL_HTTP_STREAM_NO_RESPONSE, MAL_HTTP_STREAM_TRUNCATED,
} MalHttpStreamEnd;
/* The stream close listener needs the decoder's EOF result before later socket listeners run. */
MalHttpStreamEnd mal_http_client_stream_end(MalHost *, MalHostHandle);
void mal_http_client_stream_written(MalHost *, MalHostHandle);
bool mal_http_client_stream_blocked(MalHost *, MalHostHandle);
bool mal_http_client_stream_reusable(MalHost *, MalHostHandle);
/* Borrows the current transport across pool transfers. Counters survive transport close. */
typedef struct MalHttpAgentSocket {
    struct MalHttpClient *transport;
    u64 bytes_read;
    u64 bytes_written;
    bool observe_data;
} MalHttpAgentSocket;

void mal_http_agent_socket_bind(MalHost *, MalHostHandle, MalHttpAgentSocket *);
bool mal_http_agent_socket_write_pending(const MalHttpAgentSocket *);
/* Takes ownership on success. Completion belongs to the socket write across Agent transfers. */
bool mal_http_agent_socket_write(MalHttpAgentSocket *, byte *bytes, usize length, MalHostHandle *operation);
void mal_http_agent_socket_unbind(MalHttpAgentSocket *);
void mal_http_agent_socket_ref(MalHttpAgentSocket *, bool referenced);
void mal_http_agent_socket_no_delay(MalHttpAgentSocket *, bool enabled);
void mal_http_agent_socket_keep_alive(MalHttpAgentSocket *, MalNetKeepAlive options);
bool mal_http_agent_endpoints(MalHost *, MalHostHandle, MalNetEndpoint *, MalNetEndpoint *);
/* After a response head with `upgrade` set, moves the connection and every byte that is not
 * HTTP's to `transfer`, whose descriptor is -1 for a supplied stream. Queued writes report
 * completion, and the operation ends with an OK terminal. False means the exchange failed. */
bool mal_http_agent_detach(MalHost *, MalHostHandle, MalNetTransfer *transfer);
/* After upload and response consumption, finish the operation and optionally transfer
 * its connection to the Agent. The idle handle owns the socket until checkout or close. */
MalHttpClientIdle *mal_http_agent_release(MalHost *, MalHostHandle, bool retain, void (*on_close)(void));
void mal_http_agent_idle_destroy(MalHttpClientIdle *);
bool mal_http_agent_idle_closed(MalHttpClientIdle *);
void mal_http_agent_idle_free(MalHttpClientIdle *);

bool mal_http_client_awaiting_addresses(MalHost *host, MalHostHandle operation);
/* Consumes sorted addresses, including after cancellation. A null list reports lookup failure. */
void mal_http_client_resolved(MalHost *host, MalHostHandle operation, MalNetAddress *addresses, usize count);

/* Retune the inactivity deadline of a running Agent request (zero disables it).
 * The new window starts now. False means the operation is no longer active. */
bool mal_http_client_set_timeout(
    MalHost *host, MalHostHandle operation, u32 timeout_ms);
MalHttpClientWriteResult mal_http_client_write_owned(
    MalHost *host,
    MalHostHandle operation,
    byte *bytes,
    usize length,
    u64 token,
    bool end_stream);
/* Queues `bytes` without taking them: the transport sends them from where they are. The
 * caller keeps them alive and unchanged until the write's WRITE_COMPLETE progress, or
 * until the exchange ends: a failure drops its queued writes before its terminal is
 * delivered, and mal_http_client_cancel drops them before it returns. `bytes` may be
 * null for an empty write. */
MalHttpClientWriteResult mal_http_client_write_borrowed(
    MalHost *host,
    MalHostHandle operation,
    const byte *bytes,
    usize length,
    u64 token,
    bool end_stream);
/* A chunk may span multiple upload segments. Only its first segment supplies the
 * frame length, and only its last supplies the trailing CRLF. Borrowed spans follow
 * the lifetime contract of mal_http_client_write_borrowed. */
MalHttpClientWriteResult mal_http_client_write_frame(
    MalHost *, MalHostHandle, byte *, usize, u64, bool end_stream,
    usize frame_length, bool frame_end, bool borrowed);
/* The trailer lines, each ended by CRLF, that end a chunked HTTP/1 upload. Takes `lines`,
 * also when the exchange is over. */
void mal_http_client_set_trailers(MalHost *, MalHostHandle, byte *lines, usize length);
bool mal_http_client_read_credit(
    MalHost *host, MalHostHandle operation, usize bytes);
/* After the upload ends, a response waiting for credit can let the loop exit.
 * Granting more credit restores its work reference. */
void mal_http_client_unref_when_read_blocked(MalHost *host, MalHostHandle operation);
bool mal_http_client_response_complete_ack(
    MalHost *host, MalHostHandle operation);

/* Cancel by stable host operation identity. A matching active transport is
 * closed synchronously; its cancelled terminal task remains runtime-owned. */
bool mal_http_client_cancel(MalHost *host, MalHostHandle operation);
void mal_http_client_close_idle(MalHost *host);

void mal_http_client_result_free(void *data);
void mal_http_client_progress_free(void *data);

/* Consume DNS terminals, including cancelled lookups whose transport is gone. */
bool mal_http_client_drain_dns(MalHost *host);
