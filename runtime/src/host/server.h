#pragma once

#include "./defaults.h"
#include "http_codec.h"
#include "net.h"
#include "net_transfer.h"

typedef struct MalVm MalVm;
typedef struct MalHttpConn MalHttpConn;

/*
 * Callback-driven HTTP/1.1 server (host layer). Runs on the isolate's reactor +
 * event loop (mal_host_run_event_loop): a persistent accept op spawns a
 * per-connection state machine (read → parse → respond → keep-alive), all via
 * reactor readiness callbacks on the main context — no fibers.
 *
 * Every connection parses through MalHttpCodec (llhttp) in strict mode. That is
 * the single security boundary for inbound framing: a second parser with its own
 * interpretation of bare LF, obs-fold, duplicate Content-Length or Transfer-Encoding
 * is a request-smuggling differential, so `node:http` and `Mal.serve` share this one.
 */

typedef struct MalHttpServer MalHttpServer;
typedef void (*MalHttpServerCloseCallback)(void *data);
/* The socket call that ended a connection: the errno of the failed read or write named
 * by `syscall`, or 0 with a null `syscall` when nothing failed on the socket, as when a
 * deadline, an abort or a server close ended it. */
typedef struct MalHttpSocketFailure {
    int error;
    const char *syscall;
} MalHttpSocketFailure;
typedef void (*MalHttpConnectionCloseCallback)(
    void *data, MalHttpSocketFailure failure, bool ended, bool peer_ended);
typedef enum MalHttpResponseEnd {
    MAL_HTTP_RESPONSE_FAILED,      /* its connection is gone, or answers for someone else */
    MAL_HTTP_RESPONSE_SENT,
    MAL_HTTP_RESPONSE_SENT_CLOSED, /* the socket took all of it, and its connection is gone */
} MalHttpResponseEnd;
/* `failure` says why a response failed, if a socket call did, and is empty after a flush. */
typedef void (*MalHttpResponseCompleteCallback)(
    void *data, MalHttpResponseEnd end, MalHttpSocketFailure failure);
typedef void (*MalHttpResponseWriteCallback)(void *data, u64 token);
typedef void (*MalHttpRequestDataCallback)(
    void *data, byte *owned_bytes, usize length, usize capacity);
typedef void (*MalHttpRequestEndCallback)(void *data, bool success);
typedef void (*MalHttpServerStreamHandler)(
    void *data,
    MalVm *vm,
    MalHttpConn *conn,
    const MalHttpCodecHead *head);

/* Transport resource policy. Zero selects the secure default for each field —
 * a limit can be widened or tightened but never disabled. Reconfiguration is
 * allowed while the server runs; it governs newly armed deadlines and subsequent
 * accepts, leaving the deadlines of connections already in flight untouched. */
typedef struct MalHttpServerLimits {
    u32 headers_timeout_ms;
    u32 request_timeout_ms;
    u32 keep_alive_timeout_ms;
    usize max_connections;
    /* Header bytes per message, as Node's maxHeaderSize; zero selects 16 KiB. */
    usize max_header_size;
    /* Header pairs per request, as Node's maxHeadersCount; zero selects Node's 1000
     * and SIZE_MAX leaves only the byte budget. */
    usize max_header_fields;
} MalHttpServerLimits;

/* Start listening on host:port (host numeric, null => 0.0.0.0; port 0 => ephemeral)
 * with the built-in fixed-response handler, and register the accept op on the
 * isolate's reactor. Transport smoke test only. Returns the server, or null on
 * error. The caller then runs mal_host_run_event_loop(vm) to serve. */
MalHttpServer *mal_http_server_start(MalVm *vm, const char *host, u16 port);

/* Streaming handler. The head is borrowed for the callback. Body
 * buffers are transferred to the registered data callback under explicit credit. */
MalHttpServer *mal_http_server_start_stream_handler(
    MalVm *vm,
    const char *host,
    u16 port,
    int backlog,
    bool ipv6_only,
    MalHttpServerStreamHandler handler,
    void *data);

