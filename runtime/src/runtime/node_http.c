// Portions derived from Node.js lib/_http_outgoing.js (MIT); see THIRD_PARTY_NOTICES.md.
#include "node_http.h"
#include "node_http_sockets.h"
#include "node_https.h"

#include <errno.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "ascii.h"
#include "base64.h"
#include "builtin_data_view.h"
#include "builtin_json.h"
#include "builtin_uri.h"
#include "ecma_whitespace.h"
#include "checked_size.h"
#include "mal_url.h"
#include "async_context.h"
#include "array_object.h"
#include "builtin_string.h"
#include "array_buffer_object.h"
#include "function_object.h"
#include "gc.h"
#include "heap_string.h"
#include "web_host_timer.h"
#include "host.h"
#include "http_client.h"
#include "http_framing.h"
#include "intrinsics.h"
#include "microtask.h"
#include "node_dns.h"
#include "node_dns_address.h"
#include "node_events.h"
#include "node_inspect.h"
#include "node_module.h"
#include "node_net.h"
#include "node_tls.h"
#include "mal_tls.h"
#include "node_stream.h"
#include "node_buffer.h"
#include "net.h"
#include "object.h"
#include "object_ops.h"
#include "perf_stats.h"
#include "server.h"
#include "tcp.h"
#include "utf8.h"
#include "typed_array_object.h"
#include "value_ops.h"
#include "web_events_object.h"
#include "web_headers_object.h"
#include "web_websocket.h"
#include "vm_ops.h"

#define HTTP_VISIBLE \
    (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE)
#define HTTP_METHOD (MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE)
/* Small writes admitted to the transport count as written. A larger write stays
 * visible to JavaScript until the transport finishes it. */
#define HTTP_RESPONSE_TRANSPORT_BUDGET (256 * 1024)
/* Segments a response tracks one by one in flight. Once the ring is full, new segments
 * fold into the newest entry, which then retires with the last of them, so only the byte
 * budget holds writes back: writes spread over ticks that see no acknowledgement still
 * reach the socket, as Node's would. */
#define HTTP_RESPONSE_SEGMENTS 8
/* The smallest part of a large response write sent beside other segments in flight. */
#define HTTP_RESPONSE_WRITE_SPLIT (64 * 1024)
/* Keep the small-write path free of backing store leases. */
#define HTTP_WRITE_BORROW_MIN (64 * 1024)
/* The most request body one grant lets the transport parse ahead of the application. */
#define HTTP_REQUEST_READ_CREDIT_MAX (256 * 1024)
/* Upload body bytes a ClientRequest keeps with the transport, its write limit. Several
 * segments in flight keep the socket busy while their acknowledgements travel back. */
#define HTTP_CLIENT_UPLOAD_BUDGET (256 * 1024)
/* The smallest part of a large write sent beside other segments in flight. */
#define HTTP_CLIENT_UPLOAD_SPLIT (64 * 1024)
/* Writes of one group are copied into one segment up to this size. A transport write
 * costs about as much as copying this many bytes, so larger writes go out on their own,
 * still inside the group's chunk frame. */
#define HTTP_CLIENT_UPLOAD_COALESCE (16 * 1024)
/* The last chunk that ends a chunked body without trailers. */
#define HTTP_LAST_CHUNK_BYTES (sizeof "0\r\n\r\n" - 1)

typedef struct MalNodeHttpStatus {
    int code;
    const char *reason;
} MalNodeHttpStatus;

static const MalNodeHttpStatus http_statuses[] = {
    {100, "Continue"},
    {101, "Switching Protocols"},
    {102, "Processing"},
    {103, "Early Hints"},
    {200, "OK"},
    {201, "Created"},
    {202, "Accepted"},
    {203, "Non-Authoritative Information"},
    {204, "No Content"},
    {205, "Reset Content"},
    {206, "Partial Content"},
    {207, "Multi-Status"},
    {208, "Already Reported"},
    {226, "IM Used"},
    {300, "Multiple Choices"},
    {301, "Moved Permanently"},
    {302, "Found"},
    {303, "See Other"},
    {304, "Not Modified"},
    {305, "Use Proxy"},
    {307, "Temporary Redirect"},
    {308, "Permanent Redirect"},
    {400, "Bad Request"},
    {401, "Unauthorized"},
    {402, "Payment Required"},
    {403, "Forbidden"},
    {404, "Not Found"},
    {405, "Method Not Allowed"},
    {406, "Not Acceptable"},
    {407, "Proxy Authentication Required"},
    {408, "Request Timeout"},
    {409, "Conflict"},
    {410, "Gone"},
    {411, "Length Required"},
    {412, "Precondition Failed"},
    {413, "Payload Too Large"},
    {414, "URI Too Long"},
    {415, "Unsupported Media Type"},
    {416, "Range Not Satisfiable"},
    {417, "Expectation Failed"},
    {418, "I'm a Teapot"},
    {421, "Misdirected Request"},
    {422, "Unprocessable Entity"},
    {423, "Locked"},
    {424, "Failed Dependency"},
    {425, "Too Early"},
    {426, "Upgrade Required"},
    {428, "Precondition Required"},
    {429, "Too Many Requests"},
    {431, "Request Header Fields Too Large"},
    {451, "Unavailable For Legal Reasons"},
    {500, "Internal Server Error"},
    {501, "Not Implemented"},
    {502, "Bad Gateway"},
    {503, "Service Unavailable"},
    {504, "Gateway Timeout"},
    {505, "HTTP Version Not Supported"},
    {506, "Variant Also Negotiates"},
    {507, "Insufficient Storage"},
    {508, "Loop Detected"},
    {509, "Bandwidth Limit Exceeded"},
    {510, "Not Extended"},
    {511, "Network Authentication Required"},
};

/* Node's parser keeps 2000 entries of a response head or of trailers, a name and a
 * value each, and drops later pairs without an error. Requests past their limit fail with 431 instead. */
#define HTTP_CODEC_HEADER_PAIRS_MAX 1000u
// A server limit the application left undefined or null, so the engine default applies.
#define HTTP_LIMIT_UNSET UINT32_MAX

typedef struct MalNodeHttpServerState {
    MalVm *vm;
    MalValue receiver;
    MalAsyncContext *async_context;
    MalHttpServer *native;
    const struct MalNodeHttpServerTls *tls_operations;
    MalNodeSniCache *sni_cache;
    u16 port;
    char host[MAL_NET_ADDRESS_MAX + IF_NAMESIZE];
    u32 headers_timeout_ms;
    u32 request_timeout_ms;
    u32 keep_alive_timeout_ms;
    u32 max_connections;
    u32 max_header_size;
    u32 max_headers_count;
    /* The server's highWaterMark for its sockets' messages; negative for the default. */
    f64 high_water_mark;
    bool listening_pending;
    bool closing;
    bool close_ready;
#if MAL_REALMS
    MalRealm *realm;
#endif
    /* Accepted connections, in order, awaiting their 'connection' turn. */
    struct MalNodeHttpSocketState *connection_head;
    struct MalNodeHttpSocketState *connection_tail;
    /* Handshakes the reactor finished, in order, awaiting their 'secureConnection' turn. */
    struct MalNodeHttpSocketState *secure_head;
    struct MalNodeHttpSocketState *secure_tail;
    struct MalNodeHttpTlsError *tls_errors;
    struct MalNodeHttpTlsError *tls_errors_tail;
    /* ClientHellos awaiting SNICallback or addContext selection, in arrival order. */
    struct MalNodeHttpSocketState *hello_head;
    struct MalNodeHttpSocketState *hello_tail;
    /* Connections the transport gave up on, in order, awaiting their 'clientError' turn. */
    struct MalNodeHttpSocketState *client_error_head;
    struct MalNodeHttpSocketState *client_error_tail;
    struct MalNodeHttpServerState *next;
} MalNodeHttpServerState;

typedef struct MalNodeHttpServerTls {
    bool (*prepare)(MalVm *, MalValue, MalTlsServerConfig **, bool *);
    bool (*attach)(MalNodeHttpServerState *, MalTlsServerConfig *, bool);
    bool (*drain)(MalVm *, MalNodeHttpServerState *);
    typeof(mal_tls_server_config_free) *free_config;
    typeof(mal_node_sni_cache_free) *free_sni_cache;
} MalNodeHttpServerTls;

typedef struct MalNodeHttpTlsError {
    int error;
    char failure[48];
    struct MalNodeHttpTlsError *next;
} MalNodeHttpTlsError;

typedef struct MalNodeHttpSocketWrite {
    MalValue callback;
    MalAsyncContext *async_context;
    u64 token;
    struct MalNodeHttpSocketWrite *next;
} MalNodeHttpSocketWrite;

typedef struct MalNodeHttpSocketInput {
    struct MalNodeHttpSocketInput *next;
    byte *bytes;
    usize length;
} MalNodeHttpSocketInput;

typedef struct MalNodeHttpSocketState {
    MalVm *vm;
    /* Undefined until the facade is built, which a queued handshake defers to its dispatch. */
    MalValue receiver;
    /* Node's socket.server, set with the facade. */
    MalValue server;
    MalHttpConn *conn;
    MalNodeHttpServerState *connection_server;
    struct MalNodeHttpSocketState *connection_next;
    MalNodeHttpServerState *secure_server;
    struct MalNodeHttpSocketState *secure_next;
    MalNodeHttpServerState *hello_server;
    struct MalNodeHttpSocketState *hello_next;
    /* The ClientHello's server name (owned), or null without SNI. */
    char *hello_name;
    usize hello_name_length;
    bool hello_pending;
    /* The server whose inactivity timeout expired, while its host timer is pending. */
    MalNodeHttpServerState *timeout_server;
    i64 timeout_timer;
    i64 timeout_deadline;
    u64 timeout_generation;
    MalNodeHttpServerState *client_error_server;
    struct MalNodeHttpSocketState *client_error_next;
    /* The transport's error, copied out of its callback: a static code, and the
     * reason and the input it rejected, owned and null for an expired deadline. */
    const char *client_error_code;
    char *client_error_reason;
    byte *client_error_packet;
    usize client_error_packet_length;
    usize client_error_bytes_parsed;
    /* The peer ended mid-request: Node's parser.finish() error, without the input. */
    bool client_error_at_end;
    bool client_error_listeners_captured;
    MalValue client_error_data_listeners;
    /* Reads after the parse error, oldest first, which wait for JavaScript. */
    struct MalNodeHttpSocketInput *input_head;
    struct MalNodeHttpSocketInput *input_tail;
    /* socket.destroy() was given an error, which its 'close' reports. */
    bool close_had_error;
    MalValue close_error;
    /* The failed socket call's error already reached 'clientError' and 'error'. */
    bool failure_reported;
    /* A 'clientError' listener got the socket. Node's socketOnError stops listening
     * then, so a later failure reaches only the socket's own 'error' listeners. */
    bool client_error_owned;
    /* end()'s callback and 'finish' wait for the write half to shut down. */
    bool end_requested;
    bool ended;
    bool finish_emitted;
    MalValue end_callback;
    /* Raw writes' callbacks, oldest first, which run once the transport reports their
     * token written, as Node's run once the bytes left for the peer. */
    struct MalNodeHttpSocketWrite *writes;
    u64 next_write_token;
    u64 written_token;
    u64 end_token;
    /* The peer ended its side, which owes the socket its 'end': once a 'clientError'
     * listener owns it, or else by its 'close', as Node's socket hears every end of
     * stream it reads. */
    bool peer_ended;
    bool peer_end_emitted;
    /* Transport notifications waiting for JavaScript, linked by `event_next`. */
    bool events_queued;
    struct MalNodeHttpSocketState *event_next;
    /* Once the connection closed, the socket call whose failure closed it (zero for none)
     * and the count of ready-queue entries its 'close' waits behind. */
    u16 close_errno;
    bool close_read;
    u64 close_after;
    struct MalNodeHttpSocketState *previous;
    struct MalNodeHttpSocketState *next;
} MalNodeHttpSocketState;

typedef struct MalNodeHttpIncomingHeader {
    const char *name;
    usize name_len;
    const char *value;
    usize value_len;
} MalNodeHttpIncomingHeader;

typedef struct MalNodeHttpResponseNameView {
    const c16 *units;
    usize length;
} MalNodeHttpResponseNameView;

typedef enum MalNodeHttpRequestReadyKind {
    HTTP_REQUEST_READY_NONE,
    HTTP_REQUEST_READY_DISPATCH,
    HTTP_REQUEST_READY_READ,
    HTTP_REQUEST_READY_WRITE,
    HTTP_REQUEST_READY_RESPONSE,
    HTTP_REQUEST_READY_COMPLETION,
} MalNodeHttpRequestReadyKind;

typedef struct MalNodeHttpResponseWrite {
    // A group's chunk size, kept on its first write.
    usize frame_length;
    byte *bytes;
    MalArrayBufferStoreLease *store;
    usize length;
    usize offset;
    MalValue callback;
    MalAsyncContext *async_context;
    bool end_write;
    bool raw;
    bool grouped;
    bool group_end;
    struct MalNodeHttpResponseWrite *next;
} MalNodeHttpResponseWrite;

typedef struct MalNodeHttpRequestBody {
    byte *bytes;
    usize length;
    struct MalNodeHttpRequestBody *next;
} MalNodeHttpRequestBody;

/* The length a committed head names, or -1, and the body bytes the application gave for it. */
typedef struct MalNodeHttpBodyLength {
    i64 declared;
    u64 written;
} MalNodeHttpBodyLength;

// Response segments the transport has not acknowledged: their body bytes, the queued
// writes they complete, and the write token of the last one.
typedef struct MalNodeHttpResponseSegment {
    u32 bytes;
    u32 entries;
    u64 token;
} MalNodeHttpResponseSegment;

// An end() callback, which Node calls before 'finish' or with the error that failed the
// message.
typedef struct MalNodeHttpEndCallback {
    MalValue callback;
    MalAsyncContext *async_context;
    struct MalNodeHttpEndCallback *next;
} MalNodeHttpEndCallback;

typedef struct MalNodeHttpRequestState {
    MalVm *vm;
    MalValue server_receiver;
    /* The server's keepAliveTimeout when the request arrived, Node's _keepAliveTimeout. */
    u32 keep_alive_timeout_ms;
    int minor_version;
    MalAsyncContext *async_context;
#if MAL_REALMS
    MalRealm *realm;
#endif
    MalHttpConn *conn;
    char *method;
    usize method_len;
    char *target;
    usize target_len;
    usize header_count;
    MalValue request;
    MalValue response;
    MalNativeFunctionObject *socket_close_listener;
    MalNodeHttpEndCallback *end_callbacks;
    MalValue request_destroy_error;
    MalNodeHttpResponseWrite *write_head;
    MalNodeHttpResponseWrite *write_tail;
    // The first write with bytes the transport has not been given yet.
    MalNodeHttpResponseWrite *unsent;
    // The first write of this tick's chunk, held back until the next tick or end().
    MalNodeHttpResponseWrite *cork_start;
    // Written writes whose callbacks are running; kept here so the GC marks them.
    MalNodeHttpResponseWrite *written;
    // Body bytes of writes the transport has not been given, and of those this tick's.
    usize unsent_write_bytes;
    usize corked_write_bytes;
    // The committed head, which Node's socket holds with the first held writes and
    // counts in writableLength until they go out.
    usize held_head_bytes;
    // Segments in flight, oldest first, as a ring; acknowledgements arrive in this order.
    MalNodeHttpResponseSegment segments[HTTP_RESPONSE_SEGMENTS];
    u8 segment_first;
    u8 segment_count;
    // A write acknowledgement waits here while another ready kind holds the queue slot.
    bool write_ready_pending;
    // The transport acknowledged segments since the last write dispatch.
    bool acknowledged;
    // Writes whose segments the transport acknowledged, awaiting their JavaScript turn.
    u32 acknowledged_writes;
    u32 group_entries;
    // Node's kCorked: cork() calls not yet matched by uncork(). Negative after an
    // unmatched uncork(), which Node allows.
    i32 corked;
    usize segment_bytes;
    // Node's writableHighWaterMark: the server's highWaterMark, or the stream default read
    // on first use; negative until then.
    f64 write_high_water;
    // Each segment's write token; an acknowledgement names the latest one written.
    u64 next_write_token;
    u64 ready_write_token;
    MalNodeHttpRequestBody *body_head;
    MalNodeHttpRequestBody *body_tail;
    /* Owned; the fields that followed the body, until the request's end is delivered. */
    MalHttpCodecHead *trailers;
    // Until the head is committed, `declared` is the length an implicit commit asked for,
    // read by a writeHead that a wrapper reaches.
    MalNodeHttpBodyLength body_length;
    bool request_transport_complete;
    bool request_terminal_delivered;
    bool request_end_success;
    bool request_end_counted;
    bool peer_end_pending;
    bool client_error_seen;
    bool request_read_started;
    bool request_detached_destroyed;
    bool request_destroy_pending;
    // The request left Node's in-flight list: its response finished or its connection
    // closed, so a later connection close no longer aborts it.
    bool request_settled;
    bool response_transport_complete;
    bool response_terminal_delivered;
    bool response_end_counted;
    bool pending;
    bool finish_pending;
    bool response_in_flight;
    bool response_chunked;
    // Node's kNeedDrain: a write returned false and no 'drain' has followed.
    bool need_drain;
    bool final_submitted;
    bool suppress_response_body;
    bool response_succeeded;
    bool response_failed;
    /* The errno of the 'write' error that the response's waiting write and end callbacks
     * get after a socket failure ended it; zero when nothing failed on the socket. */
    u16 response_write_errno;
    bool committing_headers;
    bool head_committed;
    // flushHeaders() ran under cork(): the head goes out at the matching uncork().
    bool head_flush_pending;
    bool implicit_commit;
    bool implicit_streaming;
    bool ending;
    bool ended;
    bool response_indexed;
    bool request_indexed;
    MalNodeHttpRequestReadyKind ready_kind;
    /* A MalHttpExpectation, which decides the event the request dispatches as. */
    u8 expectation;
    /* The head asks for another protocol: an upgrade, or CONNECT. */
    bool upgrade;
    /* Node's useChunkedEncodingByDefault for the response, from the request. */
    bool chunked_by_default;
    // The head announced a body, which the transport parses ahead up to the request's
    // highWaterMark before the application reads.
    bool request_body_expected;
    /* The stream an 'upgrade' or 'connect' listener got while the request's body was still
     * arriving; it takes the connection over once the body ends. Undefined otherwise. */
    MalValue upgrade_stream;
    struct MalNodeHttpRequestState *response_index_next;
    struct MalNodeHttpRequestState *request_index_next;
    struct MalNodeHttpRequestState *ready_next;
    /* When the request joined the ready queue, on the host's arrival clock. */
    u64 ready_arrival;
    struct MalNodeHttpRequestState *previous;
    struct MalNodeHttpRequestState *next;
    MalNodeHttpIncomingHeader headers[];
} MalNodeHttpRequestState;

static_assert(offsetof(MalNodeHttpRequestState, headers) == sizeof(MalNodeHttpRequestState),
              "request header descriptors must immediately follow request state");
static_assert(offsetof(MalNodeHttpRequestState, headers) % alignof(MalNodeHttpIncomingHeader) == 0,
              "request header descriptors must be aligned");
static_assert(sizeof(MalNodeHttpRequestState) <= 512,
              "request state common case should remain at most 512 bytes");

enum { HTTP_STREAM_ERROR, HTTP_STREAM_END, HTTP_STREAM_CLOSE, HTTP_STREAM_DATA, HTTP_STREAM_EVENTS };
static const char *const http_stream_events[] = {"error", "end", "close", "data"};

typedef struct MalNodeHttpRawWrite {
    MalVm *vm;
    MalHostHandle operation;
    MalValue socket;
    MalValue callback;
    MalAsyncContext *context;
    usize length;
    struct MalNodeHttpRawWrite *next;
} MalNodeHttpRawWrite;

static MAL_ISOLATE_LOCAL MalNodeHttpRawWrite *http_raw_writes;
static MAL_ISOLATE_LOCAL MalNodeHttpRawWrite *http_raw_tail;

typedef struct MalNodeHttpAgentSocket {
    MalVm *vm;
    MalValue socket;
    MalValue agent;
    MalValue name;
    MalHttpClientIdle *idle;
    MalHttpAgentSocket transport;
    bool supplied;
    usize raw_bytes;
    bool raw_backpressured;
    bool had_error;
    bool session_reused;
    MalValue ticket_checker;
    bool ticket_verified;
    bool stream_idle;
    MalValue listeners[HTTP_STREAM_EVENTS];
    i64 timeout_id;
    MalNodeEventsChangeHook listener_hook;
    struct MalNodeHttpAgentSocket *next;
} MalNodeHttpAgentSocket;

// An upload segment the transport has not reported written: its body bytes and the
// queued writes it completes.
typedef struct MalNodeHttpUploadSegment {
    usize bytes;
    usize entries;
} MalNodeHttpUploadSegment;

typedef struct MalNodeHttpClientState {
    MalVm *vm;
    MalAsyncContext *async_context;
#if MAL_REALMS
    MalRealm *realm;
#endif
    MalValue request;
    MalValue response;
    MalNodeHttpEndCallback *end_callbacks;
    MalHostHandle operation;
    char *host;
    u16 port;
    bool secure;
    MalHttpAgentConnectFn *connect;
    MalNodeHttpAgentSocket *assigned;
    MalValue agent;
    MalValue connection_options;
    MalValue factory;
    bool factory_error;
    bool custom_admission;
    bool stream_paused;
    bool stream_truncated;
    MalValue name;
    char *local_address;
    byte *pending_head;
    usize pending_head_length;
    i64 content_length;
    MalNodeHttpBodyLength body_length;
    // The body goes out as chunks; otherwise it is `content_length` long or unframed.
    bool request_chunked;
    bool wire_keep_alive;
    bool tcp_keep_alive;
    bool agent_timeout;
    bool has_timeout;
    bool queued;
    bool consumed;
    bool response_keep_alive;
    bool join_duplicate_headers;
    bool released;
    // The connection goes, or went once `released` is set, to an 'upgrade' or 'connect' listener.
    bool upgraded;
    // The allowHalfOpen option, which matters to such a listener only.
    bool half_open;
    MalNodeConnectOptions connect_options;
    MalValue lookup_callback;
    bool keep_alive;
    char *server_name;
    bool insecure;
    u64 request_identity;
    MalValue tls_options;
    const MalNodeHttpsSessions *sessions;
    MalValue identity_checker;
    bool cached_identity_verified;
    typeof(mal_node_tls_verify_peer) *verify_peer;
    /* https `ca`; null trusts the host roots. */
    char *ca;
    usize ca_len;
    char *cert;
    usize cert_len;
    char *key;
    usize key_len;
    /* https negotiation options in node:tls's encoded form; null negotiates the defaults. */
    char *tls_policy;
    usize tls_policy_len;
    char *method;
    usize method_len;
    char *path;
    usize path_len;
    // addTrailers()'s lines, until the last write takes them.
    byte *trailers;
    usize trailers_length;
    MalNodeHttpResponseWrite *cork_start;
    MalNodeHttpResponseWrite *write_head;
    MalNodeHttpResponseWrite *write_tail;
    // The first write with bytes the transport has not been given yet.
    MalNodeHttpResponseWrite *unsent;
    // Written writes whose callbacks are running; kept here so the GC marks them.
    MalNodeHttpResponseWrite *written;
    // Queued bytes, including the segments in flight; the rest is Node's writableLength.
    usize queued_write_bytes;
    // The chunk framing Node counts for queued writes the transport has not been given: the
    // frame of each write sent uncorked and of each released cork group, and the last chunk
    // once the request ends. A held cork group's frame follows from its bytes.
    usize unsent_frame_bytes;
    usize corked_write_bytes;
    // Segments in flight, oldest first, as a ring; completions arrive in this order.
    MalNodeHttpUploadSegment *segments;
    usize segment_first;
    usize segment_count;
    usize segment_capacity;
    usize segment_bytes;
    usize group_entries;
    u64 next_write_token;
    // Node's writableHighWaterMark: the highWaterMark option, or the stream default read on
    // first use; negative until then.
    f64 write_high_water;
    f64 timeout_ms;
    MalValue timeout_listener;
    MalValue signal;
    MalValue signal_abort;
    bool socket_published;
    u32 max_header_size;
    MalValue destroy_error;
    MalValue response_destroy_error;
    bool headers_committed;
    bool final_submitted;
    bool upload_complete;
    // Node's kCorked, as for a response.
    i32 corked;
    // Node's kNeedDrain: a write returned false and no 'drain' has followed.
    bool need_drain;
    bool response_head_seen;
    bool response_complete;
    bool response_destroyed;
    bool destroy_error_queued;
    bool ending;
    bool ended;
    bool cancelled;
    bool aborted;
    bool terminal_pending;
    struct MalNodeHttpClientState *next;
    struct MalNodeHttpClientState *queue_next;
} MalNodeHttpClientState;

typedef struct {
    void (*install_methods)(MalVm *, MalObject *);
    void (*install_constructors)(MalVm *, MalObject *, MalObject *);
    /* The client's own queues, and its tasks in the host's shared queue. */
    bool (*drain_private)(MalVm *);
    bool (*drain_shared)(MalVm *);
    void (*cleanup)(MalVm *);
    void (*scan_roots)(MalVm *);
    void (*read_response)(MalVm *, MalValue, usize);
    bool (*destroy_response)(MalVm *, MalValue, const MalValue *, i32);
    MalValue (*write_request)(MalVm *, MalNodeHttpClientState *, const MalValue *, i32);
    MalValue (*end_request)(MalVm *, MalNodeHttpClientState *, const MalValue *, i32);
    void (*flush_request)(MalVm *, MalNodeHttpClientState *);
    void (*uncork_request)(MalVm *, MalNodeHttpClientState *);
} MalNodeHttpClientHooks;

typedef enum MalNodeHttpMeasure {
    HTTP_MEASURE_LENGTH,
    HTTP_MEASURE_HIGH_WATER_MARK,
    HTTP_MEASURE_NEED_DRAIN,
    HTTP_MEASURE_CORKED,
} MalNodeHttpMeasure;

/* What node:http needs node:net for: a connection that outlives its HTTP. A program that
 * reaches neither upgrades nor a response on its own stream does not link it. */
typedef struct MalNodeHttpSocketHooks {
    /* Reads a new server's shouldUpgradeCallback option. */
    bool (*server_option)(MalVm *, MalValue server, MalValue options);
    void (*upgrade_request)(MalVm *, MalNodeHttpRequestState *, MalValue socket, const char *event);
    /* The body in front of an upgrade ended, so its stream gets the connection. */
    void (*upgrade_body_end)(MalVm *, MalNodeHttpRequestState *);
    void (*upgrade_response)(MalVm *, MalNodeHttpClientState *, const char *event);
    /* A request's destroy() after its connection went to a listener. */
    void (*destroy_upgraded)(MalVm *, MalValue request, const MalValue *args, i32 argc);
    /* A response made by `new ServerResponse(req)`: see http_detached_construct. */
    void (*install_methods)(MalVm *, MalObject *module, MalObject *outgoing, MalObject *response);
    void (*construct)(MalVm *, MalValue response, MalValue request);
    bool (*fields)(MalVm *, MalValue response, MalArrayObject *headers, int status, byte *out, usize *length);
    void (*hold_head)(MalVm *, MalValue response, MalValue head);
    MalValue (*body)(MalVm *, MalValue response, const MalValue *args, i32 argc, bool end);
    void (*flush_head)(MalVm *, MalValue response);
    void (*interim)(MalVm *, MalValue response, int status, const char *reason, const char *fields,
        usize length, MalValue callback);
    void (*cork)(MalVm *, MalValue response);
    void (*uncork)(MalVm *, MalValue response);
    MalValue (*measure)(MalVm *, MalValue response, MalNodeHttpMeasure);
    void (*abandon)(MalVm *, MalValue response);
} MalNodeHttpSocketHooks;

// Value-holding lists belong to, and are traced on, their isolate's mutator.
static MAL_ISOLATE_LOCAL const MalNodeHttpSocketHooks *http_socket_hooks;
static MAL_ISOLATE_LOCAL MalNodeHttpServerState *http_servers;
/* OutgoingMessage.prototype as installed; a patch changes its shape and disables the fast path. */
static MAL_ISOLATE_LOCAL MalShape *http_outgoing_prototype_shape;
static MAL_ISOLATE_LOCAL usize http_outgoing_prototype_properties;
static MAL_ISOLATE_LOCAL MalValue http_socket_prototype = MAL_VALUE_UNDEFINED;
static MAL_ISOLATE_LOCAL MalNodeHttpSocketState *http_sockets;
/* Closed connections whose facade still owes 'close', oldest first, linked by `next`. */
static MAL_ISOLATE_LOCAL MalNodeHttpSocketState *http_closed_sockets;
static MAL_ISOLATE_LOCAL MalNodeHttpSocketState *http_closed_sockets_tail;
/* Sockets with transport notifications for JavaScript, oldest first. */
static MAL_ISOLATE_LOCAL MalNodeHttpSocketState *http_socket_events;
static MAL_ISOLATE_LOCAL MalNodeHttpSocketState *http_socket_events_tail;
/* Entries ever added to and taken from the host's ready-request queue, which is FIFO, so
 * a closed socket knows when the work queued before its close has run. */
static MAL_ISOLATE_LOCAL u64 http_ready_enqueued;
static MAL_ISOLATE_LOCAL u64 http_ready_dequeued;
static MAL_ISOLATE_LOCAL MalNodeHttpRequestState *http_requests;
static MAL_ISOLATE_LOCAL MalNodeHttpRequestState *http_requests_tail;
static MAL_ISOLATE_LOCAL MalNodeHttpRequestState **http_response_index;
static MAL_ISOLATE_LOCAL usize http_response_index_capacity;
static MAL_ISOLATE_LOCAL usize http_response_index_count;
static MAL_ISOLATE_LOCAL MalNodeHttpRequestState **http_request_index;
static MAL_ISOLATE_LOCAL usize http_request_index_capacity;
static MAL_ISOLATE_LOCAL usize http_request_index_count;
static MAL_ISOLATE_LOCAL MalNodeHttpAgentSocket *http_agent_sockets;
static MAL_ISOLATE_LOCAL usize http_idle_closes;
static void http_agent_idle_closed(void) { http_idle_closes++; }
static MAL_ISOLATE_LOCAL MalNodeHttpClientState *http_clients;
static MAL_ISOLATE_LOCAL MalNodeHttpClientState *http_queued_clients;
static MAL_ISOLATE_LOCAL MalNodeHttpClientState *http_queued_tail;
// Clients dispatching their terminal: unlinked so lookups miss them, but still traced.
static MAL_ISOLATE_LOCAL MalNodeHttpClientState *http_clients_terminating;
static MAL_ISOLATE_LOCAL const MalNodeHttpClientHooks *http_client_hooks;
static MAL_ISOLATE_LOCAL bool http_roots_installed;
static void http_response_complete(void *data, MalHttpResponseEnd end, MalHttpSocketFailure failure);
static void http_queue_request_body(void *data, byte *owned_bytes, usize length);
static void http_queue_request_end(void *data, bool success);
static MalValue http_client_error(MalVm *vm, const char *message);
static MalValue http_client_coded_error(MalVm *vm, const char *message, const char *code);
static bool http_write_chunk(
    MalVm *vm, const MalValue *args, i32 argc, byte **out, usize *out_length, MalArrayBufferStoreLease **store);
static MalValue http_outgoing_destroyed_body(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, bool end);
static bool http_incoming_fields(
    MalVm *vm, MalValue message, const MalHttpCodecHead *head, const char *name, const char *raw_name,
    bool join_duplicate_headers);
static void http_define(MalVm *vm, MalValue receiver, const char *name, MalValue value);
static void http_put(MalVm *vm, MalValue receiver, const char *name, MalValue value);
static bool http_emit(MalVm *vm, MalValue receiver, const char *event);
static bool http_emit_error(MalVm *vm, MalValue receiver, MalValue error);
static bool http_call_method(
    MalVm *vm, MalValue receiver, const char *name, const MalValue *args, i32 argc);
static void http_response_dispatch_terminal(MalVm *vm, struct MalNodeHttpRequestState *request);
static MalNodeHttpSocketState *http_socket_for_receiver(MalValue receiver);
static void http_socket_deliver_input(MalVm *vm, MalNodeHttpSocketState *state);
static void http_socket_input_free(MalNodeHttpSocketState *state);
static void http_server_inactivity_event(void *data, MalHttpConn *conn, u64 generation, i64 deadline_ns);
static void http_server_client_error_event(void *data, MalHttpConn *conn, const MalHttpClientError *error);
static void http_client_cancel(
    MalVm *vm, MalNodeHttpClientState *state, MalValue error);
static MalValue http_agent_field(MalVm *vm, MalValue object, const char *key);

static void http_enqueue_destroy_task(
    MalVm *vm, const char *name, MalNativeFunctionCallback callback, MalValue *slots, i32 count) {
    MalValue task = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) name), callback, slots, count));
    MalRootSpan root;
    mal_gc_root(&root, &task, 1);
    mal_vm_enqueue_next_tick(vm, task);
    mal_gc_unroot(&root);
}

static MalValue http_callback_error_task(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) nt;
    MalNativeFunctionObject *job = mal_value_to_native_function_object(callee);
    MalValue error = mal_native_function_object_get_slot(job, 1);
    return mal_vm_call_value(vm, mal_native_function_object_get_slot(job, 0), mal_value_new_undefined(), &error, 1).value;
}

// Node's process.nextTick(callback, error): the callback learns of a failure without 'error'.
static void http_enqueue_callback_error(MalVm *vm, MalValue callback, MalValue error) {
    MalValue slots[] = {callback, error};
    MalRootSpan root;
    mal_gc_root(&root, slots, countof(slots));
    http_enqueue_destroy_task(vm, "callbackError", http_callback_error_task, slots, countof(slots));
    mal_gc_unroot(&root);
}

#define HTTP_RESPONSE_INDEX_INITIAL_CAPACITY 16

static usize http_response_index_bucket(MalObject *object, usize capacity) {
    uintptr_t hash = (uintptr_t) object >> 3;
    hash ^= hash >> 17;
    hash *= (uintptr_t) 0xed5ad4bbU;
    hash ^= hash >> 11;
    return (usize) hash & (capacity - 1);
}

static bool http_response_index_resize(usize capacity) {
    MalNodeHttpRequestState **buckets = calloc(capacity, sizeof(*buckets));
    if (buckets == nullptr) return false;
    for (usize i = 0; i < http_response_index_capacity; i++) {
        MalNodeHttpRequestState *state = http_response_index[i];
        while (state != nullptr) {
            MalNodeHttpRequestState *next = state->response_index_next;
            MalObject *object = mal_value_to_object(state->response);
            usize bucket = http_response_index_bucket(object, capacity);
            state->response_index_next = buckets[bucket];
            buckets[bucket] = state;
            state = next;
        }
    }
    free(http_response_index);
    http_response_index = buckets;
    http_response_index_capacity = capacity;
    MAL_PERF_COUNT(http_response_index_rehashes);
    return true;
}

static bool http_response_index_insert(MalNodeHttpRequestState *state) {
    if (http_response_index_capacity == 0) {
        if (!http_response_index_resize(HTTP_RESPONSE_INDEX_INITIAL_CAPACITY)) {
            return false;
        }
    } else if (http_response_index_count >= http_response_index_capacity * 3 / 4) {
        if (http_response_index_capacity <= SIZE_MAX / 2) {
            // Chaining remains correct at the current capacity when optional
            // growth cannot allocate; only the first table allocation is fatal.
            (void) http_response_index_resize(http_response_index_capacity * 2);
        }
    }
    MalObject *object = mal_value_to_object(state->response);
    usize bucket = http_response_index_bucket(object, http_response_index_capacity);
    state->response_index_next = http_response_index[bucket];
    http_response_index[bucket] = state;
    state->response_indexed = true;
    http_response_index_count++;
    MAL_PERF_COUNT(http_response_index_inserts);
#if MAL_PERF_STATS
    if (mal_perf_stats_enabled
        && http_response_index_count > mal_perf_stats.http_response_index_peak_entries) {
        mal_perf_stats.http_response_index_peak_entries = http_response_index_count;
    }
#endif
    return true;
}

static void http_response_index_remove(MalNodeHttpRequestState *state) {
    if (!state->response_indexed) return;
    MalObject *object = mal_value_to_object(state->response);
    usize bucket = http_response_index_bucket(object, http_response_index_capacity);
    MalNodeHttpRequestState **link = &http_response_index[bucket];
    while (*link != nullptr && *link != state) link = &(*link)->response_index_next;
    if (*link == state) {
        *link = state->response_index_next;
        http_response_index_count--;
        MAL_PERF_COUNT(http_response_index_removes);
    }
    state->response_indexed = false;
    state->response_index_next = nullptr;
}

static bool http_request_index_resize(usize capacity) {
    MalNodeHttpRequestState **buckets = calloc(capacity, sizeof(*buckets));
    if (buckets == nullptr) return false;
    for (usize i = 0; i < http_request_index_capacity; i++) {
        MalNodeHttpRequestState *state = http_request_index[i];
        while (state != nullptr) {
            MalNodeHttpRequestState *next = state->request_index_next;
            usize bucket = http_response_index_bucket(
                mal_value_to_object(state->request), capacity);
            state->request_index_next = buckets[bucket];
            buckets[bucket] = state;
            state = next;
        }
    }
    free(http_request_index);
    http_request_index = buckets;
    http_request_index_capacity = capacity;
    return true;
}

static bool http_request_index_insert(MalNodeHttpRequestState *state) {
    if (http_request_index_capacity == 0) {
        if (!http_request_index_resize(HTTP_RESPONSE_INDEX_INITIAL_CAPACITY)) {
            return false;
        }
    } else if (http_request_index_count >= http_request_index_capacity * 3 / 4
               && http_request_index_capacity <= SIZE_MAX / 2) {
        (void) http_request_index_resize(http_request_index_capacity * 2);
    }
    usize bucket = http_response_index_bucket(
        mal_value_to_object(state->request), http_request_index_capacity);
    state->request_index_next = http_request_index[bucket];
    http_request_index[bucket] = state;
    state->request_indexed = true;
    http_request_index_count++;
    return true;
}

static void http_request_index_remove(MalNodeHttpRequestState *state) {
    if (!state->request_indexed) return;
    usize bucket = http_response_index_bucket(
        mal_value_to_object(state->request), http_request_index_capacity);
    MalNodeHttpRequestState **link = &http_request_index[bucket];
    while (*link != nullptr && *link != state) link = &(*link)->request_index_next;
    if (*link == state) {
        *link = state->request_index_next;
        http_request_index_count--;
    }
    state->request_indexed = false;
    state->request_index_next = nullptr;
}

static MalNodeHttpRequestState *http_request_state(MalValue receiver) {
    if (!mal_value_is_object(receiver) || http_request_index_capacity == 0) {
        return nullptr;
    }
    usize bucket = http_response_index_bucket(
        mal_value_to_object(receiver), http_request_index_capacity);
    for (MalNodeHttpRequestState *state = http_request_index[bucket]; state != nullptr;
         state = state->request_index_next) {
        if (mal_value_to_object(state->request) == mal_value_to_object(receiver)) {
            return state;
        }
    }
    return nullptr;
}

static char *http_copy_bytes(const char *bytes, usize length) {
    char *copy = malloc(length + 1);
    if (copy == nullptr) return nullptr;
    memcpy(copy, bytes, length);
    copy[length] = '\0';
    return copy;
}

static bool http_request_snapshot_add_string(usize *size, usize length) {
    if (length == SIZE_MAX) return false;
    usize allocation_length = length + 1;
    if (*size > SIZE_MAX - allocation_length) return false;
    *size += allocation_length;
    return true;
}

static char *http_request_snapshot_copy(
    char **cursor, const char *bytes, usize length) {
    char *copy = *cursor;
    memcpy(copy, bytes, length);
    copy[length] = '\0';
    *cursor += length + 1;
    MAL_PERF_COUNT(http_request_copy_operations);
    MAL_PERF_ADD(http_request_copy_bytes, length + 1);
    return copy;
}

static bool http_end_callback_queue(MalVm *vm, MalNodeHttpEndCallback **list, MalValue callback) {
    MalNodeHttpEndCallback *entry = calloc(1, sizeof(*entry));
    if (entry == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    entry->callback = callback;
    entry->async_context = mal_async_context_capture(vm);
    while (*list != nullptr) list = &(*list)->next;
    *list = entry;
    return true;
}

/* Node's flushEndCallbacks: each end() callback in order with `error`, null once the
 * message finished. A throw leaves the loop, dropping the rest. */
static void http_end_callbacks_run(MalVm *vm, MalNodeHttpEndCallback **list, MalValue error) {
    MalValue roots[] = {error, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    while (*list != nullptr) {
        MalNodeHttpEndCallback *entry = *list;
        *list = entry->next;
        roots[1] = entry->callback;
        MalAsyncContext *context = entry->async_context;
        free(entry);
        if (vm->completion.kind == MAL_COMPLETION_THROW) continue;
        MalAsyncContextScope scope;
        mal_async_context_scope_enter(vm, &scope, context);
        mal_vm_call_value(vm, roots[1], mal_value_new_undefined(), roots, 1);
        mal_async_context_scope_exit(vm, &scope);
    }
    mal_gc_unroot(&root);
}

static void http_end_callbacks_free(MalNodeHttpEndCallback *entry) {
    while (entry != nullptr) {
        MalNodeHttpEndCallback *next = entry->next;
        free(entry);
        entry = next;
    }
}

static void http_end_callbacks_mark(const MalNodeHttpEndCallback *entry) {
    for (; entry != nullptr; entry = entry->next) {
        mal_gc_mark_value(entry->callback);
        mal_gc_mark_value(mal_async_internal_value((MalHeapHeader *) entry->async_context));
    }
}

/* Node's queueEndCallback for end() on a finished message: the callback fails at once. */
static void http_end_callback_after_finish(MalVm *vm, MalValue callback) {
    MalValue roots[] = {callback, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = http_client_coded_error(
        vm, "Cannot call end after a stream was finished", "ERR_STREAM_ALREADY_FINISHED");
    mal_vm_call_value(vm, roots[0], mal_value_new_undefined(), &roots[1], 1);
    mal_gc_unroot(&root);
}

static void http_write_release_bytes(byte *bytes, MalArrayBufferStoreLease *store) {
    if (store == nullptr) free(bytes);
    else mal_array_buffer_store_release(store);
}

static void http_write_free(MalNodeHttpResponseWrite *write) {
    http_write_release_bytes(write->bytes, write->store);
    free(write);
}

static void http_request_free(MalNodeHttpRequestState *request) {
    http_response_index_remove(request);
    http_request_index_remove(request);
    MalNodeHttpRequestBody *body = request->body_head;
    while (body != nullptr) {
        MalNodeHttpRequestBody *next = body->next;
        free(body->bytes);
        free(body);
        body = next;
    }
    MalNodeHttpResponseWrite *write = request->write_head;
    while (write != nullptr) {
        MalNodeHttpResponseWrite *next = write->next;
        http_write_free(write);
        write = next;
    }
    http_end_callbacks_free(request->end_callbacks);
    mal_http_codec_head_free(request->trailers);
    MAL_PERF_COUNT(http_request_state_direct_frees);
    free(request);
}

static void http_request_remove(MalNodeHttpRequestState *request) {
    if (request->previous == nullptr) {
        http_requests = request->next;
    } else {
        request->previous->next = request->next;
    }
    if (request->next == nullptr) {
        http_requests_tail = request->previous;
    } else {
        request->next->previous = request->previous;
    }
    MAL_PERF_COUNT(http_request_removes);
    http_request_free(request);
}

static bool http_request_enqueue_ready(
    MalNodeHttpRequestState *request, MalNodeHttpRequestReadyKind kind) {
    // The root list owns request lifetime; this intrusive queue grants one
    // dispatch, write acknowledgement, or completion macrotask at a time.
    if (request->ready_kind != HTTP_REQUEST_READY_NONE) return false;
    MalHost *host = mal_host(request->vm);
    if (host == nullptr) return false;
    request->ready_kind = kind;
    request->ready_next = nullptr;
    request->ready_arrival = mal_host_tasks_arrival(&host->tasks);
    if (host->ready_http_requests_tail == nullptr) {
        host->ready_http_requests = request;
    } else {
        host->ready_http_requests_tail->ready_next = request;
    }
    host->ready_http_requests_tail = request;
    http_ready_enqueued++;
    if (kind == HTTP_REQUEST_READY_DISPATCH) {
        MAL_PERF_COUNT(http_dispatch_enqueues);
    }
    return true;
}

static void http_request_queue_completion(MalNodeHttpRequestState *request) {
    if (request->finish_pending) return;
    request->finish_pending = true;
    MalHost *host = mal_host(request->vm);
    if (host != nullptr) {
        host->pending_http_completions++;
        MAL_PERF_COUNT(http_completion_enqueues);
    }
    (void) http_request_enqueue_ready(request, HTTP_REQUEST_READY_COMPLETION);
}

static void http_request_maybe_complete(MalNodeHttpRequestState *request) {
    if (request->response_terminal_delivered
        && request->request_terminal_delivered) {
        http_request_queue_completion(request);
    }
}

// The pending write gates the response's next segment, including its final one.
static void http_request_schedule_write(MalNodeHttpRequestState *request) {
    if (request->ready_kind == HTTP_REQUEST_READY_NONE && request->write_ready_pending) {
        (void) http_request_enqueue_ready(request, HTTP_REQUEST_READY_WRITE);
    }
}

static void http_request_schedule_response(MalNodeHttpRequestState *request) {
    if (request->ready_kind == HTTP_REQUEST_READY_NONE
        && request->response_transport_complete
        && !request->response_terminal_delivered) {
        (void) http_request_enqueue_ready(request, HTTP_REQUEST_READY_RESPONSE);
    }
}

static void http_request_schedule_read(MalNodeHttpRequestState *request) {
    if (request->ready_kind == HTTP_REQUEST_READY_NONE
        && (request->peer_end_pending || request->body_head != nullptr
            || (request->request_transport_complete
                && !request->request_terminal_delivered))) {
        (void) http_request_enqueue_ready(request, HTTP_REQUEST_READY_READ);
    }
}

static MalNodeHttpRequestState *http_response_state(MalValue receiver) {
    MAL_PERF_COUNT(http_response_index_lookups);
    if (!mal_value_is_object(receiver) || http_response_index_capacity == 0) {
        MAL_PERF_COUNT(http_response_index_misses);
        return nullptr;
    }
    MalObject *object = mal_value_to_object(receiver);
    usize bucket = http_response_index_bucket(object, http_response_index_capacity);
    usize probes = 0;
    for (MalNodeHttpRequestState *state = http_response_index[bucket]; state != nullptr;
         state = state->response_index_next) {
        probes++;
        if (mal_value_to_object(state->response) == object) {
            MAL_PERF_COUNT(http_response_index_hits);
#if MAL_PERF_STATS
            if (mal_perf_stats_enabled
                && probes > mal_perf_stats.http_response_index_max_probes) {
                mal_perf_stats.http_response_index_max_probes = probes;
            }
#endif
            return state;
        }
    }
    MAL_PERF_COUNT(http_response_index_misses);
#if MAL_PERF_STATS
    if (mal_perf_stats_enabled
        && probes > mal_perf_stats.http_response_index_max_probes) {
        mal_perf_stats.http_response_index_max_probes = probes;
    }
#endif
    return nullptr;
}

static void http_incoming_set_reading_more(MalVm *vm, MalValue message, bool reading_more);

static MalValue http_incoming_read(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalNodeHttpRequestState *state = http_request_state(receiver);
    usize credit = 16 * 1024;
    if (argc > 0 && mal_ops_is_number(args[0])) {
        f64 number = mal_ops_number_as_f64(args[0]);
        if (isfinite(number) && number > 0) {
            if (number > HTTP_REQUEST_READ_CREDIT_MAX) number = HTTP_REQUEST_READ_CREDIT_MAX;
            credit = (usize) floor(number);
        }
    }
    if (state != nullptr && state->conn != nullptr
        && !state->request_transport_complete) {
        if (!state->request_read_started && state->request_body_expected)
            http_incoming_set_reading_more(vm, receiver, false);
        state->request_read_started = true;
        (void) mal_http_conn_request_read_credit(state->conn, credit);
        return mal_value_new_undefined();
    }
    if (http_clients != nullptr) http_client_hooks->read_response(vm, receiver, credit);
    return mal_value_new_undefined();
}

bool mal_node_http_is_server_request(MalValue value) {
    return http_request_state(value) != nullptr;
}

static void http_incoming_destroy_complete(MalVm *vm, MalValue message, MalValue error) {
    // IncomingMessage historically reports destroy errors only to listeners.
    if (mal_node_events_listener_count(vm, message, "error") == 0) error = mal_value_new_undefined();
    mal_node_stream_destroy_complete(vm, message, error);
}

static MalValue http_incoming_detached_close(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) nt;
    MalNativeFunctionObject *task = mal_value_to_native_function_object(callee);
    http_incoming_destroy_complete(vm, mal_native_function_object_get_slot(task, 0),
        mal_native_function_object_get_slot(task, 1));
    return mal_value_new_undefined();
}

static void http_incoming_mark_destroyed(MalVm *vm, MalValue message, MalValue error) {
    http_put(vm, message, "destroyed", mal_value_new_boolean(true));
    http_put(vm, message, "readable", mal_value_new_boolean(false));
    mal_node_stream_record_error(vm, message, error);
    MalPropertyLookup readable = mal_object_get_own(mal_value_to_object(message),
        mal_intrinsic_static_string_key(vm, (const byte *) "_readableState"));
    if (readable.present && mal_value_is_object(readable.desc.value)) {
        mal_node_stream_state_set(vm, readable.desc.value, "destroyed", mal_value_new_boolean(true));
        mal_node_stream_state_set(vm, readable.desc.value, "errored", error);
    }
}

static void http_incoming_abort(MalVm *vm, MalValue message) {
    http_define(vm, message, "aborted", mal_value_new_boolean(true));
    http_emit(vm, message, "aborted");
}

static MalValue http_incoming_destroy(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalValue destroyed;
    if (!mal_vm_get_static(vm, receiver, (const byte *) "destroyed", &destroyed))
        return mal_value_new_undefined();
    if (mal_value_is_truthy(destroyed)) return receiver;
    if (http_clients != nullptr && http_client_hooks->destroy_response(vm, receiver, args, argc))
        return receiver;

    MalValue roots[] = {receiver, argc > 0 ? args[0] : mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_vm_get_static(vm, receiver, (const byte *) "socket", &roots[2])
        || !mal_vm_get_static(vm, receiver, (const byte *) "readableEnded", &roots[3])) goto done;
    MalNodeHttpRequestState *state = http_request_state(receiver);
    bool ended = mal_value_is_truthy(roots[3]);
    if (!mal_vm_get_static(vm, receiver, (const byte *) "complete", &roots[3])) goto done;
    bool aborted = !ended || !mal_value_is_truthy(roots[3]);
    http_incoming_mark_destroyed(vm, receiver, roots[1]);
    bool pending = false;
    if (state != nullptr && mal_value_is_nil(roots[2])) {
        state->request_detached_destroyed = true;
        state->request_read_started = true;
        if (state->conn != nullptr) mal_http_conn_request_discard(state->conn);
    } else if (state != nullptr && state->conn != nullptr && aborted) {
        pending = !state->request_transport_complete;
        state->request_destroy_pending = pending;
        state->request_destroy_error = roots[1];
        mal_http_conn_abort(state->conn);
    }
    if (aborted) http_incoming_abort(vm, receiver);
    if (!pending && vm->completion.kind != MAL_COMPLETION_THROW) {
        if (aborted || !mal_value_is_nil(roots[1]))
            http_enqueue_destroy_task(vm, "incomingClose", http_incoming_detached_close, roots, 2);
        else mal_node_stream_destroy_complete(vm, receiver, roots[1]);
    }
done:
    mal_gc_unroot(&root);
    return receiver;
}

/*
 * Node's abortIncoming: a connection that closes before its response finished destroys
 * the request with an ECONNRESET 'aborted' error. 'aborted' comes at once unless the
 * handler read the whole request; 'error', to listeners only, and 'close' follow on a
 * tick, after the response's and the socket's 'close'.
 */
static void http_incoming_abort_on_close(MalVm *vm, MalNodeHttpRequestState *state) {
    if (state->request_settled) return;
    state->request_settled = true;
    if (mal_value_is_undefined(state->request) || state->request_detached_destroyed
        || state->request_destroy_pending) {
        return;
    }
    MalValue roots[] = {state->request, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_vm_get_static(vm, roots[0], (const byte *) "destroyed", &roots[2])
        || mal_value_is_truthy(roots[2])
        || !mal_vm_get_static(vm, roots[0], (const byte *) "readableEnded", &roots[2])) {
        goto done;
    }
    bool ended = mal_value_is_truthy(roots[2]);
    if (!mal_vm_get_static(vm, roots[0], (const byte *) "complete", &roots[2])) goto done;
    bool aborted = !ended || !mal_value_is_truthy(roots[2]);
    roots[1] = http_client_coded_error(vm, "aborted", "ECONNRESET");
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    http_incoming_mark_destroyed(vm, roots[0], roots[1]);
    if (aborted) http_incoming_abort(vm, roots[0]);
    if (vm->completion.kind != MAL_COMPLETION_THROW)
        http_enqueue_destroy_task(vm, "incomingClose", http_incoming_detached_close, roots, 2);
done:
    mal_gc_unroot(&root);
}

/*
 * Node's resOnFinish: a finished response settles its request, and dumps one the handler
 * never consumed so that it ends and closes. True when the request's 'end' is scheduled,
 * which Node emits before the response's 'close'.
 *
 * A fully received request nobody listens to is left as it is: only its readable state
 * would change, and writing it costs every unread request (every GET) more than a
 * percent of its instructions in Express. Its `readableEnded`, `destroyed` and `closed`
 * stay false where Node's turn true a tick or two after 'finish'.
 */
static bool http_incoming_finish(MalVm *vm, MalNodeHttpRequestState *state) {
    if (state->request_settled) return false;
    state->request_settled = true;
    if (mal_value_is_undefined(state->request) || state->request_detached_destroyed
        || state->request_read_started) {
        return false;
    }
    MalPropertyLookup listeners = mal_object_get_own_static(
        vm, mal_value_to_object(state->request), (const byte *) "_eventsCount");
    bool heard = listeners.present && (!mal_value_is_int32(listeners.desc.value)
        || mal_value_to_i32(listeners.desc.value) != 0);
    if (!heard && state->request_terminal_delivered) return false;
    MalValue roots[] = {state->request, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool scheduled = false;
    if (!mal_vm_get_static(vm, roots[0], (const byte *) "_readableState", &roots[1])
        || !mal_value_is_object(roots[1])) {
        goto done;
    }
    MalPropertyLookup resume_scheduled = mal_object_get_own_static(
        vm, mal_value_to_object(roots[1]), (const byte *) "resumeScheduled");
    if (resume_scheduled.present && mal_value_is_truthy(resume_scheduled.desc.value)) goto done;
    if (mal_node_events_listener_count(vm, roots[0], "data") > 0) {
        roots[2] = mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "data"));
        if (!http_call_method(vm, roots[0], "removeAllListeners", &roots[2], 1)) goto done;
    }
    // Node 26 ends a fully received, unread request with read(0) instead of resume().
    bool whole = state->request_terminal_delivered && state->request_end_success;
    if (whole) {
        if (!mal_vm_get_static(vm, roots[0], (const byte *) "readableLength", &roots[2])) goto done;
        whole = mal_ops_is_number(roots[2]) && mal_ops_number_as_f64(roots[2]) == 0;
    }
    if (whole) {
        roots[2] = mal_value_from_i32(0);
        scheduled = http_call_method(vm, roots[0], "read", &roots[2], 1);
    } else {
        scheduled = http_call_method(vm, roots[0], "resume", nullptr, 0);
    }
done:
    mal_gc_unroot(&root);
    return scheduled && vm->completion.kind != MAL_COMPLETION_THROW;
}

static void http_queue_peer_end(void *data) {
    MalNodeHttpRequestState *state = data;
    state->peer_end_pending = true;
    http_request_schedule_read(state);
}

static void http_queue_request(
    void *data,
    MalVm *vm,
    MalHttpConn *conn,
    const MalHttpCodecHead *head) {
    (void) vm;
    MalNodeHttpServerState *server = data;
    usize header_count = head->field_count;
    if (header_count > (SIZE_MAX - (usize) sizeof(MalNodeHttpRequestState))
            / (usize) sizeof(MalNodeHttpIncomingHeader)) {
        goto fail;
    }
    usize snapshot_size = (usize) sizeof(MalNodeHttpRequestState)
        + header_count * (usize) sizeof(MalNodeHttpIncomingHeader);
    if (!http_request_snapshot_add_string(&snapshot_size, head->method_length)
        || !http_request_snapshot_add_string(&snapshot_size, head->target_length)) {
        goto fail;
    }
    for (usize i = 0; i < header_count; i++) {
        const MalHttpCodecField *field = &head->fields[i];
        if (!http_request_snapshot_add_string(&snapshot_size, field->name_length)
            || !http_request_snapshot_add_string(&snapshot_size, field->value_length)) {
            goto fail;
        }
    }

    MalNodeHttpRequestState *state = calloc(1, snapshot_size);
    if (state == nullptr) goto fail;
    MAL_PERF_COUNT(http_request_state_allocations);
    state->vm = server->vm;
    state->server_receiver = server->receiver;
    state->keep_alive_timeout_ms = server->keep_alive_timeout_ms;
    state->async_context = server->async_context;
#if MAL_REALMS
    state->realm = server->realm;
#endif
    state->conn = conn;
    state->request = mal_value_new_undefined();
    state->response = mal_value_new_undefined();
    state->request_destroy_error = mal_value_new_undefined();
    state->upgrade_stream = mal_value_new_undefined();
    state->upgrade = head->upgrade;
    state->pending = true;
    state->next_write_token = 1;
    state->write_high_water = server->high_water_mark;
    state->method_len = head->method_length;
    state->target_len = head->target_length;
    state->minor_version = head->minor_version;
    state->chunked_by_default = mal_http_codec_head_chunked_by_default(head);
    state->expectation = (u8) mal_http_codec_head_expectation(head);
    state->header_count = header_count;
    char *cursor = (char *) &state->headers[header_count];
    state->method = http_request_snapshot_copy(
        &cursor, (const char *) mal_http_codec_head_method(head),
        head->method_length);
    state->target = http_request_snapshot_copy(
        &cursor, (const char *) mal_http_codec_head_target(head),
        head->target_length);
    for (usize i = 0; i < header_count; i++) {
        const MalHttpCodecField *field = &head->fields[i];
        const char *name = (const char *) mal_http_codec_field_name(head, field);
        const char *value = (const char *) mal_http_codec_field_value(head, field);
        state->headers[i].name_len = field->name_length;
        state->headers[i].value_len = field->value_length;
        state->headers[i].name = http_request_snapshot_copy(
            &cursor, name, field->name_length);
        state->headers[i].value = http_request_snapshot_copy(
            &cursor, value, field->value_length);
    }
    MAL_PERF_ADD(http_request_packed_headers, header_count);
    if (http_requests_tail == nullptr) {
        http_requests = state;
    } else {
        http_requests_tail->next = state;
    }
    state->previous = http_requests_tail;
    http_requests_tail = state;
    MAL_PERF_COUNT(http_request_inserts);
    mal_http_conn_on_request_stream(
        conn, http_queue_request_body, http_queue_request_end, state);
    mal_http_conn_on_response_complete(conn, http_response_complete, state);
    mal_http_conn_on_peer_end(conn, http_queue_peer_end, state);
    // Node's parser pushes a body into the request as it arrives, read or not, until the
    // request buffers its highWaterMark. A small unread body so completes, and the
    // connection goes on reading, which lets it notice its peer's FIN.
    state->request_body_expected = head->chunked || head->content_length > 0;
    if (state->request_body_expected) {
        f64 mark = server->high_water_mark >= 0
            ? server->high_water_mark : mal_node_stream_default_high_water_mark(server->vm);
        if (mark > HTTP_REQUEST_READ_CREDIT_MAX) mark = HTTP_REQUEST_READ_CREDIT_MAX;
        if (mark >= 1) (void) mal_http_conn_request_read_credit(conn, (usize) mark);
    }
    (void) http_request_enqueue_ready(state, HTTP_REQUEST_READY_DISPATCH);
    return;

fail:
    mal_http_conn_respond(
        conn, 500, "Internal Server Error", nullptr, 0,
        "request allocation failed", 25);
}

static void http_queue_request_body(void *data, byte *owned_bytes, usize length) {
    MalNodeHttpRequestState *state = data;
    MalNodeHttpRequestBody *body = malloc(sizeof(*body));
    if (body == nullptr) {
        free(owned_bytes);
        mal_http_conn_abort(state->conn);
        return;
    }
    body->bytes = owned_bytes;
    body->length = length;
    body->next = nullptr;
    if (state->body_tail == nullptr) state->body_head = body;
    else state->body_tail->next = body;
    state->body_tail = body;
    MAL_PERF_COUNT(http_request_body_allocations);
    http_request_schedule_read(state);
}

static void http_queue_request_end(void *data, bool success) {
    MalNodeHttpRequestState *state = data;
    if (state->request_transport_complete) return;
    state->request_transport_complete = true;
    state->request_end_success = success;
    if (success) state->trailers = mal_http_conn_take_trailers(state->conn);
    MalHost *host = mal_host(state->vm);
    if (host != nullptr) {
        host->pending_http_completions++;
        state->request_end_counted = true;
    }
    http_request_schedule_read(state);
}

static MalNodeHttpServerState *http_server_state(MalValue receiver) {
    if (!mal_value_is_object(receiver)) return nullptr;
    MalObject *object = mal_value_to_object(receiver);
    for (MalNodeHttpServerState *state = http_servers; state != nullptr;
         state = state->next) {
        if (mal_value_to_object(state->receiver) == object) return state;
    }
    return nullptr;
}

static bool http_call_method(
    MalVm *vm, MalValue receiver, const char *name, const MalValue *args, i32 argc) {
    // The longest call is emit("upgrade", request, socket, head).
    MalValue roots[] = {receiver, mal_value_new_undefined(),
                        mal_value_new_undefined(), mal_value_new_undefined(),
                        mal_value_new_undefined(), mal_value_new_undefined()};
    assert(argc <= (i32) countof(roots) - 2);
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    for (i32 i = 0; i < argc; i++) roots[i + 2] = args[i];
    bool found = mal_vm_get_static(vm, roots[0], (const byte *) name, &roots[1]);
    if (found) {
        mal_vm_call_value(vm, roots[1], roots[0], argc > 0 ? roots + 2 : nullptr, argc);
    }
    bool ok = found && vm->completion.kind != MAL_COMPLETION_THROW;
    mal_gc_unroot(&root);
    return ok;
}

static bool http_emit(MalVm *vm, MalValue receiver, const char *event) {
    return mal_node_events_emit_named(vm, receiver, event, nullptr).kind != MAL_COMPLETION_THROW;
}

static bool http_emit_error(MalVm *vm, MalValue receiver, MalValue error) {
    return mal_node_events_emit_named(vm, receiver, "error", &error).kind != MAL_COMPLETION_THROW;
}

// `event` is static storage: the atom cache trusts its address.
static bool http_once(
    MalVm *vm, MalValue receiver, const char *event, MalValue callback) {
    MalValue args[] = {
        mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) event)), callback,
    };
    MalRootSpan root;
    mal_gc_root(&root, args, countof(args));
    bool ok = http_call_method(vm, receiver, "once", args, 2);
    mal_gc_unroot(&root);
    return ok;
}

static void http_native_close_complete(void *data) {
    MalNodeHttpServerState *state = data;
    state->native = nullptr;
    state->close_ready = true;
}

static bool http_response_logically_ended(const void *data) {
    return ((const MalNodeHttpRequestState *) data)->ended;
}

// `name` here and in http_define_own is static storage: the atom cache trusts its address.
static void http_define(
    MalVm *vm, MalValue receiver, const char *name, MalValue value) {
    mal_object_set(
        mal_value_to_object(receiver),
        mal_intrinsic_static_string_key(vm, (const byte *) name), value);
}

/*
 * [[Set]], for `destroyed`, `readable` and `writable`: an IncomingMessage reaches the
 * stream accessors over its state, an outgoing message its own fields.
 */
static void http_put(MalVm *vm, MalValue receiver, const char *name, MalValue value) {
    mal_vm_set_property(vm, receiver, mal_intrinsic_static_string_key(vm, (const byte *) name), value, receiver);
}

static void http_define_own(
    MalVm *vm, MalValue receiver, const char *name, MalValue value) {
    MalPropertyDesc desc = {
        .flags = HTTP_VISIBLE,
        .value = value,
        .getter = mal_value_new_undefined(),
        .setter = mal_value_new_undefined(),
    };
    mal_object_define_own(
        mal_value_to_object(receiver),
        mal_intrinsic_static_string_key(vm, (const byte *) name), &desc);
}

static MalValue http_ascii_value(MalVm *vm, const char *bytes, usize length) {
    return mal_value_from_string(
        mal_string_new_ascii(&vm->heap, (const byte *) bytes, length));
}

typedef struct HttpCommonName {
    const char *name;
    u8 length;
} HttpCommonName;

#define HTTP_COMMON_NAME(literal) {literal, sizeof(literal) - 1}

/* Header names most peers send. Matching the wire bytes reuses one cached atom per name
 * instead of allocating a lowercase copy that property-key conversion then atomizes. */
static const HttpCommonName http_common_header_names[] = {
    HTTP_COMMON_NAME("host"), HTTP_COMMON_NAME("user-agent"), HTTP_COMMON_NAME("accept"),
    HTTP_COMMON_NAME("accept-encoding"), HTTP_COMMON_NAME("accept-language"),
    HTTP_COMMON_NAME("connection"), HTTP_COMMON_NAME("keep-alive"),
    HTTP_COMMON_NAME("content-type"), HTTP_COMMON_NAME("content-length"),
    HTTP_COMMON_NAME("content-encoding"), HTTP_COMMON_NAME("transfer-encoding"),
    HTTP_COMMON_NAME("cookie"), HTTP_COMMON_NAME("set-cookie"),
    HTTP_COMMON_NAME("cache-control"), HTTP_COMMON_NAME("origin"),
    HTTP_COMMON_NAME("referer"), HTTP_COMMON_NAME("authorization"),
    HTTP_COMMON_NAME("if-none-match"), HTTP_COMMON_NAME("if-modified-since"),
    HTTP_COMMON_NAME("date"), HTTP_COMMON_NAME("server"), HTTP_COMMON_NAME("etag"),
    HTTP_COMMON_NAME("last-modified"), HTTP_COMMON_NAME("location"),
    HTTP_COMMON_NAME("vary"), HTTP_COMMON_NAME("x-forwarded-for"),
};

static const HttpCommonName http_common_methods[] = {
    HTTP_COMMON_NAME("GET"), HTTP_COMMON_NAME("POST"), HTTP_COMMON_NAME("PUT"),
    HTTP_COMMON_NAME("DELETE"), HTTP_COMMON_NAME("HEAD"), HTTP_COMMON_NAME("PATCH"),
    HTTP_COMMON_NAME("OPTIONS"),
};

/** The lowercase common name equal to `bytes` ignoring ASCII case, or nullptr. */
static const HttpCommonName *http_common_header_name(
    const char *bytes, usize length, bool *wire_lowercase) {
    for (usize i = 0; i < countof(http_common_header_names); i++) {
        const HttpCommonName *candidate = &http_common_header_names[i];
        if (candidate->length != length) continue;
        bool lowercase = true;
        usize j = 0;
        for (; j < length; j++) {
            char unit = bytes[j];
            if (unit == candidate->name[j]) continue;
            if ((char) mal_ascii_to_lower((u8) unit) != candidate->name[j]) break;
            lowercase = false;
        }
        if (j == length) {
            *wire_lowercase = lowercase;
            return candidate;
        }
    }
    return nullptr;
}

static const HttpCommonName *http_incoming_header_names(
    MalVm *vm, const char *bytes, usize length, MalValue *lower_out, MalValue *raw_out) {
    bool wire_lowercase = false;
    const HttpCommonName *common = http_common_header_name(bytes, length, &wire_lowercase);
    MalValue atom = common == nullptr ? mal_value_new_undefined()
        : mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) common->name));
    *lower_out = common != nullptr ? atom
        : mal_value_from_string(mal_headers_new_lowercase_name(vm, bytes, length));
    *raw_out = common != nullptr && wire_lowercase ? atom
        : http_ascii_value(vm, bytes, length);
    return common;
}

static MalValue http_method_value(MalVm *vm, const char *bytes, usize length) {
    for (usize i = 0; i < countof(http_common_methods); i++) {
        if (http_common_methods[i].length == length &&
            memcmp(http_common_methods[i].name, bytes, length) == 0) {
            return mal_value_from_string(
                mal_intrinsic_ascii(vm, (const byte *) http_common_methods[i].name));
        }
    }
    return http_ascii_value(vm, bytes, length);
}

static bool http_native_is(MalValue value, MalNativeFunctionCallback callback) {
    return mal_value_is_native_function_object(value)
        && mal_value_to_native_function_object(value)->callback == callback;
}

static void http_throw_headers_sent(MalVm *vm, const char *action) {
    char message[64];
    snprintf(message, sizeof message,
             "Cannot %s headers after they are sent to the client", action);
    mal_node_throw_code(
        vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message, "ERR_HTTP_HEADERS_SENT");
}

static MalValue http_socket_address(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) args;
    (void) argc;
    (void) new_target;
    if (!mal_value_is_native_function_object(callee)) {
        return mal_value_new_undefined();
    }
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    MalValue roots[] = {
        mal_native_function_object_get_slot(function, 0),
        mal_native_function_object_get_slot(function, 1),
        mal_native_function_object_get_slot(function, 2),
        mal_value_from_object(mal_intrinsic_new_object(vm)),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    http_define_own(vm, roots[3], "address", roots[0]);
    http_define_own(vm, roots[3], "family", roots[1]);
    http_define_own(vm, roots[3], "port", roots[2]);
    MalValue result = roots[3];
    mal_gc_unroot(&root);
    return result;
}

static MalValue http_endpoint_family(MalVm *vm, MalNetAddressFamily family) {
    const char *name = family == MAL_NET_ADDRESS_IPV4
        ? "IPv4" : family == MAL_NET_ADDRESS_IPV6 ? "IPv6" : nullptr;
    return name == nullptr
        ? mal_value_new_undefined()
        : mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) name));
}

static bool http_timeout_duration(MalVm *vm, MalValue value, f64 *out) {
    if (!mal_ops_is_number(value)) {
        mal_node_throw_invalid_arg_type(vm, "msecs", "of type number", value);
        return false;
    }
    *out = mal_ops_number_as_f64(value);
    if (!isfinite(*out) || *out < 0) {
        mal_node_throw_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "The msecs argument must be a non-negative finite number", "ERR_OUT_OF_RANGE");
        return false;
    }
    return true;
}

static MalNodeHttpSocketState *http_closed_socket_for_receiver(MalVm *vm, MalValue receiver);
static void http_socket_report_failure(MalVm *vm, MalNodeHttpSocketState *state, MalValue error);

/* The error given to destroy() reaches the socket's 'error' listeners, the first of
 * which is the server's socketOnError. */
static MalValue http_socket_destroy_task(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalNativeFunctionObject *task = mal_value_to_native_function_object(callee);
    MalValue values[] = {mal_native_function_object_get_slot(task, 0),
        mal_native_function_object_get_slot(task, 1)};
    MalRootSpan root;
    mal_gc_root(&root, values, countof(values));
    MalNodeHttpSocketState *state = http_socket_for_receiver(values[0]);
    if (state == nullptr) state = http_closed_socket_for_receiver(vm, values[0]);
    if (state != nullptr) {
        if (!state->failure_reported) http_socket_report_failure(vm, state, values[1]);
    }
    // HTTP owns the socket error path; an absent user listener must not make response destruction uncaught.
    else if (mal_node_events_listener_count(vm, values[0], "error") > 0)
        http_emit_error(vm, values[0], values[1]);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue http_socket_destroy(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    MalNodeHttpSocketState *state = http_socket_for_receiver(receiver);
    if (state == nullptr || state->conn == nullptr || !mal_value_is_undefined(state->close_error)) return receiver;
    MalValue roots[] = {receiver, argc > 0 ? args[0] : mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    // The error goes out on the next tick and 'close' once the connection's close has
    // run its course, as Node's socket emits them.
    state->close_had_error = !mal_value_is_nil(roots[1]);
    bool had_error = state->close_had_error;
    // Node's destroyed socket reads no further, so reads still waiting go nowhere.
    http_socket_input_free(state);
    mal_http_conn_abort(state->conn);
    http_put(vm, roots[0], "readable", mal_value_new_boolean(false));
    http_put(vm, roots[0], "writable", mal_value_new_boolean(false));
    if (had_error) {
        roots[2] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_static_ascii(vm, (const byte *) "socketError"), http_socket_destroy_task, roots, 2));
        mal_vm_enqueue_next_tick(vm, roots[2]);
    }
    mal_gc_unroot(&root);
    return receiver;
}

static MalValue http_socket_get_destroyed(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) vm; (void) args; (void) argc; (void) new_target; (void) callee;
    MalNodeHttpSocketState *state = http_socket_for_receiver(receiver);
    return mal_value_new_boolean(state == nullptr || !mal_value_is_undefined(state->close_error));
}

static MalValue http_socket_set_timeout(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    MalNodeHttpSocketState *state = http_socket_for_receiver(receiver);
    if (state == nullptr || state->conn == nullptr) return receiver;
    f64 milliseconds;
    if (!http_timeout_duration(vm, argc > 0 ? args[0] : mal_value_new_undefined(), &milliseconds))
        return mal_value_new_undefined();
    if (!mal_vm_set_property(vm, receiver,
            mal_intrinsic_static_string_key(vm, (const byte *) "timeout"), args[0], receiver))
        return mal_value_new_undefined();
    state = http_socket_for_receiver(receiver);
    if (state == nullptr || state->conn == nullptr) return receiver;
    mal_http_conn_set_inactivity_timeout(state->conn, milliseconds);
    if (argc > 1 && !mal_value_is_undefined(args[1])) {
        if (milliseconds > 0) http_once(vm, receiver, "timeout", args[1]);
        else {
            MalValue remove[] = {mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "timeout")), args[1]};
            http_call_method(vm, receiver, "removeListener", remove, 2);
        }
    }
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : receiver;
}

static void http_server_socket_queue_callback(MalVm *vm, const MalValue *args, i32 argc) {
    if (argc > 0 && mal_value_is_callable(args[argc - 1])) mal_vm_enqueue_next_tick(vm, args[argc - 1]);
}

static void http_socket_writes_free(MalNodeHttpSocketState *state) {
    while (state->writes != nullptr) {
        MalNodeHttpSocketWrite *write = state->writes;
        state->writes = write->next;
        free(write);
    }
}

static void http_socket_input_free(MalNodeHttpSocketState *state) {
    while (state->input_head != nullptr) {
        MalNodeHttpSocketInput *input = state->input_head;
        state->input_head = input->next;
        free(input->bytes);
        free(input);
    }
    state->input_tail = nullptr;
}

static void http_socket_writes_mark(const MalNodeHttpSocketState *state) {
    for (const MalNodeHttpSocketWrite *write = state->writes; write != nullptr; write = write->next) {
        mal_gc_mark_value(write->callback);
        mal_gc_mark_value(mal_async_internal_value((MalHeapHeader *) write->async_context));
    }
}

/* Calls the callbacks of the writes up to `token` in order, or all of them, with `error`.
 * Once one throws, the rest are dropped. */
static void http_socket_writes_run(MalVm *vm, MalNodeHttpSocketState *state, u64 token, MalValue error) {
    MalValue roots[] = {error, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    while (state->writes != nullptr && state->writes->token <= token) {
        MalNodeHttpSocketWrite *write = state->writes;
        state->writes = write->next;
        roots[1] = write->callback;
        MalAsyncContext *context = write->async_context;
        free(write);
        if (vm->completion.kind == MAL_COMPLETION_THROW) continue;
        MalAsyncContextScope scope;
        mal_async_context_scope_enter(vm, &scope, context);
        mal_vm_call_value(vm, roots[1], mal_value_new_undefined(), roots, 1);
        mal_async_context_scope_exit(vm, &scope);
    }
    mal_gc_unroot(&root);
}

static void http_socket_queue_events(MalNodeHttpSocketState *state) {
    if (state->events_queued) return;
    state->events_queued = true;
    state->event_next = nullptr;
    if (http_socket_events_tail == nullptr) http_socket_events = state;
    else http_socket_events_tail->event_next = state;
    http_socket_events_tail = state;
}

static void http_socket_unqueue_events(MalNodeHttpSocketState *state) {
    if (!state->events_queued) return;
    MalNodeHttpSocketState *previous = nullptr;
    for (MalNodeHttpSocketState *at = http_socket_events; at != nullptr; at = at->event_next) {
        if (at == state) {
            if (previous == nullptr) http_socket_events = at->event_next;
            else previous->event_next = at->event_next;
            if (http_socket_events_tail == at) http_socket_events_tail = previous;
            break;
        }
        previous = at;
    }
    state->events_queued = false;
    state->event_next = nullptr;
}

// Transport callbacks for a connection a 'clientError' listener may own; no JavaScript.
static void http_socket_write_flushed(void *data, u64 token) {
    MalNodeHttpSocketState *state = data;
    state->written_token = token;
    http_socket_queue_events(state);
}

static void http_socket_peer_end(void *data) {
    MalNodeHttpSocketState *state = data;
    state->peer_ended = true;
    http_socket_queue_events(state);
}

static bool http_socket_input(void *data, const byte *bytes, usize length) {
    MalNodeHttpSocketState *state = data;
    MalNodeHttpSocketInput *input = malloc(sizeof(*input));
    byte *copy = malloc(length);
    if (input == nullptr || copy == nullptr) {
        free(input);
        free(copy);
        return false;
    }
    memcpy(copy, bytes, length);
    *input = (MalNodeHttpSocketInput) {.bytes = copy, .length = length};
    if (state->input_tail == nullptr) state->input_head = input;
    else state->input_tail->next = input;
    state->input_tail = input;
    if (state->client_error_owned) http_socket_queue_events(state);
    return true;
}

/* Queues bytes on the raw connection, as a net.Socket would write them; a nonzero
 * `token` comes back once they reached the socket. */
static bool http_server_socket_write_bytes(
    MalVm *vm, MalNodeHttpSocketState *state, const MalValue *args, i32 argc, u64 token) {
    byte *bytes;
    usize length;
    if (!http_write_chunk(vm, args, argc, &bytes, &length, nullptr)) return false;
    bool ok = mal_http_conn_write_raw(state->conn, bytes, length, token);
    free(bytes);
    return ok;
}

static MalValue http_server_socket_write(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    MalNodeHttpSocketState *state = http_socket_for_receiver(receiver);
    if (state == nullptr || state->conn == nullptr || argc < 1) return mal_value_new_boolean(false);
    bool callback = argc > 1 && mal_value_is_callable(args[argc - 1]);
    MalNodeHttpSocketWrite *write = callback ? calloc(1, sizeof(*write)) : nullptr;
    if (callback && write == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    u64 token = callback ? ++state->next_write_token : 0;
    if (!http_server_socket_write_bytes(vm, state, args, argc, token)) {
        free(write);
        return mal_value_new_boolean(false);
    }
    if (write != nullptr && state->written_token >= token) {
        // The socket took the bytes at once, and Node calls back on the next tick then.
        free(write);
        http_enqueue_callback_error(vm, args[argc - 1], mal_value_new_null());
    } else if (write != nullptr) {
        *write = (MalNodeHttpSocketWrite) {
            .callback = args[argc - 1], .async_context = mal_async_context_capture(vm), .token = token,
        };
        MalNodeHttpSocketWrite **tail = &state->writes;
        while (*tail != nullptr) tail = &(*tail)->next;
        *tail = write;
    }
    return mal_value_new_boolean(true);
}

/* Like net.Socket.end: the connection closes once what was written reaches the peer. */
static MalValue http_server_socket_end(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    MalNodeHttpSocketState *state = http_socket_for_receiver(receiver);
    if (state == nullptr || state->conn == nullptr) return receiver;
    if (argc > 0 && !mal_value_is_callable(args[0]) && !mal_value_is_nil(args[0])
        && !http_server_socket_write_bytes(vm, state, args, argc, 0)
        && vm->completion.kind == MAL_COMPLETION_THROW)
        return mal_value_new_undefined();
    http_put(vm, receiver, "writable", mal_value_new_boolean(false));
    http_put(vm, receiver, "writableEnded", mal_value_new_boolean(true));
    http_put(vm, receiver, "writableFinished", mal_value_new_boolean(false));
    state = http_socket_for_receiver(receiver);
    if (state == nullptr || state->conn == nullptr) return receiver;
    if (state->end_requested) {
        http_server_socket_queue_callback(vm, args, argc);
    } else {
        state->end_requested = true;
        if (argc > 0 && mal_value_is_callable(args[argc - 1])) state->end_callback = args[argc - 1];
        state->end_token = ++state->next_write_token;
    }
    mal_http_conn_end(state->conn, state->end_token);
    return receiver;
}

static void http_socket_cancel_timeout(MalNodeHttpSocketState *state) {
    if (state->timeout_timer != 0) mal_host_clear_timeout(state->vm, state->timeout_timer);
    state->timeout_timer = 0;
    state->timeout_server = nullptr;
}

static void http_socket_unqueue_client_error(MalNodeHttpSocketState *state) {
    MalNodeHttpServerState *server = state->client_error_server;
    if (server == nullptr) return;
    MalNodeHttpSocketState *previous = nullptr;
    for (MalNodeHttpSocketState *at = server->client_error_head; at != nullptr; at = at->client_error_next) {
        if (at == state) {
            if (previous == nullptr) server->client_error_head = at->client_error_next;
            else previous->client_error_next = at->client_error_next;
            if (server->client_error_tail == at) server->client_error_tail = previous;
            break;
        }
        previous = at;
    }
    state->client_error_server = nullptr;
    state->client_error_next = nullptr;
}

static void http_socket_unqueue_connection(MalNodeHttpSocketState *state) {
    MalNodeHttpServerState *server = state->connection_server;
    if (server == nullptr) return;
    MalNodeHttpSocketState *previous = nullptr;
    for (MalNodeHttpSocketState *at = server->connection_head; at != nullptr; at = at->connection_next) {
        if (at == state) {
            if (previous == nullptr) server->connection_head = at->connection_next;
            else previous->connection_next = at->connection_next;
            if (server->connection_tail == at) server->connection_tail = previous;
            break;
        }
        previous = at;
    }
    state->connection_server = nullptr;
    state->connection_next = nullptr;
}

static void http_socket_unqueue_secure(MalNodeHttpSocketState *state) {
    MalNodeHttpServerState *server = state->secure_server;
    if (server == nullptr) return;
    MalNodeHttpSocketState *previous = nullptr;
    for (MalNodeHttpSocketState *at = server->secure_head; at != nullptr; at = at->secure_next) {
        if (at == state) {
            if (previous == nullptr) server->secure_head = at->secure_next;
            else previous->secure_next = at->secure_next;
            if (server->secure_tail == at) server->secure_tail = previous;
            break;
        }
        previous = at;
    }
    state->secure_server = nullptr;
    state->secure_next = nullptr;
}

static void http_socket_unqueue_hello(MalNodeHttpSocketState *state) {
    MalNodeHttpServerState *server = state->hello_server;
    if (server != nullptr) {
        MalNodeHttpSocketState *previous = nullptr;
        for (MalNodeHttpSocketState *at = server->hello_head; at != nullptr; at = at->hello_next) {
            if (at == state) {
                if (previous == nullptr) server->hello_head = at->hello_next;
                else previous->hello_next = at->hello_next;
                if (server->hello_tail == at) server->hello_tail = previous;
                break;
            }
            previous = at;
        }
    }
    state->hello_server = nullptr;
    state->hello_next = nullptr;
}

/* Takes a socket out of every queue and list that HTTP keeps for live connections. */
static void http_socket_unlink(MalNodeHttpSocketState *state) {
    http_socket_unqueue_connection(state);
    http_socket_unqueue_secure(state);
    http_socket_unqueue_hello(state);
    http_socket_cancel_timeout(state);
    http_socket_unqueue_client_error(state);
    free(state->client_error_packet);
    free(state->hello_name);
    state->client_error_packet = nullptr;
    state->hello_name = nullptr;
    if (state->previous == nullptr) http_sockets = state->next;
    else state->previous->next = state->next;
    if (state->next != nullptr) state->next->previous = state->previous;
    MAL_PERF_COUNT(http_socket_context_releases);
}

static void http_socket_free(MalNodeHttpSocketState *state) {
    http_socket_unqueue_events(state);
    http_socket_writes_free(state);
    http_socket_input_free(state);
    free(state->client_error_reason);
    free(state);
}

static void http_socket_release(void *data, MalHttpSocketFailure failure, bool ended, bool peer_ended) {
    MalNodeHttpSocketState *state = data;
    http_socket_unlink(state);
    if (mal_value_is_undefined(state->receiver)) {
        http_socket_free(state);
        return;
    }
    // The facade's 'close' needs JavaScript, so the state waits for the drain.
    state->conn = nullptr;
    state->ended = ended;
    if (peer_ended) state->peer_ended = true;
    if (failure.syscall != nullptr && failure.error > 0 && failure.error <= UINT16_MAX) {
        state->close_errno = (u16) failure.error;
        state->close_read = strcmp(failure.syscall, "read") == 0;
    }
    state->close_after = http_ready_enqueued;
    state->previous = nullptr;
    state->next = nullptr;
    if (http_closed_sockets_tail == nullptr) http_closed_sockets = state;
    else http_closed_sockets_tail->next = state;
    http_closed_sockets_tail = state;
}

/*
 * Node's socketOnError, the server's first 'error' listener on each socket: the error of
 * a failed read or write reaches the server's 'clientError' with the socket, which the
 * failure already destroyed, and then the socket's own 'error' listeners.
 */
static void http_socket_report_failure(MalVm *vm, MalNodeHttpSocketState *state, MalValue error) {
    state->failure_reported = true;
    MalValue roots[] = {state->receiver, error, state->server,
        mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "clientError"))};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    http_put(vm, roots[0], "readable", mal_value_new_boolean(false));
    http_put(vm, roots[0], "writable", mal_value_new_boolean(false));
    if (vm->completion.kind != MAL_COMPLETION_THROW && !state->client_error_owned
        && mal_value_is_object(roots[2])
        && mal_node_events_listener_count(vm, roots[2], "clientError") > 0) {
        MalValue arguments[] = {roots[3], roots[1], roots[0]};
        (void) http_call_method(vm, roots[2], "emit", arguments, 3);
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW
        && mal_node_events_listener_count(vm, roots[0], "error") > 0) {
        http_emit_error(vm, roots[0], roots[1]);
    }
    mal_gc_unroot(&root);
}

static MalNodeHttpSocketState *http_closed_socket_for_receiver(MalVm *vm, MalValue receiver) {
    for (MalNodeHttpSocketState *state = http_closed_sockets; state != nullptr; state = state->next) {
        if (state->vm == vm && mal_value_is_object(receiver) && state->receiver == receiver) return state;
    }
    return nullptr;
}

/*
 * Node's socket emits 'close' after the server's own close handling, which ends the
 * response on it, so the oldest closed facade waits until the ready entries queued
 * before its connection closed have run. A failed socket call is reported first, unless
 * the response it failed already did, and sets hadError. An end() that flushed
 * finishes the socket first, where Node's shutdown completes ahead of the peer's close.
 */
static bool http_server_drain_socket_close(MalVm *vm) {
    MalNodeHttpSocketState *previous = nullptr;
    MalNodeHttpSocketState **link = &http_closed_sockets;
    while (*link != nullptr && (*link)->vm != vm) {
        previous = *link;
        link = &(*link)->next;
    }
    MalNodeHttpSocketState *state = *link;
    if (state == nullptr || http_ready_dequeued < state->close_after) return false;
    // Node's socket emits 'end' as it reads the peer's end of stream. Its close and what
    // that reports come a turn later, after the ticks of a stream on top of the socket.
    if (state->peer_ended && !state->peer_end_emitted) {
        state->peer_end_emitted = true;
        MalValue receiver = state->receiver;
        MalRootSpan receiver_root;
        mal_gc_root(&receiver_root, &receiver, 1);
        http_socket_unqueue_events(state);
        http_socket_deliver_input(vm, state);
        http_socket_writes_run(vm, state, state->written_token, mal_value_new_null());
        http_put(vm, receiver, "readable", mal_value_new_boolean(false));
        if (vm->completion.kind != MAL_COMPLETION_THROW) http_emit(vm, receiver, "end");
        mal_gc_unroot(&receiver_root);
        return true;
    }
    *link = state->next;
    if (http_closed_sockets_tail == state) http_closed_sockets_tail = previous;
    MalValue roots[] = {state->receiver, state->close_error,
        mal_value_new_boolean(state->close_errno != 0 || state->close_had_error), state->server,
        state->end_callback};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    http_socket_unqueue_events(state);
    http_socket_deliver_input(vm, state);
    http_socket_writes_run(vm, state, state->written_token, mal_value_new_null());
    bool finished = state->end_requested && state->ended && !state->finish_emitted;
    if (state->close_errno != 0) {
        roots[1] = mal_node_socket_error(
            vm, state->close_errno, state->close_read ? "read" : "write", nullptr, 0);
    }
    if (state->writes != nullptr || (state->end_requested && !state->ended)) {
        MalValue error = roots[1];
        if (state->close_errno == 0 || state->close_read)
            error = mal_node_socket_error(vm, ECANCELED, "write", nullptr, 0);
        http_socket_writes_run(vm, state, UINT64_MAX, error);
        if (vm->completion.kind != MAL_COMPLETION_THROW && mal_value_is_callable(roots[4])) {
            MalRootSpan error_root;
            mal_gc_root(&error_root, &error, 1);
            (void) mal_vm_call_value(vm, roots[4], mal_value_new_undefined(), &error, 1);
            mal_gc_unroot(&error_root);
        }
    }
    if (state->close_errno != 0 && !state->failure_reported) {
        if (vm->completion.kind != MAL_COMPLETION_THROW) http_socket_report_failure(vm, state, roots[1]);
    } else if (!state->failure_reported && !mal_value_is_undefined(state->close_error)
               && vm->completion.kind != MAL_COMPLETION_THROW) {
        http_socket_report_failure(vm, state, state->close_error);
    }
    http_socket_input_free(state);
    free(state->client_error_reason);
    free(state);
    http_put(vm, roots[0], "readable", mal_value_new_boolean(false));
    http_put(vm, roots[0], "writable", mal_value_new_boolean(false));
    if (finished && vm->completion.kind != MAL_COMPLETION_THROW) {
        http_put(vm, roots[0], "writableFinished", mal_value_new_boolean(true));
        MalValue none = mal_value_new_null();
        if (mal_value_is_callable(roots[4])) (void) mal_vm_call_value(vm, roots[4], mal_value_new_undefined(), &none, 1);
        if (vm->completion.kind != MAL_COMPLETION_THROW) http_emit(vm, roots[0], "finish");
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        roots[1] = mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "close"));
        (void) http_call_method(vm, roots[0], "emit", roots + 1, 2);
    }
    mal_gc_unroot(&root);
    return true;
}

/* Attaches a fresh socket state to a connection that has none; it lives until the
 * connection closes and calls `http_socket_release`. */
static MalNodeHttpSocketState *http_socket_state_attach(MalVm *vm, MalHttpConn *conn) {
    MalNodeHttpSocketState *state = malloc(sizeof(*state));
    if (state == nullptr) return nullptr;
    *state = (MalNodeHttpSocketState) {
        .vm = vm, .receiver = mal_value_new_undefined(), .server = mal_value_new_undefined(),
        .end_callback = mal_value_new_undefined(), .close_error = mal_value_new_undefined(),
        .client_error_data_listeners = mal_value_new_undefined(),
        .conn = conn, .next = http_sockets,
    };
    if (!mal_http_conn_attach_context(conn, state, http_socket_release)) {
        free(state);
        return nullptr;
    }
    mal_http_conn_on_raw_write(conn, http_socket_write_flushed, state);
    if (http_sockets != nullptr) http_sockets->previous = state;
    http_sockets = state;
    MAL_PERF_COUNT(http_socket_context_creations);
    return state;
}

static MalValue http_server_socket_no_delay(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) vm; (void) new_target; (void) callee;
    MalNodeHttpSocketState *state = http_socket_for_receiver(receiver);
    bool enabled = argc == 0 || mal_value_is_undefined(args[0]) || mal_value_is_truthy(args[0]);
    if (state != nullptr && state->conn != nullptr) mal_http_conn_no_delay(state->conn, enabled);
    return receiver;
}

static MalValue http_server_socket_keep_alive(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    MalNetKeepAlive options;
    if (!mal_node_net_keep_alive_options(vm, args, argc, &options)) return mal_value_new_undefined();
    MalNodeHttpSocketState *state = http_socket_for_receiver(receiver);
    if (state != nullptr && state->conn != nullptr) mal_http_conn_keep_alive(state->conn, options);
    return receiver;
}

/* What the stand-in for a connection's net.Socket inherits, made with the first one. */
static MalValue http_server_socket_prototype(MalVm *vm) {
    MalObject *parent = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_PROTOTYPE]);
    if (mal_value_is_object(http_socket_prototype)
        && mal_object_prototype(mal_value_to_object(http_socket_prototype)) == parent)
        return http_socket_prototype;
    MalObject *prototype = mal_object_new(&vm->heap, parent);
    http_socket_prototype = mal_value_from_object(prototype);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "setTimeout", 2, http_socket_set_timeout);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "destroy", 1, http_socket_destroy);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "write", 3, http_server_socket_write);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "end", 3, http_server_socket_end);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "setNoDelay", 1, http_server_socket_no_delay);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "setKeepAlive", 2, http_server_socket_keep_alive);
    mal_intrinsic_define_accessor_n(vm, prototype, mal_intrinsic_static_string_key(vm, (const byte *) "destroyed"),
        (const byte *) "destroyed", 0, http_socket_get_destroyed,
        nullptr, 0, nullptr, MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    return http_socket_prototype;
}

static MalValue http_server_socket_facade(MalVm *vm, MalHttpConn *conn, MalValue server) {
    MalNodeHttpSocketState *state = mal_http_conn_context(conn);
    if (state != nullptr && !mal_value_is_undefined(state->receiver)) {
        MAL_PERF_COUNT(http_socket_context_reuses);
        return state->receiver;
    }
    MalNetEndpoint local_endpoint;
    MalNetEndpoint remote_endpoint;
    bool have_local = mal_http_conn_local_endpoint(conn, &local_endpoint);
    bool have_remote = mal_http_conn_remote_endpoint(conn, &remote_endpoint);
    MalObject *prototype = mal_value_to_object(http_server_socket_prototype(vm));
    MalValue roots[] = {
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[0] = mal_value_from_object(mal_object_new(&vm->heap, prototype));
    roots[1] = mal_node_events_new_table(vm, MAL_NODE_EVENTS_TABLE_DUPLEX);
    if (have_local) {
        roots[2] = http_ascii_value(vm, local_endpoint.address,
            strlen(local_endpoint.address));
        roots[3] = http_endpoint_family(vm, local_endpoint.family);
    }
    if (have_remote) {
        roots[4] = http_ascii_value(vm, remote_endpoint.address,
            strlen(remote_endpoint.address));
        roots[5] = http_endpoint_family(vm, remote_endpoint.family);
    }
    MalValue address_slots[] = {
        roots[2], roots[3], have_local
            ? mal_value_from_i32(local_endpoint.port) : mal_value_new_undefined(),
    };
    roots[6] = mal_value_from_native_function_object(
        mal_native_function_object_new_with_slots(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_static_ascii(vm, (const byte *) "address"),
            http_socket_address, address_slots, countof(address_slots)));
    if (vm->node_http_socket_append_plan.source == nullptr) {
        static const char *names[] = {
            "_events", "_eventsCount", "_maxListeners",
            "encrypted", "readable", "writable",
            "remoteAddress", "remotePort", "remoteFamily",
            "localAddress", "localPort", "localFamily", "address",
            "readableHighWaterMark", "writableHighWaterMark", "server",
        };
        MalShape *source = mal_shape_root(&vm->heap);
        MalShape *shape = source;
        for (usize i = 0; i < countof(names); i++) {
            shape = mal_shape_add_property(
                shape, mal_intrinsic_string_key(vm, (const byte *) names[i]),
                HTTP_VISIBLE);
        }
        (void) mal_object_append_plan_init(
            &vm->node_http_socket_append_plan, source, shape,
            (u32) countof(names));
    }
    // net.Server hands its highWaterMark to each accepted socket as both marks.
    MalNodeHttpServerState *server_state = http_server_state(server);
    f64 high_water_mark = server_state != nullptr && server_state->high_water_mark >= 0
        ? server_state->high_water_mark : mal_node_stream_default_high_water_mark(vm);
    MalValue values[] = {
        roots[1], mal_value_from_i32(0), mal_value_new_undefined(),
        mal_value_new_boolean(mal_http_conn_is_tls(conn)), mal_value_new_boolean(true),
        mal_value_new_boolean(true), roots[4],
        have_remote ? mal_value_from_i32(remote_endpoint.port)
                    : mal_value_new_undefined(),
        roots[5], roots[2],
        have_local ? mal_value_from_i32(local_endpoint.port)
                   : mal_value_new_undefined(),
        roots[3], roots[6], mal_value_from_f64(high_water_mark), mal_value_from_f64(high_water_mark),
        server,
    };
    if (mal_object_try_append_shaped_values(
            mal_value_to_object(roots[0]), &vm->node_http_socket_append_plan,
            values, (u32) countof(values))) {
        MAL_PERF_COUNT(http_bulk_shaped_objects);
        MAL_PERF_ADD(http_bulk_shaped_slots, countof(values));
        MAL_PERF_ADD(http_property_definitions_avoided, countof(values));
        MAL_PERF_ADD(http_shape_transitions_avoided, countof(values));
    } else {
        http_define_own(vm, roots[0], "_events", values[0]);
        http_define_own(vm, roots[0], "_eventsCount", values[1]);
        http_define_own(vm, roots[0], "_maxListeners", values[2]);
        http_define_own(vm, roots[0], "encrypted", values[3]);
        http_define_own(vm, roots[0], "readable", values[4]);
        http_define_own(vm, roots[0], "writable", values[5]);
        http_define_own(vm, roots[0], "remoteAddress", values[6]);
        http_define_own(vm, roots[0], "remotePort", values[7]);
        http_define_own(vm, roots[0], "remoteFamily", values[8]);
        http_define_own(vm, roots[0], "localAddress", values[9]);
        http_define_own(vm, roots[0], "localPort", values[10]);
        http_define_own(vm, roots[0], "localFamily", values[11]);
        http_define_own(vm, roots[0], "address", values[12]);
        http_define_own(vm, roots[0], "readableHighWaterMark", values[13]);
        http_define_own(vm, roots[0], "writableHighWaterMark", values[14]);
        http_define_own(vm, roots[0], "server", values[15]);
    }
    http_define_own(vm, roots[0], "timeout", mal_value_from_f64(mal_http_conn_inactivity_timeout(conn)));
    if (state == nullptr && conn != nullptr) {
        state = http_socket_state_attach(vm, conn);
        if (state == nullptr) {
            mal_gc_unroot(&root);
            mal_vm_throw_allocation_error(vm);
            return mal_value_new_undefined();
        }
    }
    if (state != nullptr) {
        state->receiver = roots[0];
        state->server = server;
    }
    if (mal_vm_get_property(vm, server, mal_intrinsic_static_string_key(vm, "allowHalfOpen"), &roots[1]))
        http_define_own(vm, roots[0], "allowHalfOpen", mal_value_new_boolean(mal_value_is_truthy(roots[1])));
    mal_gc_unroot(&root);
    return roots[0];
}

static MalShapeAppendPlan http_incoming_message_dispatch_plan(MalVm *vm, MalShape *source) {
    static const char *const names[] = {
        "method", "url", "headers", "rawHeaders", "httpVersion",
        "httpVersionMajor", "httpVersionMinor", "complete", "aborted", "upgrade",
        "trailers", "rawTrailers",
    };
    MalShape *final = source;
    for (usize index = 0; index < countof(names); index++) {
        final = mal_shape_add_property(final, mal_intrinsic_string_key(vm, (const byte *) names[index]), HTTP_VISIBLE);
    }
    MalShapeAppendPlan plan = {0};
    (void) mal_object_append_plan_init(&plan, source, final, countof(names));
    return plan;
}

static void http_incoming_message_dispatch_shapes(MalVm *vm) {
    if (vm->node_http_incoming_message_dispatch_append_plan.source != nullptr) return;

    // The parser's constructor allocates this layout directly.
    static const char *source_names[] = {"_events", "_readableState", "_maxListeners", "socket"};
    MalShape *root = mal_shape_root(&vm->heap);
    MalShape *source = root;
    for (usize i = 0; i < countof(source_names); ++i) {
        source = mal_shape_add_property(
            source, mal_intrinsic_string_key(vm, (const byte *) source_names[i]),
            HTTP_VISIBLE);
    }
    MalShapeAppendPlan source_plan = {0};
    (void) mal_object_append_plan_init(
        &source_plan, root, source, (u32) countof(source_names));
    vm->node_http_incoming_message_source_append_plan = source_plan;
    vm->node_http_incoming_message_dispatch_append_plan = http_incoming_message_dispatch_plan(vm, source);
}

static __attribute__((noinline)) bool http_try_append_constructed_request(
    MalVm *vm, MalObject *request, const MalValue *values, u32 count) {
    MalShapeAppendPlan *plan = &vm->node_http_incoming_message_constructed_dispatch_append_plan;
    MalShape *source = request->shape;
    if (source != plan->source) {
        // Readable.call on the public constructor installs both EventEmitter symbols.
        if (source->inline_count != 6) return false;
        MalKey symbols[2];
        mal_node_events_symbol_fields(vm, symbols);
        MalKey keys[] = {mal_intrinsic_string_key(vm, "_events"), mal_intrinsic_string_key(vm, "_readableState"),
            symbols[0], mal_intrinsic_string_key(vm, "_maxListeners"), symbols[1], mal_intrinsic_string_key(vm, "socket")};
        for (u32 index = 0; index < countof(keys); index++) {
            const MalShapeProp *property = &source->props[index];
            if (property->key != keys[index].value || property->attrs != HTTP_VISIBLE) return false;
        }
        *plan = http_incoming_message_dispatch_plan(vm, source);
    }
    return mal_object_try_append_shaped_values(request, plan, values, count);
}

enum { HTTP_SERVER_RESPONSE_HEADERS_SLOT = 11 };

static void http_server_response_shapes(MalVm *vm) {
    if (vm->node_http_server_response_dispatch_append_plan.source != nullptr) return;

    static const char *parent_names[] = {"_events", "_eventsCount", "_maxListeners", "destroyed"};
    static const char *constructor_names[] = {
        "statusCode", "statusMessage", "headersSent", "_header", "finished",
        "writableEnded", "writableFinished",
    };
    static const char *dispatch_names[] = {"socket", "connection", "req"};
    static_assert(countof(parent_names) + countof(constructor_names)
                      == HTTP_SERVER_RESPONSE_HEADERS_SLOT,
                  "ServerResponse header record slot must match its shape");
    static_assert(countof(parent_names) + countof(constructor_names)
                      + 2 + countof(dispatch_names) <= MAL_SHAPE_MAX_INLINE_SLOTS,
                   "ServerResponse dispatch shape exceeds inline slots");
    MalShape *root = mal_shape_root(&vm->heap);
    MalShape *shape = root;
    for (usize i = 0; i < countof(parent_names); ++i) {
        shape = mal_shape_add_property(
            shape, mal_intrinsic_string_key(vm, (const byte *) parent_names[i]),
            HTTP_VISIBLE);
    }
    MalShape *parent = shape;
    for (usize i = 0; i < countof(constructor_names); ++i) {
        shape = mal_shape_add_property(
            shape, mal_intrinsic_string_key(vm, (const byte *) constructor_names[i]),
            HTTP_VISIBLE);
    }
    MalShape *constructor = shape;
    shape = mal_shape_add_property(shape, mal_key_from_value(vm->node_http_headers_marker),
        MAL_PROPERTY_WRITABLE);
    shape = mal_shape_add_property(shape,
        mal_intrinsic_string_key(vm, (const byte *) "writable"), HTTP_VISIBLE);
    MalShape *outgoing = shape;
    for (usize i = 0; i < countof(dispatch_names); ++i) {
        shape = mal_shape_add_property(
            shape, mal_intrinsic_string_key(vm, (const byte *) dispatch_names[i]),
            HTTP_VISIBLE);
    }
    MalShape *dispatch = shape;
    // `new ServerResponse()` owns a null `socket`, as Node's OutgoingMessage does, so a
    // response from the public constructor reaches dispatch one key further along.
    MalShape *constructed = mal_shape_add_property(
        outgoing, mal_intrinsic_string_key(vm, (const byte *) dispatch_names[0]), HTTP_VISIBLE);
    MalShapeAppendPlan constructor_plan = {0};
    MalShapeAppendPlan dispatch_plan = {0};
    MalShapeAppendPlan constructed_dispatch_plan = {0};
    (void) mal_object_append_plan_init(
        &constructor_plan, parent, constructor,
        (u32) countof(constructor_names));
    (void) mal_object_append_plan_init(
        &dispatch_plan, outgoing, dispatch, (u32) countof(dispatch_names));
    (void) mal_object_append_plan_init(&constructed_dispatch_plan, constructed, dispatch, 2);
    vm->node_http_server_response_constructor_append_plan = constructor_plan;
    vm->node_http_server_response_dispatch_append_plan = dispatch_plan;
    vm->node_http_server_response_constructed_dispatch_append_plan = constructed_dispatch_plan;
}

static usize http_object_property_count(const MalObject *object) {
    return (usize) object->shape->inline_count
        + (mal_object_overflow(object) == nullptr ? 0 : mal_table_size(mal_object_overflow(object)));
}

static bool http_prototype_shape_matches(
    MalValue value, MalShape *shape, usize property_count) {
    return mal_value_is_object(value) && mal_value_to_object(value)->shape == shape
        && http_object_property_count(mal_value_to_object(value)) == property_count;
}

static __attribute__((noinline)) bool http_check_constructor_prototypes(
    MalVm *vm, MalValue prototype_value, bool readable) {
    MalValue object_prototype = vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE];
    MalValue event_prototype =
        vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_PROTOTYPE];
    MalValue stream_prototype = vm->intrinsics[MAL_INTRINSIC_NODE_STREAM_PROTOTYPE];
    MalValue readable_prototype =
        vm->intrinsics[MAL_INTRINSIC_NODE_READABLE_PROTOTYPE];
    MalValue expected = readable
        ? vm->intrinsics[MAL_INTRINSIC_NODE_HTTP_INCOMING_MESSAGE_PROTOTYPE]
        : vm->intrinsics[MAL_INTRINSIC_NODE_HTTP_SERVER_RESPONSE_PROTOTYPE];
    if (!mal_value_is_object(prototype_value)
        || mal_value_to_object(prototype_value) != mal_value_to_object(expected)
        || !http_prototype_shape_matches(
            object_prototype, vm->node_http_object_prototype_shape,
            vm->node_http_object_prototype_properties)
        || !http_prototype_shape_matches(
            event_prototype, vm->node_http_event_emitter_prototype_shape,
            vm->node_http_event_emitter_prototype_properties)
        || !http_prototype_shape_matches(
            stream_prototype, vm->node_http_stream_prototype_shape,
            vm->node_http_stream_prototype_properties)
        || !http_prototype_shape_matches(
            expected, readable
                ? vm->node_http_incoming_message_prototype_shape
                : vm->node_http_server_response_prototype_shape,
            readable
                ? vm->node_http_incoming_message_prototype_properties
                : vm->node_http_server_response_prototype_properties)) {
        return false;
    }
    MalObject *object = mal_value_to_object(object_prototype);
    MalObject *events = mal_value_to_object(event_prototype);
    MalObject *stream = mal_value_to_object(stream_prototype);
    MalObject *prototype = mal_value_to_object(expected);
    if (mal_object_get_prototype(events) != object
        || mal_object_get_prototype(stream) != events) {
        return false;
    }
    if (!readable) {
        MalObject *outgoing = mal_object_get_prototype(prototype);
        return outgoing != nullptr
            && http_prototype_shape_matches(mal_value_from_object(outgoing),
                http_outgoing_prototype_shape, http_outgoing_prototype_properties)
            && mal_object_get_prototype(outgoing) == stream;
    }
    if (!http_prototype_shape_matches(
            readable_prototype, vm->node_http_readable_prototype_shape,
            vm->node_http_readable_prototype_properties)) {
        return false;
    }
    MalObject *readable_object = mal_value_to_object(readable_prototype);
    return mal_object_get_prototype(prototype) == readable_object
        && mal_object_get_prototype(readable_object) == stream;
}

static bool http_can_construct_canonical(MalVm *vm, MalValue prototype, bool readable) {
    typedef struct {
        MalValue prototype;
        u64 heap_identity;
        u64 heap_epoch;
        u64 epoch;
    } HttpConstructorGuard;
    static MAL_ISOLATE_LOCAL HttpConstructorGuard guards[2];
    HttpConstructorGuard *guard = &guards[readable];
    u64 epoch = mal_prototype_chain_epoch;
    if (epoch != 0 && guard->epoch == epoch && guard->heap_identity == vm->heap.identity
        && guard->heap_epoch == vm->heap.epoch && guard->prototype == prototype) return true;
    if (!http_check_constructor_prototypes(vm, prototype, readable)) return false;
    *guard = (HttpConstructorGuard) {
        .prototype = prototype, .heap_identity = vm->heap.identity, .heap_epoch = vm->heap.epoch, .epoch = epoch,
    };
    return true;
}

/* Requests and responses carry the runtime's stream and dispatch fields plus what
 * frameworks add per request (Express sets about fifteen on each request). Reserving
 * that up front replaces a chain of slot migrations per request with one allocation. */
enum {
    HTTP_INCOMING_MESSAGE_SLOTS = 48,
    HTTP_SERVER_RESPONSE_SLOTS = 32,
};

static MalValue http_new_incoming_message(MalVm *vm) {
    MalValue constructor =
        vm->intrinsics[MAL_INTRINSIC_NODE_HTTP_INCOMING_MESSAGE_CONSTRUCTOR];
    MalValue prototype_value = mal_vm_function_prototype(
        vm, constructor);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    if (!http_can_construct_canonical(vm, prototype_value, true)) {
        return mal_vm_construct_value(vm, constructor, nullptr, 0).value;
    }
    MalObject *prototype = mal_value_is_object(prototype_value)
        ? mal_value_to_object(prototype_value)
        : mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    MalValue fields[] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, fields, countof(fields));
    fields[0] = mal_node_events_new_table(vm, MAL_NODE_EVENTS_TABLE_READABLE);
    fields[1] = mal_node_stream_new_readable_state(vm);
    http_incoming_message_dispatch_shapes(vm);
    MalObject *request = mal_object_try_new_shaped_reserved(
        &vm->heap, prototype, vm->node_http_incoming_message_source_append_plan.final,
        fields, countof(fields), HTTP_INCOMING_MESSAGE_SLOTS);
    mal_gc_unroot(&root);
    if (request == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return MAL_VALUE_UNDEFINED;
    }
    MAL_PERF_COUNT(http_bulk_shaped_objects);
    MAL_PERF_ADD(http_bulk_shaped_slots, countof(fields));
    MAL_PERF_ADD(http_property_definitions_avoided, countof(fields));
    MAL_PERF_ADD(http_shape_transitions_avoided, countof(fields));
    return mal_value_from_object(request);
}

enum {
    HTTP_OUTGOING_COMMITTED,
    HTTP_OUTGOING_SERIALIZING,
    HTTP_OUTGOING_ERRORED,
    HTTP_OUTGOING_CLOSED,
    HTTP_OUTGOING_HAS_STORED_HEADERS,
    // Node's kFlushError: what end() callbacks got when the message failed, null before.
    HTTP_OUTGOING_FLUSH_ERROR,
    // The record of a response that writes its own bytes, undefined for any other message.
    HTTP_OUTGOING_DETACHED,
    HTTP_OUTGOING_ENTRIES,
};

static MalArrayObject *http_outgoing_headers(MalVm *vm, MalValue receiver) {
    if (!mal_value_is_object(receiver)) return nullptr;
    MalObject *object = mal_value_to_object(receiver);
    MalValue marker = vm->node_http_headers_marker;
    if (mal_shape_slot_holds_data_key(object->shape, HTTP_SERVER_RESPONSE_HEADERS_SLOT, marker)) {
        return mal_value_to_array_object(mal_object_field_load_shaped(
            object, HTTP_SERVER_RESPONSE_HEADERS_SLOT));
    }
    MalPropertyLookup record = mal_object_get_own(object, mal_key_from_value(marker));
    return record.present && mal_value_is_array_object(record.desc.value)
        ? mal_value_to_array_object(record.desc.value) : nullptr;
}

static MalValue http_outgoing_slot(MalArrayObject *record, u32 index) {
    MalValue value = mal_value_new_undefined();
    if (record != nullptr) (void) mal_array_object_dense_get(record, index, &value);
    return value;
}

/* The record of a response made by `new ServerResponse(req)`; http_socket_hooks serve it. */
static __attribute__((noinline)) MalArrayObject *http_detached(MalVm *vm, MalValue message) {
    MalValue record = http_outgoing_slot(http_outgoing_headers(vm, message), HTTP_OUTGOING_DETACHED);
    return mal_value_is_array_object(record) ? mal_value_to_array_object(record) : nullptr;
}

static void http_outgoing_flag(MalVm *vm, MalValue receiver, u32 index, bool value) {
    MalArrayObject *record = http_outgoing_headers(vm, receiver);
    if (record != nullptr) (void) mal_array_object_store(
        record, mal_key_index(index), mal_value_new_boolean(value));
}

static bool http_outgoing_can_initialize(MalVm *vm, MalValue receiver) {
    if (mal_value_is_truthy(http_outgoing_slot(
            http_outgoing_headers(vm, receiver), HTTP_OUTGOING_SERIALIZING))) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "OutgoingMessage headers are being serialized");
        return false;
    }
    return true;
}

static MalValue http_outgoing_new_header_record(MalVm *vm) {
    static const MalValue initial[] = {
        [HTTP_OUTGOING_COMMITTED] = MAL_VALUE_FALSE,
        [HTTP_OUTGOING_SERIALIZING] = MAL_VALUE_FALSE,
        [HTTP_OUTGOING_ERRORED] = MAL_VALUE_NULL,
        [HTTP_OUTGOING_CLOSED] = MAL_VALUE_FALSE,
        [HTTP_OUTGOING_HAS_STORED_HEADERS] = MAL_VALUE_FALSE,
        [HTTP_OUTGOING_FLUSH_ERROR] = MAL_VALUE_NULL,
        [HTTP_OUTGOING_DETACHED] = MAL_VALUE_UNDEFINED,
    };
    // Keep the first four name/value pairs with the flags, in one managed cell.
    return mal_value_from_array_object(mal_array_object_new_inline_values(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]),
        HTTP_OUTGOING_ENTRIES, HTTP_OUTGOING_ENTRIES + 8, initial));
}

static void http_outgoing_initialize(MalVm *vm, MalValue receiver) {
    MalValue roots[] = {receiver, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = http_outgoing_new_header_record(vm);
    MalPropertyDesc property = {.flags = MAL_PROPERTY_WRITABLE, .value = roots[1]};
    (void) mal_object_define_own(mal_value_to_object(roots[0]),
        mal_key_from_value(vm->node_http_headers_marker), &property);
    http_define_own(vm, roots[0], "writable", mal_value_new_boolean(true));
    mal_gc_unroot(&root);
}

static MalValue http_outgoing_errored(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    return http_outgoing_slot(http_outgoing_headers(vm, receiver), HTTP_OUTGOING_ERRORED);
}

static void http_outgoing_emit_close(MalVm *vm, MalValue message) {
    MalArrayObject *record = http_outgoing_headers(vm, message);
    if (record != nullptr && !mal_value_is_truthy(http_outgoing_slot(record, HTTP_OUTGOING_CLOSED))) {
        http_outgoing_flag(vm, message, HTTP_OUTGOING_CLOSED, true);
        http_emit(vm, message, "close");
    }
}

static MalValue http_outgoing_close_task(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) nt;
    http_outgoing_emit_close(vm,
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0));
    return mal_value_new_undefined();
}

static MalValue http_outgoing_destroy(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    MalValue roots[] = {receiver, argc > 0 ? args[0] : mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalArrayObject *record = http_outgoing_headers(vm, roots[0]);
    if (record == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid OutgoingMessage receiver");
        goto done;
    }
    if (!mal_vm_get_property(vm, roots[0], mal_intrinsic_static_string_key(vm, (const byte *) "destroyed"), &roots[2]))
        goto done;
    if (mal_value_is_truthy(roots[2])) goto done;
    http_put(vm, roots[0], "destroyed", mal_value_new_boolean(true));
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    record = http_outgoing_headers(vm, roots[0]);
    if (record == nullptr) goto done;
    (void) mal_array_object_store(record, mal_key_index(HTTP_OUTGOING_ERRORED), roots[1]);
    if (http_detached(vm, roots[0]) != nullptr) http_socket_hooks->abandon(vm, roots[0]);
    if (!mal_vm_get_property(vm, roots[0], mal_intrinsic_static_string_key(vm, (const byte *) "socket"), &roots[2]))
        goto done;
    if (!mal_value_is_nil(roots[2])) {
        (void) http_call_method(vm, roots[2], "destroy", &roots[1], 1);
        goto done;
    }
    if (http_response_state(roots[0]) != nullptr) goto done;
    http_enqueue_destroy_task(vm, "outgoingClose", http_outgoing_close_task, roots, 1);
done:
    mal_gc_unroot(&root);
    return receiver;
}

static MalValue http_new_server_response(MalVm *vm) {
    MalValue constructor =
        vm->intrinsics[MAL_INTRINSIC_NODE_HTTP_SERVER_RESPONSE_CONSTRUCTOR];
    MalValue prototype_value = mal_vm_function_prototype(
        vm, constructor);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return mal_value_new_undefined();
    }
    if (!http_can_construct_canonical(vm, prototype_value, false)) {
        return mal_vm_construct_value(vm, constructor, nullptr, 0).value;
    }
    MalObject *prototype = mal_value_is_object(prototype_value)
        ? mal_value_to_object(prototype_value)
        : mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    MalValue fields[] = {
        MAL_VALUE_UNDEFINED, mal_value_from_i32(0), MAL_VALUE_UNDEFINED, MAL_VALUE_FALSE,
        mal_value_from_i32(200), MAL_VALUE_UNDEFINED, MAL_VALUE_FALSE, MAL_VALUE_NULL,
        MAL_VALUE_FALSE, MAL_VALUE_FALSE, MAL_VALUE_FALSE,
        MAL_VALUE_UNDEFINED, MAL_VALUE_TRUE,
    };
    MalRootSpan root;
    mal_gc_root(&root, fields, countof(fields));
    fields[0] = mal_node_events_new_table(vm, MAL_NODE_EVENTS_TABLE_OUTGOING);
    fields[HTTP_SERVER_RESPONSE_HEADERS_SLOT] = http_outgoing_new_header_record(vm);
    http_server_response_shapes(vm);
    MalObject *response = mal_object_try_new_shaped_reserved(
        &vm->heap, prototype, vm->node_http_server_response_dispatch_append_plan.source,
        fields, countof(fields), HTTP_SERVER_RESPONSE_SLOTS);
    mal_gc_unroot(&root);
    if (response == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    MAL_PERF_COUNT(http_bulk_shaped_objects);
    MAL_PERF_ADD(http_bulk_shaped_slots, countof(fields));
    MAL_PERF_ADD(http_property_definitions_avoided, countof(fields));
    MAL_PERF_ADD(http_shape_transitions_avoided, countof(fields));
    return mal_value_from_object(response);
}

// RFC 9110 tchar: visible ASCII without the separators ()<>@,;:\\"/[]?={}.
static inline bool http_token_unit(c16 unit) {
    static const u64 token_bits[2] = {0x03ff6cfa00000000ull, 0x57ffffffc7fffffeull};
    return unit < 128 && ((token_bits[unit >> 6] >> (unit & 63)) & 1) != 0;
}

/* Node's header errors name the header: util.format's "%s" renders it for
 * ERR_INVALID_HTTP_TOKEN and ERR_HTTP_INVALID_HEADER_VALUE, a template literal for
 * ERR_INVALID_CHAR, so only the latter throws for a Symbol. */
static void http_throw_header_error(
    MalVm *vm, const char *code, const char *format, MalValue first, MalValue second) {
    MalValue args[] = {mal_value_new_undefined(), first, second};
    MalRootSpan root;
    mal_gc_root(&root, args, countof(args));
    args[0] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) format));
    MalTextBuffer text = {0};
    i32 count = mal_value_is_undefined(second) ? 2 : 3;
    if (mal_node_util_format_into(vm, &text, mal_value_new_undefined(), false, args, count)) {
        mal_node_throw_code_string(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            mal_text_buffer_finish(&vm->heap, &text), code);
    } else {
        mal_text_buffer_dispose(&text);
    }
    mal_gc_unroot(&root);
}

static void http_throw_invalid_token(MalVm *vm, MalValue name) {
    http_throw_header_error(vm, "ERR_INVALID_HTTP_TOKEN",
        "Header name must be a valid HTTP token [\"%s\"]", name, mal_value_new_undefined());
}

static void http_throw_undefined_header_value(MalVm *vm, MalValue name) {
    MalValue value = mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "undefined"));
    http_throw_header_error(vm, "ERR_HTTP_INVALID_HEADER_VALUE",
        "Invalid value \"%s\" for header \"%s\"", value, name);
}

// `header` is undefined for a status message, which Node's writeHead reports by name.
static void http_throw_invalid_char(MalVm *vm, MalValue header) {
    if (mal_value_is_undefined(header)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Invalid character in statusMessage", "ERR_INVALID_CHAR");
        return;
    }
    MalString *name;
    if (!mal_vm_to_string(vm, header, &name)) return;
    http_throw_header_error(vm, "ERR_INVALID_CHAR",
        "Invalid character in header content [\"%s\"]", mal_value_from_string(name), mal_value_new_undefined());
}

static bool http_token(MalString *string) {
    usize length = mal_string_length(string);
    const c16 *units = mal_string_code_units(string);
    usize i = 0;
    while (i < length && http_token_unit(units[i])) i++;
    return length > 0 && i == length;
}

static bool http_header_name_view(
    MalVm *vm, MalValue value, MalNodeHttpResponseNameView *out) {
    MAL_PERF_COUNT(http_response_header_name_coercions);
    if (mal_value_is_string(value) && http_token(mal_value_to_string(value))) {
        MalString *string = mal_value_to_string(value);
        *out = (MalNodeHttpResponseNameView) {
            mal_string_code_units(string), mal_string_length(string)};
        return true;
    }
    http_throw_invalid_token(vm, value);
    return false;
}

// An empty name is accepted and finds nothing, as Node's removeHeader("") does.
static bool http_header_lookup_name_view(
    MalVm *vm, MalValue value, MalNodeHttpResponseNameView *out) {
    if (!mal_value_is_string(value)) {
        mal_node_throw_invalid_arg_type(vm, "name", "of type string", value);
        return false;
    }
    MAL_PERF_COUNT(http_response_header_name_coercions);
    MalString *string = mal_value_to_string(value);
    *out = (MalNodeHttpResponseNameView) {mal_string_code_units(string), mal_string_length(string)};
    return true;
}

static bool http_header_value_segment_scan(const MalStringSegment *segment, byte **bytes) {
    if (segment->latin1) {
        const u8 *units = segment->latin1_units;
        for (usize i = 0; i < segment->length; i++) {
            if (units[i] != '\t' && (units[i] < 0x20 || units[i] == 0x7f)) return false;
        }
        if (*bytes != nullptr && segment->length > 0) {
            memcpy(*bytes, units, segment->length);
            *bytes += segment->length;
        }
        return true;
    }
    for (usize i = 0; i < segment->length; i++) {
        c16 unit = segment->utf16_units[i];
        if (unit != '\t' && (unit < 0x20 || unit == 0x7f || unit > 0xff)) return false;
        if (*bytes != nullptr) *(*bytes)++ = (byte) unit;
    }
    return true;
}

/* Checks a header value segment by segment, copying its bytes when `bytes` is
 * non-null, so neither a concatenation is flattened nor Latin-1 widened. A flat
 * value, nearly every one, is a single segment and needs no iterator. */
static bool http_header_value_scan(const MalString *string, byte *bytes) {
    MalStringSegment segment;
    usize length = mal_string_length(string);
    if (mal_string_try_get_segment(string, 0, length, &segment)) {
        return http_header_value_segment_scan(&segment, &bytes);
    }
    MalStringIterator iterator;
    mal_string_iterator_init(&iterator, string, 0, length);
    bool valid = true;
    while (valid && mal_string_iterator_next(&iterator, &segment)) {
        valid = http_header_value_segment_scan(&segment, &bytes);
    }
    mal_string_iterator_dispose(&iterator);
    return valid;
}

static bool http_header_value_valid(MalVm *vm, MalValue name, MalValue value) {
    if (mal_value_is_array_object(value)) {
        MalArrayObject *array = mal_value_to_array_object(value);
        for (u32 i = 0; i < mal_array_object_length(array); i++) {
            MalValue roots[] = {name, value, mal_value_new_undefined()};
            MalRootSpan root;
            mal_gc_root(&root, roots, countof(roots));
            bool valid = mal_vm_get_property(vm, roots[1], mal_key_index(i), &roots[2])
                && http_header_value_valid(vm, roots[0], roots[2]);
            mal_gc_unroot(&root);
            if (!valid) {
                return false;
            }
        }
        return true;
    }
    if (mal_value_is_undefined(value)) {
        http_throw_undefined_header_value(vm, name);
        return false;
    }
    MalRootSpan root;
    mal_gc_root(&root, &name, 1);
    MalString *string;
    bool valid = mal_vm_to_string(vm, value, &string);
    if (valid && !http_header_value_scan(string, nullptr)) {
        http_throw_invalid_char(vm, name);
        valid = false;
    }
    mal_gc_unroot(&root);
    return valid;
}

// `name` is the header the value belongs to, or undefined for a status message.
static bool http_header_value_bytes(
    MalVm *vm, MalValue name, MalValue value, byte **out, usize *out_length) {
    if (mal_value_is_undefined(value)) {
        http_throw_undefined_header_value(vm, name);
        return false;
    }
    MalRootSpan root;
    mal_gc_root(&root, &name, 1);
    MalString *string;
    bool converted = mal_vm_to_string(vm, value, &string);
    mal_gc_unroot(&root);
    if (!converted) return false;
    usize length = mal_string_length(string);
    byte *bytes = malloc(length + 1);
    if (bytes == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    if (!http_header_value_scan(string, bytes)) {
        free(bytes);
        http_throw_invalid_char(vm, name);
        return false;
    }
    bytes[length] = '\0';
    *out = bytes;
    *out_length = length;
    return true;
}

static MalValue http_validate_header_name(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    MalNodeHttpResponseNameView name;
    MalValue value = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!http_header_name_view(vm, value, &name)) {
        return mal_value_new_undefined();
    }
    return mal_value_new_undefined();
}

// lib/_http_common.js checkIsHttpToken.
static MalValue http_is_valid_header_name(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) vm, (void) receiver, (void) new_target, (void) callee;
    if (argc < 1 || !mal_value_is_string(args[0])) return mal_value_new_boolean(false);
    MalString *string = mal_value_to_string(args[0]);
    usize length = mal_string_length(string);
    const c16 *units = mal_string_code_units(string);
    if (length == 0) return mal_value_new_boolean(false);
    for (usize i = 0; i < length; i++) {
        c16 unit = units[i];
        bool valid = (unit >= 'a' && unit <= 'z') || (unit >= 'A' && unit <= 'Z')
            || (unit >= '0' && unit <= '9') || (unit < 0x80 && strchr("!#$%&'*+-.^_`|~", (int) unit) != nullptr && unit != 0);
        if (!valid) return mal_value_new_boolean(false);
    }
    return mal_value_new_boolean(true);
}

// lib/_http_outgoing.js isValidHeaderValue: strict admits HTAB, 0x20-0x7e and 0x80-0xff;
// relaxed rejects only NUL, CR, LF and code units above 0xff.
static MalValue http_is_valid_header_value(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    MalValue value = argc > 0 ? args[0] : mal_value_new_undefined();
    bool lenient = false;
    if (argc > 1 && !mal_value_is_undefined(args[1])) {
        MalValue options = args[1];
        if (!mal_value_is_object(options) || mal_value_is_callable(options) || mal_value_is_array_object(options)) {
            char received[320];
            if (!mal_node_describe_received(vm, options, received, sizeof received)) return mal_value_new_undefined();
            char message[400];
            snprintf(message, sizeof message, "The \"options\" argument must be of type object. %s", received);
            mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_TYPE");
            return mal_value_new_undefined();
        }
        MalValue validation = mal_value_new_undefined();
        MalRootSpan root;
        mal_gc_root(&root, &validation, 1);
        bool ok = mal_vm_get_property(vm, options, mal_intrinsic_static_string_key(vm, (const byte *) "httpValidation"), &validation);
        if (ok && mal_value_is_string(validation) && mal_string_equals_ascii(mal_value_to_string(validation), "relaxed")) {
            lenient = true;
        } else if (ok && !mal_value_is_undefined(validation)
            && !(mal_value_is_string(validation) && mal_string_equals_ascii(mal_value_to_string(validation), "strict"))) {
            char shown[256] = "";
            if (mal_value_is_string(validation)) {
                usize length = 0;
                byte *text = mal_string_to_utf8(mal_value_to_string(validation), &length);
                snprintf(shown, sizeof shown, "'%.*s'", text == nullptr ? 0 : (int) length, text == nullptr ? "" : (const char *) text);
                free(text);
            } else {
                if (!mal_node_describe_received(vm, validation, shown, sizeof shown)) {
                    mal_gc_unroot(&root);
                    return mal_value_new_undefined();
                }
            }
            char message[400];
            snprintf(message, sizeof message,
                "The property 'options.httpValidation' must be one of: 'strict', 'relaxed'. Received %s",
                strncmp(shown, "Received ", 9) == 0 ? shown + 9 : shown);
            mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, message, "ERR_INVALID_ARG_VALUE");
            ok = false;
        }
        mal_gc_unroot(&root);
        if (!ok) return mal_value_new_undefined();
    }
    if (mal_value_is_undefined(value) || mal_value_is_symbol(value)) return mal_value_new_boolean(false);
    MalString *string = mal_value_is_string(value) ? mal_value_to_string(value) : mal_ops_to_string(&vm->heap, value);
    if (string == nullptr || vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    usize length = mal_string_length(string);
    const c16 *units = mal_string_code_units(string);
    for (usize i = 0; i < length; i++) {
        c16 unit = units[i];
        bool valid = lenient ? unit != 0 && unit != '\r' && unit != '\n' && unit <= 0xff
            : unit == '\t' || (unit >= 0x20 && unit <= 0x7e) || (unit >= 0x80 && unit <= 0xff);
        if (!valid) return mal_value_new_boolean(false);
    }
    return mal_value_new_boolean(true);
}

// Node's OutgoingMessage, which also accepts the `OutgoingMessage.call(this)` subclass idiom.
static MalValue http_outgoing_message_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args, (void) argc;
    if (!http_outgoing_can_initialize(vm, receiver)) return mal_value_new_undefined();
    MalValue roots[] = {receiver};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_value_is_undefined(new_target) || !mal_value_is_object(roots[0])) {
        MalValue prototype = mal_vm_function_prototype(vm, mal_value_is_undefined(new_target) ? callee : new_target);
        roots[0] = mal_value_from_object(mal_object_new(&vm->heap, mal_value_is_object(prototype)
            ? mal_value_to_object(prototype)
            : mal_value_to_object(mal_vm_function_prototype(vm, callee))));
    }
    MalCompletion initialized = mal_vm_call_value(
        vm, vm->intrinsics[MAL_INTRINSIC_NODE_STREAM_CONSTRUCTOR], roots[0], nullptr, 0);
    if (initialized.kind != MAL_COMPLETION_THROW) {
        http_outgoing_initialize(vm, roots[0]);
        http_define_own(vm, roots[0], "destroyed", mal_value_new_boolean(false));
        http_define_own(vm, roots[0], "finished", mal_value_new_boolean(false));
    }
    MalValue result = mal_value_is_undefined(new_target) && mal_value_is_object(receiver)
        ? mal_value_new_undefined() : roots[0];
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : result;
}

static MalValue http_validate_header_value(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    // Node checks only the value here; the name just labels its errors.
    (void) http_header_value_valid(vm, argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static void http_response_name_copy(
    char *name, const MalNodeHttpResponseNameView *view, bool lowercase) {
    for (usize i = 0; i < view->length; i++) {
        name[i] = (char) (lowercase ? mal_ascii_to_lower(view->units[i]) : view->units[i]);
    }
    name[view->length] = '\0';
    MAL_PERF_COUNT(http_response_header_name_materializations);
}

static i64 http_outgoing_header_view_index(
    MalArrayObject *record, const MalNodeHttpResponseNameView *view) {
    if (record == nullptr) return -1;
    for (u32 i = HTTP_OUTGOING_ENTRIES; i < mal_array_object_length(record); i += 2) {
        MalString *name = mal_value_to_string(http_outgoing_slot(record, i));
        if (mal_string_length(name) != view->length) continue;
        const c16 *units = mal_string_code_units(name);
        usize j = 0;
        while (j < view->length && mal_ascii_to_lower(units[j]) == mal_ascii_to_lower(view->units[j])) j++;
        if (j == view->length) return (i64) i;
    }
    return -1;
}

static __attribute__((noinline)) i64 http_outgoing_header_byte_index(
    MalArrayObject *record, const char *name, usize length, u32 start) {
    if (record == nullptr) return -1;
    for (u32 i = start; i < mal_array_object_length(record); i += 2) {
        MalString *stored = mal_value_to_string(http_outgoing_slot(record, i));
        if (mal_string_length(stored) != length) continue;
        const c16 *units = mal_string_code_units(stored);
        usize j = 0;
        while (j < length && mal_ascii_to_lower(units[j]) == (u8) name[j]) j++;
        if (j == length) return (i64) i;
    }
    return -1;
}

static bool http_header_name_equals(const char *name, usize length, const char *lowercase) {
    if (length != strlen(lowercase)) return false;
    for (usize i = 0; i < length; i++) {
        if (mal_ascii_to_lower((u8) name[i]) != (u8) lowercase[i]) return false;
    }
    return true;
}

static bool http_outgoing_headers_mutable(MalVm *vm, MalValue receiver, const char *action) {
    MalArrayObject *record = http_outgoing_headers(vm, receiver);
    if (record == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid OutgoingMessage receiver");
        return false;
    }
    if (mal_value_is_truthy(http_outgoing_slot(record, HTTP_OUTGOING_COMMITTED))) {
        http_throw_headers_sent(vm, action);
        return false;
    }
    if (mal_value_is_truthy(http_outgoing_slot(record, HTTP_OUTGOING_SERIALIZING))) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "OutgoingMessage headers are being serialized");
        return false;
    }
    return true;
}

static bool http_outgoing_append_values(
    MalVm *vm, MalArrayObject *record, u32 value_index, MalValue value) {
    MalValue roots[] = {
        http_outgoing_slot(record, value_index), value, mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_value_is_array_object(roots[0])) {
        MalArrayObject *list = mal_intrinsic_new_dense_array(vm, 1);
        (void) mal_array_object_store(list, mal_key_index(0), roots[0]);
        roots[0] = mal_value_from_array_object(list);
        (void) mal_array_object_store(record, mal_key_index(value_index), roots[0]);
    }
    // getHeader and getHeaders expose the existing array by reference.
    bool ok = true;
    if (mal_value_is_array_object(roots[1])) {
        u32 length = mal_array_object_length(mal_value_to_array_object(roots[1]));
        for (u32 i = 0; ok && i < length; i++) {
            ok = mal_vm_get_property(vm, roots[1], mal_key_index(i), &roots[2])
                && http_call_method(vm, roots[0], "push", &roots[2], 1);
        }
    } else {
        ok = http_call_method(vm, roots[0], "push", &roots[1], 1);
    }
    mal_gc_unroot(&root);
    return ok;
}

static bool http_outgoing_insert_header(
    MalVm *vm, MalArrayObject *record, MalValue name, MalValue value) {
    u32 index = mal_array_object_length(record);
    if (index > UINT32_MAX - 2 || !mal_array_object_dense_reserve(record, index + 2)) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    (void) mal_array_object_store(record, mal_key_index(index), name);
    (void) mal_array_object_store(record, mal_key_index(index + 1), value);
    u32 count = (index - HTTP_OUTGOING_ENTRIES) / 2 + 1;
    if (mal_perf_stats_enabled && count > mal_perf_stats.http_response_header_max_count)
        mal_perf_stats.http_response_header_max_count = count;
    return true;
}

static bool http_outgoing_store_header(
    MalVm *vm, MalValue receiver, MalValue name_value, MalValue value, bool append) {
    MalValue roots[] = {receiver, name_value, value};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalNodeHttpResponseNameView name;
    bool ok = http_header_name_view(vm, roots[1], &name)
        && http_header_value_valid(vm, roots[1], roots[2])
        && http_outgoing_headers_mutable(vm, roots[0], append ? "append" : "set");
    if (!ok) goto done;
    MalArrayObject *record = http_outgoing_headers(vm, roots[0]);
    i64 found = http_outgoing_header_view_index(record, &name);
    if (found < 0) {
        ok = http_outgoing_insert_header(vm, record, roots[1], roots[2]);
        if (ok) (void) mal_array_object_store(
            record, mal_key_index(HTTP_OUTGOING_HAS_STORED_HEADERS), mal_value_new_boolean(true));
    } else if (append) {
        ok = http_outgoing_append_values(vm, record, (u32) found + 1, roots[2]);
    } else {
        MAL_PERF_COUNT(http_response_header_replacements);
        MAL_PERF_COUNT(http_response_header_allocation_free_lookups);
        (void) mal_array_object_store(record, mal_key_index((u32) found), roots[1]);
        (void) mal_array_object_store(record, mal_key_index((u32) found + 1), roots[2]);
    }
 done:
    mal_gc_unroot(&root);
    return ok;
}

static void http_outgoing_delete_header(MalArrayObject *record, u32 index) {
    u32 length = mal_array_object_length(record);
    for (u32 i = index; i + 2 < length; i++)
        (void) mal_array_object_store(record, mal_key_index(i), http_outgoing_slot(record, i + 2));
    mal_array_object_set_length(record, length - 2);
}

static MalValue http_outgoing_headers_sent(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    return mal_value_new_boolean(mal_value_is_truthy(http_outgoing_slot(
        http_outgoing_headers(vm, receiver), HTTP_OUTGOING_COMMITTED)));
}

static MalValue http_outgoing_set_header(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    if (!http_outgoing_headers_mutable(vm, receiver, "set")) return mal_value_new_undefined();
    return http_outgoing_store_header(vm, receiver,
        argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(), false)
        ? receiver : mal_value_new_undefined();
}

static MalValue http_outgoing_append_header(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    if (!http_outgoing_headers_mutable(vm, receiver, "append")) return mal_value_new_undefined();
    return http_outgoing_store_header(vm, receiver,
        argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(), true)
        ? receiver : mal_value_new_undefined();
}

static MalValue http_outgoing_get_header(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    if (http_outgoing_headers(vm, receiver) == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid OutgoingMessage receiver");
        return mal_value_new_undefined();
    }
    MalNodeHttpResponseNameView name;
    if (!http_header_lookup_name_view(vm, argc > 0 ? args[0] : mal_value_new_undefined(), &name))
        return mal_value_new_undefined();
    MalArrayObject *record = http_outgoing_headers(vm, receiver);
    i64 index = http_outgoing_header_view_index(record, &name);
    MAL_PERF_COUNT(http_response_header_allocation_free_lookups);
    return index < 0 ? mal_value_new_undefined() : http_outgoing_slot(record, (u32) index + 1);
}

static MalValue http_outgoing_has_header(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    MalValue value = http_outgoing_get_header(vm, receiver, args, argc, nt, callee);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined()
        : mal_value_new_boolean(!mal_value_is_undefined(value));
}

static bool http_outgoing_remove(MalVm *vm, MalValue receiver, MalValue value) {
    MalNodeHttpResponseNameView name;
    if (!http_header_lookup_name_view(vm, value, &name)
        || !http_outgoing_headers_mutable(vm, receiver, "remove")) return false;
    MalArrayObject *record = http_outgoing_headers(vm, receiver);
    i64 index = http_outgoing_header_view_index(record, &name);
    MAL_PERF_COUNT(http_response_header_allocation_free_lookups);
    if (index >= 0) http_outgoing_delete_header(record, (u32) index);
    return true;
}

static MalValue http_outgoing_remove_header(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    (void) http_outgoing_remove(vm, receiver, argc > 0 ? args[0] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue http_outgoing_lowercase_name(MalVm *vm, MalValue value) {
    MalString *name = mal_value_to_string(value);
    MalNodeHttpResponseNameView view = {mal_string_code_units(name), mal_string_length(name)};
    char *bytes = malloc(view.length + 1);
    if (bytes == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    http_response_name_copy(bytes, &view, true);
    MalValue result = http_ascii_value(vm, bytes, view.length);
    free(bytes);
    return result;
}

static MalValue http_outgoing_get_headers(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalValue roots[] = {receiver, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    MalArrayObject *record = http_outgoing_headers(vm, receiver);
    for (u32 i = HTTP_OUTGOING_ENTRIES; record != nullptr && i < mal_array_object_length(record); i += 2) {
        roots[2] = http_outgoing_lowercase_name(vm, http_outgoing_slot(record, i));
        MalKey key;
        if (!mal_vm_value_to_property_key(vm, roots[2], &key)) break;
        (void) mal_object_set(mal_value_to_object(roots[1]), key, http_outgoing_slot(record, i + 1));
    }
    MalValue result = roots[1];
    mal_gc_unroot(&root);
    return result;
}

static MalValue http_outgoing_header_names(MalVm *vm, MalValue receiver, bool raw) {
    MalArrayObject *record = http_outgoing_headers(vm, receiver);
    if (record == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid OutgoingMessage receiver");
        return mal_value_new_undefined();
    }
    MalValue roots[] = {receiver, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    u32 count = (mal_array_object_length(record) - HTTP_OUTGOING_ENTRIES) / 2;
    MalArrayObject *names = mal_intrinsic_new_dense_array(vm, count);
    roots[1] = mal_value_from_array_object(names);
    for (u32 i = 0; i < count; i++) {
        MalValue name = http_outgoing_slot(record, HTTP_OUTGOING_ENTRIES + 2 * i);
        if (!raw) name = http_outgoing_lowercase_name(vm, name);
        (void) mal_array_object_store(names, mal_key_index(i), name);
    }
    MalValue result = roots[1];
    mal_gc_unroot(&root);
    return result;
}

static MalValue http_outgoing_get_header_names(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    return http_outgoing_header_names(vm, receiver, false);
}

static MalValue http_outgoing_get_raw_header_names(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    return http_outgoing_header_names(vm, receiver, true);
}

/* Counts `length` body bytes of a message whose head is committed. Under Node's
 * strictContentLength it throws where they, or with the `last` of them the whole body,
 * differ from the length the head names; the transport settles the difference otherwise. */
static bool http_body_length_admit(
    MalVm *vm, MalValue message, MalNodeHttpBodyLength *body, usize length, bool last) {
    if (body->declared < 0) return true;
    u64 total = body->written + length;
    if (last ? total != (u64) body->declared : total > (u64) body->declared) {
        MalPropertyLookup strict = mal_object_get_own_static(
            vm, mal_value_to_object(message), (const byte *) "strictContentLength");
        if (strict.present && !(strict.desc.flags & MAL_PROPERTY_ACCESSOR) && mal_value_is_truthy(strict.desc.value)) {
            char text[160];
            snprintf(text, sizeof text, "Response body's content-length of %llu byte(s) does not match the "
                "content-length of %lld byte(s) set in header", (unsigned long long) total, (long long) body->declared);
            mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, text, "ERR_HTTP_CONTENT_LENGTH_MISMATCH");
            return false;
        }
    }
    body->written = total;
    return true;
}

static bool http_response_start(
    MalVm *vm, MalNodeHttpRequestState *state, MalValue receiver,
    MalArrayObject *record, i64 automatic_length, bool streaming);
static bool http_response_start_implicit(
    MalVm *vm, MalNodeHttpRequestState *state, MalValue receiver,
    i64 automatic_length, bool streaming);
static bool http_response_pump(MalNodeHttpRequestState *state);
static bool http_response_pump_segments(MalNodeHttpRequestState *state, bool report);
static MalNodeHttpRequestState *http_response_state(MalValue receiver);

/* The high-water mark Node's socket starts with, fixed for a message once read. */
static f64 http_write_high_water(MalVm *vm, f64 *cached) {
    if (*cached < 0) *cached = mal_node_stream_default_high_water_mark(vm);
    return *cached;
}

/* Node's IncomingMessage starts with readingMore set, so pushes the parser makes before
 * the first _read() don't read ahead, and its first _read() clears it. */
static void http_incoming_set_reading_more(MalVm *vm, MalValue message, bool reading_more) {
    MalPropertyLookup readable = mal_object_get_own(mal_value_to_object(message),
        mal_intrinsic_static_string_key(vm, (const byte *) "_readableState"));
    if (readable.present && mal_value_is_object(readable.desc.value))
        mal_node_stream_state_set(vm, readable.desc.value, "readingMore", mal_value_new_boolean(reading_more));
}

/* Gives an IncomingMessage its socket's readableHighWaterMark, an integer as the stream
 * state keeps it. */
static void http_incoming_set_high_water(MalVm *vm, MalValue message, f64 mark) {
    MalPropertyLookup readable = mal_object_get_own(mal_value_to_object(message),
        mal_intrinsic_static_string_key(vm, (const byte *) "_readableState"));
    if (readable.present && mal_value_is_object(readable.desc.value))
        mal_node_stream_state_set(vm, readable.desc.value, "highWaterMark",
            mal_value_from_i32(mark >= INT32_MAX ? INT32_MAX : (i32) mark));
}

/* The size line and CRLFs Node frames `length` body bytes with; an empty write sends no
 * chunk. */
static usize http_chunk_frame_bytes(usize length) {
    if (length == 0) return 0;
    usize digits = 0;
    for (usize size = length; size != 0; size >>= 4) digits++;
    return digits + 4;
}

/* The next turn's data and framing plus any large write still flushing. */
static usize http_response_writable_length(const MalNodeHttpRequestState *state) {
    usize length = state->unsent_write_bytes;
    if (state->segment_bytes > HTTP_RESPONSE_TRANSPORT_BUDGET) length += state->segment_bytes;
    if (state->cork_start != nullptr) length += state->held_head_bytes;
    if (state->response_chunked && state->cork_start != nullptr)
        length += http_chunk_frame_bytes(state->corked_write_bytes);
    return length;
}

/* Oversized writes still contribute to backpressure after the transport takes them. */
static void http_response_maybe_drain(MalVm *vm, MalNodeHttpRequestState *state) {
    if (!state->need_drain || state->ended || state->unsent_write_bytes != 0
        || state->segment_bytes > HTTP_RESPONSE_TRANSPORT_BUDGET) return;
    state->need_drain = false;
    http_emit(vm, state->response, "drain");
}

// The held writes become one group, framed as a single chunk.
static void http_response_uncork(MalNodeHttpRequestState *state) {
    state->held_head_bytes = 0;
    MalNodeHttpResponseWrite *first = state->cork_start;
    if (first == nullptr) return;
    state->cork_start = nullptr;
    state->corked_write_bytes = 0;
    usize length = 0;
    for (MalNodeHttpResponseWrite *write = first; write != nullptr; write = write->next) {
        length += write->length;
        write->grouped = true;
    }
    first->frame_length = length;
    state->write_tail->group_end = true;
}

static void http_response_uncork_job(MalVm *vm, void *data, MalValue response, bool rejected) {
    (void) data; (void) rejected;
    MalNodeHttpRequestState *state = http_response_state(response);
    // An explicit cork() holds the writes until its uncork().
    if (state == nullptr || state->cork_start == nullptr || state->corked > 0) return;
    http_response_uncork(state);
    if (http_response_pump(state)) http_response_maybe_drain(vm, state);
}

/* The bytes of a write's arguments: a chunk and, unless the callback comes second, the
 * encoding of its text. */
static bool http_write_chunk(
    MalVm *vm, const MalValue *args, i32 argc, byte **out, usize *out_length, MalArrayBufferStoreLease **store) {
    MalValue chunk = args[0];
    usize length;
    byte *owned;
    if (mal_value_is_string(chunk)) {
        MalValue encoding = argc > 1 && !mal_value_is_callable(args[1]) ? args[1] : mal_value_new_undefined();
        if (!mal_value_is_truthy(encoding)) {
            owned = mal_string_to_utf8(mal_value_to_string(chunk), &length);
        } else if (mal_node_buffer_encoding_is_known(encoding)) {
            owned = mal_node_buffer_decode_string(vm, chunk, encoding, &length);
        } else {
            mal_node_buffer_throw_unknown_encoding(vm, encoding);
            return false;
        }
        if (owned == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
    } else if (mal_value_is_typed_array_object(chunk)) {
        MalTypedArrayObject *array = mal_value_to_typed_array_object(chunk);
        if (mal_typed_array_object_is_out_of_bounds(array)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                               "Response chunk is out of bounds");
            return false;
        }
        length = mal_typed_array_object_byte_length(array);
        MalArrayBufferObject *buffer = array->buffer;
        // A store lease keeps detached bytes live without forbidding transfers. Keep
        // using a snapshot for shared or resizable stores and for non-socket transports.
        if (store != nullptr && length >= HTTP_WRITE_BORROW_MIN
            && !buffer->shared && !buffer->resizable) {
            *store = mal_array_buffer_object_retain_store(&vm->heap, buffer);
            if (*store != nullptr) {
                *out = buffer->data + array->byte_offset;
                *out_length = length;
                return true;
            }
        }
        owned = malloc(length == 0 ? 1 : length);
        if (owned == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
        if (length > 0) {
            mal_typed_array_copy_bytes(owned, false, array->buffer->data + array->byte_offset,
                                       array->buffer->shared_memory != nullptr, length);
        }
    } else {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "Response chunk must be a string or Buffer");
        return false;
    }
    *out = owned;
    *out_length = length;
    return true;
}

static bool http_response_enqueue(
    MalVm *vm, MalNodeHttpRequestState *state,
    byte *bytes, usize length, MalArrayBufferStoreLease *store, MalValue callback, bool end_write) {
    if (length > SIZE_MAX - state->unsent_write_bytes) {
        http_write_release_bytes(bytes, store);
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    MalNodeHttpResponseWrite *write = calloc(1, sizeof(*write));
    if (write == nullptr) {
        http_write_release_bytes(bytes, store);
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    write->bytes = bytes;
    write->store = store;
    write->length = length;
    write->callback = callback;
    write->async_context = mal_async_context_capture(vm);
    write->end_write = end_write;
    if (state->write_tail == nullptr) state->write_head = write;
    else state->write_tail->next = write;
    state->write_tail = write;
    if (state->unsent == nullptr) state->unsent = write;
    state->unsent_write_bytes += length;
    return true;
}

static void http_response_rollback_enqueue(
    MalNodeHttpRequestState *state, MalNodeHttpResponseWrite *previous_tail) {
    MalNodeHttpResponseWrite *write = state->write_tail;
    if (previous_tail == nullptr) state->write_head = nullptr;
    else previous_tail->next = nullptr;
    state->write_tail = previous_tail;
    if (state->unsent == write) state->unsent = nullptr;
    state->unsent_write_bytes -= write->length;
    http_write_free(write);
}

// Node's write_() on a destroyed message: no 'error', the callback learns of it next tick.
static MalValue http_write_destroyed(MalVm *vm, const MalValue *args, i32 argc, bool finished) {
    if (argc > 1 && mal_value_is_callable(args[argc - 1])) {
        MalValue error = finished
            ? http_client_coded_error(vm, "write after end", "ERR_STREAM_WRITE_AFTER_END")
            : http_client_coded_error(vm, "Cannot call write after a stream was destroyed", "ERR_STREAM_DESTROYED");
        http_enqueue_callback_error(vm, args[argc - 1], error);
    }
    return mal_value_new_boolean(false);
}

/*
 * Node's queueEndCallback on a failed message: the callback gets the flush error next
 * tick. While that flush still runs, before 'close', the callback joins it instead, so
 * it runs before 'close' as Node's next tick does.
 */
static void http_end_callback_after_failure(
    MalVm *vm, MalValue receiver, MalNodeHttpEndCallback **flushing, MalValue callback) {
    MalArrayObject *record = http_outgoing_headers(vm, receiver);
    if (flushing != nullptr && !mal_value_is_truthy(http_outgoing_slot(record, HTTP_OUTGOING_CLOSED))) {
        (void) http_end_callback_queue(vm, flushing, callback);
        return;
    }
    MalValue roots[] = {callback, http_outgoing_slot(record, HTTP_OUTGOING_FLUSH_ERROR)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_value_is_nil(roots[1])) roots[1] = http_client_error(vm, "HTTP response closed before completion");
    http_enqueue_callback_error(vm, roots[0], roots[1]);
    mal_gc_unroot(&root);
}

/* Slots: the message, the error, and the callback of the write that came after end(). */
static MalValue http_late_write_task(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) nt;
    MalNativeFunctionObject *task = mal_value_to_native_function_object(callee);
    MalValue message = mal_native_function_object_get_slot(task, 0);
    MalValue error = mal_native_function_object_get_slot(task, 1);
    MalValue callback = mal_native_function_object_get_slot(task, 2);
    if (mal_value_is_callable(callback)) (void) mal_vm_call_value(vm, callback, mal_value_new_undefined(), &error, 1);
    if (vm->completion.kind != MAL_COMPLETION_THROW
        && !mal_value_is_truthy(http_agent_field(vm, message, "destroyed")))
        (void) http_emit_error(vm, message, error);
    return mal_value_new_undefined();
}

/* Node's onError for a write after end(): the callback and 'error' learn of it next tick. */
static void http_refuse_late_write(MalVm *vm, MalValue message, MalValue callback) {
    MalValue slots[] = {message, mal_value_new_undefined(), callback};
    MalRootSpan root;
    mal_gc_root(&root, slots, countof(slots));
    slots[1] = http_client_coded_error(vm, "write after end", "ERR_STREAM_WRITE_AFTER_END");
    http_enqueue_destroy_task(vm, "writeAfterEnd", http_late_write_task, slots, countof(slots));
    mal_gc_unroot(&root);
}

/* The callback write() or end() got as its last argument, or undefined. */
static MalValue http_body_callback(const MalValue *args, i32 argc) {
    return argc > 0 && mal_value_is_callable(args[argc - 1]) ? args[argc - 1] : mal_value_new_undefined();
}

/* Throws for a getter that writes while the head that asked for it is built. Node recurses
 * there until its stack overflows. */
static bool http_response_refuses_reentry(MalVm *vm, const MalNodeHttpRequestState *state) {
    if (state->committing_headers) mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "write after end");
    return state->committing_headers;
}

static MalValue http_response_write(
    MalVm *vm, MalNodeHttpRequestState *state, const MalValue *args, i32 argc) {
    MalValue receiver = state->response;
    if (state->response_failed) return http_outgoing_destroyed_body(vm, receiver, args, argc, false);
    if (http_response_refuses_reentry(vm, state)) return mal_value_new_undefined();
    if (state->ending || state->ended) {
        http_refuse_late_write(vm, receiver, http_body_callback(args, argc));
        return mal_value_new_boolean(false);
    }
    byte *bytes;
    usize length;
    MalArrayBufferStoreLease *store = nullptr;
    if (argc < 1 || !http_write_chunk(vm, args, argc, &bytes, &length,
            mal_http_conn_is_tls(state->conn) ? nullptr : &store)) {
        return mal_value_new_undefined();
    }
    MalValue callback = argc > 1 && mal_value_is_callable(args[argc - 1])
        ? args[argc - 1] : mal_value_new_undefined();
    MalNodeHttpResponseWrite *previous_tail = state->write_tail;
    if (!http_response_enqueue(vm, state, bytes, length, store, callback, false)) {
        return mal_value_new_undefined();
    }
    if (!http_response_start_implicit(vm, state, receiver, -1, true)
        || !http_body_length_admit(vm, receiver, &state->body_length, length, false)) {
        http_response_rollback_enqueue(state, previous_tail);
        return mal_value_new_undefined();
    }
    // Node corks the socket for the rest of the tick and sends the tick's writes as
    // one chunk, which also spares a transport round trip per write.
    if (state->cork_start == nullptr && length > 0) {
        state->cork_start = state->write_tail;
        mal_vm_enqueue_next_tick_job(vm, http_response_uncork_job, nullptr, receiver);
    }
    if (state->cork_start != nullptr) state->corked_write_bytes += length;
    if (!http_response_pump(state)) {
        return mal_value_new_undefined();
    }
    // The tick's writes are still held here, as Node's corked socket holds them, so a
    // write as large as the mark returns false even with room in the transport. Node
    // ignores writes to a response without a body and accepts them all.
    bool below_high_water = state->suppress_response_body
        || (f64) http_response_writable_length(state) < http_write_high_water(vm, &state->write_high_water);
    if (!below_high_water) state->need_drain = true;
    return mal_value_new_boolean(below_high_water);
}

static const char *http_status_reason(int status) {
    for (usize i = 0; i < countof(http_statuses); i++) {
        if (http_statuses[i].code == status) return http_statuses[i].reason;
    }
    return "unknown";
}

typedef struct MalNodeHttpHeaderBlock {
    char *overflow;
    usize length;
    usize capacity;
    char inline_bytes[256];
} MalNodeHttpHeaderBlock;

static char *http_block_bytes(MalNodeHttpHeaderBlock *block) {
    return block->overflow != nullptr ? block->overflow : block->inline_bytes;
}

static bool http_block_reserve(MalNodeHttpHeaderBlock *block, usize count) {
    if (count > SIZE_MAX - block->length) return false;
    usize required = block->length + count;
    usize capacity = block->overflow == nullptr ? sizeof block->inline_bytes : block->capacity;
    if (required <= capacity) return true;
    while (capacity < required) {
        if (capacity > SIZE_MAX / 2) {
            capacity = required;
            break;
        }
        capacity *= 2;
    }
    char *grown = realloc(block->overflow, capacity);
    if (grown == nullptr) return false;
    if (block->overflow == nullptr) memcpy(grown, block->inline_bytes, block->length);
    block->overflow = grown;
    block->capacity = capacity;
    return true;
}

static bool http_block_append(
    MalNodeHttpHeaderBlock *block, const char *bytes, usize count) {
    if (!http_block_reserve(block, count)) return false;
    memcpy(http_block_bytes(block) + block->length, bytes, count);
    block->length += count;
    return true;
}

/* `name_value` is the header's name as the application gave it, `name` its bytes. */
static bool http_serialize_header_line(
    MalVm *vm, MalNodeHttpHeaderBlock *block, MalValue name_value, const char *name,
    usize name_length, MalValue value, bool stored) {
    if (mal_value_is_undefined(value)) {
        http_throw_undefined_header_value(vm, name_value);
        return false;
    }
    MalRootSpan root;
    mal_gc_root(&root, &name_value, 1);
    MalString *string;
    bool converted = mal_vm_to_string(vm, value, &string);
    mal_gc_unroot(&root);
    if (!converted) return false;
    usize value_length = mal_string_length(string);
    usize content_length;
    if (!mal_checked_size_add(name_length, value_length, SIZE_MAX - 4, &content_length)
        || !http_block_reserve(block, content_length + 4)) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    char *start = http_block_bytes(block) + block->length;
    memcpy(start, name, name_length);
    memcpy(start + name_length, ": ", 2);
    byte *value_bytes = (byte *) start + name_length + 2;
    // The header store validated immutable string values. Array elements and
    // objects can change before commit and must be validated after coercion.
    if (stored && mal_value_is_string(value) && string->latin1) {
        mal_string_copy_latin1_to(string, value_bytes);
    } else if (!http_header_value_scan(string, value_bytes)) {
        http_throw_invalid_char(vm, name_value);
        return false;
    }
    memcpy(value_bytes + value_length, "\r\n", 2);
    block->length += content_length + 4;
    return true;
}

static bool http_serialize_header(
    MalVm *vm, MalNodeHttpHeaderBlock *block, MalValue name_value, const char *name,
    usize name_length, MalValue value) {
    if (!mal_value_is_array_object(value)) {
        return http_serialize_header_line(vm, block, name_value, name, name_length, value, true);
    }
    MalArrayObject *array = mal_value_to_array_object(value);
    u32 count = mal_array_object_length(array);
    if (count == 0) return true;
    bool cookie = http_header_name_equals(name, name_length, "cookie");
    if (!cookie) {
        for (u32 i = 0; i < count; i++) {
            MalValue element = mal_value_new_undefined();
            MalRootSpan root;
            mal_gc_root(&root, &element, 1);
            bool serialized = mal_vm_get_property(
                    vm, value, mal_key_index(i), &element)
                && http_serialize_header_line(vm, block, name_value, name, name_length, element, false);
            mal_gc_unroot(&root);
            if (!serialized) return false;
        }
        return true;
    }
    if (!http_block_append(block, name, name_length)
        || !http_block_append(block, ": ", 2)) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    for (u32 i = 0; i < count; i++) {
        MalValue element = mal_value_new_undefined();
        MalRootSpan root;
        mal_gc_root(&root, &element, 1);
        byte *bytes;
        usize value_length;
        bool converted = mal_vm_get_property(
                vm, value, mal_key_index(i), &element)
            && http_header_value_bytes(vm, name_value, element, &bytes, &value_length);
        mal_gc_unroot(&root);
        if (!converted) return false;
        bool appended = (i == 0 || http_block_append(block, "; ", 2))
            && http_block_append(block, (const char *) bytes, value_length);
        free(bytes);
        if (!appended) {
            mal_vm_throw_allocation_error(vm);
            return false;
        }
    }
    if (!http_block_append(block, "\r\n", 2)) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    return true;
}

static void http_throw_invalid_arg_value(MalVm *vm, const char *reason, MalValue value);

static bool http_store_head_field(
    MalVm *vm, MalValue receiver, MalArrayObject *direct,
    MalValue name, MalValue value, bool append) {
    if (direct != nullptr) {
        MalNodeHttpResponseNameView view;
        return http_header_name_view(vm, name, &view)
            && http_header_value_valid(vm, name, value)
            && http_outgoing_insert_header(vm, direct, name, value);
    }
    return !mal_value_is_truthy(name)
        || http_outgoing_store_header(vm, receiver, name, value, append);
}

/* A direct writeHead keeps each field on the wire, including differently cased
 * duplicates. With progressive headers, remove conflicts before appending the list. */
static bool http_outgoing_merge_headers(
    MalVm *vm, MalValue receiver, MalValue headers, MalArrayObject *direct) {
    MalValue roots[] = {
        headers, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = true;
    if (mal_value_is_array_object(roots[0])) {
        MalArrayObject *list = mal_value_to_array_object(roots[0]);
        bool nested = false;
        if (direct != nullptr && mal_array_object_length(list) > 0) {
            ok = mal_vm_get_property(vm, roots[0], mal_key_index(0), &roots[3]);
            nested = ok && mal_value_is_array_object(roots[3]);
        }
        if (ok && !nested && mal_array_object_length(list) % 2 != 0) {
            http_throw_invalid_arg_value(
                vm, "The argument 'headers' is invalid.", roots[0]);
            ok = false;
        }
        if (direct == nullptr) {
            for (u32 i = 0; ok && i < mal_array_object_length(list); i += 2) {
                ok = mal_vm_get_property(vm, roots[0], mal_key_index(i), &roots[1])
                    && http_outgoing_remove(vm, receiver, roots[1]);
            }
        }
        for (u32 i = 0; ok && i < mal_array_object_length(list); i += nested ? 1 : 2) {
            if (nested) {
                ok = mal_vm_get_property(vm, roots[0], mal_key_index(i), &roots[3])
                    && mal_vm_get_property(vm, roots[3], mal_key_index(0), &roots[1])
                    && mal_vm_get_property(vm, roots[3], mal_key_index(1), &roots[2]);
            } else {
                ok = mal_vm_get_property(vm, roots[0], mal_key_index(i), &roots[1])
                    && mal_vm_get_property(vm, roots[0], mal_key_index(i + 1), &roots[2]);
            }
            if (ok) ok = http_store_head_field(vm, receiver, direct, roots[1], roots[2], true);
        }
    } else if (mal_value_is_object(roots[0])) {
        ok = mal_vm_own_property_keys(vm, roots[0], &roots[3]);
        MalArrayObject *keys = ok ? mal_value_to_array_object(roots[3]) : nullptr;
        for (u32 i = 0; ok && i < mal_array_object_length(keys); i++) {
            (void) mal_array_object_dense_get(keys, i, &roots[1]);
            if (!mal_value_is_string(roots[1])) continue;
            if (direct == nullptr && !mal_value_is_truthy(roots[1])) continue;
            MalKey key;
            bool present;
            MalPropertyDesc desc;
            ok = mal_vm_value_to_property_key(vm, roots[1], &key)
                && mal_vm_get_own_property(vm, roots[0], key, &present, &desc);
            if (!ok || !present || !(desc.flags & MAL_PROPERTY_ENUMERABLE)) continue;
            ok = mal_vm_get_property(vm, roots[0], key, &roots[2])
                && http_store_head_field(vm, receiver, direct, roots[1], roots[2], false);
        }
    }
    mal_gc_unroot(&root);
    return ok;
}

/* An application's fields stay where it set them, as Node writes them, framing and
 * Connection included, and the head then carries no field of Node's own for them. */
static bool http_outgoing_serialize_headers(
    MalVm *vm, MalArrayObject *record, MalNodeHttpHeaderBlock *block) {
    MalValue roots[] = {
        record == nullptr ? mal_value_new_undefined() : mal_value_from_array_object(record),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = true;
    for (u32 i = HTTP_OUTGOING_ENTRIES; record != nullptr && i < mal_array_object_length(record); i += 2) {
        roots[1] = http_outgoing_slot(record, i);
        roots[2] = http_outgoing_slot(record, i + 1);
        MalString *string = mal_value_to_string(roots[1]);
        MalNodeHttpResponseNameView view = {mal_string_code_units(string), mal_string_length(string)};
        char inline_name[64];
        char *name = view.length < sizeof inline_name ? inline_name : malloc(view.length + 1);
        if (name == nullptr) {
            mal_vm_throw_allocation_error(vm);
            ok = false;
            break;
        }
        http_response_name_copy(name, &view, false);
        ok = http_serialize_header(vm, block, roots[1], name, view.length, roots[2]);
        if (name != inline_name) free(name);
        if (!ok) break;
    }
    mal_gc_unroot(&root);
    return ok;
}

static bool http_outgoing_connection_close(MalVm *vm, MalArrayObject *record) {
    i64 index = http_outgoing_header_byte_index(record, "connection", 10, HTTP_OUTGOING_ENTRIES);
    bool close = false;
    for (; index >= 0; index = http_outgoing_header_byte_index(record, "connection", 10, (u32) index + 2)) {
        byte *bytes = nullptr;
        usize length = 0;
        if (!http_header_value_bytes(vm, http_outgoing_slot(record, (u32) index), http_outgoing_slot(record, (u32) index + 1), &bytes, &length)) return false;
        for (usize i = 0; i < length;) {
            while (i < length && (bytes[i] == ' ' || bytes[i] == '\t' || bytes[i] == ',')) i++;
            usize start = i;
            while (i < length && bytes[i] != ',') i++;
            usize end = i;
            while (end > start && (bytes[end - 1] == ' ' || bytes[end - 1] == '\t')) end--;
            if (http_header_name_equals((const char *) bytes + start, end - start, "close")) close = true;
        }
        free(bytes);
    }
    return close;
}

/* Whether the application's Transfer-Encoding asks for chunks, matched as Node's
 * RE_TE_CHUNKED does, anywhere in any of its values. */
static bool http_outgoing_transfer_chunked(MalVm *vm, MalArrayObject *record) {
    i64 index = http_outgoing_header_byte_index(record, "transfer-encoding", 17, HTTP_OUTGOING_ENTRIES);
    bool chunked = false;
    for (; index >= 0 && !chunked;
         index = http_outgoing_header_byte_index(record, "transfer-encoding", 17, (u32) index + 2)) {
        byte *bytes = nullptr;
        usize length = 0;
        if (!http_header_value_bytes(vm, http_outgoing_slot(record, (u32) index), http_outgoing_slot(record, (u32) index + 1), &bytes, &length)) return false;
        chunked = mal_http_value_has_token(bytes, length, "chunked");
        free(bytes);
    }
    return chunked;
}

static bool http_outgoing_content_length(MalVm *vm, MalArrayObject *record, i64 *out);

static void http_throw_trailer_invalid(MalVm *vm) {
    mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
        "Trailers are invalid with this transfer encoding", "ERR_HTTP_TRAILER_INVALID");
}

static MalNodeHttpClientState *http_client_state(MalValue receiver) {
    if (!mal_value_is_object(receiver)) return nullptr;
    MalObject *object = mal_value_to_object(receiver);
    for (MalNodeHttpClientState *state = http_clients; state != nullptr;
         state = state->next) {
        if (mal_value_to_object(state->request) == object) return state;
    }
    return nullptr;
}

static MalNodeHttpClientState *http_client_response_state(MalValue receiver) {
    if (!mal_value_is_object(receiver)) return nullptr;
    MalObject *object = mal_value_to_object(receiver);
    for (MalNodeHttpClientState *state = http_clients; state != nullptr;
         state = state->next) {
        if (!mal_value_is_undefined(state->response)
            && mal_value_to_object(state->response) == object) {
            return state;
        }
    }
    return nullptr;
}

static bool http_client_destroy_response(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc) {
    MalNodeHttpClientState *client = http_client_response_state(receiver);
    if (client != nullptr && !client->cancelled && !client->released) {
        if (client->response_complete) {
            MalValue ended;
            if (!mal_vm_get_static(vm, receiver, (const byte *) "readableEnded", &ended)) return true;
            if (mal_value_is_truthy(ended)) return false;
        }
        client->response_destroyed = true;
        client->response_destroy_error = argc > 0
            ? args[0] : mal_value_new_undefined();
        http_incoming_mark_destroyed(vm, receiver, client->response_destroy_error);
        http_client_cancel(
            vm, client, client->response_destroy_error);
        http_incoming_abort(vm, receiver);
        return true;
    }
    return false;
}

static void http_client_read_response(MalVm *vm, MalValue receiver, usize credit) {
    MalNodeHttpClientState *client = http_client_response_state(receiver);
    if (client != nullptr && client->operation != 0
        && !client->response_complete && !client->cancelled) {
        (void) mal_http_client_read_credit(mal_host(vm), client->operation, credit);
        if (client->stream_paused && !mal_http_client_stream_blocked(mal_host(vm), client->operation)) {
            client->stream_paused = false;
            http_call_method(vm, client->assigned->socket, "resume", nullptr, 0);
        }
    }
}

static void http_agent_unqueue(MalNodeHttpClientState *state) {
    if (!state->queued) return;
    MalNodeHttpClientState *previous = nullptr;
    MalNodeHttpClientState **link = &http_queued_clients;
    while (*link != state) {
        previous = *link;
        link = &previous->queue_next;
    }
    *link = state->queue_next;
    if (http_queued_tail == state) http_queued_tail = previous;
    state->queue_next = nullptr;
    state->queued = false;
}

static void http_client_detach_signal(MalNodeHttpClientState *state) {
    if (!mal_value_is_undefined(state->signal_abort)) {
        mal_abort_signal_remove_algorithm(state->signal, state->signal_abort);
        state->signal_abort = mal_value_new_undefined();
    }
}

static void http_client_free_writes(MalNodeHttpResponseWrite *write) {
    while (write != nullptr) {
        MalNodeHttpResponseWrite *next = write->next;
        http_write_free(write);
        write = next;
    }
}

static void http_client_free(MalNodeHttpClientState *state) {
    http_client_detach_signal(state);
    http_agent_unqueue(state);
    free(state->host);
    free(state->local_address);
    free(state->pending_head);
    free(state->server_name);
    free(state->ca);
    free(state->cert);
    free(state->key);
    free(state->tls_policy);
    free(state->method);
    free(state->path);
    free(state->trailers);
    free(state->segments);
    http_client_free_writes(state->write_head);
    http_client_free_writes(state->written);
    http_end_callbacks_free(state->end_callbacks);
    free(state);
}

static void http_client_cleanup(MalVm *vm) {
    MalHost *host = mal_host(vm);
    MalNodeHttpRawWrite *previous = nullptr;
    for (MalNodeHttpRawWrite **raw = &http_raw_writes; *raw != nullptr;) {
        MalNodeHttpRawWrite *write = *raw;
        if (write->vm != vm) { previous = write; raw = &write->next; continue; }
        if (http_raw_tail == write) http_raw_tail = previous;
        *raw = write->next;
        free(write);
    }
    MalNodeHttpAgentSocket **link = &http_agent_sockets;
    while (*link != nullptr) {
        MalNodeHttpAgentSocket *socket = *link;
        if (socket->vm != vm) { link = &socket->next; continue; }
        *link = socket->next;
        if (socket->idle != nullptr && mal_http_agent_idle_closed(socket->idle)) http_idle_closes--;
        mal_http_agent_socket_unbind(&socket->transport);
        mal_http_agent_idle_free(socket->idle);
        if (!socket->supplied) mal_node_events_unwatch_changes(&socket->listener_hook);
        free(socket);
    }
    MalNodeHttpClientState **client_link = &http_clients;
    while (*client_link != nullptr) {
        MalNodeHttpClientState *state = *client_link;
        if (state->vm != vm) {
            client_link = &state->next;
            continue;
        }
        (void) mal_http_client_cancel(host, state->operation);
        *client_link = state->next;
        http_client_free(state);
    }
}

static void http_cleanup(MalVm *vm) {
    http_socket_prototype = mal_value_new_undefined();
    MalHost *host = mal_host(vm);
    MalNodeHttpServerState **server_link = &http_servers;
    while (*server_link != nullptr) {
        MalNodeHttpServerState *state = *server_link;
        if (state->vm != vm) {
            server_link = &state->next;
            continue;
        }
        // Transport callbacks retain request/server state until every connection is closed.
        if (state->native != nullptr) {
            mal_http_server_close_connections(state->native, false);
            if (state->native != nullptr) {
                mal_http_server_close(state->native, http_native_close_complete, state);
            }
            // What is left are connections HTTP gave away, which nothing will report closed.
            while (state->native != nullptr) mal_http_server_release_detached(state->native);
        }
        *server_link = state->next;
        if (state->sni_cache != nullptr) state->tls_operations->free_sni_cache(&state->sni_cache);
        free(state);
    }
    if (host != nullptr) {
        host->ready_http_requests = nullptr;
        host->ready_http_requests_tail = nullptr;
        host->pending_http_completions = 0;
        http_ready_dequeued = http_ready_enqueued;
    }
    for (MalNodeHttpSocketState **link = &http_closed_sockets; *link != nullptr;) {
        MalNodeHttpSocketState *closed = *link;
        if (closed->vm != vm) {
            link = &closed->next;
            continue;
        }
        *link = closed->next;
        free(closed);
    }
    http_closed_sockets_tail = nullptr;
    for (MalNodeHttpSocketState *closed = http_closed_sockets; closed != nullptr; closed = closed->next)
        http_closed_sockets_tail = closed;
    MalNodeHttpRequestState *request = http_requests;
    while (request != nullptr) {
        MalNodeHttpRequestState *next = request->next;
        if (request->vm == vm) http_request_remove(request);
        request = next;
    }
    if (http_clients != nullptr || http_agent_sockets != nullptr || http_raw_writes != nullptr) http_client_hooks->cleanup(vm);
    // The indices are shared by VMs on this mutator; live rows keep their storage.
    if (http_response_index_count == 0) {
        free(http_response_index);
        http_response_index = nullptr;
        http_response_index_capacity = 0;
    }
    if (http_request_index_count == 0) {
        free(http_request_index);
        http_request_index = nullptr;
        http_request_index_capacity = 0;
    }
}

static bool http_client_ascii_string(
    MalVm *vm, MalValue value, char **out, usize *length) {
    MalString *string;
    if (!mal_vm_to_string(vm, value, &string)) return false;
    usize count = mal_string_length(string);
    const c16 *units = mal_string_code_units(string);
    char *bytes = malloc(count + 1);
    if (bytes == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    for (usize i = 0; i < count; i++) {
        if (units[i] == 0 || units[i] > 0x7f) {
            free(bytes);
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                               "HTTP URL components must be ASCII");
            return false;
        }
        bytes[i] = (char) units[i];
    }
    bytes[count] = '\0';
    *out = bytes;
    *length = count;
    return true;
}

static char *http_url_component(
    MalVm *vm, void *url, i32 (*get)(void *, uint8_t *, i32), usize *length_out) {
    i32 length = get(url, nullptr, 0);
    if (length < 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "HTTP URL component is too large");
        return nullptr;
    }
    char *copy = malloc((usize) length + 1);
    if (copy == nullptr) { mal_vm_throw_allocation_error(vm); return nullptr; }
    if (get(url, (uint8_t *) copy, length) != length) {
        free(copy);
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid URL");
        return nullptr;
    }
    copy[length] = '\0';
    if (length_out != nullptr) *length_out = (usize) length;
    return copy;
}

/* `auth_out` receives Node's urlToHttpOptions `auth`, the URL's decoded
 * "username:password", when either part is present. */
static bool http_client_parse_url(
    MalVm *vm, MalValue value, char **protocol_out, char **host_out,
    u16 *port_out, char **path_out, usize *path_len_out, MalValue *auth_out) {
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    MalString *source;
    void *url = nullptr;
    char *protocol = nullptr, *host = nullptr, *pathname = nullptr, *search = nullptr, *path = nullptr;
    char *credentials = nullptr;
    bool success = false;
    if (!mal_vm_to_string(vm, value, &source)) goto done;
    value = mal_value_from_string(source);
    url = mal_url_parse(mal_string_code_units(source), mal_string_length(source), nullptr, 0, false);
    if (url == nullptr) {
        mal_node_throw_invalid_url(vm, value, mal_value_new_undefined());
        goto done;
    }
    i32 username_length = mal_url_username(url, nullptr, 0);
    i32 password_length = mal_url_password(url, nullptr, 0);
    if (username_length < 0 || password_length < 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "HTTP URL component is too large");
        goto done;
    }
    if (username_length != 0 || password_length != 0) {
        // Both parts are percent-encoded ASCII, so decoding them joined by the literal
        // ':' yields Node's `${decodeURIComponent(username)}:${decodeURIComponent(password)}`.
        usize length = (usize) username_length + 1 + (usize) password_length;
        credentials = malloc(length);
        if (credentials == nullptr) { mal_vm_throw_allocation_error(vm); goto done; }
        (void) mal_url_username(url, (uint8_t *) credentials, username_length);
        credentials[username_length] = ':';
        (void) mal_url_password(url, (uint8_t *) credentials + username_length + 1, password_length);
        MalString *encoded = mal_string_new_ascii(&vm->heap, (const byte *) credentials, length);
        *auth_out = mal_builtin_uri_decode_known(vm, encoded, false);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    }
    usize host_length, pathname_length, search_length;
    protocol = http_url_component(vm, url, mal_url_protocol, nullptr);
    if (protocol == nullptr) goto done;
    host = http_url_component(vm, url, mal_url_hostname, &host_length);
    if (host == nullptr) goto done;
    if (host_length >= 2 && host[0] == '[' && host[host_length - 1] == ']') {
        memmove(host, host + 1, host_length - 2);
        host[host_length - 2] = '\0';
    }
    pathname = http_url_component(vm, url, mal_url_pathname, &pathname_length);
    if (pathname == nullptr) goto done;
    search = http_url_component(vm, url, mal_url_search, &search_length);
    if (search == nullptr) goto done;
    usize path_length;
    if (!mal_checked_size_add(pathname_length, search_length, SIZE_MAX - 1, &path_length)) {
        mal_vm_throw_allocation_error(vm);
        goto done;
    }
    path = malloc(path_length + 1);
    if (path == nullptr) { mal_vm_throw_allocation_error(vm); goto done; }
    memcpy(path, pathname, pathname_length);
    memcpy(path + pathname_length, search, search_length);
    path[path_length] = '\0';
    char port_bytes[6];
    i32 port_length = mal_url_port(url, (uint8_t *) port_bytes, sizeof(port_bytes));
    if (port_length < 0 || port_length >= (i32) sizeof(port_bytes)) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid URL", "ERR_INVALID_URL");
        goto done;
    }
    u16 port = strcmp(protocol, "https:") == 0 ? 443 : 80;
    if (port_length > 0) {
        u32 number = 0;
        for (i32 i = 0; i < port_length; i++) number = number * 10 + (u32) (port_bytes[i] - '0');
        port = (u16) number;
    }
    *protocol_out = protocol;
    *host_out = host;
    *port_out = port;
    *path_out = path;
    *path_len_out = path_length;
    protocol = host = path = nullptr;
    success = true;
done:
    free(protocol);
    free(host);
    free(pathname);
    free(search);
    free(path);
    free(credentials);
    mal_url_free(url);
    mal_gc_unroot(&root);
    return success;
}

/* Writes and their framing count while held, and oversized writes stay pending
 * until the socket reports their completion. */
static usize http_client_unsent_bytes(const MalNodeHttpClientState *state) {
    usize head = state->pending_head != nullptr ? state->pending_head_length : 0;
    usize corked_frame = state->request_chunked ? http_chunk_frame_bytes(state->corked_write_bytes) : 0;
    usize accepted = state->segment_bytes <= HTTP_CLIENT_UPLOAD_BUDGET ? state->segment_bytes : 0;
    return state->queued_write_bytes - accepted + head + state->unsent_frame_bytes + corked_frame;
}

static void http_client_maybe_drain(MalVm *vm, MalNodeHttpClientState *state) {
    if (!state->need_drain || state->ended || state->cancelled || http_client_unsent_bytes(state) != 0) return;
    state->need_drain = false;
    http_emit(vm, state->request, "drain");
}

static bool http_client_enqueue(
    MalVm *vm, MalNodeHttpClientState *state,
    byte *bytes, usize length, MalArrayBufferStoreLease *store, MalValue callback, bool end_write) {
    if (length > SIZE_MAX - state->queued_write_bytes) {
        http_write_release_bytes(bytes, store);
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    MalNodeHttpResponseWrite *write = calloc(1, sizeof(*write));
    if (write == nullptr) {
        http_write_release_bytes(bytes, store);
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    write->bytes = bytes;
    write->store = store;
    write->length = length;
    write->callback = callback;
    write->async_context = mal_async_context_capture(vm);
    write->end_write = end_write;
    if (state->write_tail == nullptr) state->write_head = write;
    else state->write_tail->next = write;
    state->write_tail = write;
    if (state->unsent == nullptr) state->unsent = write;
    state->queued_write_bytes += length;
    return true;
}

static void http_client_rollback_enqueue(
    MalNodeHttpClientState *state, MalNodeHttpResponseWrite *previous_tail) {
    MalNodeHttpResponseWrite *write = state->write_tail;
    if (previous_tail == nullptr) state->write_head = nullptr;
    else previous_tail->next = nullptr;
    state->write_tail = previous_tail;
    if (state->unsent == write) state->unsent = nullptr;
    state->queued_write_bytes -= write->length;
    http_write_free(write);
}

static bool http_client_has_plain_socket(const MalNodeHttpClientState *state) {
    return !state->secure && state->assigned != nullptr && !state->assigned->supplied;
}

enum {
    HTTP_LOOKUP_HIGH, HTTP_LOOKUP_LOW, HTTP_LOOKUP_HOST, HTTP_LOOKUP_PORT, HTTP_LOOKUP_MULTIPLE,
    HTTP_LOOKUP_ERROR, HTTP_LOOKUP_FN, HTTP_LOOKUP_FAMILY, HTTP_LOOKUP_HINTS,
};

static MalHostHandle http_lookup_operation(MalNativeFunctionObject *callback) {
    u32 hi = (u32) mal_value_to_i32(mal_native_function_object_get_slot(callback, HTTP_LOOKUP_HIGH));
    u32 lo = (u32) mal_value_to_i32(mal_native_function_object_get_slot(callback, HTTP_LOOKUP_LOW));
    return ((u64) hi << 32) | lo;
}

static MalValue http_lookup_done(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target;
    MalNativeFunctionObject *callback = mal_value_to_native_function_object(callee);
    MalHostHandle operation = http_lookup_operation(callback);
    if (!mal_http_client_awaiting_addresses(mal_host(vm), operation)) return mal_value_new_undefined();
    MalValue host = mal_native_function_object_get_slot(callback, HTTP_LOOKUP_HOST);
    u16 port = (u16) mal_value_to_i32(mal_native_function_object_get_slot(callback, HTTP_LOOKUP_PORT));
    bool single = !mal_value_is_truthy(mal_native_function_object_get_slot(callback, HTTP_LOOKUP_MULTIPLE));
    MalValue error = mal_value_new_undefined();
    MalNetAddress *addresses = nullptr;
    usize count = mal_node_net_read_addresses(vm, mal_value_new_undefined(), host, port, single,
        args, argc, &addresses, &error);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        error = vm->completion.value;
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    }
    if (mal_http_client_awaiting_addresses(mal_host(vm), operation))
        mal_native_function_object_set_slot(callback, HTTP_LOOKUP_ERROR, error);
    mal_http_client_resolved(mal_host(vm), operation, addresses, count);
    return mal_value_new_undefined();
}

static void http_lookup_start(MalVm *vm, void *data, MalValue done, bool is_reject) {
    (void) data; (void) is_reject;
    MalNativeFunctionObject *callback = mal_value_to_native_function_object(done);
    MalHostHandle operation = http_lookup_operation(callback);
    if (!mal_http_client_awaiting_addresses(mal_host(vm), operation)) return;
    MalNodeConnectOptions options = {
        .lookup = mal_native_function_object_get_slot(callback, HTTP_LOOKUP_FN),
        .family = mal_native_function_object_get_slot(callback, HTTP_LOOKUP_FAMILY),
        .hints = mal_native_function_object_get_slot(callback, HTTP_LOOKUP_HINTS),
        .multiple = mal_value_is_truthy(mal_native_function_object_get_slot(callback, HTTP_LOOKUP_MULTIPLE)),
    };
    mal_node_net_lookup(vm, mal_native_function_object_get_slot(callback, HTTP_LOOKUP_HOST), &options, done);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        MalValue roots[] = {vm->completion.value, done};
        MalRootSpan root;
        mal_gc_root(&root, roots, countof(roots));
        // The connection would otherwise wait for an address forever.
        if (mal_host_recover_uncaught(vm))
            http_lookup_done(vm, mal_value_new_undefined(), roots, 1, mal_value_new_undefined(), done);
        mal_gc_unroot(&root);
    }
}

MalValue mal_node_http_lookup(MalVm *vm, const char *hostname, u16 port, MalHostHandle operation,
    const MalNodeConnectOptions *options) {
    if (!mal_http_client_awaiting_addresses(mal_host(vm), operation)) return mal_value_new_undefined();
    MalValue slots[] = {mal_value_from_i32((i32) (operation >> 32)), mal_value_from_i32((i32) operation),
        http_ascii_value(vm, hostname, strlen(hostname)), mal_value_from_i32(port),
        mal_value_new_boolean(options->multiple), mal_value_new_undefined(), options->lookup, options->family, options->hints};
    MalRootSpan root;
    mal_gc_root(&root, slots, countof(slots));
    MalValue done = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]), mal_intrinsic_ascii(vm, "emitLookup"),
        http_lookup_done, slots, countof(slots)));
    mal_vm_enqueue_next_tick_job(vm, http_lookup_start, nullptr, done);
    mal_gc_unroot(&root);
    return done;
}

MalValue mal_node_http_lookup_error(MalValue callback) {
    return mal_value_is_native_function_object(callback)
        ? mal_native_function_object_get_slot(mal_value_to_native_function_object(callback), HTTP_LOOKUP_ERROR)
        : mal_value_new_undefined();
}

MalValue mal_node_http_connect_error(MalVm *vm, const MalHttpClientResult *result) {
    if (result->attempts == nullptr) return mal_node_socket_error(vm, result->error_number, "connect",
        result->address, result->port);
    MalValue errors = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
    MalRootSpan root;
    mal_gc_root(&root, &errors, 1);
    for (usize i = 0; i < result->attempt_count; i++) {
        const MalHttpConnectFailure *attempt = &result->attempts[i];
        MalValue error = mal_node_socket_error(vm, attempt->error, "connect", attempt->address, result->port);
        mal_array_object_set(mal_value_to_array_object(errors), mal_key_index((u32) i), error);
    }
    MalValue aggregate = mal_node_net_aggregate_error(vm, errors);
    mal_gc_unroot(&root);
    return aggregate;
}

static bool http_client_replace_string(MalVm *vm, MalValue value, char **target, usize *length);
static bool http_client_validate_endpoint(MalVm *vm, const char *host, const char *path, usize path_len);

// Node's ClientRequest leaves these methods' bodies unframed, as its false
// useChunkedEncodingByDefault does, unless the application frames them itself.
static bool http_client_method_unframed(const char *method, usize length) {
    static const char *const methods[] = {"GET", "HEAD", "DELETE", "OPTIONS", "TRACE", "CONNECT"};
    for (usize i = 0; i < countof(methods); i++) {
        if (strlen(methods[i]) == length && memcmp(methods[i], method, length) == 0) return true;
    }
    return false;
}

/* `fields` is a head given as a raw list, which Node's constructor renders as it is,
 * leaving the request's own header store empty; without it the store is rendered. */
static bool http_client_start_request(
    MalVm *vm, MalNodeHttpClientState *state, MalArrayObject *fields, i64 automatic_length,
    bool streaming) {
    if (state->headers_committed) return true;
    if (!http_outgoing_headers_mutable(vm, state->request, "write")) return false;
    http_outgoing_flag(vm, state->request, HTTP_OUTGOING_SERIALIZING, true);
    MalValue roots[] = {state->request, mal_value_new_undefined()};
    MalValue owner = roots[0];
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalArrayObject *stored = http_outgoing_headers(vm, owner);
    MalArrayObject *record = fields != nullptr ? fields : stored;
    roots[1] = mal_value_from_array_object(record);
    MalNodeHttpHeaderBlock headers = {0};
    byte *request = nullptr;
    bool ok = false;
    i64 explicit_length;
    bool has_content_length = http_outgoing_content_length(vm, record, &explicit_length);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    bool has_transfer_encoding = http_outgoing_header_byte_index(
        record, "transfer-encoding", 17, HTTP_OUTGOING_ENTRIES) >= 0;
    bool transfer_chunked = has_transfer_encoding && http_outgoing_transfer_chunked(vm, record);
    bool keep_alive = state->keep_alive && !http_outgoing_connection_close(vm, record);
    state->wire_keep_alive = keep_alive;
    bool has_connection = http_outgoing_header_byte_index(record, "connection", 10, HTTP_OUTGOING_ENTRIES) >= 0;
    bool has_trailer = http_outgoing_header_byte_index(record, "trailer", 7, HTTP_OUTGOING_ENTRIES) >= 0;
    // Node's _storeHeader: the application's fields stay where it set them, then come
    // the connection's fate and the body framing the application left to Node.
    i64 content_length = -1;
    bool chunked = false;
    byte framing[MAL_HTTP_FRAME_FIELDS_MAX];
    usize framing_length = 0;
    if (!has_connection) mal_http_frame_connection(framing, &framing_length, keep_alive, 0);
    if (has_transfer_encoding) {
        // Its own coding decides: chunks when it names chunked, raw bytes otherwise.
        chunked = transfer_chunked;
    } else if (has_content_length) {
        content_length = explicit_length;
    } else if (http_client_method_unframed(state->method, state->method_len)) {
        // The body bytes, if any, follow the head as they are.
    } else if (!streaming && !has_trailer) {
        content_length = automatic_length;
        mal_http_frame_content_length(framing, &framing_length, (u64) content_length);
    } else {
        chunked = true;
        mal_http_frame_chunked(framing, &framing_length);
    }
    if (has_trailer && !chunked) http_throw_trailer_invalid(vm);
    if (vm->completion.kind == MAL_COMPLETION_THROW
        || !http_outgoing_serialize_headers(vm, record, &headers)) goto done;
    if (state->cancelled || state->terminal_pending || stored != http_outgoing_headers(vm, owner)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "ClientRequest is not writable");
        goto done;
    }
    if (state->custom_admission) {
        MalValue path;
        if (!mal_vm_get_static(vm, owner, "path", &path)
            || !http_client_replace_string(vm, path, &state->path, &state->path_len)
            || !http_client_validate_endpoint(vm, state->host, state->path, state->path_len)) goto done;
    }
    usize request_length = state->method_len + 1 + state->path_len + 11 + headers.length + framing_length + 2;
    request = malloc(request_length);
    if (request == nullptr) { mal_vm_throw_allocation_error(vm); goto done; }
    usize offset = 0;
#define HTTP_CLIENT_COPY(bytes, count) do { \
    usize copy_count = (count); \
    if (copy_count > 0) memcpy(request + offset, (bytes), copy_count); \
    offset += copy_count; \
} while (0)
    HTTP_CLIENT_COPY(state->method, state->method_len);
    HTTP_CLIENT_COPY(" ", 1);
    HTTP_CLIENT_COPY(state->path, state->path_len);
    HTTP_CLIENT_COPY(" HTTP/1.1\r\n", 11);
    HTTP_CLIENT_COPY(http_block_bytes(&headers), headers.length);
    HTTP_CLIENT_COPY(framing, framing_length);
    HTTP_CLIENT_COPY("\r\n", 2);
#undef HTTP_CLIENT_COPY
    state->pending_head = request;
    state->pending_head_length = request_length;
    state->content_length = content_length;
    state->body_length = (MalNodeHttpBodyLength) {.declared = content_length};
    state->request_chunked = chunked;
    request = nullptr;
    state->headers_committed = true;
    http_outgoing_flag(vm, owner, HTTP_OUTGOING_COMMITTED, true);
    // Node's `_header`: the head as it goes on the wire. Validated header values hold
    // no unit above 0xff, so the latin1 bytes give back the application's strings.
    http_define(vm, owner, "_header", mal_value_from_string(
        mal_string_new_latin1_copy(&vm->heap, (const u8 *) state->pending_head, state->pending_head_length)));
    ok = true;
 done:
    free(request);
    free(headers.overflow);
    http_outgoing_flag(vm, owner, HTTP_OUTGOING_SERIALIZING, false);
    mal_gc_unroot(&root);
    return ok;
}

static MalValue http_client_implicit_header(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalNodeHttpClientState *state = http_client_state(receiver);
    if (state == nullptr || !http_client_start_request(vm, state, nullptr, -1, true)) return mal_value_new_undefined();
    if (state->pending_head == nullptr) {
        mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Cannot render headers after they are sent", "ERR_HTTP_HEADERS_SENT");
        return mal_value_new_undefined();
    }
    // An agent may clear `_header` and render again before the head goes out.
    http_define(vm, receiver, "_header", mal_value_from_string(
        mal_string_new_latin1_copy(&vm->heap, (const u8 *) state->pending_head, state->pending_head_length)));
    return mal_value_new_undefined();
}

static bool http_socket_submit_write(MalNodeHttpAgentSocket *socket, byte *bytes, usize length,
    MalValue callback, MalAsyncContext *context) {
    MalNodeHttpRawWrite *raw = calloc(1, sizeof(*raw));
    if (raw == nullptr || !mal_http_agent_socket_write(&socket->transport, bytes, length, &raw->operation)) {
        free(raw);
        mal_vm_throw_allocation_error(socket->vm);
        return false;
    }
    raw->vm = socket->vm;
    raw->socket = socket->socket;
    bool completed = mal_host_operation_state(&mal_host(socket->vm)->tasks, raw->operation) == MAL_HOST_OPERATION_TERMINAL_QUEUED;
    if (completed) socket->raw_bytes -= length;
    raw->length = completed ? 0 : length;
    raw->callback = callback;
    raw->context = context;
    if (http_raw_tail != nullptr) http_raw_tail->next = raw;
    else http_raw_writes = raw;
    http_raw_tail = raw;
    return true;
}

static bool http_client_reserve_segment(MalVm *vm, MalNodeHttpClientState *state) {
    if (state->segment_count < state->segment_capacity) return true;
    usize capacity = state->segment_capacity == 0 ? 8 : state->segment_capacity * 2;
    MalNodeHttpUploadSegment *grown = malloc(capacity * sizeof(*grown));
    if (grown == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    for (usize i = 0; i < state->segment_count; i++)
        grown[i] = state->segments[(state->segment_first + i) % state->segment_capacity];
    free(state->segments);
    state->segments = grown;
    state->segment_first = 0;
    state->segment_capacity = capacity;
    return true;
}

/* Hands the transport segments of the unsent writes while their bytes fit the upload
 * budget. A group's writes share its chunk frame, and its small writes one segment; a
 * write larger than the room left goes out in parts. */
static bool http_client_pump(MalVm *vm, MalNodeHttpClientState *state) {
    if (!state->socket_published || state->cancelled || (state->upgraded && state->released)) return true;
    // A raw socket write waits for the request writes queued before it.
    while (state->segment_count == 0 && state->write_head != nullptr && state->write_head->raw) {
        MalNodeHttpResponseWrite *write = state->write_head;
        if (!http_socket_submit_write(state->assigned, write->bytes, write->length, write->callback, write->async_context))
            return false;
        state->write_head = write->next;
        if (write->next == nullptr) state->write_tail = nullptr;
        if (state->unsent == write) state->unsent = write->next;
        state->queued_write_bytes -= write->length;
        free(write);
    }
    if (!state->headers_committed || state->final_submitted) return true;
    if (state->pending_head != nullptr) {
        // Node holds a chunked request's head with the writes it buffers until the next
        // tick or end(), so raw socket writes made meanwhile reach the wire first.
        if (state->request_chunked && state->cork_start != nullptr && state->unsent == state->cork_start)
            return true;
        byte *head = state->pending_head;
        state->pending_head = nullptr;
        if (!mal_http_agent_send_head(mal_host(vm), state->operation, head, state->pending_head_length,
                state->content_length, state->request_chunked, state->wire_keep_alive)) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Failed to write HTTP request headers");
            return false;
        }
    }
    while (!state->final_submitted) {
        MalNodeHttpResponseWrite *write = state->unsent;
        if (write == nullptr || write == state->cork_start || write->raw) return true;
        if (state->segment_bytes > HTTP_CLIENT_UPLOAD_BUDGET && !state->upgraded) return true;
        usize limit = state->upgraded ? SIZE_MAX : HTTP_CLIENT_UPLOAD_BUDGET - state->segment_bytes;
        MalNodeHttpResponseWrite *last = write;
        usize selected = write->length - write->offset;
        if (selected > HTTP_CLIENT_UPLOAD_BUDGET && http_client_has_plain_socket(state)) {
            limit = selected > INT32_MAX ? INT32_MAX : selected;
        }
        usize entries;
        if (selected <= limit) {
            entries = 1;
            if (write->grouped && write->offset == 0) {
                usize coalesce = limit < HTTP_CLIENT_UPLOAD_COALESCE ? limit : HTTP_CLIENT_UPLOAD_COALESCE;
                while (!last->group_end && last->next != nullptr && last->next != state->cork_start
                       && !last->next->raw && last->next->store == nullptr
                       && (write->store == nullptr || last->next->length == 0)
                       && selected <= coalesce && last->next->length <= coalesce - selected) {
                    last = last->next;
                    selected += last->length;
                    entries++;
                }
            }
        } else if (state->segment_count == 0 || limit >= HTTP_CLIENT_UPLOAD_SPLIT) {
            selected = limit;
            entries = 0;
        } else {
            return true;
        }
        bool completes = entries > 0;
        bool end_stream = completes && last->end_write;
        usize frame_length = !write->grouped ? selected : write->offset == 0 ? write->frame_length : 0;
        bool frame_end = write->grouped ? completes && last->group_end : selected != 0;
        bool borrowed = write->store != nullptr;
        bool transfer = !borrowed && write->offset == 0 && selected == write->length;
        byte *segment;
        if (borrowed) {
            segment = write->bytes + write->offset;
        } else if (transfer) {
            segment = write->bytes;
        } else {
            segment = malloc(selected == 0 ? 1 : selected);
            if (segment == nullptr) {
                mal_vm_throw_allocation_error(vm);
                return false;
            }
            if (last == write) {
                if (selected > 0) memcpy(segment, write->bytes + write->offset, selected);
            } else {
                usize offset = 0;
                for (MalNodeHttpResponseWrite *part = write;; part = part->next) {
                    if (part->length > 0) memcpy(segment + offset, part->bytes, part->length);
                    offset += part->length;
                    if (part == last) break;
                }
            }
        }
        if (!http_client_reserve_segment(vm, state)) {
            if (!transfer && !borrowed) free(segment);
            return false;
        }
        if (end_stream && state->trailers != nullptr) {
            mal_http_client_set_trailers(mal_host(vm), state->operation, state->trailers, state->trailers_length);
            state->trailers = nullptr;
        }
        MalHttpClientWriteResult result = mal_http_client_write_frame(
            mal_host(vm), state->operation, segment, selected, state->next_write_token, end_stream,
            frame_length, frame_end, borrowed);
        if (result != MAL_HTTP_CLIENT_WRITE_ACCEPTED) {
            if (!transfer && !borrowed) free(segment);
            // The budget keeps the transport within its own limit, so it is full only
            // while segments are in flight; their completions pump again.
            if (result == MAL_HTTP_CLIENT_WRITE_WOULD_BLOCK && state->segment_count > 0) return true;
            mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                               result == MAL_HTTP_CLIENT_WRITE_WOULD_BLOCK
                                   ? "HTTP upload transport is backpressured"
                                   : "HTTP upload transport rejected an accepted write");
            http_client_cancel(vm, state, vm->completion.value);
            return false;
        }
        state->next_write_token++;
        if (transfer) write->bytes = nullptr;
        if (state->request_chunked && write->offset == 0)
            state->unsent_frame_bytes -= http_chunk_frame_bytes(write->grouped ? write->frame_length : write->length);
        if (state->request_chunked && end_stream) state->unsent_frame_bytes -= HTTP_LAST_CHUNK_BYTES;
        if (write->grouped && (state->group_entries != 0 || write->frame_length > HTTP_CLIENT_UPLOAD_BUDGET)) {
            // The socket completes a corked batch together even when we queue several spans for it.
            entries += state->group_entries;
            state->group_entries = frame_end ? 0 : entries;
            if (!frame_end) entries = 0;
        }
        state->segments[(state->segment_first + state->segment_count) % state->segment_capacity] =
            (MalNodeHttpUploadSegment) {.bytes = selected, .entries = entries};
        state->segment_count++;
        state->segment_bytes += selected;
        if (completes) {
            for (MalNodeHttpResponseWrite *part = write;; part = part->next) {
                part->offset = part->length;
                if (part == last) break;
            }
            state->unsent = last->next;
        } else {
            write->offset += selected;
        }
        if (end_stream) state->final_submitted = true;
    }
    return true;
}

static void http_client_uncork(MalNodeHttpClientState *state) {
    MalNodeHttpResponseWrite *first = state->cork_start;
    if (first == nullptr) return;
    state->cork_start = nullptr;
    // A request with a declared length sends its writes, and raw socket writes made
    // between them, in order; only a chunked one frames the tick's writes as one chunk.
    if (!state->request_chunked) return;
    usize length = 0;
    for (MalNodeHttpResponseWrite *write = first; write != nullptr; write = write->next) {
        length += write->length;
        write->grouped = true;
    }
    first->frame_length = length;
    state->write_tail->group_end = length != 0;
    state->unsent_frame_bytes += http_chunk_frame_bytes(length);
    state->corked_write_bytes = 0;
}

/** The connection went to a listener before the tick that would have sent these writes. */
static void http_client_fail_corked(MalVm *vm, MalNodeHttpClientState *state) {
    MalNodeHttpResponseWrite *write = state->cork_start;
    state->cork_start = nullptr;
    // Only a chunked request holds its writes for the tick in Node; others lose theirs in silence.
    if (!state->request_chunked) return;
    MalValue error = http_client_coded_error(
        vm, "Cannot call write after a stream was destroyed", "ERR_STREAM_DESTROYED");
    MalRootSpan root;
    mal_gc_root(&root, &error, 1);
    for (; write != nullptr; write = write->next) {
        if (mal_value_is_undefined(write->callback)) continue;
        MalAsyncContextScope scope;
        mal_async_context_scope_enter(vm, &scope, write->async_context);
        http_enqueue_callback_error(vm, write->callback, error);
        mal_async_context_scope_exit(vm, &scope);
        write->callback = mal_value_new_undefined();
    }
    mal_gc_unroot(&root);
}

static void http_client_uncork_job(MalVm *vm, void *data, MalValue request, bool rejected) {
    (void) data; (void) rejected;
    MalNodeHttpClientState *state = http_client_state(request);
    // An explicit cork() holds the writes until its uncork().
    if (state == nullptr || state->cork_start == nullptr || state->corked > 0) return;
    if (state->upgraded && state->released) {
        http_client_fail_corked(vm, state);
        return;
    }
    http_client_uncork(state);
    if (http_client_pump(vm, state)) http_client_maybe_drain(vm, state);
}

/* The last uncork() sends what the corks held. */
static void http_client_release_corked(MalVm *vm, MalNodeHttpClientState *state) {
    if (state->cancelled || state->cork_start == nullptr) return;
    http_client_uncork(state);
    if (http_client_pump(vm, state)) http_client_maybe_drain(vm, state);
}

static MalValue http_client_write(
    MalVm *vm, MalNodeHttpClientState *state, const MalValue *args, i32 argc) {
    if (state->cancelled || (state->upgraded && state->released
            && mal_value_is_truthy(http_agent_field(vm, state->request, "destroyed"))))
        return http_outgoing_destroyed_body(vm, state->request, args, argc, false);
    if (state->ending || state->ended) {
        http_refuse_late_write(vm, state->request, http_body_callback(args, argc));
        return mal_value_new_boolean(false);
    }
    byte *bytes;
    usize length;
    MalArrayBufferStoreLease *store = nullptr;
    if (argc < 1 || !http_write_chunk(vm, args, argc, &bytes, &length,
            http_client_has_plain_socket(state) ? &store : nullptr)) {
        return mal_value_new_boolean(false);
    }
    MalValue callback = argc > 1 && mal_value_is_callable(args[argc - 1])
        ? args[argc - 1] : mal_value_new_undefined();
    MalNodeHttpResponseWrite *previous_tail = state->write_tail;
    if (!http_client_enqueue(vm, state, bytes, length, store, callback, false)) {
        return mal_value_new_boolean(false);
    }
    if (!http_client_start_request(vm, state, nullptr, -1, true)
        || !http_body_length_admit(vm, state->request, &state->body_length, length, false)) {
        http_client_rollback_enqueue(state, previous_tail);
        return mal_value_new_boolean(false);
    }
    // Node corks a published socket until end or the next tick, so the tick's writes go
    // out together and count against the high-water mark until then. A chunked request
    // holds them as one chunk, which raw socket writes made meanwhile precede.
    if ((state->socket_published || state->corked > 0) && state->cork_start == nullptr && length > 0) {
        state->cork_start = state->write_tail;
        mal_vm_enqueue_next_tick_job(vm, http_client_uncork_job, nullptr, state->request);
    }
    if (state->request_chunked) {
        if (state->cork_start != nullptr) state->corked_write_bytes += length;
        else state->unsent_frame_bytes += http_chunk_frame_bytes(length);
    }
    if (!http_client_pump(vm, state)) {
        return mal_value_new_boolean(false);
    }
    bool below_high_water = (f64) http_client_unsent_bytes(state) < http_write_high_water(vm, &state->write_high_water);
    if (!below_high_water) state->need_drain = true;
    return mal_value_new_boolean(below_high_water);
}

static void http_client_flush_headers(MalVm *vm, MalNodeHttpClientState *state) {
    if (state->cancelled || state->headers_committed) return;
    if (http_client_start_request(vm, state, nullptr, -1, true)) (void) http_client_pump(vm, state);
}

static void http_client_cancel(
    MalVm *vm, MalNodeHttpClientState *state, MalValue error) {
    if (state->cancelled || state->released) return;
    state->cancelled = true;
    state->destroy_error = error;
    if (!state->response_destroyed)
        http_put(vm, state->request, "destroyed", mal_value_new_boolean(true));
    if (state->socket_published && state->assigned != nullptr && !state->assigned->supplied)
        http_put(vm, state->assigned->socket, "destroyed", mal_value_new_boolean(true));
    http_put(vm, state->request, "writable", mal_value_new_boolean(false));
    if (state->operation == 0) {
        state->terminal_pending = !state->queued;
    } else if (!mal_http_client_cancel(mal_host(vm), state->operation)) {
        state->operation = 0;
        state->terminal_pending = true;
    }
}

static MalValue http_client_destroy_unstarted(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee);

static MalValue http_client_destroy_error_task(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) nt;
    MalNativeFunctionObject *task = mal_value_to_native_function_object(callee);
    http_emit_error(vm, mal_native_function_object_get_slot(task, 0),
        mal_native_function_object_get_slot(task, 1));
    return mal_value_new_undefined();
}

static MalValue http_client_destroy(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalNodeHttpClientState *state = http_client_state(receiver);
    if (state != nullptr && state->upgraded && state->released) {
        http_socket_hooks->destroy_upgraded(vm, receiver, args, argc);
        return receiver;
    }
    if (state == nullptr || state->cancelled || state->released) return receiver;
    if (state->upload_complete && state->response_complete) {
        http_put(vm, receiver, "destroyed", mal_value_new_boolean(true));
        http_call_method(vm, state->response, "resume", nullptr, 0);
        return receiver;
    }
    MalValue error = argc > 0 ? args[0] : mal_value_new_undefined();
    http_client_cancel(vm, state, error);
    if (state->socket_published && state->assigned != nullptr && state->assigned->supplied) {
        http_call_method(vm, state->assigned->socket, "destroy", &error, mal_value_is_nil(error) ? 0 : 1);
    } else if (state->terminal_pending && !state->headers_committed) {
        http_enqueue_destroy_task(vm, "requestDestroy", http_client_destroy_unstarted, &receiver, 1);
    } else if (state->socket_published && !mal_value_is_nil(error)) {
        // A socket reports an explicit destroy error before its transport closes.
        state->destroy_error_queued = true;
        MalValue slots[] = {receiver, error};
        http_enqueue_destroy_task(vm, "requestDestroyError", http_client_destroy_error_task, slots, countof(slots));
    }
    return receiver;
}

static MalValue http_client_signal_abort(MalVm *vm, MalValue signal, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args; (void) argc;
    MalValue request = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalValue error = mal_node_abort_error(vm, mal_abort_signal_reason(signal));
    return http_client_destroy(vm, request, &error, 1, nt, callee);
}

static bool http_client_timeout_ms(MalVm *vm, MalValue value, const char *name, f64 *out) {
    if (!mal_node_validate_number(vm, value, name)) return false;
    f64 number = mal_ops_number_as_f64(value);
    if (!isfinite(number) || number < 0) {
        mal_node_throw_out_of_range(vm, name, "a non-negative finite number", value);
        return false;
    }
    *out = fmin(number, INT32_MAX);
    return true;
}

static u32 http_timer_delay(f64 duration) {
    return duration > 0 && duration < 1 ? 1 : (u32) duration;
}

/* Node's validateInteger(maxHeaderSize, 'maxHeaderSize', 0); zero selects the default. */
static bool http_max_header_size(MalVm *vm, MalValue value, u32 *out) {
    if (!mal_ops_is_number(value)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "The \"maxHeaderSize\" option must be of type number");
        return false;
    }
    f64 number = mal_ops_number_as_f64(value);
    if (!isfinite(number) || floor(number) != number || number < 0
        || number > 2147483647.0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                           "The value of \"maxHeaderSize\" is out of range. It must be an "
                           "integer from 0 through 2147483647");
        return false;
    }
    *out = (u32) number;
    return true;
}

static MalValue http_agent_field(MalVm *vm, MalValue object, const char *key) {
    MalValue value = mal_value_new_undefined();
    if (mal_value_is_object(object))
        mal_vm_get_static(vm, object, (const byte *) key, &value);
    return value;
}

/* Pool bookkeeping may own an unlinked native socket. Read its ordinary data
 * properties without entering application accessors during the transfer. */
static MalValue http_agent_data(MalVm *vm, MalValue object, const char *key) {
    if (!mal_value_is_object(object)) return mal_value_new_undefined();
    MalPropertyLookup found = mal_object_get_own(mal_value_to_object(object), mal_intrinsic_static_string_key(vm, (const byte *) key));
    return found.present ? found.desc.value : mal_value_new_undefined();
}

static double http_agent_number(MalVm *vm, MalValue agent, const char *key) {
    return mal_ops_to_number(http_agent_data(vm, agent, key));
}

static MalArrayObject *http_agent_bucket(MalVm *vm, MalValue agent, const char *field, MalValue name, bool create) {
    MalValue map = http_agent_data(vm, agent, field);
    if (!mal_value_is_object(map) || !mal_value_is_string(name)) return nullptr;
    MalObject *object = mal_value_to_object(map);
    MalKey key;
    if (!mal_vm_to_property_query(vm, name, &key)) return nullptr;
    MalPropertyLookup found = mal_object_get_own(object, key);
    if (found.present && mal_value_is_array_object(found.desc.value)) return mal_value_to_array_object(found.desc.value);
    if (!create) return nullptr;
    MalArrayObject *array = mal_intrinsic_new_dense_array(vm, 0);
    mal_object_set(object, key, mal_value_from_array_object(array));
    return array;
}

static void http_agent_add(MalVm *vm, MalValue agent, const char *field, MalValue name, MalValue value) {
    MalArrayObject *items = http_agent_bucket(vm, agent, field, name, true);
    if (items != nullptr) mal_array_object_set(items, mal_key_index(mal_array_object_length(items)), value);
}

static u32 http_agent_count(MalVm *vm, MalValue agent, const char *field, MalValue name) {
    MalArrayObject *items = http_agent_bucket(vm, agent, field, name, false);
    return items == nullptr ? 0 : mal_array_object_length(items);
}

static void http_agent_remove(MalVm *vm, MalValue agent, const char *field, MalValue name, MalValue value) {
    MalArrayObject *items = http_agent_bucket(vm, agent, field, name, false);
    if (items == nullptr) return;
    u32 count = mal_array_object_length(items);
    for (u32 i = 0; i < count; i++) {
        if (http_outgoing_slot(items, i) != value) continue;
        mal_array_object_dense_splice(items, i, 1, nullptr, 0);
        break;
    }
    if (mal_array_object_length(items) == 0) {
        MalValue map = http_agent_data(vm, agent, field);
        MalKey key;
        if (mal_value_is_object(map) && mal_vm_to_property_query(vm, name, &key)) {
            mal_object_delete_own(mal_value_to_object(map), key);
        }
    }
}

static MalNodeHttpAgentSocket *http_agent_socket(MalVm *vm, MalValue value) {
    for (MalNodeHttpAgentSocket *s = http_agent_sockets; s != nullptr; s = s->next)
        if (s->vm == vm && s->socket == value) return s;
    return nullptr;
}

static void http_socket_listeners_changed(MalVm *vm, MalValue receiver, void *owner) {
    MalNodeHttpAgentSocket *socket = owner;
    socket->transport.observe_data = mal_node_events_listener_count(vm, receiver, "data") != 0;
}

static MalValue http_agent_socket_closed(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalValue socket = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalValue failed = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 1);
    mal_node_events_emit_named(vm, socket, "close", &failed);
    return mal_value_new_undefined();
}

static void http_agent_unlisten(MalNodeHttpAgentSocket *s) {
    MalVm *vm = s->vm;
    for (usize i = 0; i < HTTP_STREAM_EVENTS; i++) {
        if (!mal_value_is_callable(s->listeners[i])) continue;
        MalValue remove[] = {http_ascii_value(vm, http_stream_events[i], strlen(http_stream_events[i])), s->listeners[i]};
        http_call_method(vm, s->socket, "removeListener", remove, 2);
    }
}

/* Ends HTTP's hold on a socket: the Agent's books, the idle timer, the listeners and the
 * transport. The socket itself goes on; the caller unlinks and frees `s`. */
static void http_agent_let_go(MalNodeHttpAgentSocket *s) {
    MalVm *vm = s->vm;
    http_agent_remove(vm, s->agent, (s->idle != nullptr || s->stream_idle) ? "freeSockets" : "sockets", s->name, s->socket);
    if (s->timeout_id >= 0) mal_host_clear_timeout(vm, s->timeout_id);
    if (s->idle != nullptr && mal_http_agent_idle_closed(s->idle)) http_idle_closes--;
    mal_http_agent_socket_unbind(&s->transport);
    mal_http_agent_idle_free(s->idle);
    if (mal_value_is_object(s->agent)) http_define(vm, s->agent, "totalSocketCount", mal_value_from_f64(http_agent_number(vm, s->agent, "totalSocketCount") - 1));
    if (s->supplied) http_agent_unlisten(s);
    else mal_node_events_unwatch_changes(&s->listener_hook);
}

static void http_agent_socket_free(MalNodeHttpAgentSocket *s) {
    MalNodeHttpAgentSocket **link = &http_agent_sockets;
    while (*link != s) link = &(*link)->next;
    *link = s->next;
    free(s);
}

static void http_agent_forget(MalNodeHttpAgentSocket *s) {
    MalVm *vm = s->vm;
    http_agent_let_go(s);
    if (!s->supplied) {
        mal_intrinsic_define_data(vm, mal_value_to_object(s->socket), "bytesRead",
            mal_value_from_f64((f64) s->transport.bytes_read), MAL_PROPERTY_CONFIGURABLE);
        mal_intrinsic_define_data(vm, mal_value_to_object(s->socket), "bytesWritten",
            mal_value_from_f64((f64) s->transport.bytes_written), MAL_PROPERTY_CONFIGURABLE);
        http_put(vm, s->socket, "destroyed", mal_value_new_boolean(true));
        http_define(vm, s->socket, "connecting", mal_value_new_boolean(false));
        http_put(vm, s->socket, "readable", mal_value_new_boolean(false));
        http_put(vm, s->socket, "writable", mal_value_new_boolean(false));
        http_define(vm, s->socket, "readyState", http_ascii_value(vm, "closed", 6));
        MalValue slots[] = {s->socket, mal_value_new_boolean(s->had_error)};
        http_enqueue_destroy_task(vm, "socketClose", http_agent_socket_closed, slots, countof(slots));
    }
    MalValue supplied = s->supplied ? s->socket : mal_value_new_undefined();
    http_agent_socket_free(s);
    if (mal_value_is_undefined(supplied)) return;
    MalRootSpan root;
    mal_gc_root(&root, &supplied, 1);
    if (!mal_value_is_truthy(http_agent_field(vm, supplied, "destroyed")))
        http_call_method(vm, supplied, "destroy", nullptr, 0);
    mal_gc_unroot(&root);
}

static void http_agent_service_queue(MalVm *vm, MalValue agent, MalValue first_name);

static void http_agent_close_idle(MalNodeHttpAgentSocket *s) {
    MalVm *vm = s->vm;
    MalValue roots[] = {s->agent, s->name};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    http_agent_forget(s);
    http_agent_service_queue(vm, roots[0], roots[1]);
    mal_gc_unroot(&root);
}

static MalValue http_agent_socket_destroy(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    MalNodeHttpAgentSocket *s = http_agent_socket(vm, receiver);
    if (s == nullptr) return receiver;
    http_put(vm, receiver, "destroyed", mal_value_new_boolean(true));
    http_put(vm, receiver, "readable", mal_value_new_boolean(false));
    http_put(vm, receiver, "writable", mal_value_new_boolean(false));
    if (s->idle != nullptr) {
        mal_http_agent_idle_destroy(s->idle);
    } else {
        for (MalNodeHttpClientState *state = http_clients; state != nullptr; state = state->next) {
            if (state->assigned != s) continue;
            http_client_cancel(vm, state, argc > 0 ? args[0] : mal_value_new_undefined());
            break;
        }
    }
    return receiver;
}

static MalValue http_agent_expire(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalValue value = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalNodeHttpAgentSocket *s = http_agent_socket(vm, value);
    if (s != nullptr && (s->idle != nullptr || s->stream_idle)) {
        s->timeout_id = -1;
        http_agent_close_idle(s);
        http_emit(vm, value, "timeout");
    }
    return mal_value_new_undefined();
}

static void http_agent_arm_idle(MalNodeHttpAgentSocket *s, f64 timeout) {
    if (s->timeout_id >= 0) mal_host_clear_timeout(s->vm, s->timeout_id);
    s->timeout_id = -1;
    if (!(timeout > 0 && timeout <= UINT32_MAX)) return;
    MalVm *vm = s->vm;
    MalValue expire = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]), mal_intrinsic_ascii(vm, "idleTimeout"),
        http_agent_expire, &s->socket, 1));
    s->timeout_id = mal_host_set_timeout(vm, expire, http_timer_delay(timeout), nullptr, 0);
    mal_host_timer_set_referenced(vm, s->timeout_id, false);
}

static MalValue http_agent_socket_set_timeout(MalVm *vm, MalValue socket, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    MalNodeHttpAgentSocket *s = http_agent_socket(vm, socket);
    if (s == nullptr) return socket;
    f64 timeout;
    if (!http_client_timeout_ms(vm, argc > 0 ? args[0] : mal_value_new_undefined(), "msecs", &timeout))
        return mal_value_new_undefined();
    http_define(vm, socket, "timeout", mal_value_from_f64(timeout));
    if (s->idle != nullptr) {
        http_agent_arm_idle(s, timeout);
    } else {
        for (MalNodeHttpClientState *state = http_clients; state != nullptr; state = state->next) {
            if (state->assigned != s) continue;
            mal_http_client_set_timeout(mal_host(vm), state->operation, http_timer_delay(timeout));
            break;
        }
    }
    if (argc > 1 && !mal_value_is_undefined(args[1])) {
        if (timeout > 0) http_once(vm, socket, "timeout", args[1]);
        else {
            MalValue remove[] = {http_ascii_value(vm, "timeout", 7), args[1]};
            http_call_method(vm, socket, "removeListener", remove, 2);
        }
    }
    return socket;
}

static MalValue http_client_forward_timeout(MalVm *vm, MalValue socket, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) socket; (void) args; (void) argc; (void) nt;
    MalValue request = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    http_emit(vm, request, "timeout");
    return mal_value_new_undefined();
}

static MalValue http_client_bind_timeout(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue nt, MalValue callee) {
    (void) receiver; (void) nt;
    MalValue listener = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    if (argc > 0) http_once(vm, args[0], "timeout", listener);
    return mal_value_new_undefined();
}

static void http_client_listen_timeout(MalNodeHttpClientState *state) {
    if (!mal_value_is_undefined(state->timeout_listener)) return;
    MalVm *vm = state->vm;
    state->timeout_listener = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, "requestTimeout"), http_client_forward_timeout, &state->request, 1));
    if (state->socket_published) {
        http_once(vm, state->assigned->socket, "timeout", state->timeout_listener);
    } else {
        MalValue bind = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, "listenSocketTimeout"), http_client_bind_timeout, &state->timeout_listener, 1));
        http_once(vm, state->request, "socket", bind);
    }
}

static MalValue http_client_coded_error(MalVm *vm, const char *message, const char *code);

static void http_client_close_unassigned(MalVm *vm, MalNodeHttpClientState *state) {
    if (mal_value_is_truthy(http_outgoing_slot(http_outgoing_headers(vm, state->request), HTTP_OUTGOING_CLOSED))) return;
    MalValue error = state->destroy_error;
    if (mal_value_is_nil(error) && !state->aborted)
        error = http_client_coded_error(vm, "socket hang up", "ECONNRESET");
    if (!mal_value_is_nil(error)) http_emit_error(vm, state->request, error);
    if (!(state->factory_error && mal_value_is_nil(state->agent)) && mal_host_recover_uncaught(vm))
        http_outgoing_emit_close(vm, state->request);
}

static MalValue http_agent_publish_socket(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalValue request = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalNodeHttpClientState *state = http_client_state(request);
    if (state != nullptr && state->cancelled) {
        http_client_close_unassigned(vm, state);
    } else if (state != nullptr && state->assigned != nullptr) {
        http_define(vm, request, "socket", state->assigned->socket);
        MalValue join;
        if (!mal_vm_get_static(vm, request, (const byte *) "joinDuplicateHeaders", &join)) {
            http_client_cancel(vm, state, vm->completion.value);
            return mal_value_new_undefined();
        }
        if (state->cancelled) return mal_value_new_undefined();
        state->join_duplicate_headers = mal_value_is_truthy(join);
        state->socket_published = true;
        if (state->has_timeout) http_client_listen_timeout(state);
        mal_node_events_emit_named(vm, request, "socket", &state->assigned->socket);
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            // Node's _flush emits 'drain' when the socket took what the request buffered.
            if (http_client_pump(vm, state)) http_client_maybe_drain(vm, state);
            else http_client_cancel(vm, state, vm->completion.value);
        }
    }
    return mal_value_new_undefined();
}

static void http_socket_update_length(MalNodeHttpAgentSocket *s) {
    MalValue writable = http_agent_data(s->vm, s->socket, "_writableState");
    mal_node_stream_state_set(s->vm, writable, "length", mal_value_from_f64((double) s->raw_bytes));
}

static void http_socket_maybe_drain(MalNodeHttpAgentSocket *s) {
    if (s == nullptr || !s->raw_backpressured || s->raw_bytes > 0
        || mal_http_agent_socket_write_pending(&s->transport)) return;
    s->raw_backpressured = false;
    http_emit(s->vm, s->socket, "drain");
}

static MalValue http_socket_write(MalVm *vm, MalValue socket, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    MalNodeHttpAgentSocket *s = http_agent_socket(vm, socket);
    MalValue callback = argc > 1 && mal_value_is_callable(args[argc - 1]) ? args[argc - 1] : mal_value_new_undefined();
    if (s == nullptr || s->transport.transport == nullptr) {
        if (mal_value_is_callable(callback)) {
            MalValue roots[] = {callback, mal_value_new_undefined()};
            MalRootSpan root;
            mal_gc_root(&root, roots, countof(roots));
            roots[1] = http_client_coded_error(vm, "write after end", "ERR_STREAM_WRITE_AFTER_END");
            http_enqueue_callback_error(vm, roots[0], roots[1]);
            mal_gc_unroot(&root);
        }
        return mal_value_new_boolean(false);
    }
    byte *bytes;
    usize length;
    if (argc < 1 || !http_write_chunk(vm, args, argc, &bytes, &length, nullptr))
        return mal_value_new_boolean(false);
    MalNodeHttpClientState *state = http_clients;
    while (state != nullptr && state->assigned != s) state = state->next;
    if (length > SIZE_MAX - s->raw_bytes) { free(bytes); mal_vm_throw_allocation_error(vm); return mal_value_new_boolean(false); }
    s->raw_bytes += length;
    bool ok;
    if (state == nullptr) {
        ok = http_socket_submit_write(s, bytes, length, callback, mal_async_context_capture(vm));
        if (!ok) free(bytes);
    } else {
        MalNodeHttpResponseWrite *previous = state->write_tail;
        if (!http_client_enqueue(vm, state, bytes, length, nullptr, callback, false)) { s->raw_bytes -= length; return mal_value_new_boolean(false); }
        MalNodeHttpResponseWrite *write = state->write_tail;
        write->raw = true;
        MalNodeHttpResponseWrite *before = state->pending_head != nullptr && state->segment_count == 0
            ? state->write_head : state->request_chunked ? state->cork_start : nullptr;
        if (before != nullptr && before != write) {
            previous->next = nullptr;
            state->write_tail = previous;
            MalNodeHttpResponseWrite **link = &state->write_head;
            while (*link != before) link = &(*link)->next;
            write->next = before;
            *link = write;
            if (state->unsent == before) state->unsent = write;
        }
        ok = http_client_pump(vm, state);
    }
    if (!ok) { s->raw_bytes -= length; return mal_value_new_boolean(false); }
    MalValue writable = http_agent_data(vm, socket, "_writableState");
    double high_water = http_agent_number(vm, writable, "highWaterMark");
    http_socket_update_length(s);
    bool below = s->raw_bytes == 0 || (double) s->raw_bytes < high_water;
    if (!below) s->raw_backpressured = true;
    return mal_value_new_boolean(below);
}

static MalValue http_socket_bytes_read(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalNodeHttpAgentSocket *s = http_agent_socket(vm, receiver);
    return mal_value_from_f64(s == nullptr ? 0 : (f64) s->transport.bytes_read);
}

static MalValue http_socket_bytes_written(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalNodeHttpAgentSocket *s = http_agent_socket(vm, receiver);
    return mal_value_from_f64(s == nullptr ? 0 : (f64) s->transport.bytes_written);
}

static MalValue http_socket_ref(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalNodeHttpAgentSocket *s = http_agent_socket(vm, receiver);
    if (s != nullptr) mal_http_agent_socket_ref(&s->transport, true);
    return receiver;
}

static MalValue http_socket_unref(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalNodeHttpAgentSocket *s = http_agent_socket(vm, receiver);
    if (s != nullptr) mal_http_agent_socket_ref(&s->transport, false);
    return receiver;
}

static MalValue http_socket_no_delay(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    MalNodeHttpAgentSocket *s = http_agent_socket(vm, receiver);
    bool enabled = argc == 0 || mal_value_is_undefined(args[0]) || mal_value_is_truthy(args[0]);
    if (s != nullptr) mal_http_agent_socket_no_delay(&s->transport, enabled);
    return receiver;
}

static MalValue http_socket_keep_alive(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    MalNetKeepAlive options;
    if (!mal_node_net_keep_alive_options(vm, args, argc, &options)) return mal_value_new_undefined();
    MalNodeHttpAgentSocket *s = http_agent_socket(vm, receiver);
    if (s != nullptr) mal_http_agent_socket_keep_alive(&s->transport, options);
    return receiver;
}

static MalValue http_socket_session_reused(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void)args; (void)argc; (void)new_target; (void)callee;
    MalNodeHttpAgentSocket *s = http_agent_socket(vm, receiver);
    return s == nullptr ? mal_value_new_null() : mal_value_new_boolean(s->session_reused);
}

static MalNodeHttpAgentSocket *http_agent_new_socket(MalNodeHttpClientState *state, MalValue supplied) {
    MalVm *vm = state->vm;
    MalValue socket = supplied;
    if (mal_value_is_undefined(socket)) {
        MalCompletion constructed = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_NODE_NET_SOCKET_CONSTRUCTOR], nullptr, 0);
        if (constructed.kind == MAL_COMPLETION_THROW) return nullptr;
        socket = constructed.value;
    }
    MalNodeHttpAgentSocket *s = calloc(1, sizeof(*s));
    if (s == nullptr) { mal_vm_throw_allocation_error(vm); return nullptr; }
    s->vm = vm;
    s->socket = socket;
    s->supplied = !mal_value_is_undefined(supplied);
    // A custom addRequest can assign its own stream without entering the Agent pool.
    s->agent = mal_value_is_undefined(state->name) ? mal_value_new_undefined() : state->agent;
    s->name = state->name;
    s->timeout_id = -1;
    s->next = http_agent_sockets;
    http_agent_sockets = s;
    if (mal_value_is_object(s->agent)) http_define(vm, s->agent, "totalSocketCount", mal_value_from_f64(http_agent_number(vm, s->agent, "totalSocketCount") + 1));
    if (s->supplied) return s;
    s->listener_hook = (MalNodeEventsChangeHook) {
        .receiver = socket, .changed = http_socket_listeners_changed, .owner = s,
    };
    mal_node_events_watch_changes(&s->listener_hook);
    http_socket_listeners_changed(vm, socket, s);
    if (state->secure) {
        MalValue tls = vm->intrinsics[MAL_INTRINSIC_NODE_TLS_MODULE];
        MalValue proto = mal_vm_function_prototype(vm, http_agent_field(vm, tls, "TLSSocket"));
        if (mal_value_is_object(proto)) mal_object_set_prototype(mal_value_to_object(s->socket), mal_value_to_object(proto));
        mal_intrinsic_define_method_n(vm, mal_value_to_object(s->socket), "isSessionReused", 0, http_socket_session_reused);
        http_define(vm, s->socket, "encrypted", mal_value_new_boolean(true));
        http_define(vm, s->socket, "servername", mal_value_new_null());
    }
    http_define(vm, s->socket, "connecting", mal_value_new_boolean(true));
    http_define(vm, s->socket, "readyState", http_ascii_value(vm, "opening", 7));
    MalObject *facade = mal_value_to_object(s->socket);
    mal_intrinsic_define_method_n(vm, facade, "write", 3, http_socket_write);
    mal_intrinsic_define_method_n(vm, facade, "ref", 0, http_socket_ref);
    mal_intrinsic_define_method_n(vm, facade, "unref", 0, http_socket_unref);
    mal_intrinsic_define_method_n(vm, facade, "setNoDelay", 1, http_socket_no_delay);
    mal_intrinsic_define_method_n(vm, facade, "setKeepAlive", 2, http_socket_keep_alive);
    mal_intrinsic_define_accessor_n(vm, facade, mal_intrinsic_static_string_key(vm, "bytesRead"),
        "get bytesRead", 0, http_socket_bytes_read, nullptr, 0, nullptr, MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_accessor_n(vm, facade, mal_intrinsic_static_string_key(vm, "bytesWritten"),
        "get bytesWritten", 0, http_socket_bytes_written, nullptr, 0, nullptr, MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(s->socket), (const byte *) "destroy", 1, http_agent_socket_destroy);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(s->socket), (const byte *) "setTimeout", 2, http_agent_socket_set_timeout);
    return s;
}

static MalValue http_stream_event(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) nt;
    MalNodeHttpAgentSocket *s = http_agent_socket(vm, receiver);
    if (s == nullptr) return mal_value_new_undefined();
    if (s->stream_idle) {
        http_agent_close_idle(s);
        return mal_value_new_undefined();
    }
    MalNodeHttpClientState *state = http_clients;
    while (state != nullptr && state->assigned != s) state = state->next;
    if (state == nullptr) return mal_value_new_undefined();
    i32 event = mal_value_to_i32(mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0));
    if (event == HTTP_STREAM_ERROR && argc) {
        if (state->destroy_error_queued) return mal_value_new_undefined();
        http_client_cancel(vm, state, args[0]);
        state->destroy_error_queued = true;
        http_emit_error(vm, state->request, args[0]);
    } else if (event == HTTP_STREAM_END || event == HTTP_STREAM_CLOSE) {
        // HTTP owns both halves. Queue the socket close before the parser's terminal
        // notification so the close listener can abort a truncated response.
        if (event == HTTP_STREAM_END && !mal_value_is_truthy(http_agent_field(vm, receiver, "destroyed"))
            && !http_call_method(vm, receiver, "destroy", nullptr, 0)) return mal_value_new_undefined();
        MalHttpStreamEnd end = state->cancelled ? MAL_HTTP_STREAM_END
            : mal_http_client_stream_end(mal_host(vm), state->operation);
        if (end == MAL_HTTP_STREAM_NO_RESPONSE) {
            state->destroy_error_queued = true;
            state->destroy_error = http_client_coded_error(vm, "socket hang up", "ECONNRESET");
            http_emit_error(vm, state->request, state->destroy_error);
        }
        if (end == MAL_HTTP_STREAM_TRUNCATED) state->stream_truncated = true;
        if (event == HTTP_STREAM_CLOSE && (state->destroy_error_queued || state->stream_truncated)) {
            if (state->response_head_seen && !state->response_complete && !state->response_destroyed
                && mal_value_is_nil(state->response_destroy_error)) {
                state->response_destroy_error = http_client_coded_error(vm, "aborted", "ECONNRESET");
                http_incoming_mark_destroyed(vm, state->response, state->response_destroy_error);
                http_incoming_abort(vm, state->response);
            }
            http_put(vm, state->request, "destroyed", mal_value_new_boolean(true));
            http_outgoing_emit_close(vm, state->request);
        }
    } else if (!state->cancelled && event == HTTP_STREAM_DATA && argc) {
        byte *bytes;
        usize length;
        if (!http_write_chunk(vm, args, argc, &bytes, &length, nullptr)) return mal_value_new_undefined();
        mal_http_client_stream_input(mal_host(vm), state->operation, bytes, length);
        if (!state->stream_paused && mal_http_client_stream_blocked(mal_host(vm), state->operation)) {
            state->stream_paused = true;
            http_call_method(vm, receiver, "pause", nullptr, 0);
        }
    }
    return mal_value_new_undefined();
}

static bool http_stream_listen(MalNodeHttpAgentSocket *s) {
    MalVm *vm = s->vm;
    for (i32 i = 0; i < HTTP_STREAM_EVENTS; i++) {
        const char *name = http_stream_events[i];
        MalValue kind = mal_value_from_i32(i);
        s->listeners[i] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_static_ascii(vm, (const byte *) name), http_stream_event, &kind, 1));
        MalValue on[] = {http_ascii_value(vm, name, strlen(name)), s->listeners[i]};
        if (!http_call_method(vm, s->socket, "on", on, 2)) return false;
    }
    return true;
}

static bool http_agent_attach(MalNodeHttpClientState *state, MalNodeHttpAgentSocket *s, bool handoff, MalValue supplied) {
    MalVm *vm = state->vm;
    MalTlsClientOptions tls_options = {
        .cert_pem = (const byte *) state->cert, .cert_pem_length = state->cert_len,
        .key_pem = (const byte *) state->key, .key_pem_length = state->key_len,
        .omit_sni = state->server_name == nullptr,
        .node_identity = state->secure, .agent_sessions = state->sessions != nullptr,
    };
    MalTlsPolicy policy;
    if (state->tls_policy != nullptr
        && mal_node_tls_policy_decode((const byte *) state->tls_policy, state->tls_policy_len, &policy))
        tls_options.policy = &policy;
    if (state->sessions != nullptr && !state->request_identity && s == nullptr) {
        tls_options.previous = state->sessions->lookup(vm, state->agent, state->name, state->identity_checker,
            &state->cached_identity_verified);
    }
    double delay = http_agent_number(vm, state->agent, "keepAliveMsecs");
    int tls_status = MAL_TLS_STATUS_OK;
    MalHttpAgentConnect options = {.tls_status = &tls_status, .host_name = state->host, .insecure = state->insecure, .local_address = state->local_address,
        .server_name = state->server_name, .port = state->port, .ca = (const byte *) state->ca, .ca_length = state->ca_len, .tls_options = &tls_options,
        .timeout_ms = http_timer_delay(state->timeout_ms), .attempt_timeout_ms = state->connect_options.timeout_ms,
        .keep_alive_msecs = delay >= 0 && delay <= UINT32_MAX ? (u32) delay : 0,
        .keep_alive = state->tcp_keep_alive, .head_request = strcmp(state->method, "HEAD") == 0,
        .connect_request = strcmp(state->method, "CONNECT") == 0,
        .max_header_size = state->max_header_size, .idle = s == nullptr ? nullptr : s->idle};
    options.supplied_stream = (s != nullptr && s->supplied) || !mal_value_is_undefined(supplied);
    MalHttpAgentConnectFn *connect = options.supplied_stream ? mal_http_agent_connect : state->connect;
    if (options.supplied_stream) options.timeout_ms = 0;
    bool reused;
    MalHostHandle operation;
    if (!connect(mal_host(vm), &options, &operation, &reused)) {
        if (tls_status != MAL_TLS_STATUS_OK && mal_node_tls_throw_credential_error(vm, tls_status)) return false;
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Failed to start HTTP request");
        return false;
    }
    state->operation = operation;
    if (s != nullptr && s->supplied) reused = true;
    if (s != nullptr && !reused) { http_agent_forget(s); s = nullptr; }
    if (s == nullptr) {
        s = http_agent_new_socket(state, supplied);
        if (s == nullptr) return false;
    } else {
        http_agent_remove(vm, s->agent, "freeSockets", s->name, s->socket);
        if (s->timeout_id >= 0) mal_host_clear_timeout(vm, s->timeout_id);
        s->timeout_id = -1;
        mal_http_agent_idle_free(s->idle);
        s->idle = nullptr;
        s->stream_idle = false;
    }
    state->assigned = s;
    if (!s->supplied) mal_http_agent_socket_bind(mal_host(vm), operation, &s->transport);
    if (!s->supplied && !reused && state->sessions != nullptr && !state->request_identity
        && !state->sessions->listen(vm, s->socket, state->agent, state->name)) return false;
    http_agent_add(vm, s->agent, "sockets", s->name, s->socket);
    if (state->queued) {
        http_agent_remove(vm, state->agent, "requests", state->name, state->request);
        http_agent_unqueue(state);
    }
    http_define(vm, state->request, "reusedSocket", mal_value_new_boolean(reused && !handoff));
    if (handoff && reused && state->agent_timeout) {
        state->timeout_ms = 0;
        mal_http_client_set_timeout(mal_host(vm), operation, 0);
    }
    if (reused && !handoff && mal_value_is_callable(http_agent_field(vm, s->socket, "ref")))
        http_call_method(vm, s->socket, "ref", nullptr, 0);
    if (s->supplied) {
        if (!reused && !http_stream_listen(s)) return false;
        if ((state->has_timeout || reused) && mal_value_is_callable(http_agent_field(vm, s->socket, "setTimeout"))) {
            MalValue timeout = mal_value_from_f64(state->timeout_ms);
            http_call_method(vm, s->socket, "setTimeout", &timeout, 1);
        }
    } else if (state->has_timeout || reused) http_define(vm, s->socket, "timeout", mal_value_from_f64(state->timeout_ms));
    http_enqueue_destroy_task(vm, "assignSocket", http_agent_publish_socket, &state->request, 1);
    if (!s->supplied) state->lookup_callback = mal_node_http_lookup(vm, state->host, state->port, operation, &state->connect_options);
    return true;
}

static MalValue http_client_on_socket(MalVm *vm, MalValue request, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    MalNodeHttpClientState *state = http_client_state(request);
    MalValue socket = argc ? args[0] : mal_value_new_undefined();
    if (state == nullptr || state->cancelled) {
        if (mal_value_is_object(socket)) http_call_method(vm, socket, "destroy", nullptr, 0);
    } else if (argc > 1 && mal_value_is_truthy(args[1])) {
        state->factory_error = true;
        http_client_cancel(vm, state, args[1]);
        http_enqueue_destroy_task(vm, "connectionError", http_client_destroy_unstarted, &request, 1);
    } else if (!mal_value_is_object(socket)) {
        mal_node_throw_invalid_arg_type(vm, "socket", "a Duplex stream", socket);
    } else if (state->assigned == nullptr && !http_agent_attach(state, nullptr, false, socket)) {
        http_client_cancel(vm, state, vm->completion.value);
    }
    return mal_value_new_undefined();
}

static MalValue http_factory_created(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) receiver; (void) nt;
    MalNativeFunctionObject *callback = mal_value_to_native_function_object(callee);
    MalValue request = mal_native_function_object_get_slot(callback, 0);
    if (mal_value_is_undefined(request)) return mal_value_new_undefined();
    mal_native_function_object_set_slot(callback, 0, mal_value_new_undefined());
    MalValue socket = argc > 1 ? args[1] : mal_value_new_undefined();
    MalValue assign[] = {socket, argc > 0 ? args[0] : mal_value_new_undefined()};
    return http_client_on_socket(vm, request, assign, 2, nt, callee);
}

static MalValue http_agent_create_connection(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) nt;
    MalValue connect = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    return mal_vm_call_value(vm, connect, receiver, args, argc).value;
}

bool mal_node_http_default_factory(MalValue factory, bool secure) {
    return http_native_is(factory, http_agent_create_connection)
        && mal_native_function_object_get_slot(mal_value_to_native_function_object(factory), 1) == mal_value_new_boolean(secure);
}

void mal_node_http_install_connection_factory(MalVm *vm, MalObject *prototype, bool secure) {
    MalValue module = vm->intrinsics[secure ? MAL_INTRINSIC_NODE_TLS_MODULE : MAL_INTRINSIC_NODE_NET_MODULE];
    MalValue slots[] = {http_agent_field(vm, module, "connect"), mal_value_new_boolean(secure)};
    MalValue method = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, "createConnection"), http_agent_create_connection, slots, 2));
    mal_intrinsic_define_data(vm, prototype, (const byte *) "createConnection", method, HTTP_VISIBLE);
}

static bool http_factory_servername(MalNodeHttpClientState *state) {
    MalVm *vm = state->vm;
    MalValue options = state->connection_options;
    MalValue explicit = http_agent_field(vm, options, "servername");
    if (mal_value_is_string(explicit) || mal_value_is_truthy(explicit)) return true;
    MalArrayObject *headers = http_outgoing_headers(vm, state->request);
    i64 index = http_outgoing_header_byte_index(headers, "host", 4, HTTP_OUTGOING_ENTRIES);
    MalValue header = index < 0 ? mal_value_new_undefined() : http_outgoing_slot(headers, (u32) index + 1);
    bool from_header = mal_value_is_truthy(header);
    if (from_header && !mal_value_is_string(header)) {
        mal_node_throw_invalid_arg_type(vm, "options.headers.host", "of type string", header);
        return false;
    }
    MalValue host = from_header ? header : http_agent_field(vm, options, "host");
    char *text;
    usize length;
    if (!http_client_ascii_string(vm, host, &text, &length)) return false;
    char *name = text;
    if (from_header && name[0] == '[') {
        char *end = strchr(name, ']');
        if (end != nullptr) { name++; *end = 0; }
    } else if (from_header) {
        char *port = strchr(name, ':');
        if (port != nullptr) *port = 0;
    }
    struct sockaddr_storage address;
    socklen_t address_length;
    bool numeric = mal_net_parse_ip(name, 0, &address, &address_length);
    http_define(vm, options, "servername", http_ascii_value(vm, name, numeric ? 0 : strlen(name)));
    free(text);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

static MalValue http_agent_created_once(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) receiver; (void) nt;
    MalNativeFunctionObject *wrapper = mal_value_to_native_function_object(callee);
    MalValue callback = mal_native_function_object_get_slot(wrapper, 0);
    if (!mal_value_is_undefined(callback)) {
        MalRootSpan root;
        mal_gc_root(&root, &callback, 1);
        mal_native_function_object_set_slot(wrapper, 0, mal_value_new_undefined());
        mal_vm_call_value(vm, callback, mal_value_new_undefined(), args, argc);
        mal_gc_unroot(&root);
    }
    return mal_value_new_undefined();
}

static MalValue http_agent_create_socket(MalVm *vm, MalValue agent, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    MalValue undefined = mal_value_new_undefined();
    if (argc < 3 || !mal_value_is_callable(args[2])) {
        mal_node_throw_invalid_arg_type(vm, "callback", "a function", argc < 3 ? undefined : args[2]);
        return undefined;
    }
    MalValue call[] = {undefined, undefined, undefined, undefined};
    MalRootSpan root;
    mal_gc_root(&root, call, countof(call));
    call[0] = mal_vm_op_clone_object(vm, args[1], 0);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    mal_vm_op_merge_data_properties(vm, call[0], http_agent_field(vm, agent, "options"));
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    MalValue path = http_agent_field(vm, call[0], "socketPath");
    if (mal_value_is_truthy(path)) http_define(vm, call[0], "path", path);
    call[2] = http_agent_field(vm, agent, "getName");
    MalCompletion name = mal_vm_call_value(vm, call[2], agent, call, 1);
    if (name.kind == MAL_COMPLETION_THROW) goto done;
    http_define(vm, call[0], "_agentKey", name.value);
    http_define(vm, call[0], "encoding", mal_value_new_null());
    if (mal_value_is_truthy(http_agent_field(vm, agent, "keepAlive"))) {
        http_define(vm, call[0], "keepAlive", mal_value_new_boolean(true));
        http_define(vm, call[0], "keepAliveInitialDelay", http_agent_field(vm, agent, "keepAliveMsecs"));
    }
    call[1] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, "oncreate"), http_agent_created_once, args + 2, 1));
    call[2] = http_agent_field(vm, agent, "createConnection");
    MalCompletion socket = mal_vm_call_value(vm, call[2], agent, call, 2);
    if (socket.kind != MAL_COMPLETION_THROW && mal_value_is_truthy(socket.value)) {
        call[2] = mal_value_new_null();
        call[3] = socket.value;
        http_agent_created_once(vm, agent, call + 2, 2, undefined, call[1]);
    }
done:
    mal_gc_unroot(&root);
    return undefined;
}

static bool http_agent_assign(MalNodeHttpClientState *state, MalNodeHttpAgentSocket *s, bool handoff) {
    MalVm *vm = state->vm;
    // A replacement TLS factory owns the trust policy for any new handshake. A host socket
    // can fall back to a new connection during attach if its idle transport is no longer clean.
    if (s != nullptr && !s->supplied && state->secure && state->verify_peer == nullptr) {
        http_agent_forget(s);
        s = nullptr;
    }
    if (s != nullptr) return http_agent_attach(state, s, handoff, mal_value_new_undefined());
    MalValue create_socket = http_agent_field(vm, state->agent, "createSocket");
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    bool use_hook = mal_value_is_object(state->agent)
        && (state->custom_admission || !http_native_is(create_socket, http_agent_create_socket));
    if (!use_hook && mal_value_is_undefined(state->factory))
        return http_agent_attach(state, nullptr, handoff, mal_value_new_undefined());
    if (state->queued) {
        http_agent_remove(vm, state->agent, "requests", state->name, state->request);
        http_agent_unqueue(state);
    }
    MalValue options = state->connection_options;
    if (use_hook) {
        MalValue args[] = {state->request, options, mal_value_new_undefined(), create_socket};
        MalRootSpan root;
        mal_gc_root(&root, args, countof(args));
        if (http_factory_servername(state)) {
            args[2] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
                &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                mal_intrinsic_ascii(vm, "onSocket"), http_factory_created, &state->request, 1));
            mal_vm_call_value(vm, args[3], state->agent, args, 3);
        }
        mal_gc_unroot(&root);
        return vm->completion.kind != MAL_COMPLETION_THROW;
    }
    MalValue socket_path = http_agent_field(vm, options, "socketPath");
    if (mal_value_is_truthy(socket_path)) http_define(vm, options, "path", socket_path);
    if (mal_value_is_object(state->agent)) {
        if (!http_factory_servername(state)) return false;
        http_define(vm, options, "encoding", mal_value_new_null());
        http_define(vm, options, "_agentKey", state->name);
        if (state->tcp_keep_alive) {
            http_define(vm, options, "keepAlive", mal_value_new_boolean(true));
            http_define(vm, options, "keepAliveInitialDelay", http_agent_field(vm, state->agent, "keepAliveMsecs"));
        }
    } else if (!mal_value_is_truthy(socket_path) && mal_value_is_truthy(http_agent_field(vm, options, "path"))) {
        http_define(vm, options, "path", mal_value_new_undefined());
    }
    MalValue args[] = {options, mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, "oncreate"), http_factory_created, &state->request, 1))};
    MalRootSpan root;
    mal_gc_root(&root, args, 2);
    MalCompletion result = mal_vm_call_value(vm, state->factory,
        mal_value_is_nil(state->agent) ? options : state->agent, args, 2);
    if (result.kind == MAL_COMPLETION_THROW && mal_value_is_nil(state->agent)) {
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        http_factory_created(vm, options, &result.value, 1, mal_value_new_undefined(), args[1]);
    } else if (result.kind != MAL_COMPLETION_THROW && mal_value_is_truthy(result.value)) {
        MalValue returned[] = {mal_value_new_null(), result.value};
        MalRootSpan socket_root;
        mal_gc_root(&socket_root, returned, 2);
        http_factory_created(vm, options, returned, 2, mal_value_new_undefined(), args[1]);
        mal_gc_unroot(&socket_root);
    }
    mal_gc_unroot(&root);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

static bool http_agent_admit(MalNodeHttpClientState *state, bool handoff) {
    MalVm *vm = state->vm;
    MalValue agent = state->agent, name = state->name;
    if (mal_value_is_nil(agent)) return http_agent_assign(state, nullptr, false);
    MalArrayObject *free_sockets = http_agent_bucket(vm, agent, "freeSockets", name, false);
    u32 free_count = free_sockets == nullptr ? 0 : mal_array_object_length(free_sockets);
    while (free_count > 0) {
        MalValue scheduling = http_agent_data(vm, agent, "scheduling");
        bool fifo = mal_value_is_string(scheduling) && mal_string_equals_ascii(mal_value_to_string(scheduling), "fifo");
        MalNodeHttpAgentSocket *s = http_agent_socket(vm, http_outgoing_slot(free_sockets, fifo ? 0 : free_count - 1));
        if (s == nullptr || (s->idle == nullptr && !s->stream_idle) || s->agent != agent || !mal_ops_same_value(s->name, name)) break;
        if (s->stream_idle ? !mal_value_is_truthy(http_agent_data(vm, s->socket, "destroyed"))
                           : !mal_http_agent_idle_closed(s->idle)) return http_agent_assign(state, s, handoff);
        http_agent_forget(s);
        free_sockets = http_agent_bucket(vm, agent, "freeSockets", name, false);
        free_count = free_sockets == nullptr ? 0 : mal_array_object_length(free_sockets);
    }
    if (http_agent_count(vm, agent, "sockets", name) + free_count < http_agent_number(vm, agent, "maxSockets")
        && http_agent_number(vm, agent, "totalSocketCount") < http_agent_number(vm, agent, "maxTotalSockets"))
        return http_agent_assign(state, nullptr, false);
    if (!state->queued) {
        state->queued = true;
        if (http_queued_tail == nullptr) http_queued_clients = state;
        else http_queued_tail->queue_next = state;
        http_queued_tail = state;
        http_agent_bucket(vm, agent, "sockets", name, true);
        http_agent_add(vm, agent, "requests", name, state->request);
    }
    return true;
}

static MalValue http_request_pool_key(MalVm *vm, MalValue name, u64 identity) {
    if (identity == 0) return name;
    // A request-level checker must see a new handshake even when the Agent has an idle socket.
    MalString *base;
    if (!mal_vm_to_string(vm, name, &base)) return mal_value_new_undefined();
    char suffix[32];
    snprintf(suffix, sizeof suffix, ":%llu", (unsigned long long)identity);
    MalTextBuffer key = {.heap = &vm->heap};
    mal_text_buffer_append_string(&key, base);
    mal_text_buffer_append_ascii(&key, (const byte *)suffix);
    MalString *result = mal_text_buffer_finish(&vm->heap, &key);
    if (result != nullptr) return mal_value_from_string(result);
    mal_vm_throw_allocation_error(vm);
    return mal_value_new_undefined();
}

static MalValue http_agent_add_request(MalVm *vm, MalValue agent, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    MalValue undefined = mal_value_new_undefined();
    MalNodeHttpClientState *state = argc > 0 ? http_client_state(args[0]) : nullptr;
    if (state == nullptr || argc < 2 || !mal_value_is_object(args[1])) {
        mal_node_throw_invalid_arg_type(vm, "req", "a ClientRequest with connection options", argc ? args[0] : undefined);
        return undefined;
    }
    if (state->operation || state->queued || state->cancelled) return undefined;
    state->agent = agent;
    state->custom_admission = true;
    MalValue options = mal_vm_op_clone_object(vm, args[1], 0);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return undefined;
    state->connection_options = options;
    mal_vm_op_merge_data_properties(vm, options, http_agent_field(vm, agent, "options"));
    if (vm->completion.kind == MAL_COMPLETION_THROW) return undefined;
    MalValue socket_path = http_agent_field(vm, options, "socketPath");
    if (mal_value_is_truthy(socket_path)) http_define(vm, options, "path", socket_path);
    if (state->secure && !http_factory_servername(state)) return undefined;
    MalValue get_name = http_agent_field(vm, agent, "getName");
    MalCompletion name = mal_vm_call_value(vm, get_name, agent, &options, 1);
    if (name.kind != MAL_COMPLETION_THROW) {
        state->name = http_request_pool_key(vm, name.value, state->request_identity);
        if (vm->completion.kind != MAL_COMPLETION_THROW) http_agent_admit(state, false);
    }
    return undefined;
}

static MalNodeHttpClientState *http_agent_waiter(MalVm *vm, MalValue agent, MalValue name, bool same_name) {
    MalNodeHttpClientState *next;
    for (MalNodeHttpClientState *state = http_queued_clients; state != nullptr; state = next) {
        next = state->queue_next;
        if (state->vm != vm || state->agent != agent || (same_name && !mal_ops_same_value(state->name, name))) continue;
        if (!state->cancelled) return state;
        http_agent_remove(vm, agent, "requests", state->name, state->request);
        http_agent_unqueue(state);
        state->terminal_pending = true;
        http_enqueue_destroy_task(vm, "requestDestroy", http_client_destroy_unstarted, &state->request, 1);
    }
    return nullptr;
}


static void http_agent_fail_waiter(MalNodeHttpClientState *state) {
    MalVm *vm = state->vm;
    MalValue error = vm->completion.value;
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    http_client_cancel(vm, state, error);
}

static void http_agent_service_queue(MalVm *vm, MalValue agent, MalValue first_name) {
    MalNodeHttpClientState *state = http_agent_waiter(vm, agent, first_name, true);
    if (state == nullptr) state = http_agent_waiter(vm, agent, first_name, false);
    if (state != nullptr && !http_agent_admit(state, true)) http_agent_fail_waiter(state);
}

static bool http_agent_idle_timeout(MalNodeHttpClientState *state, double *timeout) {
    MalVm *vm = state->vm;
    MalValue hint = http_agent_data(vm, http_agent_data(vm, state->response, "headers"), "keep-alive");
    if (!mal_value_is_string(hint)) return true;
    MalString *value = mal_value_to_string(hint);
    const char prefix[] = "timeout=";
    usize start = sizeof(prefix) - 1;
    if (value->length <= start) return true;
    for (usize i = 0; i < start; i++) {
        if (mal_string_code_unit_at(value, i) != (u8) prefix[i]) return true;
    }
    double seconds = 0;
    usize i = start;
    for (; i < value->length; i++) {
        c16 ch = mal_string_code_unit_at(value, i);
        if (ch < '0' || ch > '9') break;
        seconds = seconds * 10 + ch - '0';
    }
    if (i == start) return true;
    double limit = seconds * 1000 - http_agent_number(vm, state->agent, "agentKeepAliveTimeoutBuffer");
    if (limit <= 0) return false;
    if (limit < *timeout) *timeout = limit;
    return true;
}

static void http_agent_emit_free(MalNodeHttpClientState *state, MalValue socket) {
    MalValue args[] = {http_ascii_value(state->vm, "free", 4), socket, state->connection_options};
    http_call_method(state->vm, state->agent, "emit", args, countof(args));
}


/* Node's req.shouldKeepAlive once the response is in: both messages allow another exchange. */
static bool http_client_persistent(const MalNodeHttpClientState *state) {
    return state->wire_keep_alive && state->response_keep_alive;
}

static void http_agent_release(MalNodeHttpClientState *state) {
    if (!state->response_complete || !state->consumed || !state->upload_complete || state->cancelled || state->released) return;
    MalVm *vm = state->vm;
    MalNodeHttpAgentSocket *s = state->assigned;
    MalValue agent = s->agent, name = s->name;
    state->released = true;
    http_put(vm, state->request, "destroyed", mal_value_new_boolean(true));
    http_outgoing_emit_close(vm, state->request);
    MalNodeHttpClientState *waiting = http_agent_waiter(vm, agent, name, true);
    bool retain = waiting || (mal_value_is_truthy(http_agent_data(vm, agent, "keepAlive"))
        && http_agent_count(vm, agent, "freeSockets", name) < http_agent_number(vm, agent, "maxFreeSockets")
        && http_agent_number(vm, agent, "totalSocketCount") <= http_agent_number(vm, agent, "maxTotalSockets")
        && http_agent_count(vm, agent, "freeSockets", name) + http_agent_count(vm, agent, "sockets", name)
            <= http_agent_number(vm, agent, "maxSockets"));
    MalValue socket = s->socket;
    bool eligible = !state->request_identity && http_client_persistent(state)
        && !mal_value_is_truthy(http_agent_data(vm, socket, "destroyed"));
    MalValue agent_options = http_agent_data(vm, agent, "options");
    double timeout = http_agent_number(vm, agent_options, "timeout");
    if (!waiting && retain) retain = http_agent_idle_timeout(state, &timeout);
    bool keep_stream = s->supplied && retain && eligible && mal_http_client_stream_reusable(mal_host(vm), state->operation);
    MalHttpClientIdle *idle = mal_http_agent_release(mal_host(vm), state->operation, !s->supplied && retain && eligible, http_agent_idle_closed);
    state->assigned = nullptr;
    if (idle == nullptr && !keep_stream) {
        http_agent_forget(s);
        http_agent_service_queue(vm, agent, name);
        if (eligible && !mal_value_is_nil(agent)) http_agent_emit_free(state, socket);
        return;
    }
    http_agent_remove(vm, agent, "sockets", name, socket);
    s->idle = idle;
    s->stream_idle = keep_stream;
    http_agent_add(vm, agent, "freeSockets", name, socket);
    http_agent_arm_idle(s, timeout);
    if (!keep_stream) http_define(vm, socket, "timeout", mal_value_from_f64(timeout > 0 ? timeout : 0));
    if (waiting == nullptr) {
        MalValue keep_alive[] = {mal_value_new_boolean(true), http_agent_field(vm, agent, "keepAliveMsecs")};
        MalRootSpan keep_root;
        mal_gc_root(&keep_root, keep_alive, countof(keep_alive));
        if (mal_value_is_callable(http_agent_field(vm, socket, "setKeepAlive")))
            http_call_method(vm, socket, "setKeepAlive", keep_alive, 2);
        mal_gc_unroot(&keep_root);
        if (mal_value_is_callable(http_agent_field(vm, socket, "unref")))
            http_call_method(vm, socket, "unref", nullptr, 0);
    }
    if (waiting != nullptr) {
        if (!http_agent_assign(waiting, s, true)) http_agent_fail_waiter(waiting);
    } else {
        /* Node wakes another origin when a socket leaves the active set. Its idle
         * connection still counts until a later release enforces maxTotalSockets. */
        MalNodeHttpClientState *other = http_agent_waiter(vm, agent, name, false);
        if (other != nullptr && http_agent_count(vm, agent, "sockets", other->name) == 0) {
            if (http_agent_assign(other, nullptr, false)) {
                if (other->assigned != nullptr) http_agent_emit_free(other, other->assigned->socket);
            } else http_agent_fail_waiter(other);
        }
    }
    http_agent_emit_free(state, socket);
}

static void http_agent_release_job(MalVm *vm, void *deferred, MalValue request, bool is_reject) {
    (void) is_reject;
    MalNodeHttpClientState *state = http_client_state(request);
    if (state == nullptr) return;
    // Without another exchange Node closes the request with its socket, and the response
    // closes a tick before that.
    if (deferred == nullptr && !http_client_persistent(state))
        mal_vm_enqueue_next_tick_job(vm, http_agent_release_job, state, request);
    else
        http_agent_release(state);
}

static MalValue http_agent_response_end(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    MalNodeHttpClientState *state = http_client_response_state(receiver);
    if (state != nullptr) {
        http_client_detach_signal(state);
        if (!mal_value_is_undefined(state->timeout_listener) && state->assigned != nullptr) {
            MalValue remove[] = {http_ascii_value(vm, "timeout", 7), state->timeout_listener};
            http_call_method(vm, state->assigned->socket, "removeListener", remove, 2);
        }
        state->consumed = true;
        if (state->upload_complete && !state->cancelled && http_client_persistent(state)) {
            // The agent owns the socket from here, so the exchange lets go of it.
            http_put(vm, state->request, "destroyed", mal_value_new_boolean(true));
            http_define(vm, receiver, "socket", mal_value_new_null());
        }
        mal_vm_enqueue_next_tick_job(vm, http_agent_release_job, nullptr, state->request);
    }
    return mal_value_new_undefined();
}

static MalValue http_client_apply_timeout(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) nt;
    MalValue timeout = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalValue socket = argc == 0 ? receiver : args[0];
    if (mal_value_is_truthy(http_agent_data(vm, socket, "connecting"))) {
        http_once(vm, socket, "connect", callee);
    } else {
        http_call_method(vm, socket, "setTimeout", &timeout, 1);
    }
    return mal_value_new_undefined();
}

static MalValue http_client_set_timeout(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    MalNodeHttpClientState *state = http_client_state(receiver);
    if (state == nullptr || state->consumed) return receiver;
    f64 timeout;
    if (!http_client_timeout_ms(vm, argc > 0 ? args[0] : mal_value_new_undefined(), "msecs", &timeout))
        return mal_value_new_undefined();
    if (argc > 1 && mal_value_is_truthy(args[1]) && !http_once(vm, receiver, "timeout", args[1]))
        return mal_value_new_undefined();
    http_client_listen_timeout(state);
    MalValue duration = mal_value_from_f64(timeout);
    if (state->socket_published && !mal_value_is_truthy(http_agent_data(vm, state->assigned->socket, "connecting"))) {
        http_call_method(vm, state->assigned->socket, "setTimeout", &duration, 1);
        return receiver;
    }
    MalValue apply = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]), mal_intrinsic_ascii(vm, "setSocketTimeout"),
        http_client_apply_timeout, &duration, 1));
    if (state->socket_published) http_once(vm, state->assigned->socket, "connect", apply);
    else http_once(vm, receiver, "socket", apply);
    return receiver;
}

/* The 'socket' listener http_client_socket_method leaves. */
static __attribute__((cold)) MalValue http_client_apply_to_socket(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) receiver; (void) nt;
    if (argc == 0) return mal_value_new_undefined();
    const MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    MalValue options[] = {
        mal_native_function_object_get_slot(function, 1), mal_native_function_object_get_slot(function, 2),
    };
    bool keep_alive = mal_value_is_truthy(mal_native_function_object_get_slot(function, 0));
    http_call_method(vm, args[0], keep_alive ? "setKeepAlive" : "setNoDelay", options, keep_alive ? 2 : 1);
    return mal_value_new_undefined();
}

/* Calls setNoDelay(option) or setKeepAlive(option, delay) on the request's socket, as soon as
 * it has one: unlike setTimeout(), these don't wait until the socket is connected. */
static __attribute__((cold)) void http_client_socket_method(
    MalVm *vm, MalValue request, bool keep_alive, MalValue option, MalValue delay) {
    MalNodeHttpClientState *state = http_client_state(request);
    if (state == nullptr || state->consumed) return;
    MalValue slots[] = {mal_value_new_boolean(keep_alive), option, delay};
    MalValue apply = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]), mal_intrinsic_ascii(vm, "onSocket"),
        http_client_apply_to_socket, slots, countof(slots)));
    if (state->socket_published && state->assigned != nullptr)
        (void) mal_vm_call_value(vm, apply, request, &state->assigned->socket, 1);
    else http_once(vm, request, "socket", apply);
}

static MalValue http_client_set_no_delay(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    http_client_socket_method(vm, receiver, false,
        argc > 0 ? args[0] : mal_value_new_undefined(), mal_value_new_undefined());
    return mal_value_new_undefined();
}

static MalValue http_client_set_socket_keep_alive(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    http_client_socket_method(vm, receiver, true,
        argc > 0 ? args[0] : mal_value_new_undefined(), argc > 1 ? args[1] : mal_value_new_undefined());
    return mal_value_new_undefined();
}

static void http_client_emit_abort(MalVm *vm, void *data, MalValue request, bool is_reject) {
    (void) data; (void) is_reject;
    http_emit(vm, request, "abort");
}

static MalValue http_client_abort(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc;
    if (mal_value_is_truthy(http_agent_data(vm, receiver, "aborted"))) return mal_value_new_undefined();
    http_define(vm, receiver, "aborted", mal_value_new_boolean(true));
    MalNodeHttpClientState *state = http_client_state(receiver);
    if (state != nullptr) state->aborted = true;
    mal_vm_enqueue_next_tick_job(vm, http_client_emit_abort, nullptr, receiver);
    http_client_destroy(vm, receiver, nullptr, 0, new_target, callee);
    return mal_value_new_undefined();
}

static MalValue http_client_end(
    MalVm *vm, MalNodeHttpClientState *state, const MalValue *args, i32 argc) {
    MalValue receiver = state->request;
    if (state->cancelled) {
        http_define(vm, receiver, "finished", mal_value_new_boolean(true));
        http_define(vm, receiver, "writableEnded", mal_value_new_boolean(true));
        return receiver;
    }
    bool sole_callback = argc == 1 && mal_value_is_callable(args[0]);
    MalValue callback = http_body_callback(args, argc);
    // Node's end() without a chunk on an ended message only queues its callback.
    if (state->ended && !(argc > 0 && !sole_callback && mal_value_is_truthy(args[0]))) {
        if (mal_value_is_undefined(callback)) return receiver;
        if (state->upload_complete) http_end_callback_after_finish(vm, callback);
        else (void) http_end_callback_queue(vm, &state->end_callbacks, callback);
        return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : receiver;
    }
    if (state->ending || state->ended) {
        http_refuse_late_write(vm, receiver, callback);
        return receiver;
    }
    state->ending = true;
    byte *bytes;
    usize length;
    MalArrayBufferStoreLease *store = nullptr;
    if (argc > 0 && !sole_callback && !mal_value_is_null(args[0])
        && !mal_value_is_undefined(args[0])) {
        if (!http_write_chunk(vm, args, argc, &bytes, &length,
                http_client_has_plain_socket(state) ? &store : nullptr)) {
            state->ending = false;
            return mal_value_new_undefined();
        }
    } else {
        bytes = malloc(1);
        length = 0;
        if (bytes == nullptr) {
            state->ending = false;
            mal_vm_throw_allocation_error(vm);
            return mal_value_new_undefined();
        }
    }
    bool fresh = !state->headers_committed && state->write_head == nullptr;
    MalNodeHttpResponseWrite *previous_tail = state->write_tail;
    if (!http_client_enqueue(
            vm, state, bytes, length, store, mal_value_new_undefined(), true)) {
        state->ending = false;
        return mal_value_new_undefined();
    }
    if (!http_client_start_request(
            vm, state, nullptr, fresh ? (i64) length : -1, !fresh)
        || !http_body_length_admit(vm, receiver, &state->body_length, length, true)) {
        http_client_rollback_enqueue(state, previous_tail);
        state->ending = false;
        return mal_value_new_undefined();
    }
    if (!mal_value_is_undefined(callback)
        && !http_end_callback_queue(vm, &state->end_callbacks, callback)) {
        http_client_cancel(vm, state, vm->completion.value);
        state->ending = false;
        return mal_value_new_undefined();
    }
    // A cork group takes the final chunk into its frame.
    if (state->request_chunked) {
        state->unsent_frame_bytes += HTTP_LAST_CHUNK_BYTES;
        if (state->cork_start == nullptr) state->unsent_frame_bytes += http_chunk_frame_bytes(length);
    }
    // end() uncorks fully, as Node's does.
    state->corked = 0;
    http_client_uncork(state);
    if (!http_client_pump(vm, state)) {
        state->ending = false;
        return mal_value_new_undefined();
    }
    state->ended = true;
    http_define(vm, receiver, "finished", mal_value_new_boolean(true));
    http_define(vm, receiver, "writableEnded", mal_value_new_boolean(true));
    return receiver;
}

static void http_response_retire_segments(MalNodeHttpRequestState *state) {
    while (state->segment_count > 0 && state->segments[state->segment_first].token <= state->ready_write_token) {
        MalNodeHttpResponseSegment *segment = &state->segments[state->segment_first];
        state->segment_bytes -= segment->bytes;
        state->acknowledged_writes += segment->entries;
        state->segment_first = (u8) ((state->segment_first + 1) % HTTP_RESPONSE_SEGMENTS);
        state->segment_count--;
        state->acknowledged = true;
    }
}

/* The transport sent the segments up to `token`. Their room goes to the unsent writes at
 * once, so the socket keeps its write interest while the response has bytes left, as
 * libuv holds a whole Node write; a peer's reset then reaches the write as it does in
 * Node. Completing the sent writes waits for their JavaScript turn. */
static void http_response_write_ready(void *data, u64 token) {
    MalNodeHttpRequestState *state = data;
    state->ready_write_token = token;
    http_response_retire_segments(state);
    (void) http_response_pump_segments(state, false);
    state->write_ready_pending = true;
    http_request_schedule_write(state);
}

static bool http_outgoing_content_length(
    MalVm *vm, MalArrayObject *record, i64 *out) {
    i64 index = http_outgoing_header_byte_index(record, "content-length", 14, HTTP_OUTGOING_ENTRIES);
    if (index < 0) return false;
    if (http_outgoing_header_byte_index(record, "content-length", 14, (u32) index + 2) >= 0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid content-length header");
        return false;
    }
    byte *bytes;
    usize length;
    if (!http_header_value_bytes(
            vm, http_outgoing_slot(record, (u32) index), http_outgoing_slot(record, (u32) index + 1), &bytes, &length)) {
        return false;
    }
    u64 value = 0;
    bool valid = length > 0;
    for (usize i = 0; valid && i < length; i++) {
        byte digit = bytes[i];
        if (digit < '0' || digit > '9') {
            valid = false;
            break;
        }
        u64 next = (u64) (digit - '0');
        if (value > ((u64) INT64_MAX - next) / 10) {
            valid = false;
            break;
        }
        value = value * 10 + next;
    }
    free(bytes);
    if (!valid) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "Invalid content-length header");
        return false;
    }
    *out = (i64) value;
    return true;
}

typedef struct MalNodeHttpHeadText {
    MalVm *vm;
    // Rooted by the caller.
    MalValue *text;
} MalNodeHttpHeadText;

static void http_response_head_text(void *data, const byte *head, usize length) {
    MalNodeHttpHeadText *sink = data;
    *sink->text = mal_value_from_string(
        mal_string_new_latin1_copy(&sink->vm->heap, (const u8 *) head, length));
}

/* What Node's _storeHeader decides from a response's status and the application's fields. */
typedef struct MalNodeHttpFraming {
    bool bodiless;
    bool chunked;
    /* The connection ends with this response, whatever its own rules say. */
    bool close;
    bool content_length;
    bool transfer_encoding;
    bool connection;
    bool date;
    /* The length the head names, or -1. */
    i64 length;
} MalNodeHttpFraming;

/* `automatic_length` is the length of a body known in full, unless the response is
 * `streaming`. False leaves an exception pending. */
static bool http_response_framing(
    MalVm *vm, MalArrayObject *record, int status, bool head, bool chunked_by_default,
    i64 automatic_length, bool streaming, MalNodeHttpFraming *framing) {
    bool unchunkable = status == 204 || status == 304;
    framing->bodiless = head || unchunkable || status < 200;
    bool has_body = !framing->bodiless;
    i64 explicit_length;
    framing->content_length = http_outgoing_content_length(vm, record, &explicit_length);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    framing->transfer_encoding = http_outgoing_header_byte_index(
        record, "transfer-encoding", 17, HTTP_OUTGOING_ENTRIES) >= 0;
    bool transfer_chunked = framing->transfer_encoding && http_outgoing_transfer_chunked(vm, record);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    framing->connection = http_outgoing_header_byte_index(record, "connection", 10, HTTP_OUTGOING_ENTRIES) >= 0;
    framing->date = http_outgoing_header_byte_index(record, "date", 4, HTTP_OUTGOING_ENTRIES) >= 0;
    bool has_trailer = http_outgoing_header_byte_index(record, "trailer", 7, HTTP_OUTGOING_ENTRIES) >= 0;
    // Node keeps the connection open only for a length or for chunks the peer can take,
    // unless the application named its fate itself, and never after chunks it had to drop.
    framing->close = !framing->connection
        && ((!framing->content_length && !chunked_by_default) || (unchunkable && transfer_chunked));
    framing->chunked = false;
    framing->length = -1;
    if (framing->transfer_encoding) {
        // The application's own coding frames the body. Node keeps the connection
        // open after a body in any other coding too, yet only closing it can end
        // such a body (RFC 9112 section 6.3), so that response ends it here.
        framing->chunked = has_body && transfer_chunked;
        framing->close = framing->close || (has_body && !transfer_chunked);
    } else if (framing->content_length) {
        framing->length = explicit_length;
    } else if (has_body && !chunked_by_default) {
        framing->close = true;
    } else if (has_body && !streaming && !has_trailer) {
        framing->length = automatic_length;
    } else if (has_body) {
        framing->chunked = true;
    }
    if (has_trailer && !framing->chunked && (unchunkable || !transfer_chunked)) http_throw_trailer_invalid(vm);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

static void http_throw_invalid_status(MalVm *vm, MalValue value);

static bool http_response_start_commit(
    MalVm *vm, MalNodeHttpRequestState *state, MalValue receiver,
    MalArrayObject *record, i64 automatic_length, bool streaming) {
    MalValue status_value;
    if (!mal_vm_get_property(
            vm, receiver, mal_intrinsic_static_string_key(vm, (const byte *) "statusCode"),
            &status_value)) {
        return false;
    }
    f64 status_number;
    if (!mal_vm_to_number(vm, status_value, &status_number)
        || !isfinite(status_number) || floor(status_number) != status_number
        || status_number < 100 || status_number > 999) {
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            http_throw_invalid_status(vm, status_value);
        }
        return false;
    }
    bool head = state->method_len == 4 && memcmp(state->method, "HEAD", 4) == 0;
    MalNodeHttpFraming framing;
    if (!http_response_framing(vm, record, (int) status_number, head, state->chunked_by_default,
            automatic_length, streaming, &framing)) return false;
    state->suppress_response_body = framing.bodiless;
    if (framing.close) mal_http_conn_close_after_response(state->conn);
    state->response_chunked = framing.chunked;
    state->body_length = (MalNodeHttpBodyLength) {.declared = framing.bodiless ? -1 : framing.length};

    MalValue status_message_value;
    if (!mal_vm_get_property(
            vm, receiver,
            mal_intrinsic_static_string_key(vm, (const byte *) "statusMessage"),
            &status_message_value)) {
        return false;
    }
    byte *status_message = nullptr;
    const char *reason = http_status_reason((int) status_number);
    if (mal_value_is_nil(status_message_value)) {
        // Node's writeHead, which commits its implicit heads too, records the default.
        http_define(vm, receiver, "statusMessage", mal_value_from_string(
            mal_intrinsic_static_ascii(vm, (const byte *) reason)));
    } else {
        usize status_message_length;
        if (!http_header_value_bytes(
                vm, mal_value_new_undefined(), status_message_value, &status_message,
                &status_message_length)) {
            return false;
        }
        (void) status_message_length;
        reason = (const char *) status_message;
    }
    MalNodeHttpHeaderBlock headers = {0};
    if (!http_outgoing_serialize_headers(vm, record, &headers)) {
        free(status_message);
        free(headers.overflow);
        return false;
    }
    if (http_outgoing_connection_close(vm, record)) mal_http_conn_close_after_response(state->conn);
    MalValue send_date = mal_value_new_undefined();
    if (vm->completion.kind == MAL_COMPLETION_THROW
        || !mal_vm_get_static(vm, receiver, (const byte *) "sendDate", &send_date)) {
        free(status_message);
        free(headers.overflow);
        return false;
    }
    // Node's own fields give way to those the application set.
    mal_http_conn_set_node_head(state->conn, &(MalHttpNodeHead) {
        .date = mal_value_is_truthy(send_date) && !framing.date,
        .content_length = framing.content_length,
        .transfer_encoding = framing.transfer_encoding,
        .connection = framing.connection,
        .keep_alive_timeout_ms = state->keep_alive_timeout_ms,
    });
    mal_http_conn_on_response_complete(state->conn, http_response_complete, state);
    mal_http_conn_on_response_write(
        state->conn, http_response_write_ready, state);
    // Node's `_header`: the head exactly as it went on the wire.
    MalValue head_text = mal_value_new_null();
    MalRootSpan head_root;
    mal_gc_root(&head_root, &head_text, 1);
    MalNodeHttpHeadText sink = {vm, &head_text};
    bool started = mal_http_conn_response_start(
        state->conn, (int) status_number, reason,
        http_block_bytes(&headers), headers.length,
        framing.length, framing.bodiless ? 0 : framing.length,
        framing.chunked, http_response_head_text, &sink);
    free(status_message);
    free(headers.overflow);
    if (!started) {
        mal_gc_unroot(&head_root);
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                           "Failed to start HTTP response");
        return false;
    }
    state->response_in_flight = true;
    state->head_committed = true;
    state->held_head_bytes = mal_value_is_string(head_text) ? mal_string_length(mal_value_to_string(head_text)) : 0;
    http_outgoing_flag(vm, state->response, HTTP_OUTGOING_COMMITTED, true);
    http_define(vm, receiver, "headersSent", mal_value_new_boolean(true));
    http_define(vm, receiver, "_header", head_text);
    mal_gc_unroot(&head_root);
    return true;
}

static bool http_response_start(
    MalVm *vm, MalNodeHttpRequestState *state, MalValue receiver,
    MalArrayObject *record, i64 automatic_length, bool streaming) {
    if (state->response_in_flight) return true;
    if (state->committing_headers) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                           "ServerResponse is not writable");
        return false;
    }
    state->committing_headers = true;
    http_outgoing_flag(vm, state->response, HTTP_OUTGOING_SERIALIZING, true);
    bool started = http_response_start_commit(
        vm, state, receiver, record, automatic_length, streaming);
    state->committing_headers = false;
    http_outgoing_flag(vm, state->response, HTTP_OUTGOING_SERIALIZING, false);
    return started;
}

static void http_throw_invalid_status(MalVm *vm, MalValue value) {
    MalString *string;
    if (!mal_vm_to_string(vm, value, &string)) return;
    usize length;
    byte *text = mal_string_to_utf8(string, &length);
    char *message = text == nullptr ? nullptr : malloc(length + 32);
    if (message == nullptr) {
        free(text);
        mal_vm_throw_allocation_error(vm);
        return;
    }
    snprintf(message, length + 32, "Invalid status code: %.*s", (int) length,
             (const char *) text);
    free(text);
    mal_node_throw_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, message,
                        "ERR_HTTP_INVALID_STATUS_CODE");
    free(message);
}

// ERR_INVALID_ARG_VALUE: `reason` is the sentence before " Received <inspected value>".
static void http_throw_invalid_arg_value(MalVm *vm, const char *reason, MalValue value) {
    MalTextBuffer text = {0};
    mal_text_buffer_append_ascii(&text, (const byte *) reason);
    mal_text_buffer_append_ascii(&text, (const byte *) " Received ");
    MalNodeInspectOptions options = {.options = mal_value_new_undefined()};
    if (!mal_node_util_inspect_into(vm, &text, value, &options)) {
        mal_text_buffer_dispose(&text);
        return;
    }
    mal_node_throw_code_string(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                               mal_text_buffer_finish(&vm->heap, &text), "ERR_INVALID_ARG_VALUE");
}

/* A response can commit its headers before it has a socket or after it loses one. */
static bool http_response_record_head(
    MalVm *vm, MalNodeHttpRequestState *state, MalValue receiver,
    MalArrayObject *record, i32 status) {
    byte fields[MAL_HTTP_FRAME_FIELDS_MAX];
    usize fields_length = 0;
    bool detached = state == nullptr && http_detached(vm, receiver) != nullptr;
    if (detached && !http_socket_hooks->fields(vm, receiver, record, status, fields, &fields_length)) return false;
    MalValue message = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &message, 1);
    byte *reason_bytes = nullptr;
    usize reason_length = 0;
    MalNodeHttpHeaderBlock headers = {0};
    MalNodeHttpHeaderBlock head = {0};
    http_outgoing_flag(vm, receiver, HTTP_OUTGOING_SERIALIZING, true);
    bool ok = mal_vm_get_static(vm, receiver, (const byte *) "statusMessage", &message)
        && (mal_value_is_nil(message)
            || http_header_value_bytes(vm, mal_value_new_undefined(), message, &reason_bytes, &reason_length))
        && http_outgoing_serialize_headers(vm, record, &headers);
    http_outgoing_flag(vm, receiver, HTTP_OUTGOING_SERIALIZING, false);
    mal_gc_unroot(&root);
    if (ok) {
        const char *reason = reason_bytes != nullptr
            ? (const char *) reason_bytes : http_status_reason(status);
        byte status_line[MAL_HTTP_FRAME_STATUS];
        usize status_length = 0;
        mal_http_frame_status(status_line, &status_length, status);
        ok = http_block_append(&head, (const char *) status_line, status_length)
            && http_block_append(&head, reason,
                                 reason_bytes != nullptr ? reason_length : strlen(reason))
            && http_block_append(&head, "\r\n", 2)
            && http_block_append(&head,
                                 http_block_bytes(&headers), headers.length)
            && http_block_append(&head, (const char *) fields, fields_length)
            && http_block_append(&head, "\r\n", 2);
        if (!ok) mal_vm_throw_allocation_error(vm);
    }
    free(reason_bytes);
    free(headers.overflow);
    if (!ok) {
        free(head.overflow);
        return false;
    }
    MalValue head_text = mal_value_new_null();
    MalRootSpan head_root;
    mal_gc_root(&head_root, &head_text, 1);
    http_response_head_text(&(MalNodeHttpHeadText) {vm, &head_text}, (const byte *) http_block_bytes(&head), head.length);
    free(head.overflow);
    if (state != nullptr) state->head_committed = true;
    http_outgoing_flag(vm, receiver, HTTP_OUTGOING_COMMITTED, true);
    http_define(vm, receiver, "headersSent", mal_value_new_boolean(true));
    http_define(vm, receiver, "_header", head_text);
    if (detached) http_socket_hooks->hold_head(vm, receiver, head_text);
    mal_gc_unroot(&head_root);
    return true;
}

// Node's ServerResponse.prototype.writeHead. The head commits here, so it is framed
// as Node frames a head that writeHead stored: chunked unless it has a length.
static MalValue http_response_write_head(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalNodeHttpRequestState *state = http_response_state(receiver);
    if (!http_outgoing_headers_mutable(vm, receiver, "write")) {
        return mal_value_new_undefined();
    }
    MalValue roots[] = {
        receiver,
        argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined(),
        argc > 2 ? args[2] : mal_value_new_undefined(),
        mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    f64 number;
    bool ok = mal_vm_to_number(vm, roots[1], &number);
    i32 status = ok ? mal_ops_number_to_i32(number) : 0;
    if (ok && (status < 100 || status > 999)) {
        http_throw_invalid_status(vm, roots[1]);
        ok = false;
    }
    if (ok && mal_value_is_string(roots[2])) {
        http_define(vm, roots[0], "statusMessage", roots[2]);
    } else if (ok) {
        ok = mal_vm_get_static(vm, roots[0], (const byte *) "statusMessage", &roots[4]);
        if (ok && !mal_value_is_truthy(roots[4])) {
            http_define(vm, roots[0], "statusMessage", mal_value_from_string(
                mal_intrinsic_static_ascii(vm, (const byte *) http_status_reason(status))));
        }
        if (mal_value_is_nil(roots[3])) roots[3] = roots[2];
    }
    MalArrayObject *direct = nullptr;
    if (ok) {
        http_define(vm, roots[0], "statusCode", mal_value_from_i32(status));
        // Node creates its progressive header store on the first successful
        // set even if that header is removed before writeHead.
        MalArrayObject *stored = http_outgoing_headers(vm, roots[0]);
        if (mal_value_is_object(roots[3])
            && !mal_value_is_truthy(http_outgoing_slot(stored, HTTP_OUTGOING_HAS_STORED_HEADERS))) {
            direct = mal_intrinsic_new_dense_array(vm, HTTP_OUTGOING_ENTRIES);
            roots[4] = mal_value_from_array_object(direct);
        }
        ok = http_outgoing_merge_headers(vm, roots[0], roots[3], direct)
            && http_outgoing_headers_mutable(vm, roots[0], "write");
    }
    MalArrayObject *record = direct != nullptr ? direct : http_outgoing_headers(vm, roots[0]);
    if (ok && (state == nullptr || state->response_failed)) {
        ok = http_response_record_head(vm, state, roots[0], record, status);
    } else if (ok) {
        bool implicit = state->implicit_commit;
        ok = http_response_start(
            vm, state, roots[0], record, implicit ? state->body_length.declared : -1,
            !implicit || state->implicit_streaming);
    }
    mal_gc_unroot(&root);
    return ok ? receiver : mal_value_new_undefined();
}

// Node's ServerResponse.prototype._implicitHeader.
static MalValue http_response_implicit_header(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    MalValue roots[] = {receiver, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_vm_get_static(vm, roots[0], (const byte *) "statusCode", &roots[1])) {
        (void) http_call_method(vm, roots[0], "writeHead", &roots[1], 1);
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

/* Node commits an implicit head through this._implicitHeader(), which calls
 * this.writeHead(this.statusCode); middleware such as on-headers wraps writeHead to
 * adjust headers first. Untouched methods commit directly, and a wrapper that
 * returns without committing still gets the head that the write needs. */
static MalValue http_response_interim_written(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) nt;
    MalValue callback =
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalValue error = mal_value_new_null();
    (void) mal_vm_call_value(vm, callback, mal_value_new_undefined(), &error, 1);
    return mal_value_new_undefined();
}

/* Node's writeContinue and writeProcessing. The callback runs on a later tick, as
 * Node's socket write callback does, with a null error. Once the final head is on
 * its way nothing is written: a 1xx after it would desynchronize the peer. */
static MalValue http_response_write_interim(
    MalVm *vm, MalValue receiver, int status, const char *reason, const char *fields, usize length,
    MalValue callback) {
    MalNodeHttpRequestState *state = http_response_state(receiver);
    if (state == nullptr && http_detached(vm, receiver) != nullptr) {
        http_socket_hooks->interim(vm, receiver, status, reason, fields, length, callback);
        return mal_value_new_undefined();
    }
    bool queued = state != nullptr && state->conn != nullptr && !state->head_committed
        && mal_http_conn_write_interim(state->conn, status, reason, fields, length);
    if (queued && mal_value_is_callable(callback)) {
        MalValue slots[] = {callback};
        http_enqueue_destroy_task(vm, "interimWritten", http_response_interim_written, slots, 1);
    }
    return mal_value_new_undefined();
}

static MalValue http_response_write_continue(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    return http_response_write_interim(
        vm, receiver, 100, "Continue", nullptr, 0, argc > 0 ? args[0] : mal_value_new_undefined());
}

static MalValue http_response_write_processing(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    return http_response_write_interim(
        vm, receiver, 102, "Processing", nullptr, 0, argc > 0 ? args[0] : mal_value_new_undefined());
}

static bool http_link_unit(c16 unit) {
    return unit != ';' && unit != '"' && !mal_ecma_is_string_whitespace(unit);
}

/* Node's link format, /^(?:<[^>]*>)(?:\s*;\s*[^;"\s]+(?:=(")?[^;"\s]*\1)?)*$/. A
 * parameter token may hold '=', so a quoted value only follows a token ending in it. */
static bool http_link_value_valid(const MalString *string) {
    usize length = mal_string_length(string);
    const c16 *units = mal_string_code_units(string);
    if (length == 0 || units[0] != '<') return false;
    usize i = 1;
    while (i < length && units[i] != '>') i++;
    if (i++ == length) return false;
    while (i < length) {
        while (i < length && mal_ecma_is_string_whitespace(units[i])) i++;
        if (i == length || units[i++] != ';') return false;
        while (i < length && mal_ecma_is_string_whitespace(units[i])) i++;
        usize start = i;
        while (i < length && http_link_unit(units[i])) i++;
        if (i == start) return false;
        if (i < length && units[i] == '"') {
            if (i - start < 2 || units[i - 1] != '=') return false;
            i++;
            while (i < length && http_link_unit(units[i])) i++;
            if (i == length || units[i++] != '"') return false;
        }
    }
    return true;
}

static bool http_early_hint_append(MalVm *vm, MalNodeHttpHeaderBlock *block, MalValue value) {
    static const char reason[] =
        "The argument 'hints' must be an array or string of format \"</styles.css>; rel=preload; as=style\".";
    MalString *string;
    if (mal_value_is_undefined(value) || !mal_vm_to_string(vm, value, &string)) {
        if (vm->completion.kind != MAL_COMPLETION_THROW) http_throw_invalid_arg_value(vm, reason, value);
        return false;
    }
    if (!http_link_value_valid(string)) {
        http_throw_invalid_arg_value(vm, reason, value);
        return false;
    }
    usize length = mal_string_length(string);
    if (!http_block_reserve(block, length)) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    // The format admits any byte inside <...>, so the value check still guards the head.
    if (!http_header_value_scan(string, (byte *) http_block_bytes(block) + block->length)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "Invalid character in HTTP header value");
        return false;
    }
    block->length += length;
    return true;
}

/* Node's writeEarlyHints: a 103 carrying `hints.link` and the other hints as fields.
 * Node writes the other names and values unchecked; here they pass the same checks as
 * any header, so a hint cannot split the head. */
static MalValue http_response_write_early_hints(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    MalValue hints = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_object(hints) || mal_value_is_callable(hints) || mal_value_is_array_object(hints)) {
        mal_node_throw_invalid_arg_type(vm, "hints", "of type object", hints);
        return mal_value_new_undefined();
    }
    MalValue roots[] = {hints, argc > 1 ? args[1] : mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalNodeHttpHeaderBlock block = {0};
    bool ok = mal_vm_get_property(
        vm, roots[0], mal_intrinsic_static_string_key(vm, (const byte *) "link"), &roots[2]);
    bool linked = false;
    if (ok && !mal_value_is_nil(roots[2])) {
        ok = http_block_append(&block, "Link: ", 6);
        if (!ok) mal_vm_throw_allocation_error(vm);
        if (ok && mal_value_is_array_object(roots[2])) {
            u32 count = mal_array_object_length(mal_value_to_array_object(roots[2]));
            for (u32 i = 0; ok && i < count; i++) {
                ok = (i == 0 || http_block_append(&block, ", ", 2))
                    && mal_vm_get_property(vm, roots[2], mal_key_index(i), &roots[3])
                    && http_early_hint_append(vm, &block, roots[3]);
            }
            linked = count > 0;
        } else if (ok && mal_value_is_string(roots[2])) {
            ok = http_early_hint_append(vm, &block, roots[2]);
            linked = mal_string_length(mal_value_to_string(roots[2])) > 0;
        } else if (ok) {
            http_throw_invalid_arg_value(vm,
                "The argument 'hints' must be an array or string of format \"</styles.css>; rel=preload; as=style\".",
                roots[2]);
            ok = false;
        }
        if (ok && !http_block_append(&block, "\r\n", 2)) {
            mal_vm_throw_allocation_error(vm);
            ok = false;
        }
    }
    if (ok && linked) ok = mal_vm_own_property_keys(vm, roots[0], &roots[4]);
    MalArrayObject *keys = ok && linked ? mal_value_to_array_object(roots[4]) : nullptr;
    for (u32 i = 0; keys != nullptr && ok && i < mal_array_object_length(keys); i++) {
        (void) mal_array_object_dense_get(keys, i, &roots[2]);
        if (!mal_value_is_string(roots[2])
            || mal_string_equals_ascii(mal_value_to_string(roots[2]), "link")) {
            continue;
        }
        MalKey key;
        bool present;
        MalPropertyDesc desc;
        ok = mal_vm_value_to_property_key(vm, roots[2], &key)
            && mal_vm_get_own_property(vm, roots[0], key, &present, &desc);
        if (!ok || !present || !(desc.flags & MAL_PROPERTY_ENUMERABLE)) continue;
        MalNodeHttpResponseNameView view;
        ok = http_header_name_view(vm, roots[2], &view)
            && mal_vm_get_property(vm, roots[0], key, &roots[3]);
        if (!ok) break;
        char inline_name[64];
        char *name = view.length < sizeof inline_name ? inline_name : malloc(view.length + 1);
        if (name == nullptr) {
            mal_vm_throw_allocation_error(vm);
            ok = false;
            break;
        }
        http_response_name_copy(name, &view, false);
        ok = http_serialize_header_line(vm, &block, roots[2], name, view.length, roots[3], false);
        if (name != inline_name) free(name);
    }
    if (ok && linked) (void) http_response_write_interim(
        vm, receiver, 103, "Early Hints", http_block_bytes(&block), block.length, roots[1]);
    free(block.overflow);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static bool http_response_start_implicit(
    MalVm *vm, MalNodeHttpRequestState *state, MalValue receiver,
    i64 automatic_length, bool streaming) {
    if (state->head_committed) return true;
    MalValue roots[] = {receiver, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = mal_vm_get_static(
        vm, roots[0], (const byte *) "_implicitHeader", &roots[1]);
    bool implicit_header_wrapped =
        ok && !http_native_is(roots[1], http_response_implicit_header);
    bool write_head_wrapped = false;
    if (ok && !implicit_header_wrapped) {
        ok = mal_vm_get_static(vm, roots[0], (const byte *) "writeHead", &roots[1]);
        write_head_wrapped = ok && !http_native_is(roots[1], http_response_write_head);
    }
    if (implicit_header_wrapped || write_head_wrapped) {
        state->implicit_commit = true;
        state->body_length.declared = automatic_length;
        state->implicit_streaming = streaming;
        if (implicit_header_wrapped) {
            mal_vm_call_value(vm, roots[1], roots[0], nullptr, 0);
        } else {
            (void) http_response_implicit_header(
                vm, roots[0], nullptr, 0, mal_value_new_undefined(),
                mal_value_new_undefined());
        }
        state->implicit_commit = false;
        ok = vm->completion.kind != MAL_COMPLETION_THROW;
    }
    ok = ok && http_response_start(vm, state, roots[0],
        http_outgoing_headers(vm, roots[0]), automatic_length, streaming);
    mal_gc_unroot(&root);
    return ok;
}

/* A failed hand-off. JavaScript learns of it and the connection aborts; the transport's
 * write callback cannot abort the connection it is sending on, so it leaves the writes
 * unsent for the acknowledgement's JavaScript turn to pump again and report. */
static bool http_response_pump_failed(
    MalNodeHttpRequestState *state, bool report, const char *message) {
    if (!report) return false;
    if (message == nullptr) mal_vm_throw_allocation_error(state->vm);
    else mal_vm_throw_error(state->vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message);
    mal_http_conn_abort(state->conn);
    return false;
}

static bool http_response_pump(MalNodeHttpRequestState *state) {
    return http_response_pump_segments(state, true);
}

/* Hands the transport segments of the unsent writes while their bytes fit its budget. A
 * group's writes share its chunk frame and, up to the segment size, one segment; a write
 * larger than the room left goes out in parts. */
static bool http_response_pump_segments(MalNodeHttpRequestState *state, bool report) {
    if (!state->response_in_flight) return true;
    while (!state->final_submitted) {
        MalNodeHttpResponseWrite *write = state->unsent;
        if (write != nullptr && write == state->cork_start) return true;
        if (write == nullptr) {
            if (!state->ending) return true;
            byte *empty = malloc(1);
            if (empty == nullptr) return http_response_pump_failed(state, report, nullptr);
            if (!mal_http_conn_response_write_owned(
                    state->conn, empty, 0, 0, true)) {
                free(empty);
                return http_response_pump_failed(
                    state, report, "HTTP response transport rejected finalization");
            }
            state->final_submitted = true;
            return true;
        }
        if (state->segment_bytes > HTTP_RESPONSE_TRANSPORT_BUDGET) return true;
        usize limit = HTTP_RESPONSE_TRANSPORT_BUDGET - state->segment_bytes;
        MalNodeHttpResponseWrite *last = write;
        usize selected = write->length - write->offset;
        if (selected > HTTP_RESPONSE_TRANSPORT_BUDGET && !mal_http_conn_is_tls(state->conn)) {
            limit = selected > INT32_MAX ? INT32_MAX : selected;
        }
        usize entries;
        if (selected <= limit) {
            entries = 1;
            if (write->grouped && write->offset == 0) {
                while (!last->group_end && last->next != nullptr && last->next->store == nullptr
                       && (write->store == nullptr || last->next->length == 0)
                       && last->next->length <= limit - selected) {
                    last = last->next;
                    selected += last->length;
                    entries++;
                }
            }
        } else if (state->segment_count == 0 || limit >= HTTP_RESPONSE_WRITE_SPLIT) {
            selected = limit;
            entries = 0;
        } else {
            return true;
        }
        bool completes = entries > 0;
        bool end_stream = completes && last->end_write;
        usize wire_length = state->suppress_response_body ? 0 : selected;
        usize frame_length = !write->grouped ? wire_length : write->offset == 0 ? write->frame_length : 0;
        bool frame_end = write->grouped ? completes && last->group_end : wire_length != 0;
        bool borrowed = wire_length != 0 && write->store != nullptr;
        bool transfer = !state->suppress_response_body && !borrowed
            && write->offset == 0 && selected == write->length;
        byte *segment;
        if (borrowed) {
            segment = write->bytes + write->offset;
        } else if (transfer) {
            segment = write->bytes;
        } else {
            segment = malloc(wire_length == 0 ? 1 : wire_length);
            if (segment == nullptr) return http_response_pump_failed(state, report, nullptr);
            if (wire_length > 0 && last == write) {
                memcpy(segment, write->bytes + write->offset, wire_length);
            } else if (wire_length > 0) {
                usize offset = 0;
                for (MalNodeHttpResponseWrite *part = write;; part = part->next) {
                    memcpy(segment + offset, part->bytes, part->length);
                    offset += part->length;
                    if (part == last) break;
                }
            }
        }
        // The final segment retires with the response, without an acknowledgement.
        if (!mal_http_conn_response_write_frame(
                state->conn, segment, wire_length, end_stream ? 0 : state->next_write_token, end_stream,
                frame_length, frame_end, borrowed)) {
            if (!transfer && !borrowed) free(segment);
            return http_response_pump_failed(
                state, report, "HTTP response transport rejected an accepted write");
        }
        if (transfer) write->bytes = nullptr;
        if (completes) {
            for (MalNodeHttpResponseWrite *part = write;; part = part->next) {
                part->offset = part->length;
                if (part == last) break;
            }
            state->unsent = last->next;
        } else {
            write->offset += selected;
        }
        state->unsent_write_bytes -= selected;
        if (write->grouped && (state->group_entries != 0 || write->frame_length > HTTP_RESPONSE_TRANSPORT_BUDGET)) {
            // The socket completes a corked batch together even when we queue several spans for it.
            entries += state->group_entries;
            state->group_entries = frame_end ? 0 : (u32) entries;
            if (!frame_end) entries = 0;
        }
        if (end_stream) {
            state->final_submitted = true;
            if (selected > HTTP_RESPONSE_TRANSPORT_BUDGET) state->segment_bytes += selected;
        } else {
            u64 token = state->next_write_token++;
            if (state->segment_count < HTTP_RESPONSE_SEGMENTS) {
                state->segments[(state->segment_first + state->segment_count) % HTTP_RESPONSE_SEGMENTS] =
                    (MalNodeHttpResponseSegment) {.bytes = (u32) selected, .entries = (u32) entries, .token = token};
                state->segment_count++;
            } else {
                MalNodeHttpResponseSegment *newest =
                    &state->segments[(state->segment_first + state->segment_count - 1) % HTTP_RESPONSE_SEGMENTS];
                newest->bytes += (u32) selected;
                newest->entries += (u32) entries;
                newest->token = token;
            }
            state->segment_bytes += selected;
        }
    }
    return true;
}

static void http_response_complete(void *data, MalHttpResponseEnd end, MalHttpSocketFailure failure) {
    MalNodeHttpRequestState *state = data;
    bool success = end != MAL_HTTP_RESPONSE_FAILED;
    if (state->response_transport_complete) return;
    state->response_in_flight = false;
    if (failure.syscall != nullptr && failure.error > 0 && failure.error <= UINT16_MAX) {
        // A failed write passes its own error on. A failed read destroys Node's socket,
        // and libuv then cancels the write the closed handle still queued.
        state->response_write_errno =
            strcmp(failure.syscall, "read") == 0 ? ECANCELED : (u16) failure.error;
    }
    // The final write retires without a write acknowledgement, and the segments before it
    // with the response. A flushed response has nothing left buffered.
    if (success) {
        state->unsent_write_bytes = 0;
        state->segment_count = 0;
        state->segment_bytes = 0;
    }
    state->response_succeeded = success;
    state->response_failed = !success;
    state->response_transport_complete = true;
    MalHost *host = mal_host(state->vm);
    if (host != nullptr) {
        host->pending_http_completions++;
        state->response_end_counted = true;
    }
    if (!success) state->ended = true;
    if (end == MAL_HTTP_RESPONSE_SENT && !state->request_transport_complete
        && !state->request_read_started) {
        mal_http_conn_request_discard(state->conn);
    } else if (end != MAL_HTTP_RESPONSE_SENT || state->request_terminal_delivered) {
        state->conn = nullptr;
    }
    http_request_schedule_response(state);
}

/* Moves the first `count` writes, all of which reached the socket, out of the queue
 * before anything observes their completion: a 'drain' listener or a write callback
 * may write again, and the pump must not send these twice. */
static void http_response_detach_writes(MalNodeHttpRequestState *state, usize count) {
    if (count == 0 || state->write_head == nullptr) return;
    MalNodeHttpResponseWrite *last = state->write_head;
    for (usize i = 1; i < count && last->next != nullptr; i++) last = last->next;
    MalNodeHttpResponseWrite **written = &state->written;
    while (*written != nullptr) written = &(*written)->next;
    *written = state->write_head;
    state->write_head = last->next;
    if (state->write_head == nullptr) state->write_tail = nullptr;
    last->next = nullptr;
}

/* Calls the detached writes' callbacks in order; once one throws, the rest are dropped. */
static void http_response_call_written(MalVm *vm, MalNodeHttpRequestState *state) {
    MalValue callback = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &callback, 1);
    while (state->written != nullptr) {
        MalNodeHttpResponseWrite *write = state->written;
        state->written = write->next;
        callback = write->callback;
        MalAsyncContext *callback_context = write->async_context;
        http_write_free(write);
        if (mal_value_is_undefined(callback) || vm->completion.kind == MAL_COMPLETION_THROW) continue;
        MalAsyncContextScope scope;
        mal_async_context_scope_enter(vm, &scope, callback_context);
        MalValue no_error = mal_value_new_null();
        mal_vm_call_value(vm, callback, mal_value_new_undefined(), &no_error, 1);
        mal_async_context_scope_exit(vm, &scope);
    }
    mal_gc_unroot(&root);
}

static void http_response_dispatch_write(
    MalVm *vm, MalNodeHttpRequestState *state) {
    if (!state->acknowledged) return;
    state->acknowledged = false;
    usize completed = state->acknowledged_writes;
    state->acknowledged_writes = 0;
    http_response_detach_writes(state, completed);
    // Node's socket emits 'drain' before the callbacks of the write that drained it.
    if (http_response_pump(state)) http_response_maybe_drain(vm, state);
    http_response_call_written(vm, state);
}

static void http_request_deliver_read(
    MalVm *vm, MalNodeHttpRequestState *state) {
    bool has_request = !mal_value_is_undefined(state->request) && !state->request_detached_destroyed;
    MalNodeHttpRequestBody *body = state->body_head;
    if (body != nullptr) {
        state->body_head = body->next;
        if (state->body_head == nullptr) state->body_tail = nullptr;
        MalValue chunk = mal_value_new_undefined();
        if (has_request) {
            chunk = mal_node_buffer_from_owned_bytes(vm, body->bytes, body->length);
            body->bytes = nullptr;
            MAL_PERF_COUNT(http_request_body_transfers);
        }
        free(body->bytes);
        free(body);
        MalRootSpan root;
        mal_gc_root(&root, &chunk, 1);
        if (has_request && vm->completion.kind != MAL_COMPLETION_THROW) {
            (void) http_call_method(vm, state->request, "push", &chunk, 1);
        }
        mal_gc_unroot(&root);
    } else if (state->request_transport_complete
               && !state->request_terminal_delivered) {
        MalHttpConn *conn = state->conn;
        state->request_terminal_delivered = true;
        if (state->request_end_counted) {
            mal_host(vm)->pending_http_completions--;
            state->request_end_counted = false;
        }
        if (!mal_value_is_undefined(state->request) && state->request_end_success)
            http_define(vm, state->request, "complete", mal_value_new_boolean(true));
        if (has_request && state->request_end_success) {
            MalValue end = mal_value_new_null();
            if (state->trailers == nullptr
                || http_incoming_fields(vm, state->request, state->trailers, "trailers", "rawTrailers", false))
                (void) http_call_method(vm, state->request, "push", &end, 1);
        } else if (has_request) {
            // The connection closed under both. Node handles the two in one socket 'close',
            // or finishes a response the socket took and then leaves its request alone.
            if (state->response_transport_complete && !state->response_terminal_delivered
                && (state->response_succeeded || !state->request_destroy_pending)) {
                http_response_dispatch_terminal(vm, state);
            }
            if (!state->request_destroy_pending && !state->request_settled
                && vm->completion.kind != MAL_COMPLETION_THROW) {
                http_incoming_mark_destroyed(vm, state->request, state->request_destroy_error);
                http_incoming_abort(vm, state->request);
            }
            if ((state->request_destroy_pending || !state->request_settled)
                && vm->completion.kind != MAL_COMPLETION_THROW) {
                http_incoming_destroy_complete(vm, state->request, state->request_destroy_error);
            }
        }
        if (conn != nullptr && state->request_end_success)
            mal_http_conn_request_release(conn);
        if (!mal_value_is_undefined(state->upgrade_stream) && state->request_end_success
            && vm->completion.kind != MAL_COMPLETION_THROW)
            http_socket_hooks->upgrade_body_end(vm, state);
        if (state->response_transport_complete) state->conn = nullptr;
        http_request_maybe_complete(state);
    } else if (state->peer_end_pending) {
        state->peer_end_pending = false;
        if (state->conn == nullptr) return;
        MalValue socket = http_server_socket_facade(vm, state->conn, state->server_receiver);
        MalRootSpan root;
        mal_gc_root(&root, &socket, 1);
        MalValue half_open = http_agent_field(vm, state->server_receiver, "httpAllowHalfOpen");
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            MalNodeHttpSocketState *socket_state = mal_http_conn_context(state->conn);
            if (socket_state != nullptr) socket_state->peer_end_emitted = true;
            http_put(vm, socket, "readable", mal_value_new_boolean(false));
            if (!mal_value_is_truthy(half_open)) http_put(vm, socket, "writable", mal_value_new_boolean(false));
            if (!mal_value_is_truthy(half_open) && !state->ended) mal_http_conn_abort(state->conn);
            http_emit(vm, socket, "end");
        }
        mal_gc_unroot(&root);
    }
}

static bool http_request_arrived_whole(const MalNodeHttpRequestState *state) {
    return state->request_transport_complete && state->request_end_success
        && !state->request_terminal_delivered;
}

/*
 * A request that has fully arrived pushes its remaining chunks and its end in one
 * turn, as Node's parser does within one execute; the Readable still emits 'end'
 * on a later tick. A body still streaming in, or an aborted one, keeps a turn per
 * step so an abort's events stay behind the handler's reaction to the last chunk.
 */
static void http_request_dispatch_read(
    MalVm *vm, MalNodeHttpRequestState *state) {
    bool whole = http_request_arrived_whole(state);
    do {
        http_request_deliver_read(vm, state);
    } while (vm->completion.kind != MAL_COMPLETION_THROW
             && ((whole && !state->request_terminal_delivered)
                 || (state->client_error_seen && state->body_head != nullptr)));
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        http_request_schedule_write(state);
        http_request_schedule_read(state);
    }
}

static void http_response_dispatch_terminal(
    MalVm *vm, MalNodeHttpRequestState *request) {
    request->response_terminal_delivered = true;
    if (request->response_end_counted) {
        mal_host(vm)->pending_http_completions--;
        request->response_end_counted = false;
    }
    if (!mal_value_is_undefined(request->response)
        && request->response_succeeded) {
        // The final segment carried every write still queued; their callbacks
        // precede 'finish', as the socket's write callbacks do in Node.
        http_response_detach_writes(request, SIZE_MAX);
        http_response_call_written(vm, request);
        if (!mal_host_recover_uncaught(vm)) return;
        http_define(
            vm, request->response, "writableFinished",
            mal_value_new_boolean(true));
        // Node 26's onFinish calls the end() callbacks before the 'finish' listeners,
        // and the server's own 'finish' listener, which settles the request, runs first.
        http_end_callbacks_run(vm, &request->end_callbacks, mal_value_new_null());
        // A throwing callback keeps the listeners from 'finish' alone.
        bool finishing = vm->completion.kind != MAL_COMPLETION_THROW;
        if (!mal_host_recover_uncaught(vm)) return;
        bool request_ending = http_incoming_finish(vm, request);
        if (request->socket_close_listener != nullptr && vm->completion.kind != MAL_COMPLETION_THROW) {
            MalPropertyLookup socket = mal_object_get_own_static(
                vm, mal_value_to_object(request->request), (const byte *) "socket");
            MalValue arguments[] = {
                mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "close")),
                mal_value_from_native_function_object(request->socket_close_listener),
            };
            if (socket.present) (void) http_call_method(vm, socket.desc.value, "removeListener", arguments, 2);
            request->socket_close_listener = nullptr;
        }
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            if (finishing) http_emit(vm, request->response, "finish");
            if (!mal_host_recover_uncaught(vm)) return;
            http_put(
                vm, request->response, "destroyed", mal_value_new_boolean(true));
            // Node emits the response's 'close' on a tick, behind the dumped request's
            // 'end'. Without request events nothing can tell the two apart.
            if (request_ending) {
                http_enqueue_destroy_task(
                    vm, "outgoingClose", http_outgoing_close_task, &request->response, 1);
            } else {
                http_outgoing_flag(vm, request->response, HTTP_OUTGOING_CLOSED, true);
                http_emit(vm, request->response, "close");
            }
        }
    } else if (!mal_value_is_undefined(request->response)) {
        http_put(
            vm, request->response, "destroyed",
            mal_value_new_boolean(true));
        MalValue roots[] = {http_outgoing_slot(http_outgoing_headers(vm, request->response),
            HTTP_OUTGOING_ERRORED), mal_value_new_undefined(), mal_value_new_undefined(),
            mal_value_new_undefined()};
        MalRootSpan root;
        mal_gc_root(&root, roots, countof(roots));
        bool write_failed = false;
        if (mal_value_is_nil(roots[0]) && request->response_write_errno != 0) {
            roots[0] = mal_node_socket_error(vm, request->response_write_errno, "write", nullptr, 0);
            write_failed = request->response_write_errno != ECANCELED;
        }
        if (mal_value_is_nil(roots[0])) roots[0] = http_client_error(vm, "HTTP response closed before completion");
        // The failed socket call's error goes to 'clientError' and the socket's 'error' too:
        // a failed write's is the object its callbacks get, after them; a failed read's
        // comes first, as it destroys Node's socket before libuv cancels the queued writes.
        MalNodeHttpSocketState *socket = nullptr;
        if ((request->response_write_errno != 0 || request->client_error_seen)
            && !mal_value_is_undefined(request->request)) {
            MalPropertyLookup own = mal_object_get_own_static(
                vm, mal_value_to_object(request->request), (const byte *) "socket");
            if (own.present) {
                roots[2] = own.desc.value;
                socket = http_closed_socket_for_receiver(vm, roots[2]);
            }
        }
        if (socket != nullptr && socket->close_errno != 0 && socket->close_read && !socket->failure_reported
            && vm->completion.kind != MAL_COMPLETION_THROW) {
            roots[3] = mal_node_socket_error(vm, socket->close_errno, "read", nullptr, 0);
            if (vm->completion.kind != MAL_COMPLETION_THROW) http_socket_report_failure(vm, socket, roots[3]);
        }
        MalArrayObject *record = http_outgoing_headers(vm, request->response);
        if (record != nullptr)
            (void) mal_array_object_store(record, mal_key_index(HTTP_OUTGOING_FLUSH_ERROR), roots[0]);
        for (MalNodeHttpResponseWrite *write = request->write_head;
             write != nullptr && vm->completion.kind != MAL_COMPLETION_THROW;
             write = write->next) {
            roots[1] = write->callback;
            if (!mal_value_is_undefined(roots[1])) {
                MalAsyncContextScope scope;
                mal_async_context_scope_enter(
                    vm, &scope, write->async_context);
                mal_vm_call_value(
                    vm, roots[1], mal_value_new_undefined(), roots, 1);
                mal_async_context_scope_exit(vm, &scope);
            }
        }
        http_end_callbacks_run(vm, &request->end_callbacks, roots[0]);
        socket = mal_value_is_undefined(roots[2]) ? nullptr : http_closed_socket_for_receiver(vm, roots[2]);
        if (socket != nullptr && socket->close_errno != 0 && !socket->failure_reported
            && mal_host_recover_uncaught(vm)) {
            roots[3] = write_failed && socket->close_errno == request->response_write_errno
                ? roots[0]
                : mal_node_socket_error(
                      vm, socket->close_errno, socket->close_read ? "read" : "write", nullptr, 0);
            if (mal_host_recover_uncaught(vm)) http_socket_report_failure(vm, socket, roots[3]);
        }
        if (socket != nullptr && !socket->failure_reported && !mal_value_is_undefined(socket->close_error)
            && mal_host_recover_uncaught(vm)) {
            http_socket_report_failure(vm, socket, socket->close_error);
        }
        // Node's socket close aborts the request before the close listeners run.
        // Its response listener runs where it was registered in that list.
        if (mal_host_recover_uncaught(vm)) http_incoming_abort_on_close(vm, request);
        if (mal_host_recover_uncaught(vm) && request->socket_close_listener == nullptr) {
            http_outgoing_flag(vm, request->response, HTTP_OUTGOING_CLOSED, true);
            http_emit(vm, request->response, "close");
        }
        if (mal_host_recover_uncaught(vm)) (void) http_server_drain_socket_close(vm);
        mal_gc_unroot(&root);
    }
    http_request_maybe_complete(request);
}

static MalValue http_response_end(
    MalVm *vm, MalNodeHttpRequestState *state, const MalValue *args, i32 argc) {
    MalValue receiver = state->response;
    bool sole_callback = argc == 1 && mal_value_is_callable(args[0]);
    MalValue callback = http_body_callback(args, argc);
    bool chunk = argc > 0 && !sole_callback && mal_value_is_truthy(args[0]);
    // Node's end() without a chunk on an ended message only queues its callback.
    if (state->response_failed || (state->ended && !chunk)) {
        if (mal_value_is_undefined(callback)) return receiver;
        if (!state->response_terminal_delivered) {
            (void) http_end_callback_queue(vm, &state->end_callbacks, callback);
        } else if (state->response_succeeded) {
            http_end_callback_after_finish(vm, callback);
        } else {
            http_end_callback_after_failure(vm, receiver, &state->end_callbacks, callback);
        }
        return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : receiver;
    }
    if (http_response_refuses_reentry(vm, state)) return mal_value_new_undefined();
    if (state->ending || state->ended) {
        http_refuse_late_write(vm, receiver, callback);
        return receiver;
    }
    state->ending = true;
    byte *bytes;
    usize length;
    MalArrayBufferStoreLease *store = nullptr;
    if (argc > 0 && !sole_callback && !mal_value_is_null(args[0])
        && !mal_value_is_undefined(args[0])) {
        if (!http_write_chunk(vm, args, argc, &bytes, &length,
                mal_http_conn_is_tls(state->conn) ? nullptr : &store)) {
            state->ending = false;
            return mal_value_new_undefined();
        }
    } else {
        bytes = malloc(1);
        length = 0;
        if (bytes == nullptr) {
            state->ending = false;
            mal_vm_throw_allocation_error(vm);
            return mal_value_new_undefined();
        }
    }
    bool fresh_response = !state->response_in_flight && state->write_head == nullptr;
    MalNodeHttpResponseWrite *previous_tail = state->write_tail;
    if (!http_response_enqueue(
            vm, state, bytes, length, store, mal_value_new_undefined(), true)) {
        state->ending = false;
        return mal_value_new_undefined();
    }
    if (!http_response_start_implicit(
            vm, state, receiver, fresh_response ? (i64) length : -1,
            !fresh_response)
        || !http_body_length_admit(vm, receiver, &state->body_length, length, true)) {
        http_response_rollback_enqueue(state, previous_tail);
        state->ending = false;
        return mal_value_new_undefined();
    }
    if (!mal_value_is_undefined(callback)
        && !http_end_callback_queue(vm, &state->end_callbacks, callback)) {
        mal_http_conn_abort(state->conn);
        state->ending = false;
        return mal_value_new_undefined();
    }
    // end() uncorks fully, as Node's does, and its final write sends a held head.
    state->corked = 0;
    state->head_flush_pending = false;
    http_response_uncork(state);
    if (!http_response_pump(state)) {
        state->ending = false;
        return mal_value_new_undefined();
    }
    state->ended = true;
    http_define(vm, receiver, "finished", mal_value_new_boolean(true));
    http_define(vm, receiver, "writableEnded", mal_value_new_boolean(true));
    return receiver;
}

// write() and end() on a destroyed message, decided from its own fields as Node's write_() does.
static MalValue http_outgoing_destroyed_body(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, bool end) {
    MalValue finished;
    if (!mal_vm_get_static(vm, receiver, (const byte *) "finished", &finished))
        return mal_value_new_undefined();
    if (!end) return http_write_destroyed(vm, args, argc, mal_value_is_truthy(finished));
    http_define(vm, receiver, "finished", mal_value_new_boolean(true));
    http_define(vm, receiver, "writableEnded", mal_value_new_boolean(true));
    MalValue callback = http_body_callback(args, argc);
    bool chunk = argc > 0 && !mal_value_is_callable(args[0]) && mal_value_is_truthy(args[0]);
    // Node's end(chunk) on a finished, destroyed message drops the callback.
    if (mal_value_is_undefined(callback) || (chunk && mal_value_is_truthy(finished))) return receiver;
    MalValue flag;
    if (!mal_vm_get_static(vm, receiver, (const byte *) "writableFinished", &flag))
        return mal_value_new_undefined();
    if (mal_value_is_truthy(flag)) {
        http_end_callback_after_finish(vm, callback);
    } else if (!mal_value_is_nil(http_outgoing_slot(http_outgoing_headers(vm, receiver), HTTP_OUTGOING_FLUSH_ERROR))) {
        http_end_callback_after_failure(vm, receiver, nullptr, callback);
    }
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : receiver;
}

static MalValue http_outgoing_body(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, bool end) {
    if (http_outgoing_headers(vm, receiver) == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid OutgoingMessage receiver");
        return mal_value_new_undefined();
    }
    MalNodeHttpRequestState *response = http_response_state(receiver);
    if (response != nullptr)
        return end ? http_response_end(vm, response, args, argc)
                   : http_response_write(vm, response, args, argc);
    if (http_client_hooks != nullptr) {
        MalNodeHttpClientState *client = http_client_state(receiver);
        if (client != nullptr)
            return end ? http_client_hooks->end_request(vm, client, args, argc)
                       : http_client_hooks->write_request(vm, client, args, argc);
    }
    MalValue flag;
    if (!mal_vm_get_static(vm, receiver, (const byte *) "destroyed", &flag))
        return mal_value_new_undefined();
    if (mal_value_is_truthy(flag)) return http_outgoing_destroyed_body(vm, receiver, args, argc, end);
    if (http_detached(vm, receiver) != nullptr) return http_socket_hooks->body(vm, receiver, args, argc, end);
    if (!mal_vm_get_static(vm, receiver, (const byte *) "finished", &flag))
        return mal_value_new_undefined();
    if (mal_value_is_truthy(flag)) {
        http_refuse_late_write(vm, receiver, http_body_callback(args, argc));
        return end ? receiver : mal_value_new_boolean(false);
    }

    MalValue implicit_header;
    if (!mal_vm_get_static(vm, receiver, (const byte *) "_implicitHeader", &implicit_header))
        return mal_value_new_undefined();
    if (mal_value_is_undefined(implicit_header)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "The _implicitHeader() method is not implemented", "ERR_METHOD_NOT_IMPLEMENTED");
    } else if (mal_vm_call_value(vm, implicit_header, receiver, nullptr, 0).kind != MAL_COMPLETION_THROW) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "OutgoingMessage has no active transport");
    }
    return mal_value_new_undefined();
}

/* Node's count of written bytes that have not reached the socket yet, the measure an
 * application holds back on. A message without a transport has nothing buffered. */
static MalValue http_outgoing_writable_length(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalNodeHttpRequestState *response = http_response_state(receiver);
    if (response != nullptr) return mal_value_from_f64((f64) http_response_writable_length(response));
    if (http_detached(vm, receiver) != nullptr) return http_socket_hooks->measure(vm, receiver, HTTP_MEASURE_LENGTH);
    MalNodeHttpClientState *client = http_client_state(receiver);
    return mal_value_from_f64(client != nullptr ? (f64) http_client_unsent_bytes(client) : 0);
}

/* Node's socket's writableHighWaterMark, which write() measures writableLength against. */
static MalValue http_outgoing_writable_high_water_mark(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalNodeHttpRequestState *response = http_response_state(receiver);
    if (response != nullptr) return mal_value_from_f64(http_write_high_water(vm, &response->write_high_water));
    MalNodeHttpClientState *client = http_client_state(receiver);
    if (client != nullptr) return mal_value_from_f64(http_write_high_water(vm, &client->write_high_water));
    if (http_detached(vm, receiver) != nullptr)
        return http_socket_hooks->measure(vm, receiver, HTTP_MEASURE_HIGH_WATER_MARK);
    return mal_value_from_f64(mal_node_stream_default_high_water_mark(vm));
}

/* Node's writableNeedDrain: a write returned false, and neither 'drain' nor end() nor
 * destroy() has followed. */
static MalValue http_outgoing_writable_need_drain(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalNodeHttpRequestState *response = http_response_state(receiver);
    MalNodeHttpClientState *client = response == nullptr ? http_client_state(receiver) : nullptr;
    if (response == nullptr && http_detached(vm, receiver) != nullptr)
        return http_socket_hooks->measure(vm, receiver, HTTP_MEASURE_NEED_DRAIN);
    bool need = response != nullptr ? response->need_drain && !response->ended && !response->response_failed
        : client != nullptr && client->need_drain && !client->ended && !client->cancelled;
    MalValue destroyed = mal_value_new_undefined();
    if (need && !mal_vm_get_static(vm, receiver, (const byte *) "destroyed", &destroyed))
        return mal_value_new_undefined();
    return mal_value_new_boolean(need && !mal_value_is_truthy(destroyed));
}

/* Node's OutgoingMessage.prototype.flushHeaders: the head goes out now, framed for a
 * body that follows, so the peer sees it before the first write. Event streams and
 * long polls rely on that. Node commits even a response whose connection failed,
 * through _implicitHeader, and writes nothing then. */
static MalValue http_outgoing_flush_headers(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalNodeHttpRequestState *response = http_response_state(receiver);
    if (response != nullptr) {
        if (response->head_committed) return mal_value_new_undefined();
        if (response->response_failed) (void) http_call_method(vm, receiver, "_implicitHeader", nullptr, 0);
        else (void) http_response_start_implicit(vm, response, receiver, -1, true);
        response->held_head_bytes = 0;
        // The transport holds a committed head for the first write; a cork() holds it
        // longer, as Node's corked socket keeps the head flushHeaders() wrote.
        if (response->corked > 0) response->head_flush_pending = true;
        else if (response->conn != nullptr) (void) mal_http_conn_response_flush_head(response->conn);
        return mal_value_new_undefined();
    }
    if (http_client_hooks != nullptr) {
        MalNodeHttpClientState *client = http_client_state(receiver);
        if (client != nullptr) http_client_hooks->flush_request(vm, client);
    }
    if (http_detached(vm, receiver) != nullptr) http_socket_hooks->flush_head(vm, receiver);
    return mal_value_new_undefined();
}

static MalValue http_outgoing_write(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    return http_outgoing_body(vm, receiver, args, argc, false);
}

/* Node's kCorked of a response or client request; null for any other receiver. */
static i32 *http_outgoing_corked(MalValue receiver) {
    MalNodeHttpRequestState *response = http_response_state(receiver);
    if (response != nullptr) return &response->corked;
    MalNodeHttpClientState *client = http_client_hooks != nullptr ? http_client_state(receiver) : nullptr;
    return client != nullptr ? &client->corked : nullptr;
}

/* Node's OutgoingMessage.prototype.cork: the writes that follow stay held, as one
 * chunk, until the matching uncork() instead of the end of the tick. */
static MalValue http_outgoing_cork(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    i32 *corked = http_outgoing_corked(receiver);
    if (corked != nullptr) ++*corked;
    else if (http_detached(vm, receiver) != nullptr) http_socket_hooks->cork(vm, receiver);
    return mal_value_new_undefined();
}

static MalValue http_outgoing_uncork(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    i32 *corked = http_outgoing_corked(receiver);
    if (corked == nullptr && http_detached(vm, receiver) != nullptr) http_socket_hooks->uncork(vm, receiver);
    // Like Node's, only the uncork() that brings the count back to zero sends.
    if (corked == nullptr || --*corked != 0) return mal_value_new_undefined();
    MalNodeHttpRequestState *response = http_response_state(receiver);
    if (response != nullptr) {
        if (response->head_flush_pending && response->conn != nullptr)
            (void) mal_http_conn_response_flush_head(response->conn);
        response->head_flush_pending = false;
        if (response->cork_start == nullptr) return mal_value_new_undefined();
        http_response_uncork(response);
        if (http_response_pump(response)) http_response_maybe_drain(vm, response);
        return mal_value_new_undefined();
    }
    http_client_hooks->uncork_request(vm, http_client_state(receiver));
    return mal_value_new_undefined();
}

static MalValue http_outgoing_writable_corked(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    i32 *corked = http_outgoing_corked(receiver);
    if (corked == nullptr && http_detached(vm, receiver) != nullptr)
        return http_socket_hooks->measure(vm, receiver, HTTP_MEASURE_CORKED);
    return mal_value_from_i32(corked != nullptr ? *corked : 0);
}

static MalValue http_outgoing_end(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    return http_outgoing_body(vm, receiver, args, argc, true);
}

static void http_client_mark(MalNodeHttpClientState *state) {
    mal_gc_mark_value(state->agent);
    mal_gc_mark_value(state->connection_options);
    mal_gc_mark_value(state->tls_options);
    mal_gc_mark_value(state->identity_checker);
    mal_gc_mark_value(state->factory);
    mal_gc_mark_value(state->name);
    mal_gc_mark_value(state->connect_options.lookup);
    mal_gc_mark_value(state->connect_options.family);
    mal_gc_mark_value(state->connect_options.hints);
    mal_gc_mark_value(state->lookup_callback);
    mal_gc_mark_value(state->signal);
    mal_gc_mark_value(state->signal_abort);
    mal_gc_mark_value(state->timeout_listener);
    mal_gc_mark_value(state->request);
    mal_gc_mark_value(state->response);
    http_end_callbacks_mark(state->end_callbacks);
    mal_gc_mark_value(state->destroy_error);
    mal_gc_mark_value(state->response_destroy_error);
    mal_gc_mark_value(mal_async_internal_value((MalHeapHeader *) state->async_context));
    for (MalNodeHttpResponseWrite *write = state->write_head;
         write != nullptr; write = write->next) {
        mal_gc_mark_value(write->callback);
        mal_gc_mark_value(mal_async_internal_value((MalHeapHeader *) write->async_context));
    }
    for (MalNodeHttpResponseWrite *write = state->written;
         write != nullptr; write = write->next) {
        mal_gc_mark_value(write->callback);
        mal_gc_mark_value(mal_async_internal_value((MalHeapHeader *) write->async_context));
    }
}

static void http_client_scan_roots(MalVm *vm) {
    for (MalNodeHttpRawWrite *raw = http_raw_writes; raw != nullptr; raw = raw->next) {
        if (raw->vm != vm) continue;
        mal_gc_mark_value(raw->socket);
        mal_gc_mark_value(raw->callback);
        mal_gc_mark_value(mal_async_internal_value((MalHeapHeader *) raw->context));
    }
    for (MalNodeHttpAgentSocket *socket = http_agent_sockets; socket != nullptr; socket = socket->next) {
        if (socket->vm != vm) continue;
        mal_gc_mark_value(socket->socket);
        if (socket->supplied) for (usize i = 0; i < HTTP_STREAM_EVENTS; i++) mal_gc_mark_value(socket->listeners[i]);
        mal_gc_mark_value(socket->ticket_checker);
        mal_gc_mark_value(socket->agent);
        mal_gc_mark_value(socket->name);
    }
    for (MalNodeHttpClientState *state = http_clients; state != nullptr;
         state = state->next) {
        if (state->vm == vm) http_client_mark(state);
    }
    for (MalNodeHttpClientState *state = http_clients_terminating; state != nullptr;
         state = state->next) {
        if (state->vm == vm) http_client_mark(state);
    }
}

static void http_scan_roots(MalVm *vm, void *data) {
    (void) data;
    mal_gc_mark_value(http_socket_prototype);
    // Keep the socket and its listeners alive between requests and until its 'close'.
    for (MalNodeHttpSocketState *state = http_sockets; state != nullptr;
         state = state->next) {
        if (state->vm != vm) continue;
        mal_gc_mark_value(state->receiver);
        mal_gc_mark_value(state->server);
        mal_gc_mark_value(state->end_callback);
        mal_gc_mark_value(state->close_error);
        mal_gc_mark_value(state->client_error_data_listeners);
        http_socket_writes_mark(state);
    }
    for (MalNodeHttpSocketState *state = http_closed_sockets; state != nullptr;
         state = state->next) {
        if (state->vm != vm) continue;
        mal_gc_mark_value(state->receiver);
        mal_gc_mark_value(state->server);
        mal_gc_mark_value(state->end_callback);
        mal_gc_mark_value(state->close_error);
        mal_gc_mark_value(state->client_error_data_listeners);
        http_socket_writes_mark(state);
    }
    for (MalNodeHttpServerState *state = http_servers; state != nullptr;
         state = state->next) {
        if (state->vm == vm) {
            mal_node_sni_cache_mark(state->sni_cache);
            mal_gc_mark_value(state->receiver);
            mal_gc_mark_value(mal_async_internal_value(
                (MalHeapHeader *) state->async_context));
        }
    }
    for (MalNodeHttpRequestState *state = http_requests; state != nullptr;
         state = state->next) {
        if (state->vm != vm) continue;
        mal_gc_mark_value(state->server_receiver);
        mal_gc_mark_value(state->request);
        mal_gc_mark_value(state->response);
        if (state->socket_close_listener != nullptr)
            mal_gc_mark_value(mal_value_from_native_function_object(state->socket_close_listener));
        http_end_callbacks_mark(state->end_callbacks);
        mal_gc_mark_value(state->request_destroy_error);
        mal_gc_mark_value(state->upgrade_stream);
        mal_gc_mark_value(mal_async_internal_value(
            (MalHeapHeader *) state->async_context));
        for (MalNodeHttpResponseWrite *write = state->write_head;
             write != nullptr; write = write->next) {
            mal_gc_mark_value(write->callback);
            mal_gc_mark_value(mal_async_internal_value(
                (MalHeapHeader *) write->async_context));
        }
        for (MalNodeHttpResponseWrite *write = state->written;
             write != nullptr; write = write->next) {
            mal_gc_mark_value(write->callback);
            mal_gc_mark_value(mal_async_internal_value(
                (MalHeapHeader *) write->async_context));
        }
    }
    if (http_client_hooks != nullptr) http_client_hooks->scan_roots(vm);
}

static bool http_incoming_singleton_header(const MalString *name) {
    static const char *singletons[] = {
        "age", "authorization", "content-length", "content-type", "etag",
        "expires", "from", "host", "if-modified-since", "if-unmodified-since",
        "last-modified", "location", "max-forwards", "proxy-authorization",
        "referer", "retry-after", "server", "user-agent",
    };
    for (usize i = 0; i < countof(singletons); i++) {
        if (mal_string_equals_ascii_ci(name, singletons[i])) {
            return true;
        }
    }
    return false;
}

static bool http_incoming_header_add(
    MalVm *vm, MalObject *headers, MalValue lower_name,
    MalValue value, MalValue *scratch, bool join_duplicate_headers) {
    // Node assigns to a plain object, whose __proto__ setter ignores a string.
    if (mal_string_equals_ascii(mal_value_to_string(lower_name), (const byte *) "__proto__")) return true;
    MalKey key;
    if (!mal_vm_to_property_query(vm, lower_name, &key)) return false;

    // The unpublished dictionary serves as the duplicate index. The stored
    // representative stays collectable even when a wire name has no global atom.
    MalTable *table = mal_object_overflow(headers);
    bool inserted;
    void *entry = mal_table_upsert_entry(table, key, &inserted);
    if (inserted) {
        mal_table_entry_set_property_flags(table, entry, HTTP_VISIBLE);
        mal_gc_card(&headers->header, key.value);
    }
    MalString *name = mal_value_to_string(lower_name);
    if (mal_string_equals_ascii_ci(name, "set-cookie")) {
        *scratch = inserted
            ? mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0))
            : mal_table_entry_value(table, entry);
        MalArrayObject *cookies = mal_value_to_array_object(*scratch);
        mal_array_object_store(
            cookies, mal_key_index((i32) mal_array_object_length(cookies)), value);
        if (inserted) {
            mal_table_entry_set_value(table, entry, *scratch);
            mal_gc_card(&headers->header, *scratch);
        }
        return true;
    }
    if (inserted) {
        mal_table_entry_set_value(table, entry, value);
        mal_gc_card(&headers->header, value);
        return true;
    }
    if (!join_duplicate_headers && http_incoming_singleton_header(name)) return true;

    const char *separator = mal_string_equals_ascii_ci(name, "cookie")
        ? "; " : ", ";
    MalValue previous_value = mal_table_entry_value(table, entry);
    MalString *previous = mal_value_to_string(previous_value);
    MalString *next = mal_value_to_string(value);
    usize previous_length = mal_string_length(previous);
    usize value_length = mal_string_length(next);
    if (value_length > SIZE_MAX - 2
        || previous_length > SIZE_MAX - value_length - 2) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    usize joined_length = previous_length + 2 + value_length;
    char *joined = malloc(joined_length == 0 ? 1 : joined_length);
    if (joined == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    const c16 *previous_units = mal_string_code_units(previous);
    const c16 *value_units = mal_string_code_units(next);
    for (usize i = 0; i < previous_length; i++) joined[i] = (char) previous_units[i];
    memcpy(joined + previous_length, separator, 2);
    for (usize i = 0; i < value_length; i++) {
        joined[previous_length + 2 + i] = (char) value_units[i];
    }
    *scratch = http_ascii_value(vm, joined, joined_length);
    free(joined);
    mal_gc_write_barrier(previous_value);
    mal_table_entry_set_value(table, entry, *scratch);
    mal_gc_card(&headers->header, *scratch);
    return true;
}

enum { HTTP_INCOMING_HEADER_LAYOUT_LIMIT = 8 };

typedef struct {
    MalShape *shape;
    const HttpCommonName *names[HTTP_INCOMING_HEADER_LAYOUT_LIMIT];
} MalNodeHttpHeaderLayout;

static MalNodeHttpHeaderLayout *http_incoming_header_layout(MalVm *vm, usize count) {
    // Keep one shape per small arity so peers cannot grow the shape tree without bound.
    static MAL_ISOLATE_LOCAL u64 heap_identity;
    static MAL_ISOLATE_LOCAL MalNodeHttpHeaderLayout layouts[HTTP_INCOMING_HEADER_LAYOUT_LIMIT];
    if (count == 0 || count > countof(layouts)) return nullptr;
    if (heap_identity != vm->heap.identity) {
        memset(layouts, 0, sizeof(layouts));
        heap_identity = vm->heap.identity;
    }
    return &layouts[count - 1];
}

static bool http_incoming_headers_in_layout(
    MalVm *vm, const MalNodeHttpHeaderLayout *layout,
    const MalNodeHttpIncomingHeader *headers, u32 count,
    MalValue *headers_out, MalValue *raw_headers_out) {
    bool lowercase[HTTP_INCOMING_HEADER_LAYOUT_LIMIT];
    for (u32 i = 0; i < count; i++) {
        const HttpCommonName *expected = layout->names[i];
        if (headers[i].name_len != expected->length) return false;
        lowercase[i] = true;
        for (u32 j = 0; j < expected->length; j++) {
            u8 wire = (u8) headers[i].name[j];
            u8 lower = (u8) expected->name[j];
            if (wire == lower) continue;
            if (mal_ascii_to_lower(wire) != lower) return false;
            lowercase[i] = false;
        }
    }

    MalValue values[HTTP_INCOMING_HEADER_LAYOUT_LIMIT * 3 + 1] = {0};
    MalValue *raw = values + count;
    MalRootSpan root;
    mal_gc_root(&root, values, count * 3 + 1);
    for (u32 i = 0; i < count; i++) {
        const MalNodeHttpIncomingHeader *header = &headers[i];
        raw[2 * i] = lowercase[i] ? layout->shape->props[i].key
            : http_ascii_value(vm, header->name, header->name_len);
        values[i] = http_ascii_value(vm, header->value, header->value_len);
        raw[2 * i + 1] = values[i];
    }
    raw[2 * count] = mal_value_from_array_object(mal_array_object_new_from_values(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), raw, 2 * count));
    *headers_out = mal_value_from_object(mal_object_new_shaped(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]), layout->shape, values, count));
    *raw_headers_out = raw[2 * count];
    mal_gc_unroot(&root);
    return true;
}

static bool http_incoming_headers(
    MalVm *vm, const MalNodeHttpIncomingHeader *headers, usize count,
    MalValue *headers_out, MalValue *raw_headers_out, bool join_duplicate_headers) {
    MalNodeHttpHeaderLayout *layout = http_incoming_header_layout(vm, count);
    if (layout != nullptr && layout->shape != nullptr) {
        if (http_incoming_headers_in_layout(vm, layout, headers, (u32) count, headers_out, raw_headers_out))
            return true;
        layout = nullptr;
    }
    MalString *keys[HTTP_INCOMING_HEADER_LAYOUT_LIMIT];
    MalValue roots[] = {
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *normalized = mal_intrinsic_new_object(vm);
    roots[0] = mal_value_from_object(normalized);
    (void) mal_object_properties(normalized);
    MalArrayObject *raw = mal_intrinsic_new_dense_array(vm, (u32) (count * 2));
    roots[1] = mal_value_from_array_object(raw);
    bool ok = true;
    for (usize i = 0; i < count; i++) {
        const MalNodeHttpIncomingHeader *header = &headers[i];
        const HttpCommonName *name = http_incoming_header_names(
            vm, header->name, header->name_len, &roots[2], &roots[3]);
        if (layout != nullptr) {
            if (name == nullptr || strcmp(name->name, "set-cookie") == 0) {
                layout = nullptr;
            } else {
                layout->names[i] = name;
                keys[i] = mal_value_to_string(roots[2]);
            }
        }
        roots[4] = http_ascii_value(vm, header->value, header->value_len);
        if (!http_incoming_header_add(vm, normalized, roots[2], roots[4], &roots[5], join_duplicate_headers)) {
            ok = false;
            break;
        }
        (void) mal_array_object_dense_store(raw, (u32) (i * 2), roots[3]);
        (void) mal_array_object_dense_store(raw, (u32) (i * 2 + 1), roots[4]);
    }
    if (ok) {
        // Only distinct scalar fields can reproduce the dictionary as plain data slots.
        if (layout != nullptr && mal_table_size(mal_object_overflow(normalized)) == count)
            layout->shape = mal_shape_from_string_keys(&vm->heap, keys, (u32) count);
        *headers_out = roots[0];
        *raw_headers_out = roots[1];
    }
    mal_gc_unroot(&root);
    return ok;
}

/* Gives an incoming message the fields of `head` under both names: normalized, and as a raw
 * list. False with a pending exception. */
static bool http_incoming_fields(
    MalVm *vm, MalValue message, const MalHttpCodecHead *head, const char *name, const char *raw_name,
    bool join_duplicate_headers) {
    usize count = head->field_count < HTTP_CODEC_HEADER_PAIRS_MAX
        ? head->field_count : HTTP_CODEC_HEADER_PAIRS_MAX;
    MalNodeHttpIncomingHeader inline_headers[MAL_HTTP_CODEC_INLINE_FIELDS];
    MalNodeHttpIncomingHeader *headers = count <= countof(inline_headers)
        ? inline_headers : malloc(count * sizeof(*headers));
    for (usize i = 0; headers != nullptr && i < count; i++) {
        const MalHttpCodecField *field = &head->fields[i];
        headers[i] = (MalNodeHttpIncomingHeader) {
            (const char *) mal_http_codec_field_name(head, field), field->name_length,
            (const char *) mal_http_codec_field_value(head, field), field->value_length,
        };
    }
    MalValue roots[] = {message, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = headers != nullptr
        && http_incoming_headers(vm, headers, count, &roots[1], &roots[2], join_duplicate_headers);
    if (ok) {
        http_define_own(vm, roots[0], name, roots[1]);
        http_define_own(vm, roots[0], raw_name, roots[2]);
    } else {
        mal_vm_throw_allocation_error(vm);
    }
    mal_gc_unroot(&root);
    if (headers != inline_headers) free(headers);
    return ok;
}

static bool http_request_has_host(const MalNodeHttpRequestState *state) {
    for (usize i = 0; i < state->header_count; i++) {
        const MalNodeHttpIncomingHeader *header = &state->headers[i];
        if (header->name_len != 4) continue;
        usize at = 0;
        while (at < 4 && mal_ascii_to_lower((u8) header->name[at]) == (c16) "host"[at]) at++;
        if (at == 4) return true;
    }
    return false;
}

static void http_upgrade_closed(void *data, MalHttpResponseEnd end, MalHttpSocketFailure failure) {
    (void) end; (void) failure;
    ((MalNodeHttpRequestState *) data)->conn = nullptr;
}

static void http_throw_upgrade_unlinked(MalVm *vm) {
    mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
        "This program cannot hand over HTTP connections: name the 'upgrade' or 'connect' event as a string literal");
}

/*
 * Node's parser for a request that asks for another protocol. The server's
 * shouldUpgradeCallback, by default whether anyone listens for 'upgrade', decides whether
 * it is an ordinary request after all, which is false here; a CONNECT request never is.
 * An accepted one has no response, and without a listener its connection closes.
 */
static bool http_request_upgrade(MalVm *vm, MalNodeHttpRequestState *state, MalValue socket) {
    bool connect = strcmp(state->method, "CONNECT") == 0;
    const char *event = connect ? "connect" : "upgrade";
    bool heard = mal_node_events_listener_count(vm, state->server_receiver, event) > 0;
    bool accept = connect || heard;
    if (!connect) {
        MalValue decide = http_agent_field(vm, state->server_receiver, "shouldUpgradeCallback");
        if (vm->completion.kind != MAL_COMPLETION_THROW && mal_value_is_callable(decide))
            accept = mal_value_is_truthy(mal_vm_call_value(vm, decide, state->server_receiver, &state->request, 1).value);
        heard = mal_node_events_listener_count(vm, state->server_receiver, event) > 0;
    }
    bool threw = vm->completion.kind == MAL_COMPLETION_THROW;
    if (!accept && !threw) {
        mal_http_conn_decide_upgrade(state->conn, false);
        return false;
    }
    http_define(vm, state->request, "upgrade", mal_value_new_boolean(true));
    http_response_index_remove(state);
    state->response = mal_value_new_undefined();
    if (state->response_end_counted) mal_host(vm)->pending_http_completions--;
    state->response_end_counted = false;
    state->ended = state->response_transport_complete = state->response_terminal_delivered = true;
    state->response_succeeded = state->request_settled = true;
    if (state->conn != nullptr) mal_http_conn_on_response_complete(state->conn, http_upgrade_closed, state);
    if (!threw && heard && http_socket_hooks != nullptr) {
        http_socket_hooks->upgrade_request(vm, state, socket, event);
        return true;
    }
    mal_http_conn_abort(state->conn);
    if (!threw && heard) http_throw_upgrade_unlinked(vm);
    return true;
}

static void http_request_dispatch(MalVm *vm, MalNodeHttpRequestState *state) {
#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_realm_switch(vm, state->realm);
#endif
    state->pending = false;
    MalValue request_values[] = {
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan request_values_root;
    mal_gc_root(&request_values_root, request_values, countof(request_values));
    state->request = http_new_incoming_message(vm);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto fail;
    if (state->write_high_water >= 0) http_incoming_set_high_water(vm, state->request, state->write_high_water);
    if (state->request_body_expected) http_incoming_set_reading_more(vm, state->request, true);
    state->response = http_new_server_response(vm);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto fail;
    if (!http_response_index_insert(state) || !http_request_index_insert(state)) {
        mal_vm_throw_allocation_error(vm);
        goto fail;
    }

    MalValue roots[] = {
        state->request, state->response, mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    http_incoming_message_dispatch_shapes(vm);
    if (!http_incoming_headers(
            vm, state->headers, state->header_count, &roots[2], &roots[3], false)) {
        mal_vm_throw_allocation_error(vm);
        mal_gc_unroot(&root);
        goto fail;
    }
    roots[4] = http_server_socket_facade(vm, state->conn, state->server_receiver);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        mal_gc_unroot(&root);
        goto fail;
    }
    roots[5] = mal_value_from_object(mal_intrinsic_new_object(vm));
    roots[6] = mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0));

    request_values[0] = http_method_value(vm, state->method, state->method_len);
    request_values[1] = http_ascii_value(vm, state->target, state->target_len);
    request_values[2] = roots[2];
    request_values[3] = roots[3];
    request_values[4] = mal_value_from_string(mal_intrinsic_static_ascii(
        vm, (const byte *) (state->minor_version == 0 ? "1.0" : "1.1")));
    request_values[5] = mal_value_from_i32(1);
    request_values[6] = mal_value_from_i32(state->minor_version);
    // Node's parser completes the message after 'request', even one that arrived whole.
    request_values[7] = mal_value_new_boolean(false);
    request_values[8] = mal_value_new_boolean(false);
    request_values[9] = mal_value_new_boolean(false);
    request_values[10] = roots[5];
    request_values[11] = roots[6];

    if (mal_object_try_append_shaped_values(
            mal_value_to_object(roots[0]),
            &vm->node_http_incoming_message_dispatch_append_plan,
            request_values, (u32) countof(request_values)) ||
        http_try_append_constructed_request(vm, mal_value_to_object(roots[0]), request_values, countof(request_values))) {
        MAL_PERF_COUNT(http_incoming_message_shape_append_batches);
        MAL_PERF_ADD(http_incoming_message_shape_append_slots,
                     countof(request_values));
        MAL_PERF_ADD(http_incoming_message_slot_growths_avoided,
                     countof(request_values) - 1);
    } else {
        MAL_PERF_COUNT(http_incoming_message_shape_append_fallbacks);
        http_define_own(vm, roots[0], "method", request_values[0]);
        http_define_own(vm, roots[0], "url", request_values[1]);
        http_define_own(vm, roots[0], "headers", request_values[2]);
        http_define_own(vm, roots[0], "rawHeaders", request_values[3]);
        http_define_own(vm, roots[0], "httpVersion", request_values[4]);
        http_define_own(vm, roots[0], "httpVersionMajor", request_values[5]);
        http_define_own(vm, roots[0], "httpVersionMinor", request_values[6]);
        http_define_own(vm, roots[0], "complete", request_values[7]);
        http_define_own(vm, roots[0], "aborted", request_values[8]);
        http_define_own(vm, roots[0], "upgrade", request_values[9]);
        http_define_own(vm, roots[0], "trailers", request_values[10]);
        http_define_own(vm, roots[0], "rawTrailers", request_values[11]);
    }
    http_define_own(vm, roots[0], "socket", roots[4]);
    if (state->upgrade && http_request_upgrade(vm, state, roots[4])) {
        mal_gc_unroot(&root);
        goto done;
    }

    // Preserve construction and any unusual constructor layout. Only the exact
    // canonical source shape can append both dispatch fields with one slot growth.
    http_server_response_shapes(vm);
    MalValue response_values[] = {roots[4], roots[4], roots[0]};
    if (mal_object_try_append_shaped_values(
            mal_value_to_object(roots[1]),
            &vm->node_http_server_response_dispatch_append_plan,
            response_values, (u32) countof(response_values))) {
        MAL_PERF_COUNT(http_response_shape_append_batches);
        MAL_PERF_ADD(http_response_shape_append_slots, countof(response_values));
        MAL_PERF_ADD(http_response_slot_growths_avoided,
                     countof(response_values) - 1);
    } else if (mal_object_try_append_shaped_values(
                   mal_value_to_object(roots[1]),
                   &vm->node_http_server_response_constructed_dispatch_append_plan,
                   &response_values[1], 2)) {
        http_define_own(vm, roots[1], "socket", roots[4]);
        MAL_PERF_COUNT(http_response_shape_append_batches);
        MAL_PERF_ADD(http_response_shape_append_slots, 2);
        MAL_PERF_COUNT(http_response_slot_growths_avoided);
    } else {
        MAL_PERF_COUNT(http_response_shape_append_fallbacks);
        http_define_own(vm, roots[1], "socket", roots[4]);
        http_define_own(vm, roots[1], "connection", roots[4]);
        http_define_own(vm, roots[1], "req", roots[0]);
    }

    // A close listener registered before this response must see the socket first.
    // Once there are listeners on both sides of the assignment, the emitter owns the ordering.
    if (mal_node_events_listener_count(vm, roots[4], "close") != 0) {
        state->socket_close_listener = mal_native_function_object_new_with_slots(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_static_ascii(vm, (const byte *) "onServerResponseClose"),
            http_outgoing_close_task, &roots[1], 1);
        MalValue arguments[] = {
            mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "close")),
            mal_value_from_native_function_object(state->socket_close_listener),
        };
        if (!http_call_method(vm, roots[4], "on", arguments, 2)) {
            mal_gc_unroot(&root);
            goto fail;
        }
    }

    /* Node's parserOnIncoming answers some requests itself: an HTTP/1.1 request without
     * Host gets the 400 RFC 9112 requires unless server.requireHostHeader is off, and an
     * expectation picks the event or is refused. */
    const char *event = "request";
    i32 refusal = 0;
    if (state->minor_version == 1 && !http_request_has_host(state)) {
        MalValue require = mal_value_new_undefined();
        (void) mal_vm_get_static(vm, state->server_receiver, (const byte *) "requireHostHeader", &require);
        if (vm->completion.kind == MAL_COMPLETION_THROW) {
            mal_gc_unroot(&root);
            goto fail;
        }
        if (mal_value_is_truthy(require)) refusal = 400;
    }
    if (refusal == 0 && state->expectation == MAL_HTTP_EXPECT_CONTINUE) {
        if (mal_node_events_listener_count(vm, state->server_receiver, "checkContinue") > 0)
            event = "checkContinue";
        else if (state->conn != nullptr)
            (void) mal_http_conn_write_interim(state->conn, 100, "Continue", nullptr, 0);
    } else if (refusal == 0 && state->expectation == MAL_HTTP_EXPECT_OTHER) {
        if (mal_node_events_listener_count(vm, state->server_receiver, "checkExpectation") > 0)
            event = "checkExpectation";
        else
            refusal = 417;
    }
    if (refusal != 0) {
        // As Node does, the missing-Host 400 passes its Connection: close to writeHead
        // rather than calling setHeader, which a response subclass may override.
        MalValue head[] = {mal_value_from_i32(refusal), mal_value_new_undefined()};
        MalRootSpan head_root;
        mal_gc_root(&head_root, head, countof(head));
        if (refusal == 400) {
            MalValue connection[] = {
                mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "Connection")),
                mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "close")),
            };
            head[1] = mal_value_from_array_object(mal_array_object_new_from_values(&vm->heap,
                mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]), connection, 2));
        }
        if (http_call_method(vm, roots[1], "writeHead", head, refusal == 400 ? 2 : 1))
            (void) http_call_method(vm, roots[1], "end", nullptr, 0);
        mal_gc_unroot(&head_root);
    } else {
        MalValue emit_args[] = {
            mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) event)),
            roots[0], roots[1],
        };
        (void) http_call_method(vm, state->server_receiver, "emit", emit_args, 3);
    }
    mal_gc_unroot(&root);
done:
    mal_gc_unroot(&request_values_root);
    (void) mal_host_recover_uncaught(vm);
#if MAL_REALMS
    mal_realm_switch(vm, saved_realm);
#endif
    return;

fail:
    // The program never got this request, so nothing else can answer it.
    if (!state->ended) mal_http_conn_abort(state->conn);
    goto done;
}

static MalValue http_client_error(MalVm *vm, const char *message) {
    mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                       (const byte *) (message == nullptr ? "HTTP request failed" : message));
    MalValue error = vm->completion.value;
    vm->completion = (MalCompletion) {
        .kind = MAL_COMPLETION_NORMAL,
        .value = mal_value_new_undefined(),
    };
    return error;
}

static MalValue http_client_coded_error(MalVm *vm, const char *message, const char *code) {
    MalValue roots[] = {http_client_error(vm, message), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) code));
    http_define(vm, roots[0], "code", roots[1]);
    mal_gc_unroot(&root);
    return roots[0];
}

static MalValue http_client_failure_error(
    MalVm *vm, const MalNodeHttpClientState *state, bool hung_up,
    const MalHttpClientResult *result) {
    MalHttpClientFailure failure = result == nullptr
        ? MAL_HTTP_CLIENT_FAILURE_OTHER : result->failure;
    if (hung_up) return http_client_coded_error(vm, "socket hang up", "ECONNRESET");
    if (failure == MAL_HTTP_CLIENT_FAILURE_TIMEOUT) {
        return http_client_coded_error(vm, result->error, "ETIMEDOUT");
    }
    if (failure == MAL_HTTP_CLIENT_FAILURE_TLS_NAME) {
        const char *name = state->server_name != nullptr ? state->server_name : state->host;
        MalValue error = http_client_coded_error(vm, "Hostname/IP does not match certificate's altnames", "ERR_TLS_CERT_ALTNAME_INVALID");
        MalRootSpan root;
        mal_gc_root(&root, &error, 1);
        http_define(vm, error, "host", http_ascii_value(vm, name, strlen(name)));
        mal_gc_unroot(&root);
        return error;
    }
    if (failure == MAL_HTTP_CLIENT_FAILURE_HEADER_OVERFLOW) {
        return http_client_coded_error(vm, result->error, "HPE_HEADER_OVERFLOW");
    }
    if (failure == MAL_HTTP_CLIENT_FAILURE_CONNECT) {
        return mal_node_http_connect_error(vm, result);
    }
    if (failure == MAL_HTTP_CLIENT_FAILURE_SOCKET) {
        return mal_node_socket_error(vm, result->error_number, result->syscall, nullptr, 0);
    }
    if (failure == MAL_HTTP_CLIENT_FAILURE_RESOLUTION) {
        MalValue error = mal_node_http_lookup_error(state->lookup_callback);
        if (!mal_value_is_nil(error)) return error;
        return mal_node_dns_system_error(vm, "getaddrinfo", result->resolution.kind == MAL_DNS_ERROR_SYSTEM
            ? EAI_SYSTEM : result->resolution.resolver_code, result->resolution.system_errno, state->host);
    }
    return http_client_error(vm, result == nullptr ? nullptr : result->error);
}

/* Moves the first `count` writes, which the transport wrote, out of the queue before
 * anything observes their completion: a 'drain' listener or a write callback may
 * write again, and the pump must not send these twice. */
static void http_client_detach_writes(MalNodeHttpClientState *state, usize count) {
    if (count == 0 || state->write_head == nullptr) return;
    MalNodeHttpResponseWrite *last = state->write_head;
    for (usize i = 1; i < count && last->next != nullptr; i++) last = last->next;
    MalNodeHttpResponseWrite **written = &state->written;
    while (*written != nullptr) written = &(*written)->next;
    *written = state->write_head;
    state->write_head = last->next;
    if (state->write_head == nullptr) state->write_tail = nullptr;
    last->next = nullptr;
}

/* Calls the detached writes' callbacks in order; once one throws, the rest are dropped. */
static void http_client_call_written(MalVm *vm, MalNodeHttpClientState *state) {
    MalValue callback = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &callback, 1);
    while (state->written != nullptr) {
        MalNodeHttpResponseWrite *write = state->written;
        state->written = write->next;
        callback = write->callback;
        MalAsyncContext *callback_context = write->async_context;
        http_write_free(write);
        if (mal_value_is_undefined(callback) || vm->completion.kind == MAL_COMPLETION_THROW) continue;
        MalAsyncContextScope scope;
        mal_async_context_scope_enter(vm, &scope, callback_context);
        MalValue no_error = mal_value_new_null();
        mal_vm_call_value(vm, callback, mal_value_new_undefined(), &no_error, 1);
        mal_async_context_scope_exit(vm, &scope);
    }
    mal_gc_unroot(&root);
}

static void http_client_dispatch_write(
    MalVm *vm, MalNodeHttpClientState *state,
    const MalHttpClientProgress *progress) {
    MalNodeHttpUploadSegment *segment = state->segment_count == 0 ? nullptr : &state->segments[state->segment_first];
    if (segment == nullptr || progress->token + state->segment_count != state->next_write_token
        || segment->bytes != progress->length) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                           "Invalid HTTP upload completion");
        return;
    }
    usize completed = segment->entries;
    state->queued_write_bytes -= segment->bytes;
    state->segment_bytes -= segment->bytes;
    state->segment_first = (state->segment_first + 1) % state->segment_capacity;
    state->segment_count--;
    http_client_detach_writes(state, completed);
    // Node's socket emits 'drain' before the callbacks of the writes that drained it,
    // and an ended request emits none.
    if (http_client_pump(vm, state)) {
        http_client_maybe_drain(vm, state);
    } else {
        http_client_cancel(vm, state, vm->completion.value);
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    }
    http_client_call_written(vm, state);
    if (mal_host_recover_uncaught(vm) && progress->end_stream) {
        state->upload_complete = true;
        http_define(
            vm, state->request, "writableFinished", mal_value_new_boolean(true));
        http_put(vm, state->request, "writable", mal_value_new_boolean(false));
        // Node 26's onFinish calls the end() callbacks before the 'finish' listeners.
        http_end_callbacks_run(vm, &state->end_callbacks, mal_value_new_null());
        if (vm->completion.kind != MAL_COMPLETION_THROW) http_emit(vm, state->request, "finish");
    }
    if (mal_host_recover_uncaught(vm)
        && state->response_complete && !state->upload_complete
        && state->segment_count == 0 && !state->cancelled) {
        (void) mal_http_client_response_complete_ack(
            mal_host(vm), state->operation);
    }
}

static void http_client_dispatch_head(
    MalVm *vm, MalNodeHttpClientState *state, const MalHttpCodecHead *head) {
    if (head == nullptr || state->response_head_seen) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                           "Invalid HTTP response head");
        return;
    }
    MalCompletion completion = mal_vm_construct_value(
        vm, vm->intrinsics[MAL_INTRINSIC_NODE_HTTP_INCOMING_MESSAGE_CONSTRUCTOR],
        nullptr, 0);
    if (completion.kind == MAL_COMPLETION_THROW) return;
    MalValue roots[] = {
        completion.value, state->assigned->socket, mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (state->write_high_water >= 0) http_incoming_set_high_water(vm, roots[0], state->write_high_water);
    roots[2] = mal_value_from_object(mal_intrinsic_new_object(vm));
    roots[3] = mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0));
    http_define_own(vm, roots[0], "statusCode", mal_value_from_i32(head->status_code));
    http_define_own(
        vm, roots[0], "statusMessage",
        http_ascii_value(
            vm, (const char *) mal_http_codec_head_status(head),
            head->status_length));
    if (!http_incoming_fields(vm, roots[0], head, "headers", "rawHeaders", state->join_duplicate_headers)) goto done;
    char version[32];
    int version_length = snprintf(
        version, sizeof(version), "%d.%d", head->major_version,
        head->minor_version);
    if (version_length < 0 || (usize) version_length >= sizeof(version)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                           "Invalid HTTP response version");
        goto done;
    }
    http_define_own(
        vm, roots[0], "httpVersion",
        http_ascii_value(vm, version, (usize) version_length));
    http_define_own(
        vm, roots[0], "httpVersionMajor", mal_value_from_i32(head->major_version));
    http_define_own(
        vm, roots[0], "httpVersionMinor", mal_value_from_i32(head->minor_version));
    http_define_own(vm, roots[0], "complete", mal_value_new_boolean(false));
    http_define_own(vm, roots[0], "aborted", mal_value_new_boolean(false));
    http_define_own(vm, roots[0], "upgrade", mal_value_new_boolean(head->upgrade));
    http_define_own(vm, roots[0], "trailers", roots[2]);
    http_define_own(vm, roots[0], "rawTrailers", roots[3]);
    http_define_own(vm, roots[0], "socket", roots[1]);
    http_define_own(vm, roots[0], "req", state->request);
    http_define(vm, state->request, "res", roots[0]);
    state->response = roots[0];
    state->response_head_seen = true;
    state->response_keep_alive = head->keep_alive;
    if (head->upgrade) {
        const char *event = strcmp(state->method, "CONNECT") == 0 ? "connect" : "upgrade";
        // Node destroys a request whose connection nobody takes over, without an error.
        if (mal_node_events_listener_count(vm, state->request, event) == 0)
            http_client_cancel(vm, state, mal_value_new_undefined());
        else if (http_socket_hooks == nullptr) http_throw_upgrade_unlinked(vm);
        else http_socket_hooks->upgrade_response(vm, state, event);
        goto done;
    }
    MalValue end = mal_value_from_native_function_object(mal_native_function_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]), mal_intrinsic_ascii(vm, "responseEnd"),
        http_agent_response_end));
    if (!http_once(vm, state->response, "end", end)) goto done;
    bool discard = mal_node_events_listener_count(vm, state->request, "response") == 0;
    MalValue emit_args[] = {
        mal_value_from_string(
            mal_intrinsic_static_ascii(vm, (const byte *) "response")),
        roots[0],
    };
    (void) http_call_method(vm, state->request, "emit", emit_args, 2);
    if (discard && !state->cancelled) http_call_method(vm, state->response, "resume", nullptr, 0);
done:
    mal_gc_unroot(&root);
}

/* Node's parserOnIncomingClient for an interim head: 'continue' for a 100, then
 * 'information' for each one. The request's body and the final response go on as if
 * the head had not come; a client that waits for 'continue' writes the body itself. */
static void http_client_dispatch_information(
    MalVm *vm, MalNodeHttpClientState *state, const MalHttpCodecHead *head) {
    if (head == nullptr || state->response_head_seen) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Invalid HTTP interim response");
        return;
    }
    if (head->status_code == 100 && !http_emit(vm, state->request, "continue")) return;
    char version[32];
    int version_length = snprintf(version, sizeof(version), "%d.%d", head->major_version, head->minor_version);
    if (version_length < 0 || (usize) version_length >= sizeof(version)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Invalid HTTP response version");
        return;
    }
    MalValue roots[] = {
        mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "information")),
        mal_value_from_object(mal_intrinsic_new_object(vm)),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    http_define_own(vm, roots[1], "statusCode", mal_value_from_i32(head->status_code));
    http_define_own(vm, roots[1], "statusMessage",
        http_ascii_value(vm, (const char *) mal_http_codec_head_status(head), head->status_length));
    http_define_own(vm, roots[1], "httpVersion", http_ascii_value(vm, version, (usize) version_length));
    http_define_own(vm, roots[1], "httpVersionMajor", mal_value_from_i32(head->major_version));
    http_define_own(vm, roots[1], "httpVersionMinor", mal_value_from_i32(head->minor_version));
    if (http_incoming_fields(vm, roots[1], head, "headers", "rawHeaders", state->join_duplicate_headers))
        (void) http_call_method(vm, state->request, "emit", roots, 2);
    mal_gc_unroot(&root);
}

static MalValue http_stream_written(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) receiver; (void) nt;
    MalNativeFunctionObject *callback = mal_value_to_native_function_object(callee);
    MalNodeHttpClientState *state = http_client_state(mal_native_function_object_get_slot(callback, 0));
    mal_native_function_object_set_slot(callback, 0, mal_value_new_undefined());
    if (state != nullptr && !state->cancelled) {
        if (argc && mal_value_is_truthy(args[0])) http_client_cancel(vm, state, args[0]);
        else mal_http_client_stream_written(mal_host(vm), state->operation);
    }
    return mal_value_new_undefined();
}

static void http_dispatch_ticket(MalVm *vm, MalNodeHttpClientState *state, MalHttpClientProgress *progress) {
    MalNodeHttpAgentSocket *s = state->assigned;
    if (progress->ticket != nullptr && s != nullptr && !state->cancelled)
        state->sessions->emit(vm, s->socket, s->agent, s->name, s->ticket_checker, s->ticket_verified, progress);
}

static void http_client_dispatch_progress(
    MalVm *vm, MalNodeHttpClientState *state, MalHttpClientProgress *progress) {
    if (progress == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                           "Invalid HTTP client progress");
        return;
    }
    if (state->cancelled) return;
    if (progress->kind == MAL_HTTP_CLIENT_PROGRESS_STREAM_WRITE) {
        if (progress->length == 0) {
            mal_http_client_stream_written(mal_host(vm), state->operation);
            return;
        }
        byte *bytes = progress->bytes;
        progress->bytes = nullptr;
        MalValue args[] = {mal_node_buffer_from_owned_bytes(vm, bytes, progress->length), mal_value_new_undefined()};
        MalRootSpan root;
        mal_gc_root(&root, args, countof(args));
        args[1] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]), mal_intrinsic_ascii(vm, "onwrite"),
            http_stream_written, &state->request, 1));
        http_call_method(vm, state->assigned->socket, "write", args, 2);
        mal_gc_unroot(&root);
        return;
    }
    if (progress->kind == MAL_HTTP_CLIENT_PROGRESS_SOCKET_DATA) {
        byte *bytes = progress->bytes;
        progress->bytes = nullptr;
        MalValue chunk = mal_node_buffer_from_owned_bytes(vm, bytes, progress->length);
        if (state->assigned != nullptr && vm->completion.kind != MAL_COMPLETION_THROW)
            mal_node_events_emit_named(vm, state->assigned->socket, "data", &chunk);
        return;
    }
    if (progress->kind == MAL_HTTP_CLIENT_PROGRESS_SOCKET_TIMEOUT) {
        if (state->assigned != nullptr) http_emit(vm, state->assigned->socket, "timeout");
        return;
    }
    if (progress->kind == MAL_HTTP_CLIENT_PROGRESS_TLS_SESSION) {
        http_dispatch_ticket(vm, state, progress);
        return;
    }
    if (progress->kind == MAL_HTTP_CLIENT_PROGRESS_SECURE_CONNECTED) {
        MalValue socket = state->assigned->socket;
        http_define(vm, socket, "servername", state->server_name == nullptr ? mal_value_new_boolean(false)
            : http_ascii_value(vm, state->server_name, strlen(state->server_name)));
        const char *name = state->server_name == nullptr ? state->host : state->server_name;
        const MalTlsClient *session = mal_http_agent_tls_session(mal_host(vm), state->operation);
        state->assigned->session_reused = state->sessions->reused(session);
        MalValue error = state->verify_peer(vm, session,
            socket, state->tls_options, http_ascii_value(vm, name, strlen(name)),
            state->cached_identity_verified && state->assigned->session_reused);
        if (vm->completion.kind == MAL_COMPLETION_THROW || state->cancelled) return;
        if (mal_value_is_truthy(error)) {
            state->assigned->had_error = true;
            http_client_cancel(vm, state, error);
            state->destroy_error_queued = true;
            if (http_emit_error(vm, state->request, error) && mal_node_events_listener_count(vm, socket, "error") > 0)
                http_emit_error(vm, socket, error);
            return;
        }
        state->assigned->ticket_checker = state->request_identity ? mal_value_new_undefined() : state->identity_checker;
        state->assigned->ticket_verified = http_agent_data(vm, socket, "authorized") == mal_value_new_boolean(true);
        if (http_emit(vm, socket, "secureConnect")) http_dispatch_ticket(vm, state, progress);
        if (!state->cancelled && vm->completion.kind != MAL_COMPLETION_THROW)
            mal_http_agent_tls_verified(mal_host(vm), state->operation);
        return;
    }
    if (progress->kind == MAL_HTTP_CLIENT_PROGRESS_CONNECTED) {
        MalValue socket = state->assigned->socket;
        http_define(vm, socket, "connecting", mal_value_new_boolean(false));
        http_define(vm, socket, "pending", mal_value_new_boolean(false));
        http_define(vm, socket, "readyState", http_ascii_value(vm, "open", 4));
        MalNetEndpoint local, remote;
        if (mal_http_agent_endpoints(mal_host(vm), state->operation, &local, &remote)) {
            http_define(vm, socket, "localAddress", http_ascii_value(vm, local.address, strlen(local.address)));
            http_define(vm, socket, "remoteAddress", http_ascii_value(vm, remote.address, strlen(remote.address)));
            http_define(vm, socket, "localPort", mal_value_from_i32(local.port));
            http_define(vm, socket, "remotePort", mal_value_from_i32(remote.port));
            http_define(vm, socket, "localFamily", http_endpoint_family(vm, local.family));
            http_define(vm, socket, "remoteFamily", http_endpoint_family(vm, remote.family));
        }
        http_emit(vm, socket, "connect");
        return;
    }
    if (progress->kind == MAL_HTTP_CLIENT_PROGRESS_WRITE_COMPLETE) {
        http_client_dispatch_write(vm, state, progress);
        if (state->assigned != nullptr && state->assigned->raw_backpressured) http_socket_maybe_drain(state->assigned);
        if (state->consumed) http_agent_release(state);
        return;
    }
    if (progress->kind == MAL_HTTP_CLIENT_PROGRESS_RESPONSE_HEAD) {
        http_client_dispatch_head(vm, state, progress->head);
        return;
    }
    if (progress->kind == MAL_HTTP_CLIENT_PROGRESS_INFORMATION) {
        http_client_dispatch_information(vm, state, progress->head);
        return;
    }
    if (progress->kind == MAL_HTTP_CLIENT_PROGRESS_RESPONSE_BODY) {
        if (!state->response_head_seen || state->response_complete
            || state->response_destroyed) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                               "Invalid HTTP response body progress");
            return;
        }
        byte *bytes = progress->bytes;
        progress->bytes = nullptr;
        MalValue chunk = mal_node_buffer_from_owned_bytes(
            vm, bytes, progress->length);
        MalRootSpan root;
        mal_gc_root(&root, &chunk, 1);
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            (void) http_call_method(vm, state->response, "push", &chunk, 1);
        }
        mal_gc_unroot(&root);
        return;
    }
    if (progress->kind == MAL_HTTP_CLIENT_PROGRESS_RESPONSE_COMPLETE) {
        if (!state->response_head_seen || state->response_complete) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                               "Invalid HTTP response completion");
            return;
        }
        state->response_complete = true;
        http_define(vm, state->response, "complete", mal_value_new_boolean(true));
        MalValue end = mal_value_new_null();
        if (progress->head == nullptr
            || http_incoming_fields(vm, state->response, progress->head, "trailers", "rawTrailers",
                state->join_duplicate_headers))
            (void) http_call_method(vm, state->response, "push", &end, 1);
        if (!state->upload_complete && state->segment_count == 0
            && !state->cancelled) {
            (void) mal_http_client_response_complete_ack(
                mal_host(vm), state->operation);
        }
        return;
    }
    mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                       "Unknown HTTP client progress");
}

// Calls each pending upload callback once with `error`.
static void http_client_fail_writes(
    MalVm *vm, MalNodeHttpClientState *state, MalValue error) {
    if (mal_value_is_nil(error) || vm->completion.kind == MAL_COMPLETION_THROW) return;
    usize callback_count = 0;
    for (MalNodeHttpResponseWrite *write = state->write_head;
         write != nullptr; write = write->next) {
        if (!mal_value_is_undefined(write->callback)) callback_count++;
    }
    MalValue *callbacks = callback_count == 0 || callback_count > INT32_MAX
        ? nullptr : malloc(callback_count * sizeof(*callbacks));
    MalAsyncContext **callback_contexts =
        callbacks == nullptr ? nullptr
                             : malloc(callback_count * sizeof(*callback_contexts));
    if (callbacks != nullptr && callback_contexts != nullptr) {
        usize callback_index = 0;
        for (MalNodeHttpResponseWrite *write = state->write_head;
             write != nullptr; write = write->next) {
            if (mal_value_is_undefined(write->callback)) continue;
            callbacks[callback_index++] = write->callback;
            callback_contexts[callback_index - 1] = write->async_context;
            write->callback = mal_value_new_undefined();
        }
        MalRootSpan callbacks_root;
        mal_gc_root(&callbacks_root, callbacks, (i32) callback_count);
        MalRootSpan error_root;
        mal_gc_root(&error_root, &error, 1);
        for (usize i = 0; i < callback_count; i++) {
            MalAsyncContextScope scope;
            mal_async_context_scope_enter(vm, &scope, callback_contexts[i]);
            mal_vm_call_value(vm, callbacks[i], mal_value_new_undefined(), &error, 1);
            mal_async_context_scope_exit(vm, &scope);
            if (vm->completion.kind == MAL_COMPLETION_THROW) break;
        }
        mal_gc_unroot(&error_root);
        mal_gc_unroot(&callbacks_root);
    }
    free(callback_contexts);
    free(callbacks);
}

static MalValue http_client_response_request_close(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    MalValue request = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    http_put(vm, request, "destroyed", mal_value_new_boolean(true));
    return http_outgoing_close_task(vm, receiver, args, argc, nt, callee);
}

static void http_client_dispatch_terminal(
    MalVm *vm, MalNodeHttpClientState *state, MalHostTask *task,
    const MalHttpClientResult *result) {
#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_realm_switch(vm, state->realm);
#endif
    bool success = !state->cancelled && task->result == MAL_HOST_TERMINAL_OK
        && state->upload_complete && state->response_complete;
    MalHttpClientFailure failure = result == nullptr
        ? MAL_HTTP_CLIENT_FAILURE_OTHER : result->failure;
    bool hung_up = failure == MAL_HTTP_CLIENT_FAILURE_PEER_CLOSED
        || (task->result == MAL_HOST_TERMINAL_CANCELLED
            && state->cancelled);
    bool response_cut = !success && state->response_head_seen && !state->response_complete;
    bool before_connection = failure == MAL_HTTP_CLIENT_FAILURE_CONNECT
        || failure == MAL_HTTP_CLIENT_FAILURE_RESOLUTION;
    bool read_failed = failure == MAL_HTTP_CLIENT_FAILURE_SOCKET && result->syscall != nullptr
        && strcmp(result->syscall, "read") == 0;
    // [0] is the request's error, [1] the response's and [2] the pending writes'.
    MalValue errors[] = {
        state->destroy_error, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, errors, countof(errors));
    if (state->response_destroyed) {
        errors[1] = errors[0];
    } else if (!success) {
        // A hang-up fails the request only while it has no response. It cuts short one that
        // is still coming in, and leaves a complete one alone.
        if (mal_value_is_nil(errors[0]) && !(state->response_head_seen && hung_up)) {
            errors[0] = http_client_failure_error(vm, state, hung_up, result);
        }
        if (response_cut) {
            errors[1] = mal_value_is_nil(state->response_destroy_error)
                ? http_client_coded_error(vm, "aborted", "ECONNRESET") : state->response_destroy_error;
            if (!mal_value_is_nil(errors[0]))
                mal_intrinsic_define_data(vm, mal_value_to_object(errors[1]), (const byte *) "cause",
                    errors[0], MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
        }
    }
    bool error_emitted = state->destroy_error_queued;
    if (!success && !before_connection) {
        errors[2] = mal_value_is_nil(errors[0]) ? errors[1] : errors[0];
        if (mal_value_is_nil(errors[2]) && !state->response_destroyed)
            errors[2] = http_client_failure_error(vm, state, hung_up, result);
        // A failed write calls the pending writes back with its error before the socket
        // emits it. A failed read destroys Node's socket, which emits its error first;
        // libuv then cancels the write the closed handle still queued.
        if (read_failed && !mal_value_is_nil(errors[2])) {
            if (!error_emitted && !mal_value_is_nil(errors[0])) {
                http_emit_error(vm, state->request, errors[0]);
                error_emitted = true;
            }
            if (mal_host_recover_uncaught(vm))
                errors[2] = mal_node_socket_error(vm, ECANCELED, "write", nullptr, 0);
        }
        http_client_fail_writes(vm, state, errors[2]);
        // The unfinished upload's last write fails, and Node's onFinish passes its error on.
        if (!mal_value_is_nil(errors[2]) && mal_host_recover_uncaught(vm))
            http_end_callbacks_run(vm, &state->end_callbacks, errors[2]);
    }
    if (!error_emitted && !mal_value_is_nil(errors[0])
        && mal_host_recover_uncaught(vm)) {
        http_emit_error(vm, state->request, errors[0]);
    }
    if (!state->response_destroyed) http_put(vm, state->request, "destroyed", mal_value_new_boolean(true));
    if (response_cut && !state->response_destroyed && mal_value_is_nil(state->response_destroy_error)
        && mal_host_recover_uncaught(vm)) {
        http_incoming_mark_destroyed(vm, state->response, errors[1]);
        http_incoming_abort(vm, state->response);
    }
    // res.destroy() closes the response before the request; a response the connection
    // cut short closes after it, as Node's socket close handler orders them.
    http_put(vm, state->request, "writable", mal_value_new_boolean(false));
    if (mal_host_recover_uncaught(vm)) {
        if (state->response_destroyed) {
            http_incoming_destroy_complete(vm, state->response, errors[1]);
            http_enqueue_destroy_task(vm, "requestClose", http_client_response_request_close, &state->request, 1);
        } else {
            http_outgoing_emit_close(vm, state->request);
            if (response_cut && mal_host_recover_uncaught(vm))
                http_incoming_destroy_complete(vm, state->response, errors[1]);
        }
    }
    if (before_connection && mal_host_recover_uncaught(vm)) {
        // Node fails writes queued on a socket that never connected after it closes.
        errors[1] = http_client_coded_error(
            vm, "Socket closed before the connection was established",
            "ERR_SOCKET_CLOSED_BEFORE_CONNECTION");
        http_client_fail_writes(vm, state, errors[1]);
        if (mal_host_recover_uncaught(vm))
            http_end_callbacks_run(vm, &state->end_callbacks, errors[1]);
    }
    mal_gc_unroot(&root);
    (void) mal_host_recover_uncaught(vm);
#if MAL_REALMS
    mal_realm_switch(vm, saved_realm);
#endif
}

static void http_client_dispatch_terminating(
    MalVm *vm, MalNodeHttpClientState *state, MalHostTask *task,
    const MalHttpClientResult *result) {
    if (state->upgraded && state->released) {
        http_client_free(state);
        return;
    }
    state->next = http_clients_terminating;
    http_clients_terminating = state;
    if (state->queued) {
        http_agent_remove(vm, state->agent, "requests", state->name, state->request);
        http_agent_unqueue(state);
    }
    if (state->assigned != nullptr) {
        MalNodeHttpAgentSocket *s = state->assigned;
        state->assigned = nullptr;
        if (state->sessions != nullptr && (task->result == MAL_HOST_TERMINAL_ERROR || mal_value_is_truthy(state->destroy_error)))
            s->had_error = true;
        http_agent_forget(s);
    }
    if (state->cancelled && !state->socket_published)
        http_client_close_unassigned(vm, state);
    else http_client_dispatch_terminal(vm, state, task, result);
    if (mal_host_recover_uncaught(vm)) http_agent_service_queue(vm, state->agent, state->name);
    http_clients_terminating = state->next;
    http_client_free(state);
}

static void http_client_dispatch_cancelled(MalVm *vm, MalNodeHttpClientState **link) {
    MalNodeHttpClientState *state = *link;
    MalAsyncContextScope async_scope;
    mal_async_context_scope_enter(vm, &async_scope, state->async_context);
    *link = state->next;
    MalHostTask task = {
        .kind = MAL_HOST_TASK_TERMINAL,
        .result = MAL_HOST_TERMINAL_CANCELLED,
    };
    http_client_dispatch_terminating(vm, state, &task, nullptr);
    mal_async_context_scope_exit(vm, &async_scope);
}

static MalValue http_client_destroy_unstarted(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) nt;
    MalValue request = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    for (MalNodeHttpClientState **link = &http_clients; *link != nullptr; link = &(*link)->next) {
        if ((*link)->request == request && (*link)->terminal_pending) {
            http_client_dispatch_cancelled(vm, link);
            break;
        }
    }
    return mal_value_new_undefined();
}

static bool http_client_drain_private(MalVm *vm) {
    for (MalNodeHttpAgentSocket *s = http_idle_closes == 0 ? nullptr : http_agent_sockets; s != nullptr; s = s->next) {
        if (s->vm == vm && s->idle != nullptr && mal_http_agent_idle_closed(s->idle)) {
            http_agent_close_idle(s);
            return true;
        }
    }
    MalNodeHttpClientState **pending_link = &http_clients;
    while (*pending_link != nullptr) {
        MalNodeHttpClientState *state = *pending_link;
        if (state->vm != vm || !state->terminal_pending) {
            pending_link = &state->next;
            continue;
        }
        http_client_dispatch_cancelled(vm, pending_link);
        return true;
    }
    return false;
}

static bool http_client_drain_shared(MalVm *vm) {
    MalHost *host = mal_host(vm);
    if (host == nullptr || mal_host_tasks_pending(&host->tasks) == 0) return false;
    if (mal_http_client_drain_dns(host)) return true;
    MalHostTask task;
    if (!mal_host_peek_task(&host->tasks, &task)) return false;
    MalNodeHttpRawWrite *previous = nullptr;
    for (MalNodeHttpRawWrite **link = &http_raw_writes; *link != nullptr; link = &(*link)->next) {
        MalNodeHttpRawWrite *raw = *link;
        if (raw->vm != vm || raw->operation != task.operation) { previous = raw; continue; }
        if (!mal_host_next_task(&host->tasks, &task)) return false;
        bool success = task.result == MAL_HOST_TERMINAL_OK;
        mal_host_task_release(&host->tasks, &task);
        MalValue roots[] = {raw->socket, raw->callback, mal_value_new_undefined()};
        MalRootSpan root;
        mal_gc_root(&root, roots, countof(roots));
        MalAsyncContextScope scope;
        mal_async_context_scope_enter(vm, &scope, raw->context);
        *link = raw->next;
        if (http_raw_tail == raw) http_raw_tail = previous;
        MalNodeHttpAgentSocket *s = http_agent_socket(vm, roots[0]);
        if (s != nullptr) {
            s->raw_bytes -= raw->length;
            http_socket_update_length(s);
            if (success) http_socket_maybe_drain(s);
        }
        free(raw);
        if (!success) roots[2] = http_client_coded_error(vm, "Socket closed during write", "EPIPE");
        if (vm->completion.kind != MAL_COMPLETION_THROW && mal_value_is_callable(roots[1]))
            mal_vm_call_value(vm, roots[1], mal_value_new_undefined(), &roots[2], success ? 0 : 1);
        mal_async_context_scope_exit(vm, &scope);
        mal_gc_unroot(&root);
        return true;
    }
    MalNodeHttpClientState **link = &http_clients;
    while (*link != nullptr
           && ((*link)->vm != vm || (*link)->operation != task.operation)) {
        link = &(*link)->next;
    }
    if (*link == nullptr || !mal_host_next_task(&host->tasks, &task)) return false;
    MalNodeHttpClientState *state = *link;
    MalValue roots[] = {
        state->request, state->response, state->destroy_error, state->response_destroy_error,
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalAsyncContextScope async_scope;
    mal_async_context_scope_enter(vm, &async_scope, state->async_context);
    void *data = mal_host_task_take_data(&host->tasks, &task);
    if (task.kind == MAL_HOST_TASK_PROGRESS) {
#if MAL_REALMS
        MalRealm *saved_realm = vm->current_realm;
        mal_realm_switch(vm, state->realm);
#endif
        http_client_dispatch_progress(vm, state, data);
        (void) mal_host_recover_uncaught(vm);
#if MAL_REALMS
        mal_realm_switch(vm, saved_realm);
#endif
        mal_http_client_progress_free(data);
    } else {
        *link = state->next;
        http_client_dispatch_terminating(vm, state, &task, data);
        mal_http_client_result_free(data);
    }
    mal_async_context_scope_exit(vm, &async_scope);
    mal_host_task_release(&host->tasks, &task);
    mal_gc_unroot(&root);
    return true;
}

static bool http_server_drain_connection(MalVm *vm, MalNodeHttpServerState *server);
static bool http_server_drain_client_error(MalVm *vm, MalNodeHttpServerState *server);
static void http_server_free_tls_errors(MalNodeHttpServerState *server);

/* Server-wide events: listening, accepted connections, TLS handshake outcomes, timeouts,
 * client errors, the server's close and its sockets' close. */
/*
 * What the transport reported for a socket a 'clientError' listener writes to: the
 * callbacks of writes that reached the socket, then end()'s callback and 'finish' once
 * all it wrote did, and 'end' once the peer ended. Node's socketOnEnd then ends the
 * socket itself, so its close finishes it.
 */
static bool http_server_drain_socket_events(MalVm *vm) {
    MalNodeHttpSocketState *state = http_socket_events;
    while (state != nullptr && state->vm != vm) state = state->event_next;
    if (state == nullptr) return false;
    http_socket_unqueue_events(state);
    if (mal_value_is_undefined(state->receiver)) return true;
    MalValue roots[] = {state->receiver, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    http_socket_writes_run(vm, state, state->written_token, mal_value_new_null());
    if (vm->completion.kind != MAL_COMPLETION_THROW && state->end_token != 0
        && state->written_token >= state->end_token && !state->finish_emitted) {
        state->finish_emitted = true;
        roots[1] = state->end_callback;
        state->end_callback = mal_value_new_undefined();
        http_put(vm, roots[0], "writableFinished", mal_value_new_boolean(true));
        MalValue none = mal_value_new_null();
        if (mal_value_is_callable(roots[1])) (void) mal_vm_call_value(vm, roots[1], mal_value_new_undefined(), &none, 1);
        if (vm->completion.kind != MAL_COMPLETION_THROW) http_emit(vm, roots[0], "finish");
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) http_socket_deliver_input(vm, state);
    if (vm->completion.kind != MAL_COMPLETION_THROW && state->peer_ended && state->client_error_owned
        && !state->peer_end_emitted) {
        state->peer_end_emitted = true;
        http_put(vm, roots[0], "readable", mal_value_new_boolean(false));
        http_emit(vm, roots[0], "end");
        if (!state->end_requested) {
            state->end_requested = true;
            if (state->conn != nullptr) mal_http_conn_end(state->conn, 0);
        }
    }
    mal_gc_unroot(&root);
    return true;
}

static bool http_server_drain_events(MalVm *vm) {
    MalNodeHttpServerState **link = &http_servers;
    while (*link != nullptr) {
        MalNodeHttpServerState *state = *link;
        if (state->vm != vm) {
            link = &state->next;
            continue;
        }
        if (state->listening_pending) {
            state->listening_pending = false;
            MalAsyncContextScope scope;
            mal_async_context_scope_enter(vm, &scope, state->async_context);
            http_emit(vm, state->receiver, "listening");
            mal_async_context_scope_exit(vm, &scope);
            return true;
        }
        if (http_server_drain_connection(vm, state)) return true;
        if (state->tls_operations != nullptr && state->tls_operations->drain(vm, state)) return true;
        if (http_server_drain_client_error(vm, state)) return true;
        if (state->close_ready) {
            MAL_PERF_COUNT(http_close_scans);
            if (mal_host(vm)->pending_http_completions > 0) {
                link = &state->next;
                continue;
            }
            MalValue receiver = state->receiver;
            MalAsyncContext *async_context = state->async_context;
            MalRootSpan root;
            mal_gc_root(&root, &receiver, 1);
            *link = state->next;
            http_server_free_tls_errors(state);
            if (state->sni_cache != nullptr) state->tls_operations->free_sni_cache(&state->sni_cache);
            free(state);
            MalAsyncContextScope scope;
            mal_async_context_scope_enter(vm, &scope, async_context);
            http_emit(vm, receiver, "close");
            mal_async_context_scope_exit(vm, &scope);
            mal_gc_unroot(&root);
            return true;
        }
        link = &state->next;
    }
    if (http_server_drain_socket_events(vm)) return true;
    // Node's server 'close' comes on a tick, before the last socket's handle closes.
    return http_server_drain_socket_close(vm);
}

static u64 http_ready_peek(MalVm *vm) {
    MalNodeHttpRequestState *request = mal_host(vm)->ready_http_requests;
    return request == nullptr ? MAL_HOST_ARRIVAL_NONE : request->ready_arrival;
}

static bool http_server_drain(MalVm *vm) {
    return http_server_drain_events(vm);
}

/*
 * The server's events are not stamped, so they run ahead of its queued requests, as
 * Node's https.Server, a tls.Server, reports a handshake before the requests on that
 * connection. They also get a turn of their own while no request waits.
 */
static bool http_ready_drain(MalVm *vm) {
    if (http_server_drain_events(vm)) return true;
    MalHost *host = mal_host(vm);
    MalNodeHttpRequestState *request = host->ready_http_requests;
    if (request != nullptr) {
        http_ready_dequeued++;
        host->ready_http_requests = request->ready_next;
        if (host->ready_http_requests == nullptr) {
            host->ready_http_requests_tail = nullptr;
        }
        MalNodeHttpRequestReadyKind kind = request->ready_kind;
        request->ready_kind = HTTP_REQUEST_READY_NONE;
        request->ready_next = nullptr;
        MalAsyncContextScope async_scope;
        mal_async_context_scope_enter(
            vm, &async_scope, request->async_context);
        if (kind == HTTP_REQUEST_READY_DISPATCH) {
            MAL_PERF_COUNT(http_dispatch_dequeues);
            if (request->finish_pending) {
                (void) http_request_enqueue_ready(
                    request, HTTP_REQUEST_READY_COMPLETION);
            } else {
                http_request_dispatch(vm, request);
                // Node's parser emits 'request' and pushes whatever of the body,
                // and its end, arrived with the head within the same execute.
                bool whole = http_request_arrived_whole(request);
                if (vm->completion.kind != MAL_COMPLETION_THROW
                    && (whole || request->client_error_seen)) {
#if MAL_REALMS
                    MalRealm *saved_realm = vm->current_realm;
                    mal_realm_switch(vm, request->realm);
#endif
                    if (request->client_error_seen) {
                        while (request->body_head != nullptr && vm->completion.kind != MAL_COMPLETION_THROW)
                            http_request_deliver_read(vm, request);
                        if (whole)
                            http_define(vm, request->request, "complete", mal_value_new_boolean(true));
                        MalNodeHttpServerState *server = http_server_state(request->server_receiver);
                        if (server != nullptr && vm->completion.kind != MAL_COMPLETION_THROW)
                            (void) http_server_drain_client_error(vm, server);
                    }
                    if (whole && vm->completion.kind != MAL_COMPLETION_THROW)
                        http_request_dispatch_read(vm, request);
#if MAL_REALMS
                    mal_realm_switch(vm, saved_realm);
#endif
                }
                if (vm->completion.kind != MAL_COMPLETION_THROW) {
                    http_request_schedule_write(request);
                    http_request_schedule_response(request);
                    http_request_schedule_read(request);
                }
            }
        } else if (kind == HTTP_REQUEST_READY_READ) {
#if MAL_REALMS
            MalRealm *saved_realm = vm->current_realm;
            mal_realm_switch(vm, request->realm);
#endif
            http_request_dispatch_read(vm, request);
#if MAL_REALMS
            mal_realm_switch(vm, saved_realm);
#endif
            http_request_schedule_write(request);
            http_request_schedule_response(request);
            http_request_schedule_read(request);
        } else if (kind == HTTP_REQUEST_READY_WRITE) {
            request->write_ready_pending = false;
#if MAL_REALMS
            MalRealm *saved_realm = vm->current_realm;
            mal_realm_switch(vm, request->realm);
#endif
            http_response_dispatch_write(vm, request);
#if MAL_REALMS
            mal_realm_switch(vm, saved_realm);
#endif
            http_request_schedule_write(request);
            http_request_schedule_response(request);
            http_request_schedule_read(request);
        } else if (kind == HTTP_REQUEST_READY_RESPONSE) {
#if MAL_REALMS
            MalRealm *saved_realm = vm->current_realm;
            mal_realm_switch(vm, request->realm);
#endif
            http_response_dispatch_terminal(vm, request);
#if MAL_REALMS
            mal_realm_switch(vm, saved_realm);
#endif
            http_request_schedule_write(request);
            http_request_schedule_read(request);
        } else if (kind == HTTP_REQUEST_READY_COMPLETION) {
            request->finish_pending = false;
            host->pending_http_completions--;
            MAL_PERF_COUNT(http_completion_dequeues);
            http_request_remove(request);
        }
        // The rest of the same parser execute precedes ticks scheduled by a request
        // handler or body delivery.
        if (kind == HTTP_REQUEST_READY_READ && request->client_error_seen
            && vm->completion.kind != MAL_COMPLETION_THROW) {
            MalNodeHttpServerState *server = http_server_state(request->server_receiver);
            if (server != nullptr) (void) http_server_drain_client_error(vm, server);
        }
        if (kind != HTTP_REQUEST_READY_COMPLETION && request->finish_pending
            && request->ready_kind == HTTP_REQUEST_READY_NONE)
            (void) http_request_enqueue_ready(request, HTTP_REQUEST_READY_COMPLETION);
        mal_async_context_scope_exit(vm, &async_scope);
        return true;
    }
    return false;
}

/*
 * The transport resource policy, exposed under Node's property names. Before
 * listen() these are ordinary writable properties on the server; listen() latches
 * them into the transport and swaps them for accessors so a later assignment
 * retunes the running server instead of being silently ignored.
 *
 * Zero means "the engine default", matching MalHttpServerLimits: these bounds can
 * be retuned but never switched off, so Node's "0 disables the timeout" reading is
 * deliberately not carried over.
 */
typedef enum MalNodeHttpLimit {
    HTTP_LIMIT_HEADERS_TIMEOUT,
    HTTP_LIMIT_REQUEST_TIMEOUT,
    HTTP_LIMIT_KEEP_ALIVE_TIMEOUT,
    HTTP_LIMIT_MAX_CONNECTIONS,
    HTTP_LIMIT_MAX_HEADER_SIZE,
    HTTP_LIMIT_MAX_HEADERS_COUNT,
} MalNodeHttpLimit;

static const char *const http_limit_names[] = {
    "headersTimeout", "requestTimeout", "keepAliveTimeout", "maxConnections",
    "maxHeaderSize", "maxHeadersCount",
};
static const u32 http_limit_defaults[] = {
    60000, 300000, 5000, 0, HTTP_LIMIT_UNSET, HTTP_LIMIT_UNSET,
};

/* Node leaves maxHeaderSize undefined and maxHeadersCount null until an application
 * sets them; the engine default then applies. */
static MalValue http_limit_value(MalNodeHttpLimit limit, u32 value) {
    if (value != HTTP_LIMIT_UNSET) return mal_value_from_f64((f64) value);
    return limit == HTTP_LIMIT_MAX_HEADERS_COUNT ? mal_value_new_null()
        : mal_value_new_undefined();
}

static u32 *http_limit_field(
    MalNodeHttpServerState *state, MalNodeHttpLimit limit) {
    switch (limit) {
        case HTTP_LIMIT_HEADERS_TIMEOUT: return &state->headers_timeout_ms;
        case HTTP_LIMIT_REQUEST_TIMEOUT: return &state->request_timeout_ms;
        case HTTP_LIMIT_KEEP_ALIVE_TIMEOUT: return &state->keep_alive_timeout_ms;
        case HTTP_LIMIT_MAX_HEADER_SIZE: return &state->max_header_size;
        case HTTP_LIMIT_MAX_HEADERS_COUNT: return &state->max_headers_count;
        default: return &state->max_connections;
    }
}

static bool http_server_limit_value(
    MalVm *vm, MalNodeHttpLimit limit, MalValue value, u32 *out) {
    if (limit == HTTP_LIMIT_MAX_HEADER_SIZE) return http_max_header_size(vm, value, out);
    if (limit == HTTP_LIMIT_MAX_HEADERS_COUNT && mal_value_is_null(value)) {
        *out = HTTP_LIMIT_UNSET;
        return true;
    }
    f64 number = mal_ops_is_number(value) ? mal_ops_number_as_f64(value) : (f64) NAN;
    if (!isfinite(number) || floor(number) != number || number < 0
        || number > 2147483647.0) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
                           "HTTP server limits must be integers from 0 through "
                           "2147483647");
        return false;
    }
    *out = (u32) number;
    return true;
}

static bool http_server_push_limits(MalNodeHttpServerState *state) {
    MalHttpServerLimits limits = {
        .headers_timeout_ms = state->headers_timeout_ms,
        .request_timeout_ms = state->request_timeout_ms,
        .keep_alive_timeout_ms = state->keep_alive_timeout_ms,
        .max_connections = state->max_connections,
        .max_header_size = state->max_header_size == HTTP_LIMIT_UNSET ? 0 : state->max_header_size,
        // Node's maxHeadersCount of zero removes the count limit.
        .max_header_fields = state->max_headers_count == HTTP_LIMIT_UNSET ? 0
            : state->max_headers_count == 0 ? SIZE_MAX : state->max_headers_count,
    };
    return mal_http_server_configure_limits(state->native, &limits);
}

static MalValue http_server_limit_get(
    MalVm *vm, MalValue receiver, MalNodeHttpLimit limit) {
    (void) vm;
    MalNodeHttpServerState *state = http_server_state(receiver);
    if (state == nullptr) return mal_value_new_undefined();
    return http_limit_value(limit, *http_limit_field(state, limit));
}

static MalValue http_server_limit_set(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalNodeHttpLimit limit) {
    MalNodeHttpServerState *state = http_server_state(receiver);
    if (state == nullptr || state->native == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                           "Server is not running");
        return mal_value_new_undefined();
    }
    u32 parsed;
    if (argc < 1 || !http_server_limit_value(vm, limit, args[0], &parsed)) {
        return mal_value_new_undefined();
    }
    u32 *field = http_limit_field(state, limit);
    u32 previous = *field;
    *field = parsed;
    if (!http_server_push_limits(state)) {
        *field = previous;
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                           "Failed to configure the HTTP server limit");
    }
    return mal_value_new_undefined();
}

#define HTTP_SERVER_LIMIT_ACCESSORS(suffix, limit)                            \
    static MalValue http_server_get_##suffix(                                 \
        MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,         \
        MalValue new_target, MalValue callee) {                               \
        (void) args;                                                          \
        (void) argc;                                                          \
        (void) new_target;                                                    \
        (void) callee;                                                        \
        return http_server_limit_get(vm, receiver, limit);                    \
    }                                                                         \
    static MalValue http_server_set_##suffix(                                 \
        MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,         \
        MalValue new_target, MalValue callee) {                               \
        (void) new_target;                                                    \
        (void) callee;                                                        \
        return http_server_limit_set(vm, receiver, args, argc, limit);        \
    }

HTTP_SERVER_LIMIT_ACCESSORS(headers_timeout, HTTP_LIMIT_HEADERS_TIMEOUT)
HTTP_SERVER_LIMIT_ACCESSORS(request_timeout, HTTP_LIMIT_REQUEST_TIMEOUT)
HTTP_SERVER_LIMIT_ACCESSORS(keep_alive_timeout, HTTP_LIMIT_KEEP_ALIVE_TIMEOUT)
HTTP_SERVER_LIMIT_ACCESSORS(max_connections, HTTP_LIMIT_MAX_CONNECTIONS)
HTTP_SERVER_LIMIT_ACCESSORS(max_header_size, HTTP_LIMIT_MAX_HEADER_SIZE)
HTTP_SERVER_LIMIT_ACCESSORS(max_headers_count, HTTP_LIMIT_MAX_HEADERS_COUNT)
#undef HTTP_SERVER_LIMIT_ACCESSORS

static void http_server_install_limit_accessors(MalVm *vm, MalValue receiver) {
    static const MalNativeFunctionCallback getters[] = {
        http_server_get_headers_timeout, http_server_get_request_timeout,
        http_server_get_keep_alive_timeout, http_server_get_max_connections,
        http_server_get_max_header_size, http_server_get_max_headers_count,
    };
    static const MalNativeFunctionCallback setters[] = {
        http_server_set_headers_timeout, http_server_set_request_timeout,
        http_server_set_keep_alive_timeout, http_server_set_max_connections,
        http_server_set_max_header_size, http_server_set_max_headers_count,
    };
    static_assert(countof(getters) == countof(http_limit_names));
    for (usize i = 0; i < countof(http_limit_names); i++) {
        mal_intrinsic_define_accessor_n(
            vm, mal_value_to_object(receiver),
            mal_intrinsic_string_key(vm, (const byte *) http_limit_names[i]),
            (const byte *) http_limit_names[i], 0, getters[i],
            (const byte *) http_limit_names[i], 1, setters[i],
            MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    }
}

static MalArrayObject *http_server_timeout_record(MalVm *vm, MalValue receiver, MalValue callee) {
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    if (receiver != mal_native_function_object_get_slot(function, 0)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "Invalid HTTP server receiver", "ERR_INVALID_THIS");
        return nullptr;
    }
    return mal_value_to_array_object(mal_native_function_object_get_slot(function, 1));
}

static MalValue http_server_timeout_get(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target;
    MalArrayObject *record = http_server_timeout_record(vm, receiver, callee);
    MalValue result = mal_value_new_undefined();
    if (record != nullptr) mal_array_object_dense_get(record, 0, &result);
    return result;
}

static MalValue http_server_timeout_set(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    MalArrayObject *record = http_server_timeout_record(vm, receiver, callee);
    f64 milliseconds;
    if (record == nullptr || !http_timeout_duration(vm,
            argc > 0 ? args[0] : mal_value_new_undefined(), &milliseconds))
        return mal_value_new_undefined();
    mal_array_object_store(record, mal_key_index(0), args[0]);
    MalNodeHttpServerState *state = http_server_state(receiver);
    if (state != nullptr && state->native != nullptr)
        mal_http_server_set_inactivity_timeout(state->native, milliseconds,
            http_server_inactivity_event, state);
    return mal_value_new_undefined();
}

static void http_server_install_timeout(MalVm *vm, MalValue receiver) {
    MalValue roots[] = {receiver,
        mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 1)),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    mal_array_object_store(mal_value_to_array_object(roots[1]), mal_key_index(0), mal_value_from_i32(0));
    roots[2] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_static_ascii(vm, (const byte *) "get timeout"), 0,
        http_server_timeout_get, roots, 2));
    roots[3] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_static_ascii(vm, (const byte *) "set timeout"), 1,
        http_server_timeout_set, roots, 2));
    MalPropertyDesc descriptor = {.value = mal_value_new_undefined(), .getter = roots[2], .setter = roots[3],
        .flags = MAL_PROPERTY_ACCESSOR | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE};
    mal_object_define_own(mal_value_to_object(receiver),
        mal_intrinsic_static_string_key(vm, (const byte *) "timeout"), &descriptor);
    mal_gc_unroot(&root);
}

static MalValue http_server_set_timeout(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    MalValue value = argc > 0 ? args[0] : mal_value_from_i32(0);
    if (!mal_vm_set_property(vm, receiver,
            mal_intrinsic_static_string_key(vm, (const byte *) "timeout"), value, receiver))
        return mal_value_new_undefined();
    if (argc > 1 && mal_value_is_truthy(args[1])) {
        MalValue on[] = {mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "timeout")), args[1]};
        if (!http_call_method(vm, receiver, "on", on, 2)) return mal_value_new_undefined();
    }
    return receiver;
}

/* Read the limits the application configured (constructor options or plain
 * assignment) into the state that backs the accessors installed afterwards. */
static bool http_server_collect_limits(
    MalVm *vm, MalValue receiver, MalNodeHttpServerState *state) {
    for (usize i = 0; i < countof(http_limit_names); i++) {
        MalValue value;
        if (!mal_vm_get_property(
                vm, receiver,
                mal_intrinsic_string_key(vm, (const byte *) http_limit_names[i]),
                &value)) {
            return false;
        }
        u32 parsed = http_limit_defaults[i];
        if (!mal_value_is_undefined(value)
            && !http_server_limit_value(vm, (MalNodeHttpLimit) i, value, &parsed)) {
            return false;
        }
        *http_limit_field(state, (MalNodeHttpLimit) i) = parsed;
    }
    return true;
}

/* The connection's socket state, attached now so a close before dispatch unqueues it. */
static MalNodeHttpSocketState *http_socket_state_for(MalNodeHttpServerState *server, MalHttpConn *conn) {
    MalNodeHttpSocketState *state = mal_http_conn_context(conn);
    return state != nullptr ? state : http_socket_state_attach(server->vm, conn);
}

static void http_server_accept_event(void *data, MalHttpConn *conn) {
    MalNodeHttpServerState *server = data;
    MalNodeHttpSocketState *state = http_socket_state_for(server, conn);
    if (state == nullptr || state->connection_server != nullptr) return;
    state->connection_server = server;
    if (server->connection_tail == nullptr) server->connection_head = state;
    else server->connection_tail->connection_next = state;
    server->connection_tail = state;
}

/*
 * Node's server emits 'connection' as it accepts, before the socket reads, and an
 * https.Server does so before the TLS handshake. Without a listener the facade waits
 * for the connection's first request instead.
 */
static bool http_server_drain_connection(MalVm *vm, MalNodeHttpServerState *server) {
    MalNodeHttpSocketState *socket;
    while ((socket = server->connection_head) != nullptr) {
        http_socket_unqueue_connection(socket);
        if (mal_node_events_listener_count(vm, server->receiver, "connection") == 0) continue;
#if MAL_REALMS
        MalRealm *saved_realm = vm->current_realm;
        mal_realm_switch(vm, server->realm);
#endif
        MalValue roots[] = {mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "connection")),
            mal_value_new_undefined()};
        MalRootSpan root;
        mal_gc_root(&root, roots, countof(roots));
        MalAsyncContextScope scope;
        mal_async_context_scope_enter(vm, &scope, server->async_context);
        roots[1] = http_server_socket_facade(vm, socket->conn, server->receiver);
        if (vm->completion.kind != MAL_COMPLETION_THROW) (void) http_call_method(vm, server->receiver, "emit", roots, 2);
        mal_async_context_scope_exit(vm, &scope);
        mal_gc_unroot(&root);
#if MAL_REALMS
        mal_realm_switch(vm, saved_realm);
#endif
        return true;
    }
    return false;
}

static bool http_emit_timeout_result(MalVm *vm, MalValue receiver, MalValue socket, bool *handled) {
    MalValue roots[] = {receiver, socket, mal_value_new_undefined(),
        mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "timeout"))};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = mal_vm_get_static(vm, roots[0], (const byte *) "emit", &roots[2]);
    if (ok) {
        MalValue arguments[] = {roots[3], roots[1]};
        MalCompletion result = mal_vm_call_value(vm, roots[2], roots[0], arguments, 2);
        ok = result.kind != MAL_COMPLETION_THROW;
        if (ok) *handled = mal_value_is_truthy(result.value);
    }
    mal_gc_unroot(&root);
    return ok;
}

static void http_socket_schedule_timeout(MalVm *vm, MalNodeHttpSocketState *state, i64 deadline_ns);

static void http_socket_expire(MalVm *vm, MalNodeHttpSocketState *socket) {
    MalNodeHttpServerState *server = socket->timeout_server;
    MalNodeHttpRequestState *request = nullptr;
    for (MalNodeHttpRequestState *at = http_requests; at != nullptr; at = at->next) {
        if (at->conn == socket->conn && !at->response_transport_complete) {
            request = at;
            break;
        }
    }
    // A parsed request's earlier dispatch must run before its socket timeout. The
    // dispatch is poll-phase work, which runs ahead of the timers the next poll fires.
    if (request != nullptr && request->ready_kind == HTTP_REQUEST_READY_DISPATCH) {
        socket->timeout_timer = 0;
        http_socket_schedule_timeout(vm, socket, socket->timeout_deadline);
        return;
    }
    u64 generation = socket->timeout_generation;
    socket->timeout_timer = 0;
    socket->timeout_server = nullptr;
    if (!mal_http_conn_consume_inactivity_timeout(socket->conn, generation)) return;
#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_realm_switch(vm, server->realm);
#endif
    MalValue roots[] = {server->receiver, mal_value_new_undefined(),
        request != nullptr && !request->request_transport_complete ? request->request : mal_value_new_undefined(),
        request != nullptr ? request->response : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalAsyncContextScope scope;
    mal_async_context_scope_enter(vm, &scope, server->async_context);
    roots[1] = http_server_socket_facade(vm, socket->conn, server->receiver);
    bool handled = false, emitted = false;
    if (vm->completion.kind != MAL_COMPLETION_THROW && mal_value_is_object(roots[2])) {
        http_emit_timeout_result(vm, roots[2], roots[1], &emitted);
        handled |= emitted;
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW && mal_value_is_object(roots[3])) {
        emitted = false;
        http_emit_timeout_result(vm, roots[3], roots[1], &emitted);
        handled |= emitted;
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        emitted = false;
        http_emit_timeout_result(vm, roots[0], roots[1], &emitted);
        handled |= emitted;
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW && !handled)
        http_socket_destroy(vm, roots[1], nullptr, 0, mal_value_new_undefined(), mal_value_new_undefined());
    if (vm->completion.kind != MAL_COMPLETION_THROW) http_emit(vm, roots[1], "timeout");
    mal_async_context_scope_exit(vm, &scope);
    mal_gc_unroot(&root);
#if MAL_REALMS
    mal_realm_switch(vm, saved_realm);
#endif
}

static MalValue http_socket_timeout_task(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    i64 timer = (i64) mal_value_to_f64(mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0));
    for (MalNodeHttpSocketState *socket = http_sockets; socket != nullptr; socket = socket->next) {
        if (socket->timeout_timer == timer) {
            http_socket_expire(vm, socket);
            break;
        }
    }
    return mal_value_new_undefined();
}

static void http_socket_schedule_timeout(MalVm *vm, MalNodeHttpSocketState *state, i64 deadline_ns) {
    MalValue slot = mal_value_from_f64(0);
    MalNativeFunctionObject *task = mal_native_function_object_new_with_slots(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]), mal_intrinsic_ascii(vm, "socketTimeout"),
        http_socket_timeout_task, &slot, 1);
    state->timeout_deadline = deadline_ns;
    state->timeout_timer = mal_host_set_timeout_at(vm, mal_value_from_native_function_object(task), deadline_ns);
    mal_native_function_object_set_slot(task, 0, mal_value_from_f64((f64) state->timeout_timer));
}

/* Node expires a socket through a timer, so a timer that came due before the socket's
 * deadline runs first and its writes keep the socket open, and a later one runs after
 * the timeout. The transport's expiry is queued at that deadline to keep the order. */
static void http_server_inactivity_event(void *data, MalHttpConn *conn, u64 generation, i64 deadline_ns) {
    MalNodeHttpServerState *server = data;
    MalNodeHttpSocketState *state = http_socket_state_for(server, conn);
    if (state == nullptr) { mal_http_conn_abort(conn); return; }
    http_socket_cancel_timeout(state);
    state->timeout_generation = generation;
    state->timeout_server = server;
    http_socket_schedule_timeout(server->vm, state, deadline_ns);
}

static void http_server_client_error_event(void *data, MalHttpConn *conn, const MalHttpClientError *error) {
    MalNodeHttpServerState *server = data;
    MalNodeHttpSocketState *state = http_socket_state_for(server, conn);
    if (state == nullptr || state->client_error_server != nullptr) {
        mal_http_conn_abort(conn);
        return;
    }
    char *reason = nullptr;
    byte *packet = nullptr;
    if (error->reason != nullptr) {
        reason = strdup(error->reason);
        packet = malloc(error->packet_length == 0 ? 1 : error->packet_length);
        if (reason == nullptr || packet == nullptr) {
            free(reason);
            free(packet);
            mal_http_conn_abort(conn);
            return;
        }
        if (error->packet_length > 0) memcpy(packet, error->packet, error->packet_length);
    }
    free(state->client_error_reason);
    free(state->client_error_packet);
    state->client_error_code = error->code;
    state->client_error_reason = reason;
    state->client_error_packet = packet;
    state->client_error_packet_length = reason != nullptr ? error->packet_length : 0;
    state->client_error_bytes_parsed = error->bytes_parsed;
    state->client_error_at_end = error->reason != nullptr && error->packet == nullptr;
    state->client_error_listeners_captured = false;
    state->client_error_server = server;
    for (MalNodeHttpRequestState *at = http_requests; at != nullptr; at = at->next) {
        if (at->conn == conn) at->client_error_seen = true;
    }
    mal_http_conn_on_peer_end(conn, http_socket_peer_end, state);
    if (reason != nullptr) mal_http_conn_on_abandoned_input(conn, http_socket_input, state);
    if (server->client_error_tail == nullptr) server->client_error_head = state;
    else server->client_error_tail->client_error_next = state;
    server->client_error_tail = state;
}

/* A parse error as Node's parser binding builds it, with the reason in the message
 * and the input it rejected, or Node's ERR_HTTP_REQUEST_TIMEOUT. Its parser.finish()
 * error, for a peer that ended mid-request, names neither. `packet` is that input as a
 * Buffer, or undefined for the transport's copy of the first rejected read. */
static MalValue http_server_client_error_value(MalVm *vm, MalNodeHttpSocketState *socket, MalValue packet) {
    if (socket->client_error_reason == nullptr)
        return http_client_coded_error(vm, "Request timeout", socket->client_error_code);
    usize reason_length = strlen(socket->client_error_reason);
    char *message = malloc(sizeof("Parse Error: ") + reason_length);
    if (message == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    memcpy(message, "Parse Error: ", sizeof("Parse Error: ") - 1);
    memcpy(message + sizeof("Parse Error: ") - 1, socket->client_error_reason, reason_length + 1);
    if (socket->client_error_at_end) message[sizeof("Parse Error") - 1] = '\0';
    MalValue roots[] = {packet, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = http_client_error(vm, message);
    free(message);
    http_define(vm, roots[1], "bytesParsed", mal_value_from_f64((f64) socket->client_error_bytes_parsed));
    roots[2] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) socket->client_error_code));
    http_define(vm, roots[1], "code", roots[2]);
    roots[2] = mal_value_from_string(mal_intrinsic_ascii(vm, (const byte *) socket->client_error_reason));
    http_define(vm, roots[1], "reason", roots[2]);
    if (mal_value_is_undefined(roots[0])) {
        byte *stored = socket->client_error_packet;
        socket->client_error_packet = nullptr;
        if (socket->client_error_at_end) free(stored);
        else roots[0] = mal_node_buffer_from_owned_bytes(vm, stored, socket->client_error_packet_length);
    }
    if (!mal_value_is_undefined(roots[0]) && vm->completion.kind != MAL_COMPLETION_THROW)
        http_define(vm, roots[1], "rawPacket", roots[0]);
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : roots[1];
}

/*
 * Node's socket gives what the peer sends after a parse error to its failed parser,
 * which fails again: each read reaches 'clientError' as the error's rawPacket, then the
 * socket's 'data' listeners as the same Buffer. bytesParsed is 0 here, where Node
 * measures the old error position against the new read. Without a 'clientError'
 * listener the socket is destroyed with the error, as socketOnError does.
 */
static void http_socket_deliver_input(MalVm *vm, MalNodeHttpSocketState *state) {
    if (!state->client_error_owned || state->input_head == nullptr) return;
    MalValue roots[] = {state->receiver, state->server, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "clientError"))};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    while (state->input_head != nullptr && vm->completion.kind != MAL_COMPLETION_THROW) {
        MalNodeHttpSocketInput *input = state->input_head;
        state->input_head = input->next;
        if (state->input_head == nullptr) state->input_tail = nullptr;
        roots[2] = mal_node_buffer_from_owned_bytes(vm, input->bytes, input->length);
        free(input);
        if (vm->completion.kind == MAL_COMPLETION_THROW) break;
        state->client_error_bytes_parsed = 0;
        roots[3] = http_server_client_error_value(vm, state, roots[2]);
        if (vm->completion.kind == MAL_COMPLETION_THROW) break;
        if (mal_value_is_object(roots[1]) && mal_node_events_listener_count(vm, roots[1], "clientError") > 0) {
            MalValue arguments[] = {roots[4], roots[3], roots[0]};
            (void) http_call_method(vm, roots[1], "emit", arguments, 3);
        } else {
            (void) http_socket_destroy(vm, roots[0], &roots[3], 1, mal_value_new_undefined(), mal_value_new_undefined());
        }
        if (vm->completion.kind != MAL_COMPLETION_THROW) (void) mal_node_events_emit_named(vm, roots[0], "data", &roots[2]);
    }
    mal_gc_unroot(&root);
}

static void http_socket_capture_rejected_data_listeners(MalVm *vm, MalNodeHttpSocketState *socket) {
    if (socket->client_error_listeners_captured) return;
    socket->client_error_listeners_captured = true;
    if (socket->client_error_reason == nullptr || socket->client_error_at_end
        || mal_node_events_listener_count(vm, socket->receiver, "data") == 0) return;
    MalValue roots[] = {socket->receiver, mal_value_new_undefined(),
        mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "data"))};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_vm_get_static(vm, roots[0], (const byte *) "rawListeners", &roots[1])) {
        MalCompletion result = mal_vm_call_value(vm, roots[1], roots[0], &roots[2], 1);
        if (result.kind != MAL_COMPLETION_THROW) socket->client_error_data_listeners = result.value;
    }
    mal_gc_unroot(&root);
}

/* Node's socketOnError: a 'clientError' listener owns the socket, which the
 * transport holds unanswered; without one, the transport answers itself. */
static bool http_server_drain_client_error(MalVm *vm, MalNodeHttpServerState *server) {
    MalNodeHttpSocketState *socket = server->client_error_head;
    if (socket == nullptr) return false;
    // Node's data emission takes its listener snapshot before the parser runs
    // request handlers. Listeners those handlers add start with the next read.
    http_socket_capture_rejected_data_listeners(vm, socket);
    if (socket->client_error_server != server || vm->completion.kind == MAL_COMPLETION_THROW) return true;
    // A parsed request's earlier dispatch must run before its socket's error.
    MalNodeHttpRequestState *request = nullptr;
    for (MalNodeHttpRequestState *at = http_requests; at != nullptr; at = at->next) {
        if (at->conn != socket->conn) continue;
        if (at->ready_kind == HTTP_REQUEST_READY_DISPATCH || at->body_head != nullptr
            || (at->response_succeeded && !at->response_terminal_delivered))
            return false;
        request = at;
    }
    http_socket_unqueue_client_error(socket);
    socket->client_error_owned = true;
    MalHttpConn *conn = socket->conn;
#if MAL_REALMS
    MalRealm *saved_realm = vm->current_realm;
    mal_realm_switch(vm, server->realm);
#endif
    MalValue roots[] = {server->receiver, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "clientError")),
        socket->client_error_data_listeners, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    socket->client_error_data_listeners = mal_value_new_undefined();
    MalAsyncContextScope scope;
    mal_async_context_scope_enter(vm, &scope, server->async_context);
    roots[1] = http_server_client_error_value(vm, socket, mal_value_new_undefined());
    if (vm->completion.kind != MAL_COMPLETION_THROW)
        roots[2] = http_server_socket_facade(vm, conn, server->receiver);
    if (vm->completion.kind != MAL_COMPLETION_THROW && mal_value_is_array_object(roots[5]))
        (void) mal_vm_get_static(vm, roots[1], (const byte *) "rawPacket", &roots[6]);
    bool handled = false;
    if (vm->completion.kind != MAL_COMPLETION_THROW && mal_vm_get_static(vm, roots[0], (const byte *) "emit", &roots[3])) {
        MalValue arguments[] = {roots[4], roots[1], roots[2]};
        MalCompletion result = mal_vm_call_value(vm, roots[3], roots[0], arguments, 3);
        handled = result.kind == MAL_COMPLETION_THROW || mal_value_is_truthy(result.value);
    }
    if (!handled) {
        // The emit may have run code that closed the connection.
        MalNodeHttpSocketState *held = mal_value_is_object(roots[2]) ? http_socket_for_receiver(roots[2]) : socket;
        if (held != nullptr && held->conn != nullptr) {
            // Node destroys a socket no listener took, so it reads no further.
            mal_http_conn_on_abandoned_input(held->conn, nullptr, nullptr);
            http_socket_input_free(held);
            held->close_had_error = true;
            held->close_error = roots[1];
            MalValue error_event[] = {roots[2], roots[1]};
            http_enqueue_destroy_task(vm, "socketError", http_socket_destroy_task, error_event, 2);
            bool head_sent = request != nullptr && request->write_head != nullptr && request->head_committed;
            mal_http_conn_resolve_client_error(held->conn, false, head_sent);
        }
    } else {
        mal_http_conn_resolve_client_error(socket->conn, true, false);
        if (socket->peer_ended || socket->input_head != nullptr) {
            // The peer sent more, or ended, before the listener got the socket.
            http_socket_queue_events(socket);
        }
    }
    if (mal_value_is_array_object(roots[5])) {
        MalArrayObject *listeners = mal_value_to_array_object(roots[5]);
        for (u32 i = 0; i < mal_array_object_length(listeners)
             && vm->completion.kind != MAL_COMPLETION_THROW; ++i) {
            if (mal_array_object_dense_get(listeners, i, &roots[3]))
                (void) mal_vm_call_value(vm, roots[3], roots[2], &roots[6], 1);
        }
    }
    mal_async_context_scope_exit(vm, &scope);
    mal_gc_unroot(&root);
#if MAL_REALMS
    mal_realm_switch(vm, saved_realm);
#endif
    return true;
}

static void http_server_tls_event(void *data, MalHttpConn *conn, int error) {
    MalNodeHttpServerState *server = data;
    if (error != 0) {
        MalNodeHttpTlsError *entry = malloc(sizeof(*entry));
        if (entry == nullptr) return;
        *entry = (MalNodeHttpTlsError) {.error = error};
        if (error == EPROTO) mal_http_conn_tls_failure(conn, entry->failure, sizeof(entry->failure));
        if (server->tls_errors_tail == nullptr) server->tls_errors = entry;
        else server->tls_errors_tail->next = entry;
        server->tls_errors_tail = entry;
        return;
    }
    MalNodeHttpSocketState *state = http_socket_state_for(server, conn);
    if (state == nullptr || state->secure_server != nullptr) return;
    state->secure_server = server;
    if (server->secure_tail == nullptr) server->secure_head = state;
    else server->secure_tail->secure_next = state;
    server->secure_tail = state;
}

static void http_server_tls_hello(void *data, MalHttpConn *conn, const byte *name, usize length) {
    MalNodeHttpServerState *server = data;
    MalNodeHttpSocketState *state = http_socket_state_for(server, conn);
    if (state == nullptr || state->hello_server != nullptr) {
        (void) mal_http_conn_tls_select(conn, nullptr);
        return;
    }
    if (name != nullptr) {
        state->hello_name = malloc(length + 1);
        if (state->hello_name == nullptr) {
            (void) mal_http_conn_tls_select(conn, nullptr);
            return;
        }
        memcpy(state->hello_name, name, length);
        state->hello_name_length = length;
    }
    state->hello_pending = true;
    state->hello_server = server;
    if (server->hello_tail == nullptr) server->hello_head = state;
    else server->hello_tail->hello_next = state;
    server->hello_tail = state;
}

void mal_node_http_server_enable_sni(MalValue server) {
    MalNodeHttpServerState *state = http_server_state(server);
    if (state == nullptr || state->closing) return;
    if (state->native != nullptr) mal_http_server_set_tls_hello(state->native, http_server_tls_hello);
}

static MalNodeHttpSocketState *http_socket_for_receiver(MalValue receiver) {
    for (MalNodeHttpSocketState *state = http_sockets; state != nullptr; state = state->next) {
        if (state->receiver == receiver) return state;
    }
    return nullptr;
}

static void http_sni_fail(
    MalVm *vm, MalNodeHttpSocketState *state, MalValue socket, MalValue server, MalValue error) {
    state->hello_pending = false;
    MalValue emitted[] = {
        mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "tlsClientError")), error, socket};
    MalRootSpan root;
    mal_gc_root(&root, emitted, countof(emitted));
    // The error is reported here, so the close that follows must not report a hang-up too.
    mal_http_conn_tls_mark_reported(state->conn);
    http_socket_destroy(vm, socket, nullptr, 0, mal_value_new_undefined(), mal_value_new_undefined());
    (void) http_call_method(vm, server, "emit", emitted, 3);
    mal_gc_unroot(&root);
}

/* Node's loadSNI callback: an error ends the handshake, a context replaces the default. */
static MalValue http_sni_callback(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target;
    MalValue socket = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalValue server_value = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 1);
    MalNodeHttpSocketState *state = http_socket_for_receiver(socket);
    if (state == nullptr || state->conn == nullptr || !state->hello_pending) return mal_value_new_undefined();
    state->hello_pending = false;
    MalValue roots[] = {socket, server_value, argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_value_is_truthy(roots[2])) {
        http_sni_fail(vm, state, roots[0], roots[1], roots[2]);
    } else {
        MalNodeHttpServerState *server = http_server_state(roots[1]);
        MalTlsServerConfig *config = server != nullptr && mal_value_is_object(roots[3])
            ? mal_node_net_context_config(vm, roots[1], roots[3], &server->sni_cache) : nullptr;
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            (void) mal_http_conn_tls_select(state->conn, config);
        }
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static bool http_server_drain_hello(MalVm *vm, MalNodeHttpServerState *server) {
    MalNodeHttpSocketState *state = server->hello_head;
    if (state == nullptr) return false;
    http_socket_unqueue_hello(state);
    MalValue roots[] = {server->receiver, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalAsyncContextScope scope;
    mal_async_context_scope_enter(vm, &scope, server->async_context);
    MalHttpConn *conn = state->conn;
    if (state->hello_name == nullptr
        || !mal_vm_get_property(vm, roots[0], mal_intrinsic_static_string_key(vm, (const byte *) "_malSNICallback"), &roots[1])) {
        state->hello_pending = false;
        (void) mal_http_conn_tls_select(conn, nullptr);
    } else if (mal_value_is_callable(roots[1])) {
        roots[2] = http_server_socket_facade(vm, conn, server->receiver);
        roots[3] = mal_value_from_string(mal_string_from_utf8(&vm->heap, (const byte *) state->hello_name,
            state->hello_name_length));
        MalValue slots[] = {roots[2], roots[0]};
        roots[4] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_static_ascii(vm, (const byte *) ""), 2, http_sni_callback, slots, 2));
        MalValue call_args[] = {roots[3], roots[4]};
        MalCompletion called = mal_vm_call_value(vm, roots[1], roots[0], call_args, 2);
        // Node catches an SNICallback that throws and fails the connection with that error;
        // dropping it would leave the handshake waiting forever.
        if (called.kind == MAL_COMPLETION_THROW) {
            roots[3] = called.value;
            vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
            MalNodeHttpSocketState *socket = http_socket_for_receiver(roots[2]);
            if (socket != nullptr && socket->conn != nullptr) http_sni_fail(vm, socket, roots[2], roots[0], roots[3]);
        }
    } else {
        state->hello_pending = false;
        roots[2] = mal_node_net_sni_match(vm, roots[0], (const byte *) state->hello_name, state->hello_name_length);
        MalTlsServerConfig *config = mal_value_is_object(roots[2])
            ? mal_node_net_context_config(vm, roots[0], roots[2], &server->sni_cache) : nullptr;
        if (vm->completion.kind != MAL_COMPLETION_THROW) (void) mal_http_conn_tls_select(conn, config);
    }
    mal_async_context_scope_exit(vm, &scope);
    mal_gc_unroot(&root);
    return true;
}

static void http_server_free_tls_errors(MalNodeHttpServerState *server) {
    while (server->tls_errors != nullptr) {
        MalNodeHttpTlsError *next = server->tls_errors->next;
        free(server->tls_errors);
        server->tls_errors = next;
    }
    server->tls_errors_tail = nullptr;
}

static MalValue http_tls_client_error(MalVm *vm, int error, const char *failure) {
    if (error == ECONNRESET) {
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "socket hang up", "ECONNRESET");
    } else if (failure[0] != '\0') {
        char code[64];
        usize length = (usize) snprintf(code, sizeof(code), "ERR_SSL_%s", failure);
        for (usize i = 8; i < length && i < sizeof(code); i++) {
            char c = code[i];
            code[i] = c == ' ' ? '_' : c >= 'a' && c <= 'z' ? (char) (c - 32) : c;
        }
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, failure, code);
    } else {
        // Without a known cause, every protocol failure shares one code.
        mal_node_throw_plain_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "TLS handshake failed",
            "ERR_SSL_SSL_HANDSHAKE_FAILURE");
    }
    MalValue value = vm->completion.value;
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    return value;
}

static MalValue http_tls_peer_certificate(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    MalNodeHttpSocketState *state = http_socket_for_receiver(receiver);
    return mal_node_tls_peer_certificate(vm, state == nullptr ? nullptr : mal_http_conn_tls_session(state->conn),
        argc > 0 && mal_value_is_truthy(args[0]));
}

/* Node's https.Server is a tls.Server, so its handshake outcomes reach JavaScript first. */
static bool http_server_drain_tls(MalVm *vm, MalNodeHttpServerState *state) {
    if (http_server_drain_hello(vm, state)) return true;
    if (state->secure_head == nullptr && state->tls_errors == nullptr) return false;
    MalValue roots[] = {
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalAsyncContextScope scope;
    mal_async_context_scope_enter(vm, &scope, state->async_context);
    if (state->secure_head != nullptr) {
        MalNodeHttpSocketState *socket = state->secure_head;
        http_socket_unqueue_secure(socket);
        roots[1] = http_server_socket_facade(vm, socket->conn, state->receiver);
        mal_node_tls_server_verdict(vm, roots[1], mal_http_conn_tls_session(socket->conn));
        mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[1]), "getPeerCertificate", 1, http_tls_peer_certificate);
        roots[0] = mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "secureConnection"));
    } else {
        MalNodeHttpTlsError *entry = state->tls_errors;
        state->tls_errors = entry->next;
        if (state->tls_errors == nullptr) state->tls_errors_tail = nullptr;
        int error = entry->error;
        char failure[sizeof(entry->failure)];
        memcpy(failure, entry->failure, sizeof(failure));
        free(entry);
        roots[1] = http_tls_client_error(vm, error, failure);
        if (vm->completion.kind != MAL_COMPLETION_THROW) roots[2] = http_server_socket_facade(vm, nullptr, state->receiver);
        roots[0] = mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "tlsClientError"));
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        (void) http_call_method(vm, state->receiver, "emit", roots,
            mal_value_is_undefined(roots[2]) ? 2 : 3);
    }
    mal_async_context_scope_exit(vm, &scope);
    mal_gc_unroot(&root);
    return true;
}

static bool http_server_prepare_tls(MalVm *vm, MalValue server, MalTlsServerConfig **config, bool *sni) {
    bool without_cert;
    if (!mal_node_net_tls_config(vm, server, config, &without_cert)) return false;
    *sni = mal_node_net_server_uses_sni(vm, server);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

static bool http_server_attach_tls(MalNodeHttpServerState *state, MalTlsServerConfig *config, bool sni) {
    if (!mal_http_server_set_tls(state->native, config, http_server_tls_event, state)) return false;
    if (sni) mal_http_server_set_tls_hello(state->native, http_server_tls_hello);
    return true;
}

static const MalNodeHttpServerTls http_server_tls_operations = {
    .prepare = http_server_prepare_tls,
    .attach = http_server_attach_tls,
    .drain = http_server_drain_tls,
    .free_config = mal_tls_server_config_free,
    .free_sni_cache = mal_node_sni_cache_free,
};

bool mal_node_http_server_replace_tls(MalValue server, MalTlsServerConfig *config) {
    MalNodeHttpServerState *state = http_server_state(server);
    return state != nullptr && !state->closing && state->native != nullptr
        && mal_http_server_replace_tls(state->native, config);
}

static MalValue http_server_emit_task(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) args; (void) argc; (void) new_target;
    MalNativeFunctionObject *task = mal_value_to_native_function_object(callee);
    MalValue server = mal_native_function_object_get_slot(task, 0);
    MalValue error = mal_native_function_object_get_slot(task, 1);
    if (mal_value_is_undefined(error)) http_emit(vm, server, "close");
    else http_emit_error(vm, server, error);
    return mal_value_new_undefined();
}

static void http_server_queue_event(MalVm *vm, MalValue server, MalValue error) {
    MalValue roots[] = {server, error, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[2] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, "serverEvent"), http_server_emit_task, roots, 2));
    mal_vm_enqueue_next_tick(vm, roots[2]);
    mal_gc_unroot(&root);
}

static bool http_server_handle_open(MalValue server) {
    MalNodeHttpServerState *state = http_server_state(server);
    return state != nullptr && state->native != nullptr && !state->closing;
}

static void http_server_bind(MalVm *vm, const MalNodeNetListen *listen, const MalNodeNetAddress *address,
    const MalNodeHttpServerTls *tls) {
    MalNodeHttpServerState *state = calloc(1, sizeof(*state));
    if (state == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return;
    }
    MalTlsServerConfig *config = nullptr;
    bool sni = false;
    MalValue timeout;
    f64 milliseconds;
    // Option and credential getters can restart or close this listen before it owns a handle.
    MalValue high_water_mark;
    if (!http_server_collect_limits(vm, listen->server, state)
        || !mal_vm_get_static(vm, listen->server, (const byte *) "timeout", &timeout)
        || !http_timeout_duration(vm, timeout, &milliseconds)
        || !mal_vm_get_static(vm, listen->server, (const byte *) "highWaterMark", &high_water_mark)
        || (tls != nullptr && !tls->prepare(vm, listen->server, &config, &sni))
        || !mal_node_net_listen_is_current(vm, listen) || http_server_handle_open(listen->server))
        goto discard;
    state->vm = vm;
    state->receiver = listen->server;
    // A server on the default mark leaves its messages' states as they are made.
    f64 mark = mal_ops_is_number(high_water_mark) ? mal_ops_number_as_f64(high_water_mark) : -1;
    state->high_water_mark = mark >= 0 && isfinite(mark) && mark != mal_node_stream_default_high_water_mark(vm)
        ? floor(mark) : -1;
    state->tls_operations = tls;
    state->async_context = mal_async_context_capture(vm);
#if MAL_REALMS
    state->realm = vm->current_realm;
#endif
    MalNodeNetAddress wildcard;
    if (address == nullptr) {
        (void) mal_node_net_listen_wildcard(&wildcard, listen->port, 0);
        address = &wildcard;
    }
    state->native = mal_http_server_start_address(vm, (const struct sockaddr *) &address->storage,
        address->length, listen->backlog, listen->ipv6_only, http_queue_request, state);
    if (state->native == nullptr && address == &wildcard && errno != 0
        && mal_node_net_listen_wildcard(&wildcard, listen->port, errno)) {
        state->native = mal_http_server_start_address(vm, (const struct sockaddr *) &wildcard.storage,
            wildcard.length, listen->backlog, false, http_queue_request, state);
    }
    if (state->native == nullptr) {
        MalValue error = mal_node_net_listen_error(vm, errno, address->text, listen->port);
        if (vm->completion.kind != MAL_COMPLETION_THROW) http_server_queue_event(vm, listen->server, error);
        goto discard;
    }
    if (!http_server_push_limits(state) || (tls != nullptr && !tls->attach(state, config, sni))) {
        mal_http_server_close(state->native, nullptr, nullptr);
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Failed to configure the HTTP listener");
        goto discard;
    }
    mal_http_server_set_inactivity_timeout(state->native, milliseconds, http_server_inactivity_event, state);
    mal_http_server_set_client_error(state->native, http_server_client_error_event, state);
    mal_http_server_set_response_ended_probe(state->native, http_response_logically_ended);
    mal_http_server_decide_upgrades(state->native);
    mal_http_server_set_accept(state->native, http_server_accept_event, state);
    MalNetEndpoint endpoint;
    if (mal_http_server_local_endpoint(state->native, &endpoint)) {
        state->port = endpoint.port;
        memcpy(state->host, endpoint.address, sizeof(endpoint.address));
    } else {
        state->port = mal_http_server_port(state->native);
        memcpy(state->host, address->text, strlen(address->text) + 1);
    }
    state->listening_pending = true;
    state->next = http_servers;
    http_servers = state;
    http_server_install_limit_accessors(vm, listen->server);
    return;
discard:
    if (config != nullptr) tls->free_config(&config);
    free(state);
}

static MalValue http_server_finish_lookup(MalVm *vm, const MalValue *args, i32 argc, MalValue callee,
    const MalNodeHttpServerTls *tls) {
    MalNodeNetListen listen;
    MalNodeNetAddress address;
    if (mal_node_net_read_listen_lookup(vm, callee, args, argc, &listen, &address)
        && !http_server_handle_open(listen.server)) http_server_bind(vm, &listen, &address, tls);
    return mal_value_new_undefined();
}

static MalValue http_server_lookup_done(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target;
    return http_server_finish_lookup(vm, args, argc, callee, nullptr);
}

static MalValue https_server_lookup_done(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target;
    return http_server_finish_lookup(vm, args, argc, callee, &http_server_tls_operations);
}

typedef struct MalNodeHttpListenOptions {
    MalNodeNetListen listen;
    MalValue host;
    MalValue callback;
} MalNodeHttpListenOptions;

static bool http_listen_port(MalVm *vm, MalValue value, u16 *out) {
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    bool valid = mal_ops_is_number(value) || mal_value_is_string(value);
    if (!valid) {
        mal_gc_unroot(&root);
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "The listen options contain an invalid port", "ERR_INVALID_ARG_VALUE");
        return false;
    }
    if (mal_value_is_string(value)) {
        MalString *string = mal_value_to_string(value);
        const c16 *units = mal_string_code_units(string);
        usize index = 0;
        while (index < mal_string_length(string) && mal_ecma_is_string_whitespace(units[index])) index++;
        valid = index != mal_string_length(string);
    }
    f64 number = NAN;
    if (valid) valid = mal_vm_to_number(vm, value, &number);
    mal_gc_unroot(&root);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    if (!valid || !isfinite(number) || number < 0 || number > 65535 || floor(number) != number) {
        mal_node_throw_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "The port argument must be an integer from 0 through 65535", "ERR_SOCKET_BAD_PORT");
        return false;
    }
    *out = (u16) number;
    return true;
}

static bool http_listen_backlog(MalVm *vm, MalValue value, int *out) {
    f64 number = mal_ops_is_number(value) ? mal_ops_number_as_f64(value) : NAN;
    if (!isfinite(number) || number < 0 || number > INT32_MAX || floor(number) != number) {
        mal_node_throw_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE,
            "The backlog argument must be a non-negative integer", "ERR_OUT_OF_RANGE");
        return false;
    }
    *out = number == 0 ? 511 : (int) number;
    return true;
}

static bool http_parse_listen_options(MalVm *vm, const MalValue *args, i32 argc, MalNodeHttpListenOptions *out) {
    MalValue first = argc > 0 ? args[0] : mal_value_new_undefined();
    if (mal_value_is_object(first) && !mal_value_is_callable(first)) {
        MalValue value;
        MalKey port_key = mal_intrinsic_static_string_key(vm, (const byte *) "port");
        if (!mal_vm_get_property(vm, first, port_key, &value)) return false;
        if (mal_value_is_nil(value)) {
            bool present = mal_value_is_null(value) || mal_vm_has_property(vm, first, port_key);
            if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
            if (!present) {
                mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                    "Listen options must specify a port", "ERR_INVALID_ARG_VALUE");
                return false;
            }
            value = mal_value_from_i32(0);
            if (!mal_vm_set_property(vm, first, port_key, value, first)) return false;
        }
        if (!http_listen_port(vm, value, &out->listen.port)) return false;
        if (!mal_vm_get_static(vm, first, (const byte *) "host", &value)) return false;
        out->host = value;
        if (!mal_vm_get_static(vm, first, (const byte *) "backlog", &value)) return false;
        if (!mal_value_is_undefined(value) && !http_listen_backlog(vm, value, &out->listen.backlog)) return false;
        if (!mal_vm_get_static(vm, first, (const byte *) "ipv6Only", &value)) return false;
        out->listen.ipv6_only = mal_value_is_boolean(value) && mal_value_is_truthy(value);
        static const char *unsupported[] = {"path", "fd", "signal", "reusePort"};
        for (usize i = 0; i < countof(unsupported); i++) {
            if (!mal_vm_get_static(vm, first, (const byte *) unsupported[i], &value)) return false;
            if (mal_value_is_nil(value) || (i == 3 && !mal_value_is_truthy(value))) continue;
            char message[96];
            snprintf(message, sizeof(message), "HTTP listen option %s is not supported", unsupported[i]);
            mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, message, "ERR_NOT_SUPPORTED");
            return false;
        }
        if (argc > 1) out->callback = args[1];
    } else {
        if (mal_value_is_callable(first)) out->callback = first;
        else if (!mal_value_is_nil(first) && !http_listen_port(vm, first, &out->listen.port)) return false;
        for (i32 i = 1; i < argc; i++) {
            if (mal_value_is_string(args[i])) {
                out->host = args[i];
            } else if (mal_ops_is_number(args[i])) {
                if (!http_listen_backlog(vm, args[i], &out->listen.backlog)) return false;
            } else if (!mal_value_is_nil(args[i])) out->callback = args[i];
        }
    }
    if (!mal_value_is_nil(out->callback) && !mal_value_is_callable(out->callback)) {
        mal_node_throw_invalid_arg_type(vm, "callback", "of type function", out->callback);
        return false;
    }
    if (mal_value_is_null(out->callback)) out->callback = mal_value_new_undefined();
    return true;
}

static MalValue http_server_start_listen(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    const MalNodeHttpServerTls *tls, MalNativeFunctionCallback lookup_done) {
    MalValue undefined = mal_value_new_undefined();
    if (!mal_value_is_object(receiver)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid HTTP server receiver");
        return undefined;
    }
    if (http_server_handle_open(receiver)) {
        mal_node_net_throw_already_listening(vm);
        return undefined;
    }
    MalNodeHttpListenOptions options = {.listen = {.server = receiver, .backlog = 511},
        .host = undefined, .callback = undefined};
    MalRootSpan root;
    mal_gc_root(&root, &options.host, 1);
    if (!mal_node_net_advance_listening_id(vm, receiver, &options.listen.id)
        || !http_parse_listen_options(vm, args, argc, &options)) goto done;
    if (http_server_handle_open(receiver)) {
        mal_node_net_throw_already_listening(vm);
        goto done;
    }
    if (!mal_value_is_undefined(options.callback) && !http_once(vm, receiver, "listening", options.callback)) goto done;
    if (mal_value_is_truthy(options.host)) {
        mal_node_net_lookup_and_listen(vm, options.host, &options.listen, lookup_done);
    } else {
        http_server_bind(vm, &options.listen, nullptr, tls);
    }
done:
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? undefined : receiver;
}

static MalValue http_server_listen(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    return http_server_start_listen(vm, receiver, args, argc, nullptr, http_server_lookup_done);
}

MalValue mal_node_https_server_listen(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    return http_server_start_listen(vm, receiver, args, argc, &http_server_tls_operations, https_server_lookup_done);
}

static MalValue http_server_address(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    MalNodeHttpServerState *state = http_server_state(receiver);
    if (state == nullptr || state->native == nullptr || state->closing) {
        return mal_value_new_null();
    }
    MalValue roots[] = {
        mal_value_from_object(mal_intrinsic_new_object(vm)),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *object = mal_value_to_object(roots[0]);
    roots[1] = mal_value_from_string(mal_intrinsic_ascii(
        vm, (const byte *) state->host));
    roots[2] = mal_value_from_string(mal_intrinsic_ascii(
        vm, (const byte *) (strchr(state->host, ':') == nullptr ? "IPv4" : "IPv6")));
    mal_intrinsic_define_data(vm, object, (const byte *) "address", roots[1], HTTP_VISIBLE);
    mal_intrinsic_define_data(vm, object, (const byte *) "family", roots[2], HTTP_VISIBLE);
    mal_intrinsic_define_data(vm, object, (const byte *) "port",
                              mal_value_from_i32((i32) state->port), HTTP_VISIBLE);
    MalValue result = roots[0];
    mal_gc_unroot(&root);
    return result;
}

static MalValue http_server_pending_close_callback(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target;
    MalValue roots[] = {
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0),
        mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Server is not running.",
        "ERR_SERVER_NOT_RUNNING");
    roots[1] = vm->completion.value;
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL,
        .value = mal_value_new_undefined()};
    MalCompletion result = mal_vm_call_value(vm, roots[0], receiver, &roots[1], 1);
    mal_gc_unroot(&root);
    return result.value;
}

static MalValue http_server_close(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target;
    (void) callee;
    MalValue id;
    if (!mal_node_net_advance_listening_id(vm, receiver, &id)) return mal_value_new_undefined();
    MalNodeHttpServerState *state = http_server_state(receiver);
    bool running = state != nullptr && !state->closing && state->native != nullptr;
    if (argc > 0 && !mal_value_is_undefined(args[0])) {
        if (!mal_value_is_callable(args[0])) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                               "The callback argument must be a function");
            return mal_value_new_undefined();
        }
        MalValue callback = args[0];
        if (!running) {
            callback = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
                &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                mal_intrinsic_ascii(vm, "closeCallback"), http_server_pending_close_callback, &callback, 1));
        }
        MalValue bound = mal_async_context_bind_callback(
            vm, callback, mal_async_context_capture(vm));
        if (vm->completion.kind == MAL_COMPLETION_THROW
            || !http_once(vm, receiver, "close", bound)) {
            return mal_value_new_undefined();
        }
    }
    if (!running) {
        if (state == nullptr || state->native == nullptr) http_server_queue_event(vm, receiver, mal_value_new_undefined());
        return receiver;
    }
    state->closing = true;
    state->listening_pending = false;
    mal_http_server_close(state->native, http_native_close_complete, state);
    return receiver;
}

static MalValue http_server_close_all_connections(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) vm;
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    MalNodeHttpServerState *state = http_server_state(receiver);
    if (state != nullptr && state->native != nullptr) {
        mal_http_server_close_connections(state->native, false);
    }
    return mal_value_new_undefined();
}

static MalValue http_server_close_idle_connections(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) vm;
    (void) args;
    (void) argc;
    (void) new_target;
    (void) callee;
    MalNodeHttpServerState *state = http_server_state(receiver);
    if (state != nullptr && state->native != nullptr) {
        mal_http_server_close_connections(state->native, true);
    }
    return mal_value_new_undefined();
}

static MalValue http_construct(
    MalVm *vm, MalValue receiver, MalValue new_target, MalValue callee,
    MalIntrinsic parent_slot) {
    if (!http_outgoing_can_initialize(vm, receiver)) return mal_value_new_undefined();
    MalValue roots[] = {
        receiver, new_target, callee, vm->intrinsics[parent_slot],
        mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));

    if (mal_value_is_undefined(roots[1]) && mal_value_is_object(roots[0])) {
        mal_vm_call_value(vm, roots[3], roots[0], nullptr, 0);
        MalValue result = vm->completion.kind == MAL_COMPLETION_THROW
            ? mal_value_new_undefined() : roots[0];
        mal_gc_unroot(&root);
        return result;
    }

    MalValue target = mal_value_is_undefined(roots[1]) ? roots[2] : roots[1];
    roots[4] = mal_vm_function_prototype(vm, target);
    MalObject *prototype = mal_value_is_object(roots[4])
        ? mal_value_to_object(roots[4])
        : mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    roots[0] = mal_value_from_object(mal_object_new(&vm->heap, prototype));
    mal_vm_call_value(vm, roots[3], roots[0], nullptr, 0);
    MalValue result = vm->completion.kind == MAL_COMPLETION_THROW
        ? mal_value_new_undefined() : roots[0];
    mal_gc_unroot(&root);
    return result;
}

static MalValue http_incoming_message_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    MalValue roots[] = {argc > 0 ? args[0] : mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = http_construct(vm, receiver, new_target, callee,
                             MAL_INTRINSIC_NODE_READABLE_CONSTRUCTOR);
    if (mal_value_is_object(roots[1])) {
        http_define_own(vm, roots[1], "socket", roots[0]);
    }
    MalValue result = roots[1];
    mal_gc_unroot(&root);
    return result;
}

static MalValue http_incoming_get_connection(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    MalValue result = mal_value_new_undefined();
    (void) mal_vm_get_property(vm, receiver,
        mal_intrinsic_static_string_key(vm, (const byte *) "socket"), &result);
    return result;
}

static MalValue http_incoming_set_connection(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) new_target; (void) callee;
    (void) mal_vm_set_property(vm, receiver,
        mal_intrinsic_static_string_key(vm, (const byte *) "socket"),
        argc > 0 ? args[0] : mal_value_new_undefined(), receiver);
    return mal_value_new_undefined();
}

/* Fields the parser gives each message it makes. One made with `new` reads them through these
 * accessors, which define the field on it at the first read, so parsing pays nothing for them. */
typedef struct {
    const char *name;
    const char *getter;
    const char *setter;
    const char *raw; // the raw list a *Distinct field groups by name
    bool list;
} HttpIncomingField;

static const HttpIncomingField http_incoming_lazy_fields[] = {
    {"headers", "get headers", "set headers", nullptr, false},
    {"headersDistinct", "get headersDistinct", "set headersDistinct", "rawHeaders", false},
    {"rawHeaders", "get rawHeaders", "set rawHeaders", nullptr, true},
    {"rawTrailers", "get rawTrailers", "set rawTrailers", nullptr, true},
    {"trailers", "get trailers", "set trailers", nullptr, false},
    {"trailersDistinct", "get trailersDistinct", "set trailersDistinct", "rawTrailers", false},
};

static const HttpIncomingField *http_incoming_lazy_field(MalValue callee) {
    return &http_incoming_lazy_fields[mal_value_to_i32(
        mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0))];
}

/* As in Node, only a raw list is an enumerable property of the message itself. */
static void http_incoming_define_lazy(MalVm *vm, MalValue receiver, const HttpIncomingField *field, MalValue value) {
    // A read of the prototype itself must not replace the accessor for every message.
    if (!mal_value_is_object(receiver)
        || receiver == vm->intrinsics[MAL_INTRINSIC_NODE_HTTP_INCOMING_MESSAGE_PROTOTYPE]) return;
    MalPropertyDesc desc = mal_intrinsic_data_desc(value, field->list ? HTTP_VISIBLE
        : MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(mal_value_to_object(receiver),
        mal_intrinsic_static_string_key(vm, (const byte *) field->name), &desc);
}

/* Group the name and value pairs of `raw` by lowercase name. False with a pending exception. */
static bool http_incoming_distinct(MalVm *vm, MalValue raw, MalValue groups) {
    MalValue roots[] = {raw, groups, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = true;
    u32 length = mal_value_is_array_object(raw) ? (u32) mal_array_object_length(mal_value_to_array_object(raw)) : 0;
    for (u32 i = 0; ok && i + 1 < length; i += 2) {
        MalString *name;
        MalKey key;
        ok = mal_vm_get_property(vm, roots[0], mal_key_index(i), &roots[2])
            && mal_vm_get_property(vm, roots[0], mal_key_index(i + 1), &roots[3])
            && mal_vm_to_string(vm, roots[2], &name);
        if (!ok) break;
        roots[2] = mal_value_from_string(name);
        roots[2] = mal_builtin_string_case_known(vm, name, false, MAL_UNICODE_LOCALE_ROOT);
        ok = vm->completion.kind != MAL_COMPLETION_THROW && mal_vm_to_property_query(vm, roots[2], &key);
        if (!ok) break;
        MalPropertyLookup group = mal_object_get_own(mal_value_to_object(roots[1]), key);
        roots[4] = group.present ? group.desc.value
            : mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0));
        MalArrayObject *values = mal_value_to_array_object(roots[4]);
        mal_array_object_store(values, mal_key_index((u32) mal_array_object_length(values)), roots[3]);
        if (!group.present) mal_object_set(mal_value_to_object(roots[1]), key, roots[4]);
    }
    mal_gc_unroot(&root);
    return ok;
}

static MalValue http_incoming_get_lazy(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target;
    const HttpIncomingField *field = http_incoming_lazy_field(callee);
    MalValue roots[] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[0] = field->list ? mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0))
        : field->raw != nullptr ? mal_value_from_object(mal_object_new(&vm->heap, nullptr))
        : mal_value_from_object(mal_intrinsic_new_object(vm));
    if (field->raw == nullptr
        || (mal_vm_get_property(vm, receiver, mal_intrinsic_static_string_key(vm, (const byte *) field->raw), &roots[1])
            && http_incoming_distinct(vm, roots[1], roots[0]))) {
        http_incoming_define_lazy(vm, receiver, field, roots[0]);
    }
    mal_gc_unroot(&root);
    return roots[0];
}

static MalValue http_incoming_set_lazy(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target;
    http_incoming_define_lazy(vm, receiver, http_incoming_lazy_field(callee), argc > 0 ? args[0] : MAL_VALUE_UNDEFINED);
    return mal_value_new_undefined();
}

static void http_incoming_install_fields(MalVm *vm, MalObject *prototype) {
    MalObject *function_prototype = mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]);
    MalValue accessors[] = {MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, accessors, countof(accessors));
    for (usize i = 0; i < countof(http_incoming_lazy_fields); i++) {
        const HttpIncomingField *field = &http_incoming_lazy_fields[i];
        MalValue index = mal_value_from_i32((i32) i);
        accessors[0] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
            &vm->heap, function_prototype, mal_intrinsic_static_ascii(vm, (const byte *) field->getter), 0,
            http_incoming_get_lazy, &index, 1));
        accessors[1] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
            &vm->heap, function_prototype, mal_intrinsic_static_ascii(vm, (const byte *) field->setter), 1,
            http_incoming_set_lazy, &index, 1));
        MalPropertyDesc desc = mal_intrinsic_accessor_desc(accessors[0], accessors[1], MAL_PROPERTY_NONE);
        mal_object_define_own(prototype, mal_intrinsic_static_string_key(vm, (const byte *) field->name), &desc);
    }
    mal_gc_unroot(&root);
    // Plain defaults, which the parser's own fields and an assignment shadow.
    static const char *const nulls[] = {
        "httpVersion", "httpVersionMajor", "httpVersionMinor", "method", "statusCode", "statusMessage", "upgrade"};
    for (usize i = 0; i < countof(nulls); i++)
        mal_intrinsic_define_data(vm, prototype, (const byte *) nulls[i], mal_value_new_null(), HTTP_VISIBLE);
    mal_intrinsic_define_data(vm, prototype, (const byte *) "aborted", mal_value_new_boolean(false), HTTP_VISIBLE);
    mal_intrinsic_define_data(vm, prototype, (const byte *) "complete", mal_value_new_boolean(false), HTTP_VISIBLE);
    mal_intrinsic_define_data(vm, prototype, (const byte *) "url",
        mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "")), HTTP_VISIBLE);
}

static MalValue http_client_request_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args;
    (void) argc;
    MalValue result = http_construct(vm, receiver, new_target, callee,
                                     MAL_INTRINSIC_NODE_STREAM_CONSTRUCTOR);
    if (mal_value_is_object(result)) {
        http_define_own(vm, result, "finished", mal_value_new_boolean(false));
        http_define_own(vm, result, "_header", mal_value_new_null());
        http_outgoing_initialize(vm, result);
        http_define_own(vm, result, "writableEnded", mal_value_new_boolean(false));
        http_define_own(vm, result, "writableFinished", mal_value_new_boolean(false));
        http_define_own(vm, result, "destroyed", mal_value_new_boolean(false));
        http_define_own(vm, result, "aborted", mal_value_new_boolean(false));
        http_define_own(vm, result, "socket", mal_value_new_null());
        http_define_own(vm, result, "maxHeadersCount", mal_value_new_null());
        http_define_own(vm, result, "reusedSocket", mal_value_new_boolean(false));
        http_define_own(vm, result, "res", mal_value_new_null());
    }
    return result;
}

static MalValue http_server_response_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    MalValue result = http_construct(vm, receiver, new_target, callee,
                                     MAL_INTRINSIC_NODE_STREAM_CONSTRUCTOR);
    if (mal_value_is_object(result)) {
        http_server_response_shapes(vm);
        MalValue values[] = {
            mal_value_from_i32(200), mal_value_new_undefined(),
            mal_value_new_boolean(false), mal_value_new_null(),
            mal_value_new_boolean(false), mal_value_new_boolean(false),
            mal_value_new_boolean(false),
        };
        if (mal_object_try_append_shaped_values(
                mal_value_to_object(result),
                &vm->node_http_server_response_constructor_append_plan,
                values, (u32) countof(values))) {
            MAL_PERF_COUNT(http_response_constructor_shape_append_batches);
            MAL_PERF_ADD(http_response_constructor_shape_append_slots,
                         countof(values));
            MAL_PERF_ADD(http_response_constructor_slot_growths_avoided,
                         countof(values) - 1);
        } else {
            MAL_PERF_COUNT(http_response_constructor_shape_append_fallbacks);
            http_define_own(vm, result, "statusCode", values[0]);
            http_define_own(vm, result, "statusMessage", values[1]);
            http_define_own(vm, result, "headersSent", values[2]);
            http_define_own(vm, result, "_header", values[3]);
            http_define_own(vm, result, "finished", values[4]);
            http_define_own(vm, result, "writableEnded", values[5]);
            http_define_own(vm, result, "writableFinished", values[6]);
        }
        http_outgoing_initialize(vm, result);
        http_define_own(vm, result, "socket", mal_value_new_null());
        if (http_socket_hooks != nullptr && argc > 0 && mal_value_is_object(args[0]))
            http_socket_hooks->construct(vm, result, args[0]);
    }
    return result;
}

static MalValue http_server_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    MalValue listener = mal_value_new_undefined();
    MalValue options = mal_value_new_undefined();
    if (argc > 0 && mal_value_is_callable(args[0])) {
        listener = args[0];
    } else {
        if (argc > 0 && !mal_value_is_undefined(args[0])
            && !mal_value_is_null(args[0]) && !mal_value_is_object(args[0])) {
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                               "The options argument must be an object");
            return mal_value_new_undefined();
        }
        if (argc > 0 && mal_value_is_object(args[0])) options = args[0];
        if (argc > 1) listener = args[1];
    }
    u32 limits[countof(http_limit_names)];
    for (usize i = 0; i < countof(http_limit_names); i++) {
        MalValue value = mal_value_new_undefined();
        limits[i] = http_limit_defaults[i];
        if (mal_value_is_object(options)
            && !mal_vm_get_property(
                vm, options,
                mal_intrinsic_string_key(vm, (const byte *) http_limit_names[i]),
                &value)) {
            return mal_value_new_undefined();
        }
        if (!mal_value_is_undefined(value)
            && !http_server_limit_value(vm, (MalNodeHttpLimit) i, value, &limits[i])) {
            return mal_value_new_undefined();
        }
    }
    MalValue require_host = mal_value_new_boolean(true);
    // net.Server's highWaterMark: any number, a negative one meaning the default.
    MalValue high_water_mark = mal_value_from_f64(mal_node_stream_default_high_water_mark(vm));
    if (mal_value_is_object(options)) {
        MalValue value = mal_value_new_undefined();
        if (!mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, (const byte *) "highWaterMark"), &value))
            return mal_value_new_undefined();
        if (!mal_value_is_undefined(value) && !mal_ops_is_number(value)) {
            mal_node_throw_invalid_arg_type(vm, "options.highWaterMark", "of type number", value);
            return mal_value_new_undefined();
        }
        if (!mal_value_is_undefined(value) && !(mal_ops_number_as_f64(value) < 0)) high_water_mark = value;
    }
    if (mal_value_is_object(options)) {
        MalValue value = mal_value_new_undefined();
        if (!mal_vm_get_property(vm, options, mal_intrinsic_string_key(vm, (const byte *) "requireHostHeader"), &value))
            return mal_value_new_undefined();
        if (!mal_value_is_undefined(value) && !mal_value_is_boolean(value)) {
            mal_node_throw_invalid_arg_type(vm, "options.requireHostHeader", "of type boolean", value);
            return mal_value_new_undefined();
        }
        if (!mal_value_is_undefined(value)) require_host = value;
    }
    if (!mal_value_is_undefined(listener) && !mal_value_is_callable(listener)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "The listener argument must be a function");
        return mal_value_new_undefined();
    }

    MalValue roots[] = {
        new_target, callee, listener, mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue target = mal_value_is_undefined(roots[0]) ? roots[1] : roots[0];
    roots[3] = mal_vm_function_prototype(vm, target);
    MalObject *prototype = mal_value_is_object(roots[3])
        ? mal_value_to_object(roots[3])
        : mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    roots[4] = mal_value_from_object(mal_object_new(&vm->heap, prototype));
    mal_vm_call_value(vm,
        vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_CONSTRUCTOR],
        roots[4], nullptr, 0);
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        http_define_own(vm, roots[4], "allowHalfOpen", mal_value_new_boolean(true));
        http_define_own(vm, roots[4], "httpAllowHalfOpen", mal_value_new_boolean(false));
        http_define_own(vm, roots[4], "_listeningId", mal_value_from_i32(1));
        http_server_install_timeout(vm, roots[4]);
        for (usize i = 0; i < countof(http_limit_names); i++) {
            http_define_own(vm, roots[4], http_limit_names[i],
                            http_limit_value((MalNodeHttpLimit) i, limits[i]));
        }
        http_define_own(vm, roots[4], "requireHostHeader", require_host);
        http_define_own(vm, roots[4], "highWaterMark", high_water_mark);
        if (http_socket_hooks != nullptr) (void) http_socket_hooks->server_option(vm, roots[4], options);
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW
        && !mal_value_is_undefined(roots[2])) {
        roots[5] = mal_value_from_string(
            mal_intrinsic_static_ascii(vm, (const byte *) "request"));
        MalPropertyLookup on = mal_object_get_own(
            mal_value_to_object(
                vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_PROTOTYPE]),
            mal_intrinsic_static_string_key(vm, (const byte *) "on"));
        MalValue on_args[] = {roots[5], roots[2]};
        mal_vm_call_value(vm, on.desc.value, roots[4], on_args, 2);
    }
    MalValue result = vm->completion.kind == MAL_COMPLETION_THROW
        ? mal_value_new_undefined() : roots[4];
    mal_gc_unroot(&root);
    return result;
}

static MalValue http_create_server(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    (void) callee;
    MalCompletion completion = mal_vm_construct_value(
        vm, vm->intrinsics[MAL_INTRINSIC_NODE_HTTP_SERVER_CONSTRUCTOR], args, argc);
    return completion.kind == MAL_COMPLETION_THROW
        ? mal_value_new_undefined() : completion.value;
}

static bool http_client_option(
    MalVm *vm, MalValue options, const char *name, MalValue *out) {
    *out = mal_value_new_undefined();
    return !mal_value_is_object(options)
        || mal_vm_get_property(
            vm, options, mal_intrinsic_string_key(vm, (const byte *) name), out);
}

/* Node's validateHost: a string, or nothing at all. */
static bool http_client_host_option(
    MalVm *vm, MalValue options, const char *name, const char *label, MalValue *out) {
    if (!http_client_option(vm, options, name, out)) return false;
    if (mal_value_is_nil(*out) || mal_value_is_string(*out)) return true;
    mal_node_throw_invalid_arg_type(vm, label, "of type string or one of undefined or null", *out);
    return false;
}

static bool http_client_replace_string(
    MalVm *vm, MalValue value, char **target, usize *length) {
    char *replacement;
    usize replacement_len;
    if (!http_client_ascii_string(vm, value, &replacement, &replacement_len)) {
        return false;
    }
    free(*target);
    *target = replacement;
    *length = replacement_len;
    return true;
}

static bool http_client_set_port(MalVm *vm, MalValue value, u16 *port) {
    f64 number;
    if (!mal_vm_to_number(vm, value, &number)) return false;
    if (!isfinite(number) || floor(number) != number || number < 0 || number > 65535) {
        char received[320];
        if (!mal_node_describe_received(vm, value, received, sizeof received)) return false;
        char message[400];
        snprintf(message, sizeof message, "Port should be >= 0 and < 65536. Received %s.", received);
        mal_node_throw_code(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, message, "ERR_SOCKET_BAD_PORT");
        return false;
    }
    *port = (u16) number;
    return true;
}

static void http_client_throw_unescaped_path(MalVm *vm) {
    mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "Request path contains unescaped characters", "ERR_UNESCAPED_CHARACTERS");
}

static bool http_client_validate_endpoint(
    MalVm *vm, const char *host, const char *path, usize path_len) {
    if (host[0] == '\0') {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "HTTP hostname must not be empty");
        return false;
    }
    for (const char *cursor = host; *cursor != '\0'; cursor++) {
        unsigned char ch = (unsigned char)*cursor;
        if (ch <= 0x20 || ch >= 0x7f || ch == '/' || ch == '@' || ch == '\\') {
            mal_vm_throw_error(vm,MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,"HTTP hostname contains invalid characters");
            return false;
        }
    }
    for (usize i = 0; i < path_len; i++) {
        unsigned char ch = (unsigned char) path[i];
        if (ch <= 0x20 || ch == 0x7f) {
            http_client_throw_unescaped_path(vm);
            return false;
        }
    }
    return true;
}

typedef struct {
    bool (*validate)(MalVm *, MalValue);
    bool (*configure)(MalVm *, MalValue *, MalNodeHttpClientState *);
} MalNodeHttpTlsRequest;

static bool http_client_tls_options(MalVm *vm, MalValue *roots, MalNodeHttpClientState *state) {
    MalValue options = state->connection_options;
    state->verify_peer = mal_node_tls_verify_peer;
    state->tls_options = roots[15] = mal_vm_op_clone_object(vm, options, 0);
    if (vm->completion.kind == MAL_COMPLETION_THROW || !mal_node_tls_identity_options(vm, roots[15])) return false;
    state->insecure = http_agent_field(vm, roots[15], "rejectUnauthorized") == mal_value_new_boolean(false);
    state->identity_checker = http_agent_field(vm, roots[15], "checkServerIdentity");
    state->sessions = &mal_node_https_sessions;
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    const char *names[] = {"ca", "cert", "key"};
    char **pem[] = {&state->ca, &state->cert, &state->key};
    usize *lengths[] = {&state->ca_len, &state->cert_len, &state->key_len};
    for (usize i = 0; i < countof(names); i++) {
        if (!http_client_option(vm, options, names[i], &roots[4])
            || !mal_node_tls_pem(vm, roots[4], names[i], &roots[4])) return false;
        if (i == 2 && !mal_node_tls_private_key(vm, options, &roots[4])) return false;
        if (!mal_value_is_undefined(roots[4])
            && !http_client_replace_string(vm, roots[4], pem[i], lengths[i])) return false;
    }
    if (!mal_node_tls_policy_options(vm, options, &roots[4])) return false;
    usize policy_len = 0;
    byte *policy = mal_string_to_utf8(mal_value_to_string(roots[4]), &policy_len);
    if (policy == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    free(state->tls_policy);
    state->tls_policy = (char *) policy;
    state->tls_policy_len = policy_len;
    MalValue identity[] = {mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, identity, countof(identity));
    bool ok = mal_node_tls_pfx(vm, options, &identity[0], &identity[1])
        && (mal_value_is_undefined(identity[0])
            || (http_client_replace_string(vm, identity[0], &state->cert, &state->cert_len)
                && http_client_replace_string(vm, identity[1], &state->key, &state->key_len)));
    mal_gc_unroot(&root);
    return ok;
}

/* Node's ClientRequest constructor: unless the application set a truthy Authorization,
 * `auth` goes out as Basic credentials over `Buffer.from(auth)`'s bytes. */
static bool http_client_basic_authorization(MalVm *vm, MalValue request, MalValue auth) {
    MalArrayObject *record = http_outgoing_headers(vm, request);
    i64 index = http_outgoing_header_byte_index(record, "authorization", 13, HTTP_OUTGOING_ENTRIES);
    if (index >= 0 && mal_value_is_truthy(http_outgoing_slot(record, (u32) index + 1))) return true;
    MalValue roots[] = {request, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool ok = false;
    char *text = nullptr;
    roots[1] = mal_node_buffer_from_value(vm, auth, mal_value_new_undefined());
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    MalTypedArraySpan bytes;
    if (!mal_typed_array_object_span(mal_value_to_typed_array_object(roots[1]), &bytes)) bytes.length = 0;
    static const char prefix[] = "Basic ";
    usize encoded_length;
    if (!mal_base64_encoded_length(bytes.length, true, SIZE_MAX - sizeof(prefix), &encoded_length)
        || (text = malloc(sizeof(prefix) - 1 + encoded_length)) == nullptr) {
        mal_vm_throw_allocation_error(vm);
        goto done;
    }
    memcpy(text, prefix, sizeof(prefix) - 1);
    mal_base64_encode(bytes.data, bytes.length, MAL_BASE64_ALPHABET_STANDARD, true, (byte *) text + sizeof(prefix) - 1);
    roots[1] = http_ascii_value(vm, text, sizeof(prefix) - 1 + encoded_length);
    MalValue name = mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "Authorization"));
    ok = http_outgoing_store_header(vm, roots[0], name, roots[1], false);
done:
    free(text);
    mal_gc_unroot(&root);
    return ok;
}

static const MalNodeHttpTlsRequest http_tls_request = {
    .validate = mal_node_https_validate_options,
    .configure = http_client_tls_options,
};

static MalValue http_request_common(
    MalVm *vm, const MalValue *args, i32 argc, MalValue callee, MalHttpAgentConnectFn *connect,
    const MalNodeHttpTlsRequest *tls) {
    bool secure = tls != nullptr;
    if (argc < 1) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "http.request requires a URL or options object");
        return mal_value_new_undefined();
    }
    bool url_object = mal_value_is_url_object(args[0]);
    bool options_only = mal_value_is_object(args[0]) && !url_object;
    MalValue options = options_only ? args[0]
        : (argc > 1 && mal_value_is_object(args[1]) ? args[1]
                                                    : mal_value_new_undefined());
    MalValue callback = options_only
        ? (argc > 1 ? args[1] : mal_value_new_undefined())
        : (argc > 2 ? args[2]
                    : (argc > 1 && mal_value_is_callable(args[1])
                           ? args[1] : mal_value_new_undefined()));
    if (!mal_value_is_undefined(callback) && !mal_value_is_callable(callback)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                           "The response callback must be a function");
        return mal_value_new_undefined();
    }
    MalValue roots[] = {
        options, callback, mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_value_is_object(options)) {
        roots[0] = mal_vm_op_copy_data_properties(vm, options, nullptr, 0, 0, 0);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto fail;
        options = roots[0];
    }
    MalNodeHttpClientState *state = calloc(1, sizeof(MalNodeHttpClientState));
    if (state == nullptr) {
        mal_vm_throw_allocation_error(vm);
        goto fail;
    }
    state->vm = vm;
    state->async_context = mal_async_context_capture(vm);
    state->write_high_water = -1;
    state->request = mal_value_new_undefined();
    state->response = mal_value_new_undefined();
    state->signal = mal_value_new_undefined();
    state->signal_abort = mal_value_new_undefined();
    state->timeout_listener = mal_value_new_undefined();
    state->destroy_error = mal_value_new_undefined();
    state->response_destroy_error = mal_value_new_undefined();
    state->next_write_token = 1;
    state->keep_alive = true;
#if MAL_REALMS
    state->realm = vm->current_realm;
#endif
    char *protocol = nullptr;
    usize protocol_len = 0;
    usize host_len = 0;
    if (options_only) {
        protocol = http_copy_bytes(secure ? "https:" : "http:", secure ? 6 : 5);
        state->host = http_copy_bytes("localhost", 9);
        state->path = http_copy_bytes("/", 1);
        state->port = secure ? 443 : 80;
        state->path_len = 1;
        host_len = 9;
        protocol_len = secure ? 6 : 5;
        if (protocol == nullptr || state->host == nullptr || state->path == nullptr) {
            mal_vm_throw_allocation_error(vm);
            goto fail_endpoint;
        }
    } else if (!http_client_parse_url(
                   vm, args[0], &protocol, &state->host, &state->port,
                   &state->path, &state->path_len, &roots[17])) {
        goto fail_endpoint;
    } else {
        protocol_len = strlen(protocol);
        host_len = strlen(state->host);
    }
    if (!http_client_option(vm, roots[0], "protocol", &roots[2])) {
        goto fail_endpoint;
    }
    if (!mal_value_is_undefined(roots[2])
        && !http_client_replace_string(
            vm, roots[2], &protocol, &protocol_len)) {
        goto fail_endpoint;
    }
    const char *expected_protocol = secure ? "https:" : "http:";
    bool valid_protocol = strcmp(protocol, expected_protocol) == 0;
    if (!http_client_host_option(vm, roots[0], "hostname", "options.hostname", &roots[3])) {
        goto fail_endpoint;
    }
    if (mal_value_is_truthy(roots[3])) {
        if (!http_client_replace_string(vm, roots[3], &state->host, &host_len)) {
            goto fail_endpoint;
        }
    } else if (options_only || !mal_value_is_nil(roots[3])) {
        // An empty hostname also replaces that of the URL.
        if (!http_client_host_option(vm, roots[0], "host", "options.host", &roots[4])) {
            goto fail_endpoint;
        }
        if (!mal_value_is_truthy(roots[4])) roots[4] = http_ascii_value(vm, "localhost", 9);
        if (!http_client_replace_string(vm, roots[4], &state->host, &host_len)) {
            goto fail_endpoint;
        }
    }
    MalValue transport = secure ? mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0)
        : vm->intrinsics[MAL_INTRINSIC_NODE_HTTP_MODULE];
    if (!http_client_option(vm, options, "agent", &roots[11])) goto fail_endpoint;
    bool direct_factory = mal_value_is_nil(roots[11]) && mal_value_is_callable(http_agent_field(vm, options, "createConnection"));
    if (mal_value_is_nil(roots[11]) && !direct_factory) roots[11] = http_agent_field(vm, transport, "globalAgent");
    else if (roots[11] == mal_value_new_boolean(false)) {
        MalValue global = http_agent_field(vm, transport, "globalAgent");
        MalValue constructor = http_agent_field(vm, global, "constructor");
        MalCompletion fresh = mal_vm_construct_value(vm, constructor, nullptr, 0);
        if (fresh.kind == MAL_COMPLETION_THROW) goto fail_endpoint;
        roots[11] = fresh.value;
    }
    MalValue admission = roots[14] = http_agent_field(vm, roots[11], "addRequest");
    if (!direct_factory && !mal_value_is_callable(admission)) {
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto fail_endpoint;
        mal_node_throw_invalid_arg_type(vm, "options.agent", "an Agent-like Object", roots[11]);
        goto fail_endpoint;
    }
    state->agent = roots[11];
    MalValue factory = http_agent_field(vm, direct_factory ? options : state->agent, "createConnection");
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto fail_endpoint;
    bool default_factory = !direct_factory && mal_node_http_default_factory(factory, secure);
    bool overridden = !direct_factory && !http_native_is(admission, http_agent_add_request);
    if (!overridden && !mal_value_is_callable(factory)) {
        mal_node_throw_invalid_arg_type(vm, "createConnection", "a function", factory);
        goto fail_endpoint;
    }
    state->factory = roots[7] = default_factory ? mal_value_new_undefined() : factory;
    bool host_transport = default_factory && !overridden
        && http_native_is(http_agent_field(vm, state->agent, "createSocket"), http_agent_create_socket);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto fail_endpoint;
    state->custom_admission = overridden || (default_factory && !host_transport);
    roots[12] = mal_value_is_object(options) ? mal_vm_op_clone_object(vm, options, 0)
        : mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto fail_endpoint;
    state->connection_options = roots[12];
    if (!options_only) http_define_own(vm, roots[12], "protocol", http_ascii_value(vm, protocol, protocol_len));
    http_define_own(vm, roots[12], "host", http_ascii_value(vm, state->host, host_len));
    if (!http_client_option(vm, roots[0], "port", &roots[4])) goto fail_endpoint;
    if (!mal_value_is_undefined(roots[4])
        && !http_client_set_port(vm, roots[4], &state->port)) {
        goto fail_endpoint;
    }
    MalValue port_option = http_agent_field(vm, options, "defaultPort");
    if (!mal_value_is_truthy(port_option)) port_option = http_agent_field(vm, state->agent, "defaultPort");
    u16 default_port = 0;
    if (mal_value_is_truthy(port_option) && !http_client_set_port(vm, port_option, &default_port)) goto fail_endpoint;
    if (mal_value_is_undefined(roots[4]) && state->port == (secure ? 443 : 80)) {
        state->port = default_port ? default_port : 80;
    }
    http_define_own(vm, roots[12], "port", mal_value_from_i32(state->port));
    MalValue agent_options = http_agent_field(vm, roots[11], "options");
    if (secure && mal_value_is_undefined(http_agent_field(vm, agent_options, "checkServerIdentity"))) {
        MalValue check = http_agent_field(vm, options, "checkServerIdentity");
        if (mal_value_is_callable(check) &&
            check != http_agent_field(vm, vm->intrinsics[MAL_INTRINSIC_NODE_TLS_MODULE], "checkServerIdentity")) {
            static MAL_ISOLATE_LOCAL u64 next_identity;
            state->request_identity = ++next_identity;
        }
    }
    mal_object_set_prototype(mal_value_to_object(roots[12]), nullptr);
    mal_vm_op_merge_data_properties(vm, roots[12], agent_options);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto fail_endpoint;
    if (tls != nullptr && host_transport && !tls->validate(vm, roots[12])) goto fail_endpoint;
    if (!http_client_option(vm, roots[12], "localAddress", &roots[6])) goto fail_endpoint;
    if (mal_value_is_truthy(roots[6])) {
        usize length;
        if (!http_client_ascii_string(vm, roots[6], &state->local_address, &length)) goto fail_endpoint;
    }
    state->secure = secure;
    state->connect = connect;
    if (tls != nullptr && host_transport && valid_protocol && !tls->configure(vm, roots, state)) goto fail_endpoint;
    if (!http_client_option(vm, roots[0], "path", &roots[5])) goto fail_endpoint;
    if (!mal_value_is_undefined(roots[5])) {
        if (!http_client_replace_string(
                vm, roots[5], &state->path, &state->path_len)) {
            goto fail_endpoint;
        }
        if (state->path_len == 0) {
            free(state->path);
            state->path = http_copy_bytes("/", 1);
            state->path_len = 1;
            if (state->path == nullptr) {
                mal_vm_throw_allocation_error(vm);
                goto fail_endpoint;
            }
        }
    }
    if (!valid_protocol) {
        MalTextBuffer text = {0};
        mal_text_buffer_append_ascii(&text, (const byte *) "Protocol \"");
        mal_text_buffer_append_ascii(&text, (const byte *) protocol);
        mal_text_buffer_append_ascii(&text, (const byte *) "\" not supported. Expected \"");
        mal_text_buffer_append_ascii(&text, (const byte *) expected_protocol);
        mal_text_buffer_append_ascii(&text, (const byte *) "\"");
        mal_node_throw_code_string(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            mal_text_buffer_finish(&vm->heap, &text), "ERR_INVALID_PROTOCOL");
        goto fail_endpoint;
    }
    if (!http_client_validate_endpoint(vm, state->host, state->path, state->path_len)) {
        goto fail_endpoint;
    }
    free(protocol);
    protocol = nullptr;
    if (!http_client_option(vm, roots[0], "method", &roots[2])) goto fail_state;
    if (!mal_value_is_nil(roots[2]) && !mal_value_is_string(roots[2])) {
        mal_node_throw_invalid_arg_type(vm, "options.method", "of type string", roots[2]);
        goto fail_state;
    }
    if (!mal_value_is_truthy(roots[2])) {
        roots[2] = http_ascii_value(vm, "GET", 3);
    } else if (!http_token(mal_value_to_string(roots[2]))) {
        http_throw_header_error(vm, "ERR_INVALID_HTTP_TOKEN",
            "Method must be a valid HTTP token [\"%s\"]", roots[2], mal_value_new_undefined());
        goto fail_state;
    }
    if (!http_client_ascii_string(vm, roots[2], &state->method, &state->method_len)) {
        goto fail_state;
    }
    for (usize i = 0; i < state->method_len; i++) {
        char ch = state->method[i];
        if (ch >= 'a' && ch <= 'z') state->method[i] = (char) (ch - 0x20);
    }
    if (!http_client_option(vm, roots[0], "timeout", &roots[6])) goto fail_state;
    if (!mal_value_is_undefined(roots[6])
        && !http_client_timeout_ms(vm, roots[6], "timeout", &state->timeout_ms)) {
        goto fail_state;
    }
    state->has_timeout = !mal_value_is_undefined(roots[6]);
    if (!state->has_timeout && !mal_value_is_nil(agent_options)) {
        if (!http_client_option(vm, roots[12], "timeout", &roots[6])) goto fail_state;
        if (mal_value_is_truthy(roots[6])) {
            if (!http_client_timeout_ms(vm, roots[6], "timeout", &state->timeout_ms)) goto fail_state;
            state->has_timeout = true;
            state->agent_timeout = true;
        }
    }
    if (!http_client_option(vm, roots[0], "signal", &roots[6])) goto fail_state;
    if (mal_value_is_truthy(roots[6])) {
        if (!mal_value_is_event_target_object(roots[6]) || !mal_value_to_event_target_object(roots[6])->is_abort_signal) {
            mal_node_throw_invalid_arg_type(vm, "signal", "an instance of AbortSignal", roots[6]);
            goto fail_state;
        }
        state->signal = roots[6];
        mal_object_delete_own(mal_value_to_object(state->connection_options), mal_intrinsic_static_string_key(vm, (const byte *) "signal"));
    }
    if (!http_client_option(vm, roots[0], "maxHeaderSize", &roots[6])) goto fail_state;
    if (!mal_value_is_undefined(roots[6])
        && !http_max_header_size(vm, roots[6], &state->max_header_size)) {
        goto fail_state;
    }
    // Node hands highWaterMark to the socket as both of its marks, and the socket's
    // getHighWaterMark() names the readable one when it refuses the value.
    if (!http_client_option(vm, roots[0], "highWaterMark", &roots[6])) goto fail_state;
    if (!mal_value_is_undefined(roots[6])) {
        f64 mark = mal_ops_is_number(roots[6]) ? mal_ops_number_as_f64(roots[6]) : -1;
        if (!(mark >= 0) || !isfinite(mark) || floor(mark) != mark) {
            http_throw_invalid_arg_value(vm, "The property 'options.readableHighWaterMark' is invalid.", roots[6]);
            goto fail_state;
        }
        state->write_high_water = mark;
    }
    state->tcp_keep_alive = mal_value_is_truthy(http_agent_field(vm, state->agent, "keepAlive"));
    state->keep_alive = state->tcp_keep_alive || isfinite(http_agent_number(vm, state->agent, "maxSockets"));
    if (!http_client_option(vm, roots[0], "headers", &roots[3])) goto fail_state;
    if (!mal_value_is_nil(roots[3]) && !mal_value_is_object(roots[3])) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "The headers option must be an object");
        goto fail_state;
    }
    MalValue module = vm->intrinsics[MAL_INTRINSIC_NODE_HTTP_MODULE];
    MalPropertyLookup constructor = mal_object_get_own(
        mal_value_to_object(module),
        mal_intrinsic_static_string_key(vm, (const byte *) "ClientRequest"));
    if (!constructor.present) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
                           "ClientRequest is not installed");
        goto fail_state;
    }
    MalCompletion request = mal_vm_construct_value(
        vm, constructor.desc.value, nullptr, 0);
    if (request.kind == MAL_COMPLETION_THROW) goto fail_state;
    roots[4] = request.value;
    state->request = roots[4];
    http_define_own(vm, state->request, "agent", roots[11]);
    // The request's own host, before the agent's options name where to connect.
    http_define_own(vm, state->request, "host", http_ascii_value(vm, state->host, host_len));
    http_define_own(vm, state->request, "protocol",
        http_ascii_value(vm, expected_protocol, strlen(expected_protocol)));
    static const char *const given[] = {"socketPath", "insecureHTTPParser", "maxHeaderSize"};
    for (usize index = 0; index < countof(given); index++) {
        if (!http_client_option(vm, roots[0], given[index], &roots[6])) goto fail_state;
        if (!mal_value_is_undefined(roots[6])) http_define_own(vm, state->request, given[index], roots[6]);
    }
    if (!http_client_option(vm, roots[0], "joinDuplicateHeaders", &roots[6])) goto fail_state;
    if (!mal_value_is_undefined(roots[6]) && !mal_value_is_boolean(roots[6])) {
        mal_node_throw_invalid_arg_type(vm, "options.joinDuplicateHeaders", "of type boolean", roots[6]);
        goto fail_state;
    }
    http_define_own(vm, state->request, "joinDuplicateHeaders", roots[6]);
    if (state->has_timeout && !state->agent_timeout)
        http_define_own(vm, state->request, "timeout", mal_value_from_f64(state->timeout_ms));
    // Node renders a head given as a raw list in the constructor, exactly as listed: no
    // Host of its own, nothing in the request's header store, and no later changes.
    MalArrayObject *raw_fields = nullptr;
    if (mal_value_is_array_object(roots[3])) {
        raw_fields = mal_intrinsic_new_dense_array(vm, HTTP_OUTGOING_ENTRIES);
        roots[16] = mal_value_from_array_object(raw_fields);
    }
    if (!http_outgoing_merge_headers(vm, roots[4], roots[3], raw_fields)) goto fail_state;
    if (!http_client_option(vm, roots[0], "setHost", &roots[6])) goto fail_state;
    bool set_host = true;
    if (!mal_value_is_undefined(roots[6])) set_host = mal_value_is_truthy(roots[6]);
    else {
        if (!http_client_option(vm, roots[0], "setDefaultHeaders", &roots[6])) goto fail_state;
        set_host = roots[6] != mal_value_new_boolean(false);
    }
    set_host = set_host && raw_fields == nullptr;
    MalArrayObject *header_record = http_outgoing_headers(vm, roots[4]);
    i64 host_index = http_outgoing_header_byte_index(header_record, "host", 4, HTTP_OUTGOING_ENTRIES);
    if (set_host && (host_index < 0 || !mal_value_is_truthy(http_outgoing_slot(header_record, (u32) host_index + 1)))) {
        // CONNECT names its target in the request line, and Host repeats it instead of the proxy.
        if (strcmp(state->method, "CONNECT") == 0) {
            roots[6] = http_ascii_value(vm, state->path, state->path_len);
        } else {
            char host_header[320];
            bool bracket = strchr(state->host, ':') != nullptr && state->host[0] != '[';
            int length = snprintf(host_header, sizeof(host_header), "%s%s%s", bracket ? "[" : "", state->host, bracket ? "]" : "");
            if (length < 0 || (usize) length >= sizeof(host_header)) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "HTTP host header is too large");
                goto fail_state;
            }
            if (state->port != default_port) length += snprintf(host_header + length, sizeof(host_header) - (usize) length, ":%u", (unsigned) state->port);
            if (length < 0 || (usize) length >= sizeof(host_header)) {
                mal_vm_throw_error(vm, MAL_INTRINSIC_RANGE_ERROR_PROTOTYPE, "HTTP host header is too large");
                goto fail_state;
            }
            roots[6] = http_ascii_value(vm, host_header, (usize) length);
        }
        MalValue name = mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "Host"));
        if (!http_outgoing_store_header(vm, roots[4], name, roots[6], false)) goto fail_state;
    }
    // An `auth` option overrides the URL's credentials, as Node's merged options do.
    if (!http_client_option(vm, roots[0], "auth", &roots[6])) goto fail_state;
    if (!mal_value_is_undefined(roots[6])) roots[17] = roots[6];
    if (raw_fields == nullptr && mal_value_is_truthy(roots[17])
        && !http_client_basic_authorization(vm, roots[4], roots[17])) goto fail_state;

    if (secure && !direct_factory && !overridden) {
        if (!http_factory_servername(state)) goto fail_state;
        MalValue name = http_agent_field(vm, roots[12], "servername");
        if (host_transport) http_define_own(vm, state->tls_options, "servername", name);
        if (host_transport && mal_value_is_truthy(name)) {
            if (!mal_value_is_string(name)) {
                mal_node_throw_invalid_arg_type(vm, "name", "of type string", name);
                goto fail_state;
            }
            usize length;
            if (!http_client_ascii_string(vm, name, &state->server_name, &length)) goto fail_state;
            struct sockaddr_storage address;
            socklen_t address_length;
            if (mal_net_parse_ip(state->server_name, 0, &address, &address_length)) {
                mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
                    "Setting options.servername to an IP address is not permitted", "ERR_INVALID_ARG_VALUE");
                goto fail_state;
            }
        }
    }
    if (!direct_factory && !overridden) {
        MalValue get_name = http_agent_field(vm, state->agent, "getName");
        MalCompletion name = mal_vm_call_value(vm, get_name, state->agent, &roots[12], 1);
        if (name.kind == MAL_COMPLETION_THROW) goto fail_state;
        MalString *name_string;
        if (!mal_vm_to_string(vm, name.value, &name_string)) goto fail_state;
        roots[13] = mal_value_from_string(name_string);
        state->name = roots[13] = http_request_pool_key(vm, roots[13], state->request_identity);
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto fail_state;
    } else state->name = mal_value_new_undefined();

    if (!http_client_option(vm, roots[12], "host", &roots[6])) goto fail_state;
    if (!http_client_replace_string(vm, roots[6], &state->host, &host_len)) goto fail_state;
    if (!http_client_option(vm, roots[12], "port", &roots[6])
        || !http_client_set_port(vm, roots[6], &state->port)) goto fail_state;
    struct sockaddr_storage numeric;
    socklen_t numeric_length;
    if (host_transport && http_socket_hooks != nullptr) {
        state->half_open = mal_value_is_truthy(http_agent_field(vm, roots[12], "allowHalfOpen"));
        if (vm->completion.kind == MAL_COMPLETION_THROW) goto fail_state;
    }
    if (host_transport && !mal_node_net_connect_options(vm, roots[12], mal_net_parse_ip(state->host, 0, &numeric, &numeric_length),
            &state->connect_options)) goto fail_state;
    roots[8] = state->connect_options.lookup;
    roots[9] = state->connect_options.family;
    roots[10] = state->connect_options.hints;
    http_define_own(vm, roots[4], "method",
                http_ascii_value(vm, state->method, state->method_len));
    http_define_own(vm, roots[4], "path",
                http_ascii_value(vm, state->path, state->path_len));
    // Node's constructor renders the head of a request with an Expect header, which
    // then goes out as soon as the socket connects, so the server can answer with 100
    // Continue before the client writes any body.
    MalArrayObject *final_headers = http_outgoing_headers(vm, roots[4]);
    i64 expect_index = http_outgoing_header_byte_index(final_headers, "expect", 6, HTTP_OUTGOING_ENTRIES);
    if (raw_fields != nullptr
        || (expect_index >= 0 && mal_value_is_truthy(http_outgoing_slot(final_headers, (u32) expect_index + 1)))) {
        if (!http_client_start_request(vm, state, raw_fields, -1, true)) goto fail_state;
    }
    state->next = http_clients;
    http_clients = state;
    if (!mal_value_is_undefined(roots[1])
        && !http_once(vm, roots[4], "response", roots[1])) {
        http_clients = state->next;
        goto fail_state;
    }
    bool admitted;
    if (overridden) {
        MalValue call[] = {state->request, mal_value_new_undefined(), admission};
        MalRootSpan call_root;
        mal_gc_root(&call_root, call, countof(call));
        call[1] = mal_value_is_object(options) ? mal_vm_op_clone_object(vm, options, 0)
            : mal_value_from_object(mal_object_new(&vm->heap, nullptr));
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            if (!options_only) http_define_own(vm, call[1], "protocol", http_ascii_value(vm, expected_protocol, strlen(expected_protocol)));
            http_define(vm, call[1], "host", http_ascii_value(vm, state->host, strlen(state->host)));
            http_define(vm, call[1], "port", mal_value_from_i32(state->port));
            mal_vm_call_value(vm, call[2], state->agent, call, 2);
        }
        admitted = vm->completion.kind != MAL_COMPLETION_THROW;
        mal_gc_unroot(&call_root);
    } else admitted = http_agent_admit(state, false);
    if (!admitted) {
        if (state->operation != 0) http_client_cancel(vm, state, vm->completion.value);
        else {
            MalNodeHttpClientState **link = &http_clients;
            while (*link != state) link = &(*link)->next;
            *link = state->next;
            goto fail_state;
        }
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    if (!mal_value_is_undefined(state->signal)) {
        if (mal_abort_signal_is_aborted(state->signal)) {
            MalValue error = mal_node_abort_error(vm, mal_abort_signal_reason(state->signal));
            http_client_destroy(vm, state->request, &error, 1, mal_value_new_undefined(), callee);
        } else {
            state->signal_abort = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(
                &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                mal_intrinsic_ascii(vm, "abortRequest"), http_client_signal_abort, &state->request, 1));
            mal_abort_signal_add_algorithm(state->signal, state->signal_abort);
        }
    }
    MalValue result = roots[4];
    mal_gc_unroot(&root);
    return result;

fail_endpoint:
    free(protocol);
fail_state:
    http_client_free(state);
fail:
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue http_request(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    return http_request_common(vm, args, argc, callee, mal_http_agent_connect, nullptr);
}

MalValue mal_node_https_request(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver;
    (void) new_target;
    return http_request_common(vm, args, argc, callee, mal_https_agent_connect, &http_tls_request);
}

static MalValue http_get(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    MalValue request = http_request(
        vm, receiver, args, argc, new_target, callee);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &request, 1);
    bool ended = http_call_method(vm, request, "end", nullptr, 0);
    MalValue result = ended ? request : mal_value_new_undefined();
    mal_gc_unroot(&root);
    return result;
}

MalValue mal_node_https_get(MalVm *vm, MalValue receiver, const MalValue *args,
    i32 argc, MalValue new_target, MalValue callee) {
    MalValue request = mal_node_https_request(vm, receiver, args, argc, new_target, callee);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &request, 1);
    bool ended = http_call_method(vm, request, "end", nullptr, 0);
    MalValue result = ended ? request : mal_value_new_undefined();
    mal_gc_unroot(&root);
    return result;
}

static MalValue http_constructor(
    MalVm *vm, const char *name, i32 length, MalNativeFunctionCallback callback,
    MalValue prototype) {
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(
        &vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) name), length, callback);
    mal_native_function_object_set_constructor(constructor);
    MalValue value = mal_value_from_native_function_object(constructor);
    mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) "prototype",
                              prototype, MAL_PROPERTY_WRITABLE);
    mal_intrinsic_define_data(vm, mal_value_to_object(prototype),
                              (const byte *) "constructor", value, HTTP_METHOD);
    return value;
}

// `options[name] || fallback`, as Node's Agent constructor reads each option.
static bool http_agent_option(
    MalVm *vm, MalValue options, const char *name, MalValue fallback, MalValue *out) {
    if (!mal_vm_get_property(
            vm, options, mal_intrinsic_string_key(vm, (const byte *) name), out)) {
        return false;
    }
    if (!mal_value_is_truthy(*out)) *out = fallback;
    return true;
}

static bool http_name_append(MalVm *vm, MalTextBuffer *name, MalValue value) {
    MalString *string;
    if (!mal_vm_to_string(vm, value, &string)) return false;
    mal_text_buffer_append_string(name, string);
    return true;
}

static bool http_name_pfx(MalVm *vm, MalTextBuffer *name, MalValue options, MalValue value) {
    if (!mal_value_is_array_object(value)) return http_name_append(vm, name, value);
    MalArrayObject *pfx = mal_value_to_array_object(value);
    for (u32 i = 0; i < mal_array_object_length(pfx); i++) {
        MalValue item, raw, pass;
        if (!mal_vm_get_property(vm, value, mal_key_index(i), &item)
            || !http_client_option(vm, item, "buf", &raw)
            || !http_client_option(vm, item, "passphrase", &pass)) return false;
        if (!mal_value_is_truthy(pass) && !http_client_option(vm, options, "passphrase", &pass)) return false;
        mal_text_buffer_push(name, ':');
        if (!http_name_append(vm, name, mal_value_is_truthy(raw) ? raw : item)) return false;
        mal_text_buffer_push(name, ':');
        if (!http_name_append(vm, name, pass)) return false;
    }
    return true;
}

static MalValue http_connection_name(MalVm *vm, MalValue options, bool secure) {
    if (mal_value_is_null(options)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Cannot read properties of null (reading 'host')");
        return mal_value_new_undefined();
    }
    MalTextBuffer name = {.heap = &vm->heap};
    MalValue host, value;
    if (!http_client_option(vm, options, "host", &host)) goto fail;
    if (mal_value_is_truthy(host)) {
        if (!http_name_append(vm, &name, host)) goto fail;
    } else mal_text_buffer_append_ascii(&name, (const byte *) "localhost");
    static const char *endpoint[] = {"port", "localAddress", "family", "socketPath"};
    for (usize i = 0; i < countof(endpoint); i++) {
        if (!http_client_option(vm, options, endpoint[i], &value)) goto fail;
        if (i == 2 && !(mal_ops_is_number(value) &&
            (mal_ops_number_as_f64(value) == 4 || mal_ops_number_as_f64(value) == 6))) continue;
        if (i == 3 && !mal_value_is_truthy(value)) continue;
        mal_text_buffer_push(&name, ':');
        if (mal_value_is_truthy(value) && !http_name_append(vm, &name, value)) goto fail;
    }
    if (secure) {
        static const char *fields[] = {"ca", "cert", "clientCertEngine", "ciphers", "key", "pfx",
            "rejectUnauthorized", "servername", "minVersion", "maxVersion", "secureProtocol", "crl",
            "honorCipherOrder", "ecdhCurve", "dhparam", "secureOptions", "sessionIdContext", "sigalgs",
            "privateKeyIdentifier", "privateKeyEngine"};
        for (usize i = 0; i < countof(fields); i++) {
            const char *key = fields[i];
            if (!http_client_option(vm, options, key, &value)) goto fail;
            mal_text_buffer_push(&name, ':');
            if (strcmp(key, "rejectUnauthorized") == 0 || strcmp(key, "honorCipherOrder") == 0
                || strcmp(key, "secureOptions") == 0) {
                if (mal_value_is_undefined(value)) continue;
            } else if (!mal_value_is_truthy(value)) continue;
            if (strcmp(key, "servername") == 0 && mal_ops_same_value(value, host)) continue;
            if (strcmp(key, "pfx") == 0) {
                if (!http_name_pfx(vm, &name, options, value)) goto fail;
                continue;
            }
            if (strcmp(key, "sigalgs") == 0) value = mal_builtin_json_stringify_intrinsic(vm, value);
            if (vm->completion.kind == MAL_COMPLETION_THROW || !http_name_append(vm, &name, value)) goto fail;
        }
    }
    if (name.status == MAL_TEXT_BUFFER_OK) return mal_value_from_string(mal_text_buffer_finish(&vm->heap, &name));
    mal_vm_throw_allocation_error(vm);
fail:
    mal_text_buffer_dispose(&name);
    return mal_value_new_undefined();
}

static MalValue http_agent_name(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    return http_connection_name(vm, argc > 0 ? args[0] : mal_value_new_undefined(), false);
}

MalValue mal_node_https_agent_name(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver; (void) new_target; (void) callee;
    return http_connection_name(vm, argc > 0 ? args[0] : mal_value_new_undefined(), true);
}

MalValue mal_node_http_agent_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) receiver;
    MalValue target = mal_value_is_undefined(new_target) ? callee : new_target;
    MalValue prototype_value = mal_vm_function_prototype(vm, target);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    MalObject *prototype = mal_value_is_object(prototype_value)
        ? mal_value_to_object(prototype_value)
        : mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]);
    MalValue roots[] = {
        mal_value_from_object(mal_object_new(&vm->heap, prototype)),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
        callee,
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue options = argc > 0 ? args[0] : mal_value_new_undefined();
    bool ok = mal_vm_call_value(
            vm, vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_CONSTRUCTOR], roots[0],
            nullptr, 0).kind != MAL_COMPLETION_THROW;
    if (ok) {
        roots[1] = mal_value_is_nil(options)
            ? mal_value_from_object(mal_intrinsic_new_object(vm))
            : mal_vm_op_copy_data_properties(vm, options, nullptr, 0, 0, 0);
        ok = vm->completion.kind != MAL_COMPLETION_THROW;
    }
    if (ok) {
        mal_object_set_prototype(mal_value_to_object(roots[1]), nullptr);
        http_define_own(vm, roots[0], "options", roots[1]);
        ok = http_agent_option(vm, roots[1], "defaultPort", mal_value_from_i32(80), &roots[2]);
    }
    if (ok) {
        http_define_own(vm, roots[0], "defaultPort", roots[2]);
        ok = http_agent_option(vm, roots[1], "protocol", mal_value_from_string(
            mal_intrinsic_static_ascii(vm, (const byte *) "http:")), &roots[2]);
    }
    if (ok) {
        http_define_own(vm, roots[0], "protocol", roots[2]);
        ok = mal_vm_get_static(vm, roots[1], (const byte *) "noDelay", &roots[2]);
    }
    if (ok) {
        if (mal_value_is_undefined(roots[2])) {
            http_define(vm, roots[1], "noDelay", mal_value_new_boolean(true));
        }
        http_define(vm, roots[1], "path", mal_value_new_null());
        static const char *pools[] = {"requests", "sockets", "freeSockets"};
        for (usize i = 0; i < countof(pools); i++) {
            roots[2] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
            http_define_own(vm, roots[0], pools[i], roots[2]);
        }
        ok = http_agent_option(
            vm, roots[1], "keepAliveMsecs", mal_value_from_i32(1000), &roots[2]);
    }
    if (ok) {
        http_define_own(vm, roots[0], "keepAliveMsecs", roots[2]);
        ok = http_agent_option(
            vm, roots[1], "keepAlive", mal_value_new_boolean(false), &roots[2]);
    }
    if (ok) {
        http_define_own(vm, roots[0], "keepAlive", roots[2]);
        ok = mal_vm_get_static(vm, roots[4], (const byte *) "defaultMaxSockets", &roots[3])
            && http_agent_option(vm, roots[1], "maxSockets", roots[3], &roots[2]);
    }
    if (ok) {
        http_define_own(vm, roots[0], "maxSockets", roots[2]);
        ok = http_agent_option(
            vm, roots[1], "maxFreeSockets", mal_value_from_i32(256), &roots[2]);
    }
    if (ok) {
        http_define_own(vm, roots[0], "maxFreeSockets", roots[2]);
        ok = http_agent_option(vm, roots[1], "scheduling", mal_value_from_string(
            mal_intrinsic_static_ascii(vm, (const byte *) "lifo")), &roots[2]);
    }
    if (ok) {
        http_define_own(vm, roots[0], "scheduling", roots[2]);
        ok = mal_vm_get_static(vm, roots[1], (const byte *) "maxTotalSockets", &roots[3]);
    }
    if (ok) {
        http_define_own(vm, roots[0], "maxTotalSockets", roots[3]);
        http_define_own(vm, roots[0], "totalSocketCount", mal_value_from_i32(0));
        MalValue buffer = mal_value_new_undefined();
        ok = mal_vm_get_static(
            vm, roots[1], (const byte *) "agentKeepAliveTimeoutBuffer", &buffer);
        bool usable = ok && mal_ops_is_number(buffer)
            && isfinite(mal_ops_number_as_f64(buffer)) && mal_ops_number_as_f64(buffer) >= 0;
        http_define_own(vm, roots[0], "agentKeepAliveTimeoutBuffer",
                        usable ? buffer : mal_value_from_i32(1000));
    }
    if (ok && !(mal_value_is_string(roots[2])
                && (mal_string_equals_ascii(mal_value_to_string(roots[2]), "fifo")
                    || mal_string_equals_ascii(mal_value_to_string(roots[2]), "lifo")))) {
        http_throw_invalid_arg_value(
            vm, "The argument 'scheduling' must be one of: 'fifo', 'lifo'.", roots[2]);
        ok = false;
    }
    if (ok && mal_value_is_undefined(roots[3])) {
        http_define_own(vm, roots[0], "maxTotalSockets", mal_value_from_f64(INFINITY));
    } else if (ok && !mal_ops_is_number(roots[3])) {
        mal_node_throw_invalid_arg_type(vm, "maxTotalSockets", "of type number", roots[3]);
        ok = false;
    } else if (ok && !(mal_ops_number_as_f64(roots[3]) >= 1)) {
        mal_node_throw_out_of_range(vm, "maxTotalSockets", ">= 1", roots[3]);
        ok = false;
    }
    MalValue result = ok ? roots[0] : mal_value_new_undefined();
    mal_gc_unroot(&root);
    return result;
}

MalValue mal_node_http_global_agent(MalVm *vm, MalValue constructor) {
    MalValue options = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalRootSpan root;
    mal_gc_root(&root, &options, 1);
    http_define_own(vm, options, "keepAlive", mal_value_new_boolean(true));
    http_define_own(vm, options, "scheduling", http_ascii_value(vm, "lifo", 4));
    http_define_own(vm, options, "timeout", mal_value_from_i32(5000));
    MalCompletion constructed = mal_vm_construct_value(vm, constructor, &options, 1);
    mal_gc_unroot(&root);
    return constructed.value;
}

static MalValue http_agent_destroy(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue new_target, MalValue callee) {
    (void) args; (void) argc; (void) new_target; (void) callee;
    MalValue sockets = mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0));
    MalRootSpan root;
    mal_gc_root(&root, &sockets, 1);
    MalArrayObject *items = mal_value_to_array_object(sockets);
    for (MalNodeHttpAgentSocket *s = http_agent_sockets; s != nullptr; s = s->next) {
        if (s->vm == vm && s->agent == receiver)
            mal_array_object_set(items, mal_key_index(mal_array_object_length(items)), s->socket);
    }
    for (u32 i = 0; i < mal_array_object_length(items); i++) {
        MalValue socket = http_outgoing_slot(items, i);
        MalNodeHttpAgentSocket *s = http_agent_socket(vm, socket);
        if (s == nullptr) continue;
        if (s->supplied) http_call_method(vm, socket, "destroy", nullptr, 0);
        else http_agent_socket_destroy(vm, socket, nullptr, 0, new_target, callee);
        if (vm->completion.kind == MAL_COMPLETION_THROW) break;
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static MalValue http_methods(MalVm *vm) {
    static const char *methods[] = {
        "ACL", "BIND", "CHECKOUT", "CONNECT", "COPY", "DELETE", "GET", "HEAD",
        "LINK", "LOCK", "M-SEARCH", "MERGE", "MKACTIVITY", "MKCALENDAR", "MKCOL",
        "MOVE", "NOTIFY", "OPTIONS", "PATCH", "POST", "PROPFIND", "PROPPATCH",
        "PURGE", "PUT", "QUERY", "REBIND", "REPORT", "SEARCH", "SOURCE",
        "SUBSCRIBE", "TRACE", "UNBIND", "UNLINK", "UNLOCK", "UNSUBSCRIBE",
    };
    MalArrayObject *array = mal_intrinsic_new_dense_array(vm, countof(methods));
    MalValue value = mal_value_from_array_object(array);
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    for (u32 i = 0; i < countof(methods); i++) {
        MalKey key = mal_key_index(i);
        MalValue method = mal_value_from_string(
            mal_intrinsic_ascii(vm, (const byte *) methods[i]));
        mal_array_object_store(array, key, method);
    }
    mal_gc_unroot(&root);
    return value;
}

static MalValue http_status_codes(MalVm *vm) {
    MalValue value = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    MalObject *object = mal_value_to_object(value);
    for (usize i = 0; i < countof(http_statuses); i++) {
        MalValue reason = mal_value_from_string(mal_intrinsic_ascii(
            vm, (const byte *) http_statuses[i].reason));
        mal_object_set(object, mal_key_index(http_statuses[i].code), reason);
    }
    mal_gc_unroot(&root);
    return value;
}

/* The parser pool is per connection here, so only Node's validation is observable. */
static MalValue http_set_max_idle_parsers(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    f64 max;
    mal_node_validate_integer(vm, argc > 0 ? args[0] : mal_value_new_undefined(), "max", 1,
        9007199254740991.0, &max);
    return mal_value_new_undefined();
}

static void http_client_install_methods(MalVm *vm, MalObject *module) {
    mal_host_install_node_net(vm, nullptr, 0, nullptr);
    MalValue method = mal_value_from_native_function_object(
        mal_native_function_object_new_arity(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_static_ascii(vm, (const byte *) "request"), 3,
            http_request));
    MalRootSpan root;
    mal_gc_root(&root, &method, 1);
    mal_intrinsic_define_data(vm, module,
                              (const byte *) "request", method, HTTP_VISIBLE);
    method = mal_value_from_native_function_object(
        mal_native_function_object_new_arity(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_static_ascii(vm, (const byte *) "get"), 3,
            http_get));
    mal_intrinsic_define_data(vm, module,
                              (const byte *) "get", method, HTTP_VISIBLE);
    mal_gc_unroot(&root);
}

static void http_client_install_constructors(MalVm *vm, MalObject *module, MalObject *outgoing_prototype) {
    MalValue roots[5];
    for (usize i = 0; i < countof(roots); i++) roots[i] = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[0] = mal_value_from_object(mal_object_new(
        &vm->heap, outgoing_prototype));
    mal_intrinsic_define_method_n(
        vm, mal_value_to_object(roots[0]), (const byte *) "destroy", 1,
        http_client_destroy);
    mal_intrinsic_define_method_n(
        vm, mal_value_to_object(roots[0]), (const byte *) "abort", 0,
        http_client_abort);
    mal_intrinsic_define_method_n(
        vm, mal_value_to_object(roots[0]), (const byte *) "setTimeout", 2,
        http_client_set_timeout);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[0]), "setNoDelay", 1, http_client_set_no_delay);
    mal_intrinsic_define_method_n(
        vm, mal_value_to_object(roots[0]), "setSocketKeepAlive", 2, http_client_set_socket_keep_alive);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[0]), "_implicitHeader", 0, http_client_implicit_header);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[0]), "onSocket", 2, http_client_on_socket);
    roots[1] = http_constructor(vm, "ClientRequest", 3,
                                  http_client_request_constructor, roots[0]);
    mal_object_set_prototype(mal_value_to_object(roots[1]), mal_value_to_object(
        vm->intrinsics[MAL_INTRINSIC_NODE_STREAM_CONSTRUCTOR]));
    roots[2] = mal_value_from_object(mal_object_new(
        &vm->heap, mal_value_to_object(
            vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_PROTOTYPE])));
    mal_intrinsic_define_method_n(
        vm, mal_value_to_object(roots[2]), (const byte *) "destroy", 0,
        http_agent_destroy);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[2]), (const byte *) "getName", 1, http_agent_name);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[2]), "addRequest", 2, http_agent_add_request);
    mal_intrinsic_define_method_n(vm, mal_value_to_object(roots[2]), "createSocket", 3, http_agent_create_socket);
    mal_node_http_install_connection_factory(vm, mal_value_to_object(roots[2]), false);
    roots[3] = http_constructor(
        vm, "Agent", 1, mal_node_http_agent_constructor, roots[2]);
    mal_object_set_prototype(mal_value_to_object(roots[3]), mal_value_to_object(
        vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_CONSTRUCTOR]));
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[3]),
        (const byte *) "defaultMaxSockets", mal_value_from_f64(INFINITY), HTTP_VISIBLE);
    roots[4] = mal_node_http_global_agent(vm, roots[3]);

    mal_intrinsic_define_data(vm, module, (const byte *) "ClientRequest", roots[1], HTTP_VISIBLE);
    mal_intrinsic_define_data(vm, module, (const byte *) "Agent", roots[3], HTTP_VISIBLE);
    mal_intrinsic_define_data(vm, module, (const byte *) "globalAgent", roots[4], HTTP_VISIBLE);
    // Upgrading a cached server must leave any previously installed, mutable exports alone.
    mal_object_set(module, mal_key_from_value(vm->node_http_headers_marker), mal_value_new_boolean(true));
    mal_gc_unroot(&root);
}

static void http_connection_released(void *server) {
    mal_http_server_release_detached(server);
}

/* Turns an object HTTP made for a connection into the net.Socket or tls.TLSSocket that owns
 * it, with the listeners and the timeout the program gave it. `own` names what stood in for
 * the class's members. */
static bool http_socket_become(
    MalVm *vm, MalValue socket, const char *const *own, usize count, bool secure) {
    MalObject *object = mal_value_to_object(socket);
    for (usize i = 0; i < count; i++)
        (void) mal_object_delete_own(object, mal_intrinsic_string_key(vm, (const byte *) own[i]));
    MalValue prototype = !secure ? vm->intrinsics[MAL_INTRINSIC_NODE_NET_SOCKET_PROTOTYPE]
        : mal_vm_function_prototype(vm, http_agent_field(vm, vm->intrinsics[MAL_INTRINSIC_NODE_TLS_MODULE], "TLSSocket"));
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    mal_object_set_prototype(object, mal_value_to_object(prototype));
    return true;
}

static bool http_socket_rearm(MalVm *vm, MalValue socket) {
    MalValue timeout = http_agent_data(vm, socket, "timeout");
    if (!mal_ops_is_number(timeout) || !(mal_ops_number_as_f64(timeout) > 0)) return true;
    return http_call_method(vm, socket, "setTimeout", &timeout, 1);
}

static MalValue http_transfer_head(MalVm *vm, MalNetTransfer *transfer) {
    byte *head = transfer->head;
    transfer->head = nullptr;
    return mal_node_buffer_from_owned_bytes(vm, head, transfer->head_length);
}

/*
 * Ends HTTP's part of a server connection whose upgrade request is complete, and makes
 * `socket` the owner of it. Returns the bytes that followed the request, or undefined when
 * the connection is gone or an exception is pending.
 */
static MalValue http_server_transfer(MalVm *vm, MalValue socket) {
    static const char *const stand_ins[] = {
        "readable", "writable", "address", "readableHighWaterMark", "writableHighWaterMark",
        "writableEnded", "writableFinished", "getPeerCertificate",
    };
    MalNodeHttpSocketState *state = http_socket_for_receiver(socket);
    if (state == nullptr || state->conn == nullptr) return mal_value_new_undefined();
    MalNetTransfer transfer;
    MalHttpServer *native = mal_http_conn_detach(state->conn, &transfer);
    if (native == nullptr) {
        mal_http_conn_abort(state->conn);
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    MalValue roots[] = {socket, state->server, mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    // The transfer took these writes along, as Node's socket has them queued itself.
    for (MalNodeHttpSocketWrite *write = state->writes; write != nullptr; write = write->next) {
        MalAsyncContextScope scope;
        mal_async_context_scope_enter(vm, &scope, write->async_context);
        http_enqueue_callback_error(vm, write->callback, mal_value_new_null());
        mal_async_context_scope_exit(vm, &scope);
    }
    http_socket_unlink(state);
    http_socket_free(state);
    roots[2] = mal_value_from_object(mal_intrinsic_new_object(vm));
    static const char *const kept[] = {"allowHalfOpen", "readableHighWaterMark", "writableHighWaterMark"};
    for (usize i = 0; i < countof(kept); i++)
        http_define(vm, roots[2], kept[i], http_agent_data(vm, socket, kept[i]));
    bool secure = transfer.tls != nullptr;
    bool ready = http_socket_become(vm, socket, stand_ins, countof(stand_ins), secure)
        && mal_vm_call_value(vm, vm->intrinsics[MAL_INTRINSIC_NODE_NET_SOCKET_CONSTRUCTOR],
               socket, &roots[2], 1).kind != MAL_COMPLETION_THROW;
    if (!ready) {
        mal_net_transfer_drop(&transfer);
        mal_http_server_release_detached(native);
        mal_gc_unroot(&root);
        return mal_value_new_undefined();
    }
    if (!secure) (void) mal_object_delete_own(mal_value_to_object(socket), mal_intrinsic_static_string_key(vm, "encrypted"));
    http_define(vm, socket, "server", roots[1]);
    roots[3] = http_transfer_head(vm, &transfer);
    bool adopted = mal_node_net_adopt(vm, socket, &(MalNodeNetAdoption) {
        .transfer = &transfer, .server = roots[1],
        .closed = http_connection_released, .closed_owner = native,
        .tls_server = true, .tls_options = mal_value_new_undefined(), .tls_hostname = mal_value_new_undefined(),
    }) && http_socket_rearm(vm, socket);
    mal_gc_unroot(&root);
    return adopted ? roots[3] : mal_value_new_undefined();
}

/*
 * Node's UpgradeStream: what an upgrade listener gets while the request in front of the
 * upgrade still receives its body. Writes go to the connection at once. Reads give nothing
 * until the body ends; then the bytes after it come first and the connection's follow.
 */
typedef enum MalNodeHttpUpgradeStep {
    HTTP_UPGRADE_READ,
    HTTP_UPGRADE_WRITE,
    HTTP_UPGRADE_FINAL,
    HTTP_UPGRADE_DESTROY,
    HTTP_UPGRADE_SOCKET_ERROR,
    HTTP_UPGRADE_SOCKET_CLOSE,
    HTTP_UPGRADE_SOCKET_END,
    HTTP_UPGRADE_SOCKET_DATA,
    HTTP_UPGRADE_CLOSE,
} MalNodeHttpUpgradeStep;

/* The slots of the function object that every step shares. The request is undefined once its
 * body has ended; FINISH holds the _final callback that waits for that. */
enum { HTTP_UPGRADE_SOCKET, HTTP_UPGRADE_REQUEST, HTTP_UPGRADE_STREAM, HTTP_UPGRADE_FINISH, HTTP_UPGRADE_SLOTS };

static MalValue http_upgrade_step(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) receiver; (void) nt;
    MalNativeFunctionObject *step = mal_value_to_native_function_object(callee);
    MalNativeFunctionObject *record = mal_value_to_native_function_object(mal_native_function_object_get_slot(step, 0));
    MalValue socket = mal_native_function_object_get_slot(record, HTTP_UPGRADE_SOCKET);
    MalValue request = mal_native_function_object_get_slot(record, HTTP_UPGRADE_REQUEST);
    MalValue stream = mal_native_function_object_get_slot(record, HTTP_UPGRADE_STREAM);
    MalValue result = mal_value_new_undefined();
    switch ((MalNodeHttpUpgradeStep) mal_value_to_i32(mal_native_function_object_get_slot(step, 1))) {
        case HTTP_UPGRADE_READ:
            (void) http_call_method(vm, mal_value_is_undefined(request) ? socket : request, "resume", nullptr, 0);
            break;
        case HTTP_UPGRADE_WRITE:
            if (argc > 2) {
                MalValue write[] = {args[0], args[2]};
                (void) http_call_method(vm, socket, "write", write, 2);
            }
            break;
        case HTTP_UPGRADE_FINAL:
            // HTTP still reads the body, and it has no half-closed state to do that in.
            if (mal_value_is_undefined(request)) (void) http_call_method(vm, socket, "end", args, argc);
            else if (argc > 0) mal_native_function_object_set_slot(record, HTTP_UPGRADE_FINISH, args[0]);
            break;
        case HTTP_UPGRADE_DESTROY:
            if (http_call_method(vm, socket, "destroy", args, argc > 0 && !mal_value_is_nil(args[0]) ? 1 : 0) && argc > 1)
                (void) mal_vm_call_value(vm, args[1], mal_value_new_undefined(), args, 1);
            break;
        case HTTP_UPGRADE_SOCKET_ERROR:
            (void) http_call_method(vm, stream, "destroy", args, argc > 0 ? 1 : 0);
            break;
        case HTTP_UPGRADE_SOCKET_CLOSE:
            (void) http_call_method(vm, stream, "destroy", nullptr, 0);
            break;
        case HTTP_UPGRADE_CLOSE:
            (void) http_call_method(vm, socket, "destroy", nullptr, 0);
            break;
        case HTTP_UPGRADE_SOCKET_END:
            result = mal_value_new_null();
            (void) http_call_method(vm, stream, "push", &result, 1);
            result = mal_value_new_undefined();
            // Nobody may read a stream that ends without data, and it still has to close.
            if (vm->completion.kind != MAL_COMPLETION_THROW
                && mal_ops_to_number(http_agent_field(vm, stream, "readableLength")) == 0)
                (void) http_call_method(vm, stream, "resume", nullptr, 0);
            break;
        case HTTP_UPGRADE_SOCKET_DATA: {
            MalValue push = http_agent_field(vm, stream, "push");
            if (vm->completion.kind == MAL_COMPLETION_THROW) break;
            MalCompletion more = mal_vm_call_value(vm, push, stream, args, argc > 0 ? 1 : 0);
            if (more.kind != MAL_COMPLETION_THROW && !mal_value_is_truthy(more.value))
                (void) http_call_method(vm, socket, "pause", nullptr, 0);
            break;
        }
    }
    return result;
}

static MalValue http_upgrade_step_function(MalVm *vm, MalValue record, MalNodeHttpUpgradeStep kind) {
    MalValue slots[] = {record, mal_value_from_i32(kind)};
    return mal_value_from_native_function_object(mal_native_function_object_new_with_slots(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_static_ascii(vm, (const byte *) ""), http_upgrade_step, slots, countof(slots)));
}

static bool http_upgrade_listen(
    MalVm *vm, MalValue emitter, const char *event, MalValue record, MalNodeHttpUpgradeStep kind) {
    MalValue on[] = {
        mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) event)), mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, on, countof(on));
    on[1] = http_upgrade_step_function(vm, record, kind);
    bool ok = http_call_method(vm, emitter, "on", on, 2);
    mal_gc_unroot(&root);
    return ok;
}

/* Returns the record the stream's steps share, or undefined with a pending exception. */
static MalValue http_upgrade_stream(MalVm *vm, MalValue request, MalValue socket) {
    static const struct { const char *name; MalNodeHttpUpgradeStep kind; } methods[] = {
        {"read", HTTP_UPGRADE_READ}, {"write", HTTP_UPGRADE_WRITE},
        {"final", HTTP_UPGRADE_FINAL}, {"destroy", HTTP_UPGRADE_DESTROY},
    };
    MalValue slots[HTTP_UPGRADE_SLOTS] = {
        [HTTP_UPGRADE_SOCKET] = socket, [HTTP_UPGRADE_REQUEST] = request,
        [HTTP_UPGRADE_STREAM] = mal_value_new_undefined(), [HTTP_UPGRADE_FINISH] = mal_value_new_undefined(),
    };
    MalValue roots[] = {mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[0] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_static_ascii(vm, (const byte *) ""), http_upgrade_step, slots, countof(slots)));
    roots[1] = mal_value_from_object(mal_intrinsic_new_object(vm));
    http_define(vm, roots[1], "allowHalfOpen", http_agent_data(vm, socket, "allowHalfOpen"));
    for (usize i = 0; i < countof(methods); i++)
        http_define(vm, roots[1], methods[i].name, http_upgrade_step_function(vm, roots[0], methods[i].kind));
    roots[2] = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_NODE_DUPLEX_CONSTRUCTOR], &roots[1], 1).value;
    bool ok = vm->completion.kind != MAL_COMPLETION_THROW;
    if (ok) {
        mal_native_function_object_set_slot(
            mal_value_to_native_function_object(roots[0]), HTTP_UPGRADE_STREAM, roots[2]);
        ok = http_upgrade_listen(vm, socket, "error", roots[0], HTTP_UPGRADE_SOCKET_ERROR)
            && http_upgrade_listen(vm, socket, "close", roots[0], HTTP_UPGRADE_SOCKET_CLOSE)
            && http_upgrade_listen(vm, roots[2], "close", roots[0], HTTP_UPGRADE_CLOSE)
            && http_upgrade_listen(vm, socket, "end", roots[0], HTTP_UPGRADE_SOCKET_END);
    }
    mal_gc_unroot(&root);
    return ok ? roots[0] : mal_value_new_undefined();
}

static void http_upgrade_body_end(MalVm *vm, MalNodeHttpRequestState *state) {
    MalNativeFunctionObject *record = mal_value_to_native_function_object(state->upgrade_stream);
    MalValue roots[] = {
        state->upgrade_stream, mal_native_function_object_get_slot(record, HTTP_UPGRADE_SOCKET),
        mal_native_function_object_get_slot(record, HTTP_UPGRADE_STREAM),
        mal_native_function_object_get_slot(record, HTTP_UPGRADE_FINISH), mal_value_new_undefined(),
    };
    state->upgrade_stream = mal_value_new_undefined();
    state->conn = nullptr;
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[4] = http_server_transfer(vm, roots[1]);
    if (!mal_value_is_undefined(roots[4])) {
        mal_native_function_object_set_slot(record, HTTP_UPGRADE_REQUEST, mal_value_new_undefined());
        MalValue more = mal_value_new_boolean(true);
        if (mal_typed_array_object_byte_length(mal_value_to_typed_array_object(roots[4])) > 0) {
            MalValue push = http_agent_field(vm, roots[2], "push");
            if (vm->completion.kind != MAL_COMPLETION_THROW)
                more = mal_vm_call_value(vm, push, roots[2], &roots[4], 1).value;
        }
        if (vm->completion.kind != MAL_COMPLETION_THROW
            && http_upgrade_listen(vm, roots[1], "data", roots[0], HTTP_UPGRADE_SOCKET_DATA)
            && !mal_value_is_truthy(more))
            (void) http_call_method(vm, roots[1], "pause", nullptr, 0);
        if (vm->completion.kind != MAL_COMPLETION_THROW && !mal_value_is_undefined(roots[3]))
            (void) http_call_method(vm, roots[1], "end", &roots[3], 1);
    }
    mal_gc_unroot(&root);
}

static void http_upgrade_request(
    MalVm *vm, MalNodeHttpRequestState *state, MalValue socket, const char *event) {
    MalValue args[] = {
        mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) event)),
        state->request, socket, mal_value_new_undefined(),
    };
    MalRootSpan root;
    mal_gc_root(&root, args, countof(args));
    MalValue server = state->server_receiver;
    // The part of the body that came with the head is delivered in here.
    mal_http_conn_decide_upgrade(state->conn, true);
    if (http_request_arrived_whole(state)) {
        while (!state->request_terminal_delivered && vm->completion.kind != MAL_COMPLETION_THROW)
            http_request_deliver_read(vm, state);
        state->conn = nullptr;
        if (vm->completion.kind != MAL_COMPLETION_THROW) args[3] = http_server_transfer(vm, socket);
    } else if (state->conn != nullptr) {
        state->upgrade_stream = http_upgrade_stream(vm, state->request, socket);
        if (vm->completion.kind != MAL_COMPLETION_THROW) {
            args[2] = mal_native_function_object_get_slot(
                mal_value_to_native_function_object(state->upgrade_stream), HTTP_UPGRADE_STREAM);
            args[3] = mal_node_buffer_from_owned_bytes(vm, nullptr, 0);
        }
    }
    if (!mal_value_is_undefined(args[3]) && vm->completion.kind != MAL_COMPLETION_THROW)
        (void) http_call_method(vm, server, "emit", args, countof(args));
    mal_gc_unroot(&root);
}

static void http_client_destroy_upgraded(MalVm *vm, MalValue request, const MalValue *args, i32 argc) {
    if (mal_value_is_truthy(http_agent_field(vm, request, "destroyed"))) return;
    http_put(vm, request, "destroyed", mal_value_new_boolean(true));
    // A request that was sent in full has nothing left to give up: the socket is its owner's.
    if (mal_value_is_truthy(http_agent_field(vm, request, "writableFinished"))) return;
    http_call_method(vm, http_agent_field(vm, request, "socket"), "destroy", args, argc > 0 ? 1 : 0);
}

/* Gives the transport all that the program wrote for a request or on its socket. */
static bool http_client_flush_upgraded(MalVm *vm, MalNodeHttpClientState *state) {
    state->corked = 0;
    http_client_uncork(state);
    for (;;) {
        if (!http_client_pump(vm, state)) return false;
        MalNodeHttpResponseWrite *raw = state->unsent;
        if (raw == nullptr || !raw->raw) return true;
        if (!http_socket_submit_write(state->assigned, raw->bytes, raw->length, raw->callback, raw->async_context))
            return false;
        MalNodeHttpResponseWrite **link = &state->write_head;
        MalNodeHttpResponseWrite *previous = nullptr;
        while (*link != raw) {
            previous = *link;
            link = &previous->next;
        }
        *link = raw->next;
        if (state->write_tail == raw) state->write_tail = previous;
        state->unsent = raw->next;
        state->queued_write_bytes -= raw->length;
        free(raw);
    }
}

/* Hands a client connection to the program: a socket HTTP opened becomes its owner, and one
 * the caller made is as it was before HTTP listened to it. */
static bool http_client_give_socket(
    MalVm *vm, MalNodeHttpClientState *state, MalValue socket, bool supplied, MalNetTransfer *transfer) {
    static const char *const stand_ins[] = {
        "write", "ref", "unref", "setNoDelay", "setKeepAlive", "bytesRead", "bytesWritten",
        "destroy", "setTimeout", "isSessionReused", "readyState",
    };
    MalValue readable = http_agent_data(vm, socket, "_readableState");
    mal_node_stream_state_set(vm, readable, "flowing", mal_value_new_null());
    mal_node_stream_state_set(vm, readable, "paused", mal_value_new_boolean(false));
    if (supplied) {
        if (transfer->pending_length == 0) return true;
        byte *bytes = transfer->pending;
        transfer->pending = nullptr;
        MalValue chunk = mal_node_buffer_from_owned_bytes(vm, bytes, transfer->pending_length);
        MalRootSpan root;
        mal_gc_root(&root, &chunk, 1);
        bool written = vm->completion.kind != MAL_COMPLETION_THROW && http_call_method(vm, socket, "write", &chunk, 1);
        mal_gc_unroot(&root);
        return written;
    }
    http_put(vm, socket, "allowHalfOpen", mal_value_new_boolean(state->half_open));
    bool secure = transfer->tls != nullptr;
    MalValue hostname = !secure ? mal_value_new_undefined() : http_agent_field(vm, socket, "servername");
    if (!http_socket_become(vm, socket, stand_ins, countof(stand_ins), secure)) {
        mal_net_transfer_drop(transfer);
        return false;
    }
    return mal_node_net_adopt(vm, socket, &(MalNodeNetAdoption) {
        .transfer = transfer, .server = mal_value_new_undefined(),
        .tls_options = state->tls_options, .tls_hostname = hostname, .tls_sni = mal_value_is_string(hostname),
    }) && http_socket_rearm(vm, socket);
}

/*
 * Node's socketOnData for an answer that ends HTTP: the Agent gives up the slot and starts
 * its next request, the listener gets the connection, and the request then closes. A throw
 * leaves the request open, as Node's does.
 */
static void http_upgrade_response(MalVm *vm, MalNodeHttpClientState *state, const char *event) {
    MalNodeHttpAgentSocket *s = state->assigned;
    bool supplied = s->supplied;
    MalValue args[] = {
        mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) event)),
        state->response, s->socket, mal_value_new_undefined(),
    };
    MalValue agent[] = {s->agent, s->name, state->request};
    MalRootSpan root, agent_root;
    mal_gc_root(&root, args, countof(args));
    mal_gc_root(&agent_root, agent, countof(agent));
    state->upgraded = true;
    MalNetTransfer transfer;
    if (!http_client_flush_upgraded(vm, state)) goto done;
    if (!mal_http_agent_detach(mal_host(vm), state->operation, &transfer)) {
        if (!state->cancelled) mal_vm_throw_allocation_error(vm);
        goto done;
    }
    state->released = true;
    state->assigned = nullptr;
    http_client_detach_signal(state);
    if (!mal_value_is_undefined(state->timeout_listener)) {
        MalValue remove[] = {
            mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "timeout")), state->timeout_listener};
        http_call_method(vm, args[2], "removeListener", remove, 2);
    }
    http_agent_let_go(s);
    http_agent_socket_free(s);
    http_agent_service_queue(vm, agent[0], agent[1]);
    args[3] = http_transfer_head(vm, &transfer);
    http_define(vm, args[1], "complete", mal_value_new_boolean(true));
    MalValue end = mal_value_new_null();
    if (http_client_give_socket(vm, state, args[2], supplied, &transfer)
        && http_call_method(vm, args[1], "push", &end, 1)
        && http_call_method(vm, agent[2], "emit", args, countof(args))) {
        http_put(vm, agent[2], "destroyed", mal_value_new_boolean(true));
        http_outgoing_emit_close(vm, agent[2]);
    }
done:
    mal_gc_unroot(&agent_root);
    mal_gc_unroot(&root);
}

/* Node's storeHTTPOptions for shouldUpgradeCallback, whose default is an own property too. */
static MalValue http_should_upgrade(MalVm *vm, MalValue receiver, const MalValue *args, i32 argc,
    MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    return mal_value_new_boolean(mal_node_events_listener_count(vm, receiver, "upgrade") > 0);
}

static bool http_server_upgrade_option(MalVm *vm, MalValue server, MalValue options) {
    MalValue callback = http_agent_field(vm, options, "shouldUpgradeCallback");
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    if (mal_value_is_undefined(callback)) {
        callback = mal_value_from_native_function_object(mal_native_function_object_new(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_static_ascii(vm, (const byte *) ""), http_should_upgrade));
    } else if (!mal_value_is_callable(callback)) {
        mal_node_throw_invalid_arg_type(vm, "options.shouldUpgradeCallback", "of type function", callback);
        return false;
    }
    http_define_own(vm, server, "shouldUpgradeCallback", callback);
    return true;
}

/*
 * A response that `new ServerResponse(req)` made: it has no connection of HTTP's. It frames
 * its own bytes, as Node's OutgoingMessage does, and writes them to the stream that
 * assignSocket() names, or holds them until there is one. Its record hangs off the response,
 * so the collector owns every buffer and callback in it.
 */
enum {
    // The head's text until the first bytes carry it, undefined before writeHead and after.
    HTTP_DETACHED_HEAD,
    // Buffers and their callbacks in turn, until a stream takes them.
    HTTP_DETACHED_QUEUE,
    HTTP_DETACHED_QUEUED_BYTES,
    // What goes out in the next write, as one chunk when the body is chunked.
    HTTP_DETACHED_PARTS,
    HTTP_DETACHED_PART_BYTES,
    HTTP_DETACHED_PART_CALLBACKS,
    HTTP_DETACHED_END_CALLBACKS,
    // addTrailers()'s lines.
    HTTP_DETACHED_TRAILERS,
    // Node's _contentLength: the body's length when end() alone supplies it, or -1.
    HTTP_DETACHED_LENGTH,
    HTTP_DETACHED_CORKED,
    HTTP_DETACHED_CLOSE_LISTENER,
    HTTP_DETACHED_CHUNKED,
    HTTP_DETACHED_NEED_DRAIN,
    HTTP_DETACHED_SLOTS,
};

static f64 http_detached_number(MalArrayObject *record, u32 slot) {
    return mal_ops_number_as_f64(http_outgoing_slot(record, slot));
}

static void http_detached_set(MalArrayObject *record, u32 slot, MalValue value) {
    (void) mal_array_object_store(record, mal_key_index(slot), value);
}

static u32 http_detached_count(MalArrayObject *record, u32 slot) {
    MalValue list = http_outgoing_slot(record, slot);
    return mal_value_is_array_object(list) ? mal_array_object_length(mal_value_to_array_object(list)) : 0;
}

static void http_detached_append(MalVm *vm, MalArrayObject *record, u32 slot, MalValue value) {
    MalValue roots[] = {mal_value_from_array_object(record), value};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_value_is_array_object(http_outgoing_slot(record, slot)))
        http_detached_set(record, slot, mal_value_from_array_object(mal_intrinsic_new_dense_array(vm, 0)));
    MalArrayObject *list = mal_value_to_array_object(http_outgoing_slot(record, slot));
    (void) mal_array_object_store(list, mal_key_index(mal_array_object_length(list)), value);
    mal_gc_unroot(&root);
}

static MalValue http_detached_take(MalArrayObject *record, u32 slot) {
    MalValue list = http_outgoing_slot(record, slot);
    http_detached_set(record, slot, mal_value_new_undefined());
    return list;
}

/* Calls receiver[name](...args); undefined with a pending exception when it throws. */
static MalValue http_detached_call(MalVm *vm, MalValue receiver, const char *name, const MalValue *args, i32 argc) {
    MalValue method = http_agent_field(vm, receiver, name);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    MalCompletion called = mal_vm_call_value(vm, method, receiver, args, argc);
    return called.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : called.value;
}

static bool http_detached_is(MalVm *vm, MalValue object, const char *flag) {
    return mal_value_is_truthy(http_agent_field(vm, object, flag));
}

static void http_detached_call_each(MalVm *vm, MalValue callbacks, MalValue argument) {
    MalValue roots[] = {callbacks, argument};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalArrayObject *list = mal_value_is_array_object(callbacks) ? mal_value_to_array_object(callbacks) : nullptr;
    for (u32 i = 0; list != nullptr && i < mal_array_object_length(list) && vm->completion.kind != MAL_COMPLETION_THROW; i++)
        (void) mal_vm_call_value(vm, http_outgoing_slot(list, i), mal_value_new_undefined(), &roots[1], 1);
    mal_gc_unroot(&root);
}

static void http_detached_fail_each(MalVm *vm, MalValue callbacks, MalValue error) {
    MalValue roots[] = {callbacks, error};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalArrayObject *list = mal_value_is_array_object(callbacks) ? mal_value_to_array_object(callbacks) : nullptr;
    for (u32 i = 0; list != nullptr && i < mal_array_object_length(list); i++)
        http_enqueue_callback_error(vm, http_outgoing_slot(list, i), roots[1]);
    mal_gc_unroot(&root);
}

/* Node's onFinish: the last write reached the stream, or failed with `error`. */
static void http_detached_finish(MalVm *vm, MalValue response, MalValue error) {
    MalArrayObject *headers = http_outgoing_headers(vm, response);
    MalValue roots[] = {response, error, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (!mal_value_is_truthy(roots[1])) roots[1] = http_outgoing_slot(headers, HTTP_OUTGOING_ERRORED);
    if (!mal_value_is_truthy(roots[1])) roots[1] = http_agent_field(vm, http_agent_field(vm, response, "socket"), "errored");
    bool failed = mal_value_is_truthy(roots[1]);
    if (!failed) {
        roots[1] = mal_value_new_null();
        http_define(vm, response, "writableFinished", mal_value_new_boolean(true));
    } else {
        (void) mal_array_object_store(headers, mal_key_index(HTTP_OUTGOING_FLUSH_ERROR), roots[1]);
    }
    roots[2] = http_detached_take(http_detached(vm, response), HTTP_DETACHED_END_CALLBACKS);
    http_detached_call_each(vm, roots[2], roots[1]);
    if (!failed && vm->completion.kind != MAL_COMPLETION_THROW) (void) http_emit(vm, response, "finish");
    mal_gc_unroot(&root);
}

/* Slots: the callbacks of the writes that went out together, and the response when the last
 * of its bytes were among them. */
static MalValue http_detached_written(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) receiver; (void) nt;
    MalNativeFunctionObject *function = mal_value_to_native_function_object(callee);
    MalValue error = argc > 0 ? args[0] : mal_value_new_undefined();
    http_detached_call_each(vm, mal_native_function_object_get_slot(function, 0), error);
    MalValue response = mal_native_function_object_get_slot(function, 1);
    if (!mal_value_is_undefined(response) && vm->completion.kind != MAL_COMPLETION_THROW)
        http_detached_finish(vm, response, error);
    return mal_value_new_undefined();
}

static MalValue http_detached_function(
    MalVm *vm, MalNativeFunctionCallback callback, const MalValue *slots, i32 count) {
    return mal_value_from_native_function_object(mal_native_function_object_new_with_slots(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_static_ascii(vm, (const byte *) ""), callback, slots, count));
}

/* The stream that takes this response's bytes now, or undefined. */
static MalValue http_detached_stream(MalVm *vm, MalValue response) {
    MalValue socket = http_agent_field(vm, response, "socket");
    MalValue message = http_agent_field(vm, socket, "_httpMessage");
    bool ready = mal_value_is_object(message) && mal_value_to_object(message) == mal_value_to_object(response)
        && http_detached_is(vm, socket, "writable");
    return ready && vm->completion.kind != MAL_COMPLETION_THROW ? socket : mal_value_new_undefined();
}

/* Node's _flushOutput: what the last write returned, or undefined when nothing waited. */
static MalValue http_detached_flush_queue(MalVm *vm, MalArrayObject *record, MalValue socket) {
    if (http_detached_count(record, HTTP_DETACHED_QUEUE) == 0) return mal_value_new_undefined();
    MalValue roots[] = {http_detached_take(record, HTTP_DETACHED_QUEUE), socket, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    http_detached_set(record, HTTP_DETACHED_QUEUED_BYTES, mal_value_from_i32(0));
    MalArrayObject *queue = mal_value_to_array_object(roots[0]);
    (void) http_detached_call(vm, socket, "cork", nullptr, 0);
    for (u32 i = 0; i + 1 < mal_array_object_length(queue) && vm->completion.kind != MAL_COMPLETION_THROW; i += 2) {
        MalValue write[] = {http_outgoing_slot(queue, i), http_outgoing_slot(queue, i + 1)};
        roots[2] = http_detached_call(vm, socket, "write", write, mal_value_is_undefined(write[1]) ? 1 : 2);
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW) (void) http_detached_call(vm, socket, "uncork", nullptr, 0);
    mal_gc_unroot(&root);
    return roots[2];
}

/* Node's _writeRaw: false asks the writer to hold back. */
static bool http_detached_send(MalVm *vm, MalValue response, MalValue buffer, MalValue callback) {
    MalArrayObject *record = http_detached(vm, response);
    MalValue roots[] = {response, buffer, callback, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool room = false;
    if (http_detached_is(vm, http_agent_field(vm, response, "socket"), "destroyed")
        || vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    roots[3] = http_detached_stream(vm, response);
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    if (mal_value_is_object(roots[3])) {
        (void) http_detached_flush_queue(vm, record, roots[3]);
        if (vm->completion.kind != MAL_COMPLETION_THROW)
            room = mal_value_is_truthy(http_detached_call(
                vm, roots[3], "write", &roots[1], mal_value_is_undefined(roots[2]) ? 1 : 2));
        goto done;
    }
    http_detached_append(vm, record, HTTP_DETACHED_QUEUE, roots[1]);
    http_detached_append(vm, record, HTTP_DETACHED_QUEUE, roots[2]);
    f64 queued = http_detached_number(record, HTTP_DETACHED_QUEUED_BYTES)
        + (f64) mal_typed_array_object_byte_length(mal_value_to_typed_array_object(roots[1]));
    http_detached_set(record, HTTP_DETACHED_QUEUED_BYTES, mal_value_from_f64(queued));
    room = queued < mal_node_stream_default_high_water_mark(vm);
done:
    mal_gc_unroot(&root);
    return room && vm->completion.kind != MAL_COMPLETION_THROW;
}

static usize http_detached_part_length(MalArrayObject *parts, u32 index) {
    MalTypedArrayObject *part = mal_value_to_typed_array_object(http_outgoing_slot(parts, index));
    return mal_typed_array_object_is_out_of_bounds(part) ? 0 : mal_typed_array_object_byte_length(part);
}

/* Takes the held head and parts as one Buffer, framed as the head says. `last` ends a chunked
 * body, with its trailers. */
static MalValue http_detached_join(MalVm *vm, MalArrayObject *record, bool last) {
    MalValue roots[] = {
        http_detached_take(record, HTTP_DETACHED_HEAD), http_detached_take(record, HTTP_DETACHED_PARTS),
    };
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    http_detached_set(record, HTTP_DETACHED_PART_BYTES, mal_value_from_i32(0));
    MalString *head = mal_value_is_string(roots[0]) ? mal_value_to_string(roots[0]) : nullptr;
    MalArrayObject *parts = mal_value_is_array_object(roots[1]) ? mal_value_to_array_object(roots[1]) : nullptr;
    u32 count = parts == nullptr ? 0 : mal_array_object_length(parts);
    bool chunked = mal_value_is_truthy(http_outgoing_slot(record, HTTP_DETACHED_CHUNKED));
    MalNodeHttpHeaderBlock trailers = {0};
    MalValue lines = http_outgoing_slot(record, HTTP_DETACHED_TRAILERS);
    usize head_length = head == nullptr ? 0 : mal_string_length(head);
    usize length = 0;
    for (u32 i = 0; i < count; i++) length += http_detached_part_length(parts, i);
    byte *ending = nullptr;
    usize ending_length = 0;
    byte *bytes = nullptr;
    bool ok = true;
    if (chunked && last) {
        if (mal_value_is_string(lines)) {
            ok = http_block_reserve(&trailers, mal_string_length(mal_value_to_string(lines)));
            if (ok) {
                const c16 *units = mal_string_code_units(mal_value_to_string(lines));
                trailers.length = mal_string_length(mal_value_to_string(lines));
                for (usize i = 0; i < trailers.length; i++) http_block_bytes(&trailers)[i] = (char) units[i];
            }
        }
        if (ok) ending = mal_http_frame_trailers(nullptr, 0, 0, length > 0,
            (const byte *) http_block_bytes(&trailers), trailers.length, &ending_length);
        ok = ending != nullptr;
    }
    if (ok) bytes = malloc(head_length + MAL_HTTP_CHUNK_PREFIX_MAX + length + MAL_HTTP_CHUNK_SUFFIX_MAX + ending_length);
    MalValue buffer = mal_value_new_undefined();
    if (bytes == nullptr) {
        mal_vm_throw_allocation_error(vm);
    } else {
        usize offset = 0;
        const c16 *units = head_length == 0 ? nullptr : mal_string_code_units(head);
        while (offset < head_length) {
            bytes[offset] = (byte) units[offset];
            offset++;
        }
        if (chunked && length > 0) offset += mal_http_frame_chunk_prefix(bytes + offset, length);
        for (u32 i = 0; i < count; i++) {
            usize part_length = http_detached_part_length(parts, i);
            if (part_length == 0) continue;
            MalTypedArrayObject *part = mal_value_to_typed_array_object(http_outgoing_slot(parts, i));
            mal_typed_array_copy_bytes(bytes + offset, false, part->buffer->data + part->byte_offset,
                part->buffer->shared_memory != nullptr, part_length);
            offset += part_length;
        }
        if (ending != nullptr) mal_http_frame_append(bytes, &offset, ending, ending_length);
        else if (chunked) offset += mal_http_frame_chunk_suffix(bytes + offset, length > 0, false);
        buffer = mal_node_buffer_from_owned_bytes(vm, bytes, offset);
    }
    free(ending);
    free(trailers.overflow);
    mal_gc_unroot(&root);
    return buffer;
}

/* Sends the held head and parts in one write. After the `last` one the response finishes. */
static bool http_detached_release(MalVm *vm, MalValue response, bool last) {
    MalArrayObject *record = http_detached(vm, response);
    MalValue slots[] = {
        http_detached_take(record, HTTP_DETACHED_PART_CALLBACKS),
        last ? response : mal_value_new_undefined(),
    };
    MalValue roots[] = {response, slots[0], mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[2] = http_detached_join(vm, record, last);
    bool room = false;
    if (vm->completion.kind != MAL_COMPLETION_THROW) {
        if (last || mal_value_is_array_object(roots[1]))
            roots[3] = http_detached_function(vm, http_detached_written, slots, countof(slots));
        room = http_detached_send(vm, response, roots[2], roots[3]);
    }
    mal_gc_unroot(&root);
    return room;
}

static f64 http_detached_writable_length(MalVm *vm, MalValue response) {
    MalArrayObject *record = http_detached(vm, response);
    f64 length = http_detached_number(record, HTTP_DETACHED_PART_BYTES);
    if (length > 0) {
        length += (f64) http_chunk_frame_bytes((usize) length);
        MalValue head = http_outgoing_slot(record, HTTP_DETACHED_HEAD);
        if (mal_value_is_string(head)) length += (f64) mal_string_length(mal_value_to_string(head));
    }
    MalValue below = http_agent_field(vm, http_agent_field(vm, response, "socket"), "writableLength");
    return length + http_detached_number(record, HTTP_DETACHED_QUEUED_BYTES)
        + (mal_ops_is_number(below) ? mal_ops_number_as_f64(below) : 0);
}

static f64 http_detached_high_water_mark(MalVm *vm, MalValue response) {
    MalValue mark = http_agent_field(vm, http_agent_field(vm, response, "socket"), "writableHighWaterMark");
    return mal_ops_is_number(mark) ? mal_ops_number_as_f64(mark) : mal_node_stream_default_high_water_mark(vm);
}

static MalValue http_detached_measure(MalVm *vm, MalValue response, MalNodeHttpMeasure measure) {
    MalArrayObject *record = http_detached(vm, response);
    switch (measure) {
        case HTTP_MEASURE_LENGTH: return mal_value_from_f64(http_detached_writable_length(vm, response));
        case HTTP_MEASURE_HIGH_WATER_MARK: return mal_value_from_f64(http_detached_high_water_mark(vm, response));
        case HTTP_MEASURE_CORKED: return http_outgoing_slot(record, HTTP_DETACHED_CORKED);
        case HTTP_MEASURE_NEED_DRAIN:
            return mal_value_new_boolean(mal_value_is_truthy(http_outgoing_slot(record, HTTP_DETACHED_NEED_DRAIN))
                && !http_detached_is(vm, response, "destroyed") && !http_detached_is(vm, response, "finished"));
    }
    return mal_value_new_undefined();
}

static void http_detached_drained(MalVm *vm, MalValue response) {
    http_detached_set(http_detached(vm, response), HTTP_DETACHED_NEED_DRAIN, mal_value_new_boolean(false));
    (void) http_emit(vm, response, "drain");
}

static void http_detached_cork(MalVm *vm, MalValue response) {
    MalArrayObject *record = http_detached(vm, response);
    http_detached_set(record, HTTP_DETACHED_CORKED,
        mal_value_from_f64(http_detached_number(record, HTTP_DETACHED_CORKED) + 1));
    MalValue socket = http_agent_field(vm, response, "socket");
    if (mal_value_is_object(socket)) (void) http_call_method(vm, socket, "cork", nullptr, 0);
}

static void http_detached_uncork(MalVm *vm, MalValue response) {
    MalArrayObject *record = http_detached(vm, response);
    MalValue roots[] = {response, http_agent_field(vm, response, "socket"), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    f64 corked = http_detached_number(record, HTTP_DETACHED_CORKED) - 1;
    http_detached_set(record, HTTP_DETACHED_CORKED, mal_value_from_f64(corked));
    bool release = corked == 0 && http_detached_count(record, HTTP_DETACHED_PARTS) > 0;
    bool destroyed = release && (http_detached_is(vm, response, "destroyed") || http_detached_is(vm, roots[1], "destroyed"));
    if (destroyed) {
        roots[2] = http_outgoing_slot(http_outgoing_headers(vm, response), HTTP_OUTGOING_ERRORED);
        if (!mal_value_is_truthy(roots[2])) roots[2] = http_agent_field(vm, roots[1], "errored");
        if (!mal_value_is_truthy(roots[2])) roots[2] = http_client_coded_error(
            vm, "Cannot call write after a stream was destroyed", "ERR_STREAM_DESTROYED");
        (void) http_detached_take(record, HTTP_DETACHED_PARTS);
        http_detached_set(record, HTTP_DETACHED_PART_BYTES, mal_value_from_i32(0));
        http_detached_fail_each(vm, http_detached_take(record, HTTP_DETACHED_PART_CALLBACKS), roots[2]);
    } else if (release) {
        (void) http_detached_release(vm, response, false);
    }
    if (vm->completion.kind != MAL_COMPLETION_THROW && mal_value_is_object(roots[1]))
        (void) http_call_method(vm, roots[1], "uncork", nullptr, 0);
    if (release && !destroyed && vm->completion.kind != MAL_COMPLETION_THROW
        && mal_value_is_truthy(http_outgoing_slot(record, HTTP_DETACHED_NEED_DRAIN))
        && http_detached_writable_length(vm, response) == 0) http_detached_drained(vm, response);
    mal_gc_unroot(&root);
}

static void http_detached_uncork_job(MalVm *vm, void *data, MalValue response, bool rejected) {
    (void) data; (void) rejected;
    if (http_detached_number(http_detached(vm, response), HTTP_DETACHED_CORKED) > 0) http_detached_uncork(vm, response);
}

/* What the application sees of the message, as Node's constructor reads it from the request. */
static void http_detached_construct(MalVm *vm, MalValue response, MalValue request) {
    static const MalValue initial[] = {
        [HTTP_DETACHED_HEAD] = MAL_VALUE_UNDEFINED, [HTTP_DETACHED_QUEUE] = MAL_VALUE_UNDEFINED,
        [HTTP_DETACHED_QUEUED_BYTES] = MAL_VALUE_UNDEFINED, [HTTP_DETACHED_PARTS] = MAL_VALUE_UNDEFINED,
        [HTTP_DETACHED_PART_BYTES] = MAL_VALUE_UNDEFINED, [HTTP_DETACHED_PART_CALLBACKS] = MAL_VALUE_UNDEFINED,
        [HTTP_DETACHED_END_CALLBACKS] = MAL_VALUE_UNDEFINED, [HTTP_DETACHED_TRAILERS] = MAL_VALUE_UNDEFINED,
        [HTTP_DETACHED_LENGTH] = MAL_VALUE_UNDEFINED, [HTTP_DETACHED_CORKED] = MAL_VALUE_UNDEFINED,
        [HTTP_DETACHED_CLOSE_LISTENER] = MAL_VALUE_UNDEFINED, [HTTP_DETACHED_CHUNKED] = MAL_VALUE_FALSE,
        [HTTP_DETACHED_NEED_DRAIN] = MAL_VALUE_FALSE,
    };
    static_assert(countof(initial) == HTTP_DETACHED_SLOTS);
    MalValue roots[] = {response, request, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalArrayObject *record = mal_array_object_new_inline_values(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_PROTOTYPE]),
        HTTP_DETACHED_SLOTS, HTTP_DETACHED_SLOTS, initial);
    (void) mal_array_object_store(http_outgoing_headers(vm, response),
        mal_key_index(HTTP_OUTGOING_DETACHED), mal_value_from_array_object(record));
    http_detached_set(record, HTTP_DETACHED_QUEUED_BYTES, mal_value_from_i32(0));
    http_detached_set(record, HTTP_DETACHED_PART_BYTES, mal_value_from_i32(0));
    http_detached_set(record, HTTP_DETACHED_CORKED, mal_value_from_i32(0));
    http_detached_set(record, HTTP_DETACHED_LENGTH, mal_value_from_i32(-1));
    roots[2] = http_agent_field(vm, request, "method");
    http_define_own(vm, response, "_hasBody", mal_value_new_boolean(
        !mal_value_is_string(roots[2]) || !mal_string_equals_ascii(mal_value_to_string(roots[2]), "HEAD")));
    MalValue major = http_agent_field(vm, request, "httpVersionMajor");
    MalValue minor = http_agent_field(vm, request, "httpVersionMinor");
    bool modern = !(mal_ops_is_number(major) && mal_ops_number_as_f64(major) < 1)
        && !(mal_ops_is_number(minor) && mal_ops_number_as_f64(minor) < 1);
    http_define_own(vm, response, "req", request);
    http_define_own(vm, response, "shouldKeepAlive", mal_value_new_boolean(modern));
    http_define_own(vm, response, "useChunkedEncodingByDefault", mal_value_new_boolean(modern));
    mal_gc_unroot(&root);
}

/* The fields Node adds after the application's, for a head that writeHead commits now. */
static bool http_detached_fields(
    MalVm *vm, MalValue response, MalArrayObject *headers, int status, byte *out, usize *length) {
    MalArrayObject *record = http_detached(vm, response);
    f64 body = http_detached_number(record, HTTP_DETACHED_LENGTH);
    MalNodeHttpFraming framing;
    if (!http_response_framing(vm, headers, status,
            !http_detached_is(vm, response, "_hasBody"),
            http_detached_is(vm, response, "useChunkedEncodingByDefault"),
            (i64) body, body < 0, &framing)) return false;
    if (framing.bodiless) http_put(vm, response, "_hasBody", mal_value_new_boolean(false));
    http_detached_set(record, HTTP_DETACHED_CHUNKED, mal_value_new_boolean(framing.chunked));
    static MAL_ISOLATE_LOCAL MalHttpDate date;
    if (!framing.date && http_detached_is(vm, response, "sendDate")) mal_http_frame_date(out, length, &date);
    if (!framing.connection) mal_http_frame_connection(
        out, length, !framing.close && http_detached_is(vm, response, "shouldKeepAlive"), 0);
    if (framing.chunked && !framing.transfer_encoding) mal_http_frame_chunked(out, length);
    if (framing.length >= 0 && !framing.content_length)
        mal_http_frame_content_length(out, length, (u64) framing.length);
    return vm->completion.kind != MAL_COMPLETION_THROW;
}

static void http_detached_hold_head(MalVm *vm, MalValue response, MalValue head) {
    http_detached_set(http_detached(vm, response), HTTP_DETACHED_HEAD, head);
}

/* Commits the head if need be, for a body of `length` bytes that end() alone supplies, or -1. */
static bool http_detached_commit(MalVm *vm, MalValue response, f64 length) {
    MalArrayObject *headers = http_outgoing_headers(vm, response);
    if (mal_value_is_truthy(http_outgoing_slot(headers, HTTP_OUTGOING_COMMITTED))) return true;
    http_detached_set(http_detached(vm, response), HTTP_DETACHED_LENGTH, mal_value_from_f64(length));
    return http_call_method(vm, response, "_implicitHeader", nullptr, 0);
}

/* Holds `chunk` for the next write, with its callback. False when the message takes no body,
 * or with an exception pending. */
static bool http_detached_hold(
    MalVm *vm, MalValue response, MalValue chunk, MalValue encoding, MalValue callback, bool end) {
    if (mal_value_is_null(chunk)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
            "May not write null values to stream", "ERR_STREAM_NULL_VALUES");
        return false;
    }
    if (!mal_value_is_string(chunk) && !(mal_value_is_typed_array_object(chunk)
            && mal_value_to_typed_array_object(chunk)->kind == MAL_TA_UINT8)) {
        mal_node_throw_invalid_arg_type(
            vm, "chunk", "of type string or an instance of Buffer or Uint8Array", chunk);
        return false;
    }
    MalValue roots[] = {response, chunk, callback};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_value_is_string(chunk)) roots[1] = mal_node_buffer_from_value(vm, chunk, encoding);
    bool held = false;
    if (vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    f64 length = (f64) mal_typed_array_object_byte_length(mal_value_to_typed_array_object(roots[1]));
    if (!http_detached_commit(vm, response, end ? length : -1)) goto done;
    MalArrayObject *record = http_detached(vm, response);
    if (!http_detached_is(vm, response, "_hasBody")) goto done;
    http_detached_append(vm, record, HTTP_DETACHED_PARTS, roots[1]);
    http_detached_set(record, HTTP_DETACHED_PART_BYTES,
        mal_value_from_f64(http_detached_number(record, HTTP_DETACHED_PART_BYTES) + length));
    if (mal_value_is_callable(callback)) http_detached_append(vm, record, HTTP_DETACHED_PART_CALLBACKS, roots[2]);
    held = true;
done:
    mal_gc_unroot(&root);
    return held;
}

static MalValue http_detached_write(
    MalVm *vm, MalValue response, MalValue chunk, MalValue encoding, MalValue callback) {
    if (http_detached_is(vm, response, "finished")) {
        http_refuse_late_write(vm, response, callback);
        return mal_value_new_boolean(false);
    }
    bool held = http_detached_hold(vm, response, chunk, encoding, callback, false);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    if (!held) {
        if (mal_value_is_callable(callback)) mal_vm_enqueue_next_tick(vm, callback);
        return mal_value_new_boolean(true);
    }
    MalArrayObject *record = http_detached(vm, response);
    MalValue socket = http_agent_field(vm, response, "socket");
    // The writes of one tick go out as one chunk.
    if (mal_value_is_object(socket) && !http_detached_is(vm, socket, "writableCorked")) {
        http_detached_cork(vm, response);
        mal_vm_enqueue_next_tick_job(vm, http_detached_uncork_job, nullptr, response);
    }
    bool room;
    if (mal_value_is_truthy(http_outgoing_slot(record, HTTP_DETACHED_CHUNKED))
        && http_detached_number(record, HTTP_DETACHED_CORKED) > 0) {
        room = http_detached_writable_length(vm, response) < http_detached_high_water_mark(vm, response);
    } else {
        room = http_detached_release(vm, response, false);
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    if (!room) http_detached_set(record, HTTP_DETACHED_NEED_DRAIN, mal_value_new_boolean(true));
    return mal_value_new_boolean(room);
}

static void http_detached_finish_job(MalVm *vm, void *data, MalValue response, bool rejected) {
    (void) data; (void) rejected;
    http_detached_finish(vm, response, mal_value_new_undefined());
}

/* Node's _finish: the stream has every byte, if not yet the peer. */
static void http_detached_prefinish(MalVm *vm, MalValue response) {
    if (http_detached_count(http_detached(vm, response), HTTP_DETACHED_QUEUE) == 0
        && mal_value_is_object(http_detached_stream(vm, response))) (void) http_emit(vm, response, "prefinish");
}

static MalValue http_detached_end(
    MalVm *vm, MalValue response, MalValue chunk, MalValue encoding, MalValue callback) {
    MalArrayObject *record = http_detached(vm, response);
    bool body = mal_value_is_truthy(chunk);
    if (http_detached_is(vm, response, "finished")) {
        if (body) http_refuse_late_write(vm, response, callback);
        else if (!mal_value_is_callable(callback)) return response;
        else if (http_detached_is(vm, response, "writableFinished")) http_end_callback_after_finish(vm, callback);
        else if (!mal_value_is_nil(http_outgoing_slot(http_outgoing_headers(vm, response), HTTP_OUTGOING_FLUSH_ERROR)))
            http_end_callback_after_failure(vm, response, nullptr, callback);
        else http_detached_append(vm, record, HTTP_DETACHED_END_CALLBACKS, callback);
        return response;
    }
    if (body) (void) http_detached_hold(vm, response, chunk, encoding, mal_value_new_undefined(), true);
    else (void) http_detached_commit(vm, response, 0);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return response;
    if (mal_value_is_callable(callback)) http_detached_append(vm, record, HTTP_DETACHED_END_CALLBACKS, callback);
    if (body || !mal_value_is_undefined(http_outgoing_slot(record, HTTP_DETACHED_HEAD))
        || mal_value_is_truthy(http_outgoing_slot(record, HTTP_DETACHED_CHUNKED))
        || http_detached_writable_length(vm, response) != 0) {
        (void) http_detached_release(vm, response, true);
    } else {
        mal_vm_enqueue_next_tick_job(vm, http_detached_finish_job, nullptr, response);
    }
    // end() uncorks fully, its own corks and any the program put on the stream.
    http_detached_set(record, HTTP_DETACHED_CORKED, mal_value_from_i32(0));
    MalValue socket = http_agent_field(vm, response, "socket");
    MalValue corked = http_agent_field(vm, socket, "writableCorked");
    for (f64 i = mal_ops_is_number(corked) ? mal_ops_number_as_f64(corked) : 0;
         i > 0 && vm->completion.kind != MAL_COMPLETION_THROW; i--)
        (void) http_call_method(vm, socket, "uncork", nullptr, 0);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return response;
    http_define(vm, response, "finished", mal_value_new_boolean(true));
    http_define(vm, response, "writableEnded", mal_value_new_boolean(true));
    http_detached_prefinish(vm, response);
    return response;
}

static MalValue http_detached_body(
    MalVm *vm, MalValue response, const MalValue *args, i32 argc, bool end) {
    MalValue roots[] = {response, mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    for (i32 i = 0; i < argc && i < 3; i++) roots[i + 1] = args[i];
    // The callback may stand in for the encoding, and for end()'s chunk.
    if (end && mal_value_is_callable(roots[1])) {
        roots[3] = roots[1];
        roots[1] = roots[2] = mal_value_new_undefined();
    } else if (mal_value_is_callable(roots[2])) {
        roots[3] = roots[2];
        roots[2] = mal_value_new_undefined();
    }
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = end ? http_detached_end(vm, response, roots[1], roots[2], roots[3])
                          : http_detached_write(vm, response, roots[1], roots[2], roots[3]);
    mal_gc_unroot(&root);
    return vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : result;
}

static void http_detached_flush_head(MalVm *vm, MalValue response) {
    if (!http_detached_commit(vm, response, -1)) return;
    if (!mal_value_is_undefined(http_outgoing_slot(http_detached(vm, response), HTTP_DETACHED_HEAD))
        && http_detached_count(http_detached(vm, response), HTTP_DETACHED_PARTS) == 0)
        (void) http_detached_release(vm, response, false);
}

/* An interim head goes ahead of the final one, which waits for the first body bytes. */
static void http_detached_interim(
    MalVm *vm, MalValue response, int status, const char *reason, const char *fields, usize length, MalValue callback) {
    if (mal_value_is_truthy(http_outgoing_slot(http_outgoing_headers(vm, response), HTTP_OUTGOING_COMMITTED))) return;
    usize reason_length = strlen(reason);
    byte *bytes = malloc(MAL_HTTP_FRAME_STATUS + reason_length + length + 4);
    if (bytes == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return;
    }
    usize offset = 0;
    mal_http_frame_status(bytes, &offset, status);
    mal_http_frame_append(bytes, &offset, reason, reason_length);
    mal_http_frame_append(bytes, &offset, "\r\n", 2);
    if (length > 0) mal_http_frame_append(bytes, &offset, fields, length);
    mal_http_frame_append(bytes, &offset, "\r\n", 2);
    MalValue roots[] = {mal_value_is_callable(callback) ? callback : mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = mal_node_buffer_from_owned_bytes(vm, bytes, offset);
    if (vm->completion.kind != MAL_COMPLETION_THROW) (void) http_detached_send(vm, response, roots[1], roots[0]);
    mal_gc_unroot(&root);
}

/* destroy() fails what a cork still holds. */
static void http_detached_abandon(MalVm *vm, MalValue response) {
    MalArrayObject *record = http_detached(vm, response);
    if (http_detached_count(record, HTTP_DETACHED_PARTS) == 0) return;
    http_detached_set(record, HTTP_DETACHED_CORKED, mal_value_from_i32(1));
    http_detached_uncork(vm, response);
}

/* Node's onServerResponseClose, a listener on the stream. */
static MalValue http_detached_stream_closed(
    MalVm *vm, MalValue stream, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) args; (void) argc; (void) nt; (void) callee;
    MalValue message = http_agent_field(vm, stream, "_httpMessage");
    if (!mal_value_is_object(message) || vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &message, 1);
    http_put(vm, message, "destroyed", mal_value_new_boolean(true));
    http_outgoing_emit_close(vm, message);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static bool http_detached_set_stream(MalVm *vm, MalValue response, MalValue stream) {
    MalValue previous = http_agent_field(vm, response, "socket");
    // A cork belongs to the response, so it moves along.
    for (f64 i = http_detached_number(http_detached(vm, response), HTTP_DETACHED_CORKED);
         i > 0 && vm->completion.kind != MAL_COMPLETION_THROW; i--) {
        if (mal_value_is_object(stream)) (void) http_call_method(vm, stream, "cork", nullptr, 0);
        if (mal_value_is_object(previous) && vm->completion.kind != MAL_COMPLETION_THROW)
            (void) http_call_method(vm, previous, "uncork", nullptr, 0);
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) return false;
    http_define(vm, response, "socket", stream);
    http_define(vm, response, "connection", stream);
    return true;
}

static bool http_detached_check(MalVm *vm, MalValue response) {
    if (http_response_state(response) == nullptr && http_detached(vm, response) != nullptr) return true;
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE,
        "Only a response made with new ServerResponse(req) can change its socket");
    return false;
}

static MalValue http_response_assign_socket(
    MalVm *vm, MalValue response, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    if (!http_detached_check(vm, response)) return mal_value_new_undefined();
    MalValue stream = argc > 0 ? args[0] : mal_value_new_undefined();
    if (!mal_value_is_object(stream)) {
        mal_node_throw_invalid_arg_type(vm, "socket", "an instance of stream.Writable", stream);
        return mal_value_new_undefined();
    }
    if (http_detached_is(vm, stream, "_httpMessage")) {
        mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "ServerResponse has an already assigned socket", "ERR_HTTP_SOCKET_ASSIGNED");
        return mal_value_new_undefined();
    }
    MalArrayObject *record = http_detached(vm, response);
    if (mal_value_is_undefined(http_outgoing_slot(record, HTTP_DETACHED_CLOSE_LISTENER)))
        http_detached_set(record, HTTP_DETACHED_CLOSE_LISTENER,
            http_detached_function(vm, http_detached_stream_closed, nullptr, 0));
    MalValue on[] = {
        mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "close")),
        http_outgoing_slot(record, HTTP_DETACHED_CLOSE_LISTENER),
    };
    http_put(vm, stream, "_httpMessage", response);
    if (vm->completion.kind == MAL_COMPLETION_THROW || !http_call_method(vm, stream, "on", on, 2)
        || !http_detached_set_stream(vm, response, stream)
        || mal_node_events_emit_named(vm, response, "socket", &stream).kind == MAL_COMPLETION_THROW)
        return mal_value_new_undefined();
    // Node's _flush.
    MalValue ready = http_detached_stream(vm, response);
    if (!mal_value_is_object(ready)) return mal_value_new_undefined();
    MalValue room = http_detached_flush_queue(vm, record, ready);
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    if (http_detached_is(vm, response, "finished")) http_detached_prefinish(vm, response);
    else if (mal_value_is_truthy(http_outgoing_slot(record, HTTP_DETACHED_NEED_DRAIN))
        && (mal_value_is_undefined(room) || mal_value_is_truthy(room))) http_detached_drained(vm, response);
    return mal_value_new_undefined();
}

static MalValue http_response_detach_socket(
    MalVm *vm, MalValue response, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    if (!http_detached_check(vm, response)) return mal_value_new_undefined();
    MalValue stream = argc > 0 ? args[0] : mal_value_new_undefined();
    MalValue message = http_agent_field(vm, stream, "_httpMessage");
    if (vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    if (!mal_value_is_object(message) || mal_value_to_object(message) != mal_value_to_object(response)) {
        mal_node_throw_code(vm, MAL_INTRINSIC_ERROR_PROTOTYPE,
            "The socket is not assigned to this response", "ERR_INTERNAL_ASSERTION");
        return mal_value_new_undefined();
    }
    MalValue off[] = {
        mal_value_from_string(mal_intrinsic_static_ascii(vm, (const byte *) "close")),
        http_outgoing_slot(http_detached(vm, response), HTTP_DETACHED_CLOSE_LISTENER),
    };
    if (!http_call_method(vm, stream, "removeListener", off, 2)) return mal_value_new_undefined();
    http_put(vm, stream, "_httpMessage", mal_value_new_null());
    if (vm->completion.kind != MAL_COMPLETION_THROW)
        (void) http_detached_set_stream(vm, response, mal_value_new_null());
    return mal_value_new_undefined();
}

static bool http_trailer_line(MalVm *vm, MalNodeHttpHeaderBlock *lines, MalValue name, MalValue value) {
    MalString *text;
    if (!mal_vm_to_string(vm, value, &text)) return false;
    MalValue rooted = mal_value_from_string(text);
    MalRootSpan root;
    mal_gc_root(&root, &rooted, 1);
    MalString *field = mal_value_to_string(name);
    usize field_length = mal_string_length(field);
    usize length = mal_string_length(text);
    bool ok = http_block_reserve(lines, field_length + length + 4);
    if (!ok) {
        mal_vm_throw_allocation_error(vm);
    } else {
        const c16 *units = mal_string_code_units(field);
        for (usize i = 0; i < field_length; i++) http_block_bytes(lines)[lines->length++] = (char) units[i];
        (void) http_block_append(lines, ": ", 2);
        ok = http_header_value_scan(text, (byte *) http_block_bytes(lines) + lines->length);
        lines->length += length;
        if (ok) (void) http_block_append(lines, "\r\n", 2);
        else http_throw_header_error(vm, "ERR_INVALID_CHAR",
            "Invalid character in trailer content [\"%s\"]", name, mal_value_new_undefined());
    }
    mal_gc_unroot(&root);
    return ok;
}

/* Node's addTrailers: an object, or an array of pairs. They end a chunked body only, and
 * replace those an earlier call named. */
static MalValue http_outgoing_add_trailers(
    MalVm *vm, MalValue message, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) nt; (void) callee;
    if (http_outgoing_headers(vm, message) == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Invalid OutgoingMessage receiver");
        return mal_value_new_undefined();
    }
    MalValue roots[] = {message, argc > 0 ? args[0] : mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalNodeHttpHeaderBlock lines = {0};
    bool pairs = mal_value_is_array_object(roots[1]);
    bool ok = mal_value_is_object(roots[1]);
    if (!ok) mal_node_throw_invalid_arg_type(vm, "headers", "of type object", roots[1]);
    ok = ok && mal_vm_own_property_keys(vm, roots[1], &roots[2]);
    MalArrayObject *keys = ok ? mal_value_to_array_object(roots[2]) : nullptr;
    for (u32 i = 0; ok && i < mal_array_object_length(keys); i++) {
        roots[3] = http_outgoing_slot(keys, i);
        if (!mal_value_is_string(roots[3])) continue;
        MalKey key;
        bool present;
        MalPropertyDesc desc;
        ok = mal_vm_value_to_property_key(vm, roots[3], &key)
            && mal_vm_get_own_property(vm, roots[1], key, &present, &desc);
        if (!ok || !present || !(desc.flags & MAL_PROPERTY_ENUMERABLE)) continue;
        ok = mal_vm_get_property(vm, roots[1], key, &roots[4]);
        if (ok && pairs) {
            roots[5] = roots[4];
            ok = mal_vm_get_property(vm, roots[5], mal_key_index(0), &roots[3])
                && mal_vm_get_property(vm, roots[5], mal_key_index(1), &roots[4]);
        }
        if (!ok) break;
        MalNodeHttpResponseNameView view;
        ok = mal_value_is_string(roots[3]) && mal_string_length(mal_value_to_string(roots[3])) > 0;
        if (ok) {
            view = (MalNodeHttpResponseNameView) {
                mal_string_code_units(mal_value_to_string(roots[3])), mal_string_length(mal_value_to_string(roots[3]))};
            for (usize unit = 0; ok && unit < view.length; unit++) ok = http_token_unit(view.units[unit]);
        }
        if (!ok) {
            http_throw_header_error(vm, "ERR_INVALID_HTTP_TOKEN",
                "Trailer name must be a valid HTTP token [\"%s\"]", roots[3], mal_value_new_undefined());
            break;
        }
        if (!mal_value_is_array_object(roots[4])) {
            ok = http_trailer_line(vm, &lines, roots[3], roots[4]);
            continue;
        }
        u32 count = mal_array_object_length(mal_value_to_array_object(roots[4]));
        if (count == 0) ok = http_trailer_line(vm, &lines, roots[3], mal_value_from_string(
            mal_intrinsic_static_ascii(vm, (const byte *) "")));
        for (u32 j = 0; ok && j < count; j++)
            ok = mal_vm_get_property(vm, roots[4], mal_key_index(j), &roots[5])
                && http_trailer_line(vm, &lines, roots[3], roots[5]);
    }
    if (ok) {
        roots[2] = mal_value_from_string(mal_string_new_latin1_copy(
            &vm->heap, (const u8 *) http_block_bytes(&lines), lines.length));
        http_define(vm, message, "_trailer", roots[2]);
        MalNodeHttpRequestState *response = http_response_state(message);
        MalNodeHttpClientState *client = response == nullptr ? http_client_state(message) : nullptr;
        byte *owned = nullptr;
        if ((response != nullptr && response->conn != nullptr) || client != nullptr) {
            owned = malloc(lines.length + 1);
            if (owned == nullptr) mal_vm_throw_allocation_error(vm);
            else memcpy(owned, http_block_bytes(&lines), lines.length);
        } else if (response == nullptr && http_detached(vm, message) != nullptr) {
            http_detached_set(http_detached(vm, message), HTTP_DETACHED_TRAILERS, roots[2]);
        }
        if (owned != nullptr && client == nullptr) {
            mal_http_conn_set_response_trailers(response->conn, owned, lines.length);
        } else if (owned != nullptr) {
            free(client->trailers);
            client->trailers = owned;
            client->trailers_length = lines.length;
        }
    }
    free(lines.overflow);
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

/* The bytes of a view argument; a detached view reads as empty, as its byteLength does. */
static bool http_view_argument(MalVm *vm, const char *name, MalValue value, MalBufferSourceSpan *span) {
    if (!mal_value_is_typed_array_object(value) && !mal_value_is_data_view_object(value)) {
        mal_node_throw_invalid_arg_type(vm, name, "an instance of Buffer, TypedArray, or DataView", value);
        return false;
    }
    if (mal_buffer_source_span(value, span) != MAL_BUFFER_SOURCE_SPAN_OK) *span = (MalBufferSourceSpan) {0};
    return true;
}

static bool http_websocket_key(MalVm *vm, MalValue value, byte key[4]) {
    MalBufferSourceSpan span;
    if (!http_view_argument(vm, "mask", value, &span)) return false;
    if (span.length != 4) {
        http_throw_invalid_arg_value(vm, "The argument 'mask' must be 4 bytes long.", value);
        return false;
    }
    mal_buffer_source_span_read(&span, 0, key, 4);
    return true;
}

/* Masking and unmasking are one operation. The spans may overlap, so the bytes are in place
 * before the key changes any, and shared memory is only touched by its copy helpers. */
static void http_websocket_apply(MalVm *vm, const MalBufferSourceSpan *source, const MalBufferSourceSpan *output,
    usize offset, usize length, const byte key[4]) {
    if (length == 0) return;
    bool shared = source->shared || output->shared;
    byte *bytes = shared ? malloc(length) : output->data + offset;
    if (bytes == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return;
    }
    if (shared) mal_buffer_source_span_read(source, 0, bytes, length);
    else memmove(bytes, source->data, length);
    for (usize i = 0; i < length; i++) bytes[i] ^= key[i & 3];
    if (!shared) return;
    mal_buffer_source_span_write(output, offset, bytes, length);
    free(bytes);
}

static MalValue http_websocket_mask(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    MalValue values[5];
    for (i32 i = 0; i < 5; i++) values[i] = i < argc ? args[i] : mal_value_new_undefined();
    MalBufferSourceSpan source;
    MalBufferSourceSpan output;
    byte key[4];
    f64 offset;
    f64 length;
    if (!http_view_argument(vm, "source", values[0], &source) || !http_websocket_key(vm, values[1], key)
        || !http_view_argument(vm, "output", values[2], &output)
        || !mal_node_validate_integer(vm, values[3], "offset", 0, (f64) output.length, &offset)
        || !mal_node_validate_integer(vm, values[4], "length", 0, (f64) source.length, &length))
        return mal_value_new_undefined();
    if (length > (f64) output.length - offset) {
        char range[32];
        snprintf(range, sizeof(range), "<= %.0f", (f64) output.length - offset);
        mal_node_throw_out_of_range(vm, "length", range, values[4]);
    } else {
        http_websocket_apply(vm, &source, &output, (usize) offset, (usize) length, key);
    }
    return mal_value_new_undefined();
}

static MalValue http_websocket_unmask(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) new_target, (void) callee;
    MalBufferSourceSpan buffer;
    byte key[4];
    if (http_view_argument(vm, "buffer", argc > 0 ? args[0] : mal_value_new_undefined(), &buffer)
        && http_websocket_key(vm, argc > 1 ? args[1] : mal_value_new_undefined(), key))
        http_websocket_apply(vm, &buffer, &buffer, 0, buffer.length, key);
    return mal_value_new_undefined();
}

static void http_detached_install(MalVm *vm, MalObject *module, MalObject *outgoing, MalObject *response) {
    mal_intrinsic_define_method_n(vm, outgoing, "addTrailers", 1, http_outgoing_add_trailers);
    mal_intrinsic_define_method_n(vm, response, "assignSocket", 1, http_response_assign_socket);
    mal_intrinsic_define_method_n(vm, response, "detachSocket", 1, http_response_detach_socket);
    mal_intrinsic_define_visible_method_n(vm, module, "websocketMask", 5, http_websocket_mask);
    mal_intrinsic_define_visible_method_n(vm, module, "websocketUnmask", 2, http_websocket_unmask);
}

void mal_host_install_node_http_sockets(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    (void) vm; (void) slots; (void) count; (void) launch;
    static const MalNodeHttpSocketHooks hooks = {
        .server_option = http_server_upgrade_option,
        .upgrade_request = http_upgrade_request,
        .upgrade_body_end = http_upgrade_body_end,
        .upgrade_response = http_upgrade_response,
        .install_methods = http_detached_install,
        .construct = http_detached_construct,
        .fields = http_detached_fields,
        .hold_head = http_detached_hold_head,
        .body = http_detached_body,
        .flush_head = http_detached_flush_head,
        .interim = http_detached_interim,
        .cork = http_detached_cork,
        .uncork = http_detached_uncork,
        .measure = http_detached_measure,
        .abandon = http_detached_abandon,
        .destroy_upgraded = http_client_destroy_upgraded,
    };
    http_socket_hooks = &hooks;
}

static const MalNodeHttpClientHooks http_client_operations = {
    .install_methods = http_client_install_methods,
    .install_constructors = http_client_install_constructors,
    .drain_private = http_client_drain_private,
    .drain_shared = http_client_drain_shared,
    .cleanup = http_client_cleanup,
    .scan_roots = http_client_scan_roots,
    .read_response = http_client_read_response,
    .destroy_response = http_client_destroy_response,
    .write_request = http_client_write,
    .end_request = http_client_end,
    .flush_request = http_client_flush_headers,
    .uncork_request = http_client_release_corked,
};

static void http_install_drain(const MalNodeHttpClientHooks *client) {
    if (!http_roots_installed) {
        mal_gc_register_root_source(http_scan_roots, nullptr);
        mal_host_register_macrotask_drain(http_ready_drain, http_ready_peek, MAL_HOST_DRAIN_PRIVATE);
        mal_host_register_macrotask_drain(http_server_drain, nullptr, MAL_HOST_DRAIN_PRIVATE);
        http_roots_installed = true;
    }
    if (client != nullptr && http_client_hooks == nullptr) {
        mal_host_register_macrotask_drain(client->drain_private, nullptr, MAL_HOST_DRAIN_PRIVATE);
        mal_host_register_macrotask_drain(client->drain_shared, nullptr, MAL_HOST_DRAIN_SHARED);
    }
    if (client != nullptr) http_client_hooks = client;
}

static void http_install(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count,
    const MalHostLaunchContext *launch, const MalNodeHttpClientHooks *client,
    typeof(mal_web_websocket_install) *websocket) {
    if (!mal_vm_register_runtime_cleanup(vm, http_cleanup)) {
        mal_vm_throw_allocation_error(vm);
        return;
    }
    if (mal_value_is_undefined(vm->node_http_headers_marker))
        vm->node_http_headers_marker = mal_value_from_symbol(mal_symbol_new_private(&vm->heap));
    MalValue cached = vm->intrinsics[MAL_INTRINSIC_NODE_HTTP_MODULE];
    if (!mal_value_is_undefined(cached)) {
        MalObject *module = mal_value_to_object(cached);
        if (client != nullptr && !mal_object_get_own(
                module, mal_key_from_value(vm->node_http_headers_marker)).present) {
            MalObject *response = mal_value_to_object(
                vm->intrinsics[MAL_INTRINSIC_NODE_HTTP_SERVER_RESPONSE_PROTOTYPE]);
            client->install_methods(vm, module);
            client->install_constructors(vm, module, mal_object_get_prototype(response));
        }
        http_install_drain(client);
        if (websocket == nullptr) {
            mal_node_module_export(vm, slots, count, cached);
        } else if (!mal_node_module_install_cached(vm, "node:http", slots, count)) {
            websocket(vm, mal_value_to_object(cached));
            if (vm->completion.kind != MAL_COMPLETION_THROW)
                MAL_NODE_MODULE_PUBLISH(vm, "node:http", slots, count, cached, node_http);
        }
        return;
    }

    mal_host_install_node_stream(vm, nullptr, 0, launch);
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        return;
    }
    enum {
        HTTP_MODULE, HTTP_INCOMING_PROTOTYPE, HTTP_RESPONSE_PROTOTYPE,
        HTTP_INCOMING, HTTP_RESPONSE, HTTP_SERVER_PROTOTYPE, HTTP_SERVER,
        HTTP_OUTGOING_PROTOTYPE, HTTP_OUTGOING, HTTP_METHODS, HTTP_STATUS_CODES,
        HTTP_EXPORT_METHOD,
        HTTP_INSTALL_ROOTS,
    };
    MalValue roots[HTTP_INSTALL_ROOTS];
    for (usize i = 0; i < countof(roots); i++) roots[i] = mal_value_new_undefined();
    roots[HTTP_MODULE] = mal_value_from_object(mal_intrinsic_new_object(vm));
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[HTTP_INCOMING_PROTOTYPE] = mal_value_from_object(mal_object_new(
        &vm->heap, mal_value_to_object(
            vm->intrinsics[MAL_INTRINSIC_NODE_READABLE_PROTOTYPE])));
    roots[HTTP_OUTGOING_PROTOTYPE] = mal_value_from_object(mal_object_new(
        &vm->heap, mal_value_to_object(
            vm->intrinsics[MAL_INTRINSIC_NODE_STREAM_PROTOTYPE])));
    roots[HTTP_RESPONSE_PROTOTYPE] = mal_value_from_object(mal_object_new(&vm->heap, mal_value_to_object(roots[HTTP_OUTGOING_PROTOTYPE])));
    roots[HTTP_OUTGOING] = http_constructor(vm, "OutgoingMessage", 1, http_outgoing_message_constructor, roots[HTTP_OUTGOING_PROTOTYPE]);
    mal_object_set_prototype(mal_value_to_object(roots[HTTP_OUTGOING]), mal_value_to_object(
        vm->intrinsics[MAL_INTRINSIC_NODE_STREAM_CONSTRUCTOR]));
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[HTTP_MODULE]), (const byte *) "OutgoingMessage", roots[HTTP_OUTGOING],
        HTTP_VISIBLE);
    mal_intrinsic_define_method_n(
        vm, mal_value_to_object(roots[HTTP_INCOMING_PROTOTYPE]), (const byte *) "_read", 1,
        http_incoming_read);
    mal_intrinsic_define_method_n(
        vm, mal_value_to_object(roots[HTTP_INCOMING_PROTOTYPE]), (const byte *) "destroy", 1,
        http_incoming_destroy);
    mal_intrinsic_define_accessor_n(vm, mal_value_to_object(roots[HTTP_INCOMING_PROTOTYPE]),
        mal_intrinsic_static_string_key(vm, (const byte *) "connection"),
        (const byte *) "get connection", 0, http_incoming_get_connection,
        (const byte *) "set connection", 1, http_incoming_set_connection, 0);
    http_incoming_install_fields(vm, mal_value_to_object(roots[HTTP_INCOMING_PROTOTYPE]));
    static const struct {
        const char *name;
        i32 length;
        MalNativeFunctionCallback callback;
    } outgoing_methods[] = {
        {"setHeader", 2, http_outgoing_set_header},
        {"appendHeader", 2, http_outgoing_append_header},
        {"getHeader", 1, http_outgoing_get_header},
        {"hasHeader", 1, http_outgoing_has_header},
        {"removeHeader", 1, http_outgoing_remove_header},
        {"getHeaders", 0, http_outgoing_get_headers},
        {"getHeaderNames", 0, http_outgoing_get_header_names},
        {"getRawHeaderNames", 0, http_outgoing_get_raw_header_names},
        {"destroy", 1, http_outgoing_destroy},
        {"write", 3, http_outgoing_write},
        {"end", 3, http_outgoing_end},
        {"flushHeaders", 0, http_outgoing_flush_headers},
        {"cork", 0, http_outgoing_cork},
        {"uncork", 0, http_outgoing_uncork},
    };
    for (usize i = 0; i < countof(outgoing_methods); i++) {
        roots[HTTP_EXPORT_METHOD] = mal_value_from_native_function_object(
            mal_native_function_object_new_arity(&vm->heap,
                mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                mal_intrinsic_static_ascii(vm, (const byte *) outgoing_methods[i].name),
                outgoing_methods[i].length, outgoing_methods[i].callback));
        http_define_own(vm, roots[HTTP_OUTGOING_PROTOTYPE], outgoing_methods[i].name,
            roots[HTTP_EXPORT_METHOD]);
    }
    mal_intrinsic_define_accessor_n(vm, mal_value_to_object(roots[HTTP_OUTGOING_PROTOTYPE]),
        mal_intrinsic_static_string_key(vm, (const byte *) "headersSent"),
        (const byte *) "get headersSent", 0, http_outgoing_headers_sent, nullptr, 0, nullptr,
        MAL_PROPERTY_CONFIGURABLE | MAL_PROPERTY_ENUMERABLE);
    mal_intrinsic_define_accessor_n(vm, mal_value_to_object(roots[HTTP_OUTGOING_PROTOTYPE]),
        mal_intrinsic_static_string_key(vm, (const byte *) "errored"),
        (const byte *) "get errored", 0, http_outgoing_errored, nullptr, 0, nullptr,
        MAL_PROPERTY_CONFIGURABLE | MAL_PROPERTY_ENUMERABLE);
    mal_intrinsic_define_accessor_n(vm, mal_value_to_object(roots[HTTP_OUTGOING_PROTOTYPE]),
        mal_intrinsic_static_string_key(vm, (const byte *) "writableLength"),
        (const byte *) "get writableLength", 0, http_outgoing_writable_length, nullptr, 0, nullptr,
        0);
    mal_intrinsic_define_accessor_n(vm, mal_value_to_object(roots[HTTP_OUTGOING_PROTOTYPE]),
        mal_intrinsic_static_string_key(vm, (const byte *) "writableHighWaterMark"),
        (const byte *) "get writableHighWaterMark", 0, http_outgoing_writable_high_water_mark, nullptr, 0,
        nullptr, 0);
    mal_intrinsic_define_accessor_n(vm, mal_value_to_object(roots[HTTP_OUTGOING_PROTOTYPE]),
        mal_intrinsic_static_string_key(vm, (const byte *) "writableCorked"),
        (const byte *) "get writableCorked", 0, http_outgoing_writable_corked, nullptr, 0, nullptr, 0);
    mal_intrinsic_define_accessor_n(vm, mal_value_to_object(roots[HTTP_OUTGOING_PROTOTYPE]),
        mal_intrinsic_static_string_key(vm, (const byte *) "writableNeedDrain"),
        (const byte *) "get writableNeedDrain", 0, http_outgoing_writable_need_drain, nullptr, 0, nullptr,
        0);
    if (http_socket_hooks != nullptr) http_socket_hooks->install_methods(
        vm, mal_value_to_object(roots[HTTP_MODULE]), mal_value_to_object(roots[HTTP_OUTGOING_PROTOTYPE]),
        mal_value_to_object(roots[HTTP_RESPONSE_PROTOTYPE]));
    http_outgoing_prototype_shape = mal_value_to_object(roots[HTTP_OUTGOING_PROTOTYPE])->shape;
    http_outgoing_prototype_properties = http_object_property_count(mal_value_to_object(roots[HTTP_OUTGOING_PROTOTYPE]));
    mal_intrinsic_define_method_n(
        vm, mal_value_to_object(roots[HTTP_RESPONSE_PROTOTYPE]), (const byte *) "writeHead", 3,
        http_response_write_head);
    mal_intrinsic_define_method_n(
        vm, mal_value_to_object(roots[HTTP_RESPONSE_PROTOTYPE]), (const byte *) "_implicitHeader", 0,
        http_response_implicit_header);
    mal_intrinsic_define_method_n(
        vm, mal_value_to_object(roots[HTTP_RESPONSE_PROTOTYPE]), (const byte *) "writeContinue", 1,
        http_response_write_continue);
    mal_intrinsic_define_method_n(
        vm, mal_value_to_object(roots[HTTP_RESPONSE_PROTOTYPE]), (const byte *) "writeProcessing", 1,
        http_response_write_processing);
    mal_intrinsic_define_method_n(
        vm, mal_value_to_object(roots[HTTP_RESPONSE_PROTOTYPE]), (const byte *) "writeEarlyHints", 2,
        http_response_write_early_hints);
    // Node sets sendDate on each response; the prototype default spares every response
    // a slot, and an assignment shadows it the same way.
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[HTTP_RESPONSE_PROTOTYPE]),
        (const byte *) "sendDate", mal_value_new_boolean(true), HTTP_VISIBLE);
    roots[HTTP_INCOMING] = http_constructor(vm, "IncomingMessage", 1,
                                http_incoming_message_constructor, roots[HTTP_INCOMING_PROTOTYPE]);
    roots[HTTP_RESPONSE] = http_constructor(vm, "ServerResponse", 2,
                                http_server_response_constructor, roots[HTTP_RESPONSE_PROTOTYPE]);
    mal_object_set_prototype(mal_value_to_object(roots[HTTP_INCOMING]), mal_value_to_object(
        vm->intrinsics[MAL_INTRINSIC_NODE_READABLE_CONSTRUCTOR]));
    roots[HTTP_SERVER_PROTOTYPE] = mal_value_from_object(mal_object_new(
        &vm->heap, mal_value_to_object(
            vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_PROTOTYPE])));
    mal_intrinsic_define_method_n(
        vm, mal_value_to_object(roots[HTTP_SERVER_PROTOTYPE]), (const byte *) "listen", 3,
        http_server_listen);
    mal_intrinsic_define_method_n(
        vm, mal_value_to_object(roots[HTTP_SERVER_PROTOTYPE]), (const byte *) "setTimeout", 2,
        http_server_set_timeout);
    mal_intrinsic_define_method_n(
        vm, mal_value_to_object(roots[HTTP_SERVER_PROTOTYPE]), (const byte *) "address", 0,
        http_server_address);
    mal_intrinsic_define_method_n(
        vm, mal_value_to_object(roots[HTTP_SERVER_PROTOTYPE]), (const byte *) "close", 1,
        http_server_close);
    mal_intrinsic_define_method_n(
        vm, mal_value_to_object(roots[HTTP_SERVER_PROTOTYPE]), (const byte *) "closeAllConnections", 0,
        http_server_close_all_connections);
    mal_intrinsic_define_method_n(
        vm, mal_value_to_object(roots[HTTP_SERVER_PROTOTYPE]), (const byte *) "closeIdleConnections", 0,
        http_server_close_idle_connections);
    roots[HTTP_SERVER] = http_constructor(vm, "Server", 2,
                                http_server_constructor, roots[HTTP_SERVER_PROTOTYPE]);
    mal_object_set_prototype(mal_value_to_object(roots[HTTP_SERVER]), mal_value_to_object(
        vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_CONSTRUCTOR]));
    roots[HTTP_EXPORT_METHOD] = mal_value_from_native_function_object(
        mal_native_function_object_new_arity(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_static_ascii(vm, (const byte *) "createServer"), 2,
            http_create_server));
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[HTTP_MODULE]),
        (const byte *) "createServer", roots[HTTP_EXPORT_METHOD], HTTP_VISIBLE);
    roots[HTTP_METHODS] = http_methods(vm);
    if (client != nullptr) client->install_methods(vm, mal_value_to_object(roots[HTTP_MODULE]));
    roots[HTTP_STATUS_CODES] = http_status_codes(vm);
    roots[HTTP_EXPORT_METHOD] = mal_value_from_native_function_object(
        mal_native_function_object_new_arity(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_static_ascii(vm, (const byte *) "validateHeaderName"), 0,
            http_validate_header_name));
    mal_intrinsic_define_data(
        vm, mal_value_to_object(roots[HTTP_MODULE]), (const byte *) "validateHeaderName",
        roots[HTTP_EXPORT_METHOD], HTTP_VISIBLE);
    roots[HTTP_EXPORT_METHOD] = mal_value_from_native_function_object(
        mal_native_function_object_new_arity(
            &vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_static_ascii(vm, (const byte *) "validateHeaderValue"), 0,
            http_validate_header_value));
    mal_intrinsic_define_data(
        vm, mal_value_to_object(roots[HTTP_MODULE]), (const byte *) "validateHeaderValue",
        roots[HTTP_EXPORT_METHOD], HTTP_VISIBLE);
    mal_intrinsic_define_visible_method_n(vm, mal_value_to_object(roots[HTTP_MODULE]), (const byte *) "isValidHeaderName", 1,
        http_is_valid_header_name);
    mal_intrinsic_define_visible_method_n(vm, mal_value_to_object(roots[HTTP_MODULE]), (const byte *) "isValidHeaderValue", 2,
        http_is_valid_header_value);
    mal_intrinsic_define_visible_method_n(vm, mal_value_to_object(roots[HTTP_MODULE]), (const byte *) "setMaxIdleHTTPParsers", 1,
        http_set_max_idle_parsers);
    if (websocket != nullptr) websocket(vm, mal_value_to_object(roots[HTTP_MODULE]));
    // Node's default --max-http-header-size.
    mal_intrinsic_define_data(vm, mal_value_to_object(roots[HTTP_MODULE]), (const byte *) "maxHeaderSize",
        mal_value_from_i32(16384), HTTP_VISIBLE);
    static const char *names[] = {
        "METHODS", "STATUS_CODES", "IncomingMessage", "ServerResponse", "Server",
    };
    MalValue values[] = {
        roots[HTTP_METHODS], roots[HTTP_STATUS_CODES], roots[HTTP_INCOMING], roots[HTTP_RESPONSE], roots[HTTP_SERVER],
    };
    for (usize i = 0; i < countof(names); i++) {
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[HTTP_MODULE]),
                                  (const byte *) names[i], values[i], HTTP_VISIBLE);
    }
    if (client != nullptr)
        client->install_constructors(vm, mal_value_to_object(roots[HTTP_MODULE]), mal_value_to_object(roots[HTTP_OUTGOING_PROTOTYPE]));
    vm->intrinsics[MAL_INTRINSIC_NODE_HTTP_INCOMING_MESSAGE_CONSTRUCTOR] = roots[HTTP_INCOMING];
    vm->intrinsics[MAL_INTRINSIC_NODE_HTTP_INCOMING_MESSAGE_PROTOTYPE] = roots[HTTP_INCOMING_PROTOTYPE];
    vm->intrinsics[MAL_INTRINSIC_NODE_HTTP_SERVER_RESPONSE_CONSTRUCTOR] = roots[HTTP_RESPONSE];
    vm->intrinsics[MAL_INTRINSIC_NODE_HTTP_SERVER_RESPONSE_PROTOTYPE] = roots[HTTP_RESPONSE_PROTOTYPE];
    vm->intrinsics[MAL_INTRINSIC_NODE_HTTP_SERVER_CONSTRUCTOR] = roots[HTTP_SERVER];
    vm->intrinsics[MAL_INTRINSIC_NODE_HTTP_SERVER_PROTOTYPE] = roots[HTTP_SERVER_PROTOTYPE];
    vm->intrinsics[MAL_INTRINSIC_NODE_HTTP_MODULE] = roots[HTTP_MODULE];
    vm->node_http_object_prototype_shape = mal_value_to_object(
        vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE])->shape;
    vm->node_http_event_emitter_prototype_shape = mal_value_to_object(
        vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_PROTOTYPE])->shape;
    vm->node_http_stream_prototype_shape = mal_value_to_object(
        vm->intrinsics[MAL_INTRINSIC_NODE_STREAM_PROTOTYPE])->shape;
    vm->node_http_readable_prototype_shape = mal_value_to_object(
        vm->intrinsics[MAL_INTRINSIC_NODE_READABLE_PROTOTYPE])->shape;
    vm->node_http_incoming_message_prototype_shape =
        mal_value_to_object(roots[HTTP_INCOMING_PROTOTYPE])->shape;
    vm->node_http_server_response_prototype_shape =
        mal_value_to_object(roots[HTTP_RESPONSE_PROTOTYPE])->shape;
    vm->node_http_object_prototype_properties = http_object_property_count(
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_OBJECT_PROTOTYPE]));
    vm->node_http_event_emitter_prototype_properties = http_object_property_count(
        mal_value_to_object(
            vm->intrinsics[MAL_INTRINSIC_NODE_EVENT_EMITTER_PROTOTYPE]));
    vm->node_http_stream_prototype_properties = http_object_property_count(
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_NODE_STREAM_PROTOTYPE]));
    vm->node_http_readable_prototype_properties = http_object_property_count(
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_NODE_READABLE_PROTOTYPE]));
    vm->node_http_incoming_message_prototype_properties =
        http_object_property_count(mal_value_to_object(roots[HTTP_INCOMING_PROTOTYPE]));
    vm->node_http_server_response_prototype_properties =
        http_object_property_count(mal_value_to_object(roots[HTTP_RESPONSE_PROTOTYPE]));
    http_install_drain(client);
    if (websocket == nullptr) mal_node_module_export(vm, slots, count, roots[HTTP_MODULE]);
    else MAL_NODE_MODULE_PUBLISH(vm, "node:http", slots, count, roots[HTTP_MODULE], node_http);
    mal_gc_unroot(&root);
}


void mal_host_install_node_http(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    http_install(vm, slots, count, launch, &http_client_operations, mal_web_websocket_install);
}

void mal_host_install_node_http_without_websocket(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    http_install(vm, slots, count, launch, &http_client_operations, nullptr);
}

void mal_host_install_node_http_server(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    http_install(vm, slots, count, launch, nullptr, nullptr);
}