/* An already resolved endpoint retains the resolver's IPv6 scope ID when binding. */
MalHttpServer *mal_http_server_start_address(
    MalVm *vm, const struct sockaddr *address, socklen_t length, int backlog, bool ipv6_only,
    MalHttpServerStreamHandler handler, void *data);

bool mal_http_server_configure_limits(
    MalHttpServer *server, const MalHttpServerLimits *limits);

/* Optional socket inactivity is independent of the absolute transport limits.
 * The default is latched by future accepts. Reads, writes the transport accepts or
 * sends, and timeout changes count as activity. Expiry callbacks only queue host
 * work, due at the expired deadline so it runs in order with the timers that came
 * due in the same poll; activity invalidates a queued generation before it runs. */
typedef void (*MalHttpConnectionTimeoutCallback)(
    void *data, MalHttpConn *conn, u64 generation, i64 deadline_ns);
/* Reports each accepted connection before it reads, so ahead of a TLS server's handshake.
 * Runs on the reactor path and must not call into JavaScript or close the connection. */
typedef void (*MalHttpServerAcceptCallback)(void *data, MalHttpConn *conn);
void mal_http_server_set_accept(MalHttpServer *server, MalHttpServerAcceptCallback callback, void *data);
void mal_http_server_set_inactivity_timeout(
    MalHttpServer *server, f64 milliseconds, MalHttpConnectionTimeoutCallback callback, void *data);
void mal_http_conn_set_inactivity_timeout(MalHttpConn *conn, f64 milliseconds);
f64 mal_http_conn_inactivity_timeout(const MalHttpConn *conn);
bool mal_http_conn_consume_inactivity_timeout(MalHttpConn *conn, u64 generation);

/* The bound port (host byte order). */
typedef struct MalTlsClient MalTlsClient;
typedef struct MalTlsServerConfig MalTlsServerConfig;
/* `error` is 0 once a handshake completes, else the errno that ended the connection before it
 * did (EPROTO for a TLS protocol failure). Runs on the reactor path and must not call into
 * JavaScript; after a failure the connection closes as soon as the callback returns. */
typedef void (*MalHttpServerTlsCallback)(void *data, MalHttpConn *conn, int error);
/* Takes ownership; must precede the first accept, i.e. the listen call's first yield. */
bool mal_http_server_set_tls(
    MalHttpServer *server, MalTlsServerConfig *config,
    MalHttpServerTlsCallback callback, void *data);
bool mal_http_conn_is_tls(const MalHttpConn *conn);
/* A ClientHello awaits mal_http_conn_tls_select; `name` is null without SNI. Runs on the
 * reactor path and must not call into JavaScript. */
typedef void (*MalHttpServerTlsHelloCallback)(void *data, MalHttpConn *conn, const byte *name, usize length);
/* Later accepts read the ClientHello first and report it; null restores direct sessions. */
void mal_http_server_set_tls_hello(MalHttpServer *server, MalHttpServerTlsHelloCallback callback);
/* Continues a reported ClientHello under `config`, or the server's own config when null.
 * False means the connection is closing. */
bool mal_http_conn_tls_select(MalHttpConn *conn, const MalTlsServerConfig *config);
/* The caller reported this handshake's failure, so closing reports no hang-up. */
void mal_http_conn_tls_mark_reported(MalHttpConn *conn);
const MalTlsClient *mal_http_conn_tls_session(const MalHttpConn *conn);
/* Copies OpenSSL's reason text for the TLS failure ending `conn` (NUL-terminated, empty when
 * the cause has no counterpart); valid inside the TLS callback. */
void mal_http_conn_tls_failure(const MalHttpConn *conn, char *out, usize capacity);
/* Takes ownership and frees the previous config; sessions already accepted keep theirs. */
bool mal_http_server_replace_tls(MalHttpServer *server, MalTlsServerConfig *config);
u16 mal_http_server_port(const MalHttpServer *server);
bool mal_http_server_local_endpoint(const MalHttpServer *server, MalNetEndpoint *out);

/* Stop accepting and complete once all accepted connections have drained. Close
 * is idempotent; the callback is invoked from the native reactor path and must not
 * call into JavaScript. */
void mal_http_server_close(
    MalHttpServer *server, MalHttpServerCloseCallback callback, void *data);

/* Node considers a parsed connection idle when its application ended the response,
 * even while the transport has writes left to flush. The callback sees response_data. */
void mal_http_server_set_response_ended_probe(
    MalHttpServer *server, bool (*ended)(const void *response_data));

/* Close accepted connections without changing the listening state. The all-
 * connections form is the forceful companion to close(); the idle-only form
 * preserves requests or responses that are still in flight. */
void mal_http_server_close_connections(MalHttpServer *server, bool idle_only);

/* Host-only convenience wrapper when no close completion is needed. */
void mal_http_server_stop(MalHttpServer *server);

/*
 * Send a response on the connection: status line + the given header block (each
 * line "Name: Value\r\n"; pass null for a default text/plain Content-Type) + the
 * host-managed Content-Length + Connection framing + body bytes. The runtime passes
 * a serialized Headers block (Content-Type included, host-managed headers excluded).
 */
void mal_http_conn_respond(
    MalHttpConn *conn,
    int status,
    const char *reason,
    const char *headers,
    usize headers_len,
    const char *body,
    usize body_len);

/* Response variant for methods/statuses whose transmitted body length differs
 * from the declared Content-Length. A negative declared length omits the field. */
void mal_http_conn_respond_framed(
    MalHttpConn *conn,
    int status,
    const char *reason,
    const char *headers,
    usize headers_len,
    const char *body,
    usize body_len,
    i64 declared_content_length);

/* Queue a 1xx informational head ("HTTP/1.1 100 Continue" plus `headers`, each line
 * "Name: Value\r\n") ahead of the final response. False once the final response has
 * started, or for 101, which only an upgrade may send. An HTTP/1.0 request gets no
 * interim answer (RFC 9110 §15.2), which still counts as success. A request that
 * expects 100-continue and gets a final answer without one closes the connection
 * after it, since its body may or may not follow. */
bool mal_http_conn_write_interim(
    MalHttpConn *conn, int status, const char *reason, const char *headers, usize headers_len);

/* Receives the response head as it will be sent; the bytes live only for the call. */
typedef void (*MalHttpResponseHeadSink)(void *data, const byte *head, usize length);

/* Incremental response transport. Start commits the head and selects fixed-length
 * or chunked framing. `expected_body_length` validates transferred bytes separately
 * from framing (HEAD advertises a length but transfers none). Successful writes
 * take ownership of `bytes`; each non-final token is reported after its bytes reach
 * the socket. `end_stream` drives the response-complete callback after flush. A
 * non-null `head_sink` sees the head before start returns. */
bool mal_http_conn_response_start(
    MalHttpConn *conn,
    int status,
    const char *reason,
    const char *headers,
    usize headers_len,
    i64 declared_content_length,
    i64 expected_body_length,
    bool chunked,
    MalHttpResponseHeadSink head_sink,
    void *head_data);
bool mal_http_conn_response_write_owned(
    MalHttpConn *conn,
    byte *bytes,
    usize length,
    u64 token,
    bool end_stream);
/* A chunked body's write that is part of a larger chunk: it opens one announcing
 * `frame_length` bytes when that is non-zero, and `frame_end` closes it after these
 * bytes. Other bodies ignore the framing. mal_http_conn_response_write_owned frames
 * each write as its own chunk. A borrowed span stays live until its write
 * acknowledgement or the response completion callback. */
bool mal_http_conn_response_write_frame(
    MalHttpConn *conn,
    byte *bytes,
    usize length,
    u64 token,
    bool end_stream,
    usize frame_length,
    bool frame_end,
    bool borrowed);
void mal_http_conn_on_response_write(
    MalHttpConn *conn, MalHttpResponseWriteCallback callback, void *data);
void mal_http_conn_on_raw_write(
    MalHttpConn *conn, MalHttpResponseWriteCallback callback, void *data);
void mal_http_conn_abort(MalHttpConn *conn);

/* Why the transport gave up on a request, in the terms of Node's clientError. A
 * parse error carries llhttp's code and reason, the read it rejected, from its first
 * byte as Node's rawPacket, and how far into it the parser got, and a null packet
 * when the peer ended mid-request; an expired deadline only its code. The code is
 * static storage. */
typedef struct MalHttpClientError {
    const char *code;
    const char *reason;
    const byte *packet;
    usize packet_length;
    usize bytes_parsed;
} MalHttpClientError;
typedef void (*MalHttpServerClientErrorCallback)(
    void *data, MalHttpConn *conn, const MalHttpClientError *error);

/* Reports a failed parser without ending the response or the socket. The application
 * resolves the error once it has decided whether to take over the connection. A
 * request still held at its deadline reports ERR_HTTP_REQUEST_TIMEOUT.
 * The reason and packet live only for the call, which runs on the reactor path and
 * must not enter JavaScript. */
void mal_http_server_set_client_error(
    MalHttpServer *server, MalHttpServerClientErrorCallback callback, void *data);
/* An unhandled error closes the socket, after a built-in answer if framing permits. */
void mal_http_conn_resolve_client_error(MalHttpConn *conn, bool handled, bool head_sent);
/* Writes bytes to the socket after everything queued before them; the transport
 * frames nothing. An idle plain socket takes what it can at once. A nonzero token goes
 * to the mal_http_conn_on_raw_write callback once the bytes reached the socket,
 * also for an empty write, before this returns when the socket took them all. False
 * after mal_http_conn_end or when the queue refuses them. */
bool mal_http_conn_write_raw(MalHttpConn *conn, const byte *bytes, usize length, u64 token);
/* Ends the connection once its queued writes reach the socket. One the application
 * took over after a client error then half-closes, as Node's socket.end() does, and
 * closes when the peer ends; any other closes at once. The raw write callback gets a
 * nonzero token when the write half closes and the read half remains open. */
void mal_http_conn_end(MalHttpConn *conn, u64 token);

/* The trailers of the request whose end callback runs, for the caller to free, else null. */
MalHttpCodecHead *mal_http_conn_take_trailers(MalHttpConn *conn);

/* Notify the outstanding response of peer FIN, or notify the socket after a parser error. */
void mal_http_conn_on_peer_end(MalHttpConn *conn, void (*notify)(void *), void *data);

/* Bytes read after the application took over a connection with a parse error, which
 * Node's socket gives its failed parser and its 'data' listeners. The callback copies
 * them and must not enter JavaScript; false closes the connection. */
typedef bool (*MalHttpConnInputCallback)(void *data, const byte *bytes, usize length);
void mal_http_conn_on_abandoned_input(MalHttpConn *conn, MalHttpConnInputCallback input, void *data);

void mal_http_conn_on_request_stream(
    MalHttpConn *conn,
    MalHttpRequestDataCallback data_callback,
    MalHttpRequestEndCallback end_callback,
    void *data);
/* Grant `bytes` more request-body credit. Outside a transport callback the body
 * resumes at once; inside one, the drain loop underneath picks it up on return. */
bool mal_http_conn_request_read_credit(MalHttpConn *conn, usize bytes);

/* Keep the request-body credit topped up from the transport's own loop for the rest
 * of this message, for consumers that want the whole body. Like read credit, it
 * resumes a blocked body outside a callback and defers to the loop inside one.
 * Per-turn read budgets and the codec's body-event cap still apply; a total-size
 * limit is the consumer's responsibility. */
void mal_http_conn_request_autoread(MalHttpConn *conn);
void mal_http_conn_request_discard(MalHttpConn *conn);

/* Hands every upgrade and CONNECT request to the handler, whose head says so. The
 * connection then neither parses nor reads until mal_http_conn_decide_upgrade. A server
 * that does not ask for this refuses such a request with 400. */
void mal_http_server_decide_upgrades(MalHttpServer *server);
/* A declined upgrade goes on as an ordinary request; a CONNECT request cannot. After an
 * accepted one the connection delivers the request's own body and then stops: the bytes
 * that follow it wait for mal_http_conn_detach. The part of the body that has arrived is
 * delivered before this returns, whatever read credit the request has. */
void mal_http_conn_decide_upgrade(MalHttpConn *conn, bool accept);
/* Ends HTTP's part of a connection with an accepted upgrade whose request is complete, and
 * moves the socket and every byte that is not HTTP's to `transfer`. `conn` is gone after
 * this, without its context's close callback; raw writes count as sent. Returns the server,
 * which keeps counting the connection, as Node's does, until
 * mal_http_server_release_detached. Null leaves the connection as it was. */
MalHttpServer *mal_http_conn_detach(MalHttpConn *conn, MalNetTransfer *transfer);
void mal_http_server_release_detached(MalHttpServer *server);
void mal_http_conn_request_release(MalHttpConn *conn);

/* One handler-owned context per live connection; its close callback runs once
 * after request/response transport callbacks, learns the socket failure that closed
 * the connection or whether mal_http_conn_end flushed everything queued first, and
 * whether the peer's end of stream was read, and must not enter JavaScript. */
void *mal_http_conn_context(const MalHttpConn *conn);
bool mal_http_conn_attach_context(
    MalHttpConn *conn, void *context, MalHttpConnectionCloseCallback close);

/* Numeric endpoints captured from the accepted socket. */
bool mal_http_conn_local_endpoint(MalHttpConn *conn, MalNetEndpoint *out);
bool mal_http_conn_remote_endpoint(MalHttpConn *conn, MalNetEndpoint *out);
void mal_http_conn_no_delay(MalHttpConn *conn, bool enabled);
void mal_http_conn_keep_alive(MalHttpConn *conn, MalNetKeepAlive options);

/* Configure the next response before mal_http_conn_respond. The completion
 * callback runs from the reactor path after the bytes flush or the connection
 * fails, and must not enter JavaScript. */
void mal_http_conn_close_after_response(MalHttpConn *conn);
/* Node's ServerResponse fields for the next response head. After the caller's
 * headers come Date, Connection, Keep-Alive with the idle timeout in whole seconds
 * on a connection that stays open, and then the body framing. A field the caller's
 * headers already carry is not repeated: `content_length`, `transfer_encoding` and
 * `connection` say so, and a false `date` or a zero timeout leaves that field out.
 * A chunked body is still framed as chunks under the caller's Transfer-Encoding.
 * The head stays off the socket until the response's next write or
 * mal_http_conn_response_flush_head, as Node sends its stored head with the first body
 * bytes. Other heads keep the compact framing, with the Connection field last, and go
 * out at once. */
typedef struct MalHttpNodeHead {
    bool date;
    bool content_length;
    bool transfer_encoding;
    bool connection;
    u32 keep_alive_timeout_ms;
} MalHttpNodeHead;
void mal_http_conn_set_node_head(MalHttpConn *conn, const MalHttpNodeHead *head);
/* The trailer lines, each ended by CRLF, that end this response when its body is chunked.
 * Takes `lines` and replaces earlier ones; null clears them. */
void mal_http_conn_set_response_trailers(MalHttpConn *conn, byte *lines, usize length);
/* Sends a response head the transport holds, after the writes queued before it. False
 * when the connection cannot schedule the write. */
bool mal_http_conn_response_flush_head(MalHttpConn *conn);
void mal_http_conn_on_response_complete(
    MalHttpConn *conn, MalHttpResponseCompleteCallback callback, void *data);
