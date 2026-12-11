#pragma once

#include "./defaults.h"

/*
 * A transport-independent HTTP/2 connection (RFC 9113) with HPACK (RFC 7541).
 *
 * The session never performs I/O. Callers feed received bytes to
 * `mal_h2_session_receive`, drain the queued events, and write whatever
 * `mal_h2_session_output` returns to the transport. Events are queued instead of
 * delivered through callbacks so a consumer that calls back into JavaScript can
 * submit frames or close streams without re-entering the frame parser.
 *
 * The session enforces framing, stream states, flow control and HPACK state. HTTP
 * semantics (pseudo-header rules, content-length, connection-specific fields)
 * belong to the consumer, which knows whether it is serving fetch or node:http2.
 */

enum {
    MAL_H2_NO_ERROR = 0x0,
    MAL_H2_PROTOCOL_ERROR = 0x1,
    MAL_H2_INTERNAL_ERROR = 0x2,
    MAL_H2_FLOW_CONTROL_ERROR = 0x3,
    MAL_H2_SETTINGS_TIMEOUT = 0x4,
    MAL_H2_STREAM_CLOSED = 0x5,
    MAL_H2_FRAME_SIZE_ERROR = 0x6,
    MAL_H2_REFUSED_STREAM = 0x7,
    MAL_H2_CANCEL = 0x8,
    MAL_H2_COMPRESSION_ERROR = 0x9,
    MAL_H2_CONNECT_ERROR = 0xa,
    MAL_H2_ENHANCE_YOUR_CALM = 0xb,
    MAL_H2_INADEQUATE_SECURITY = 0xc,
    MAL_H2_HTTP_1_1_REQUIRED = 0xd,
};

#define MAL_H2_DEFAULT_WINDOW 65535u
#define MAL_H2_MAX_WINDOW 0x7fffffffu
#define MAL_H2_MIN_FRAME_SIZE 16384u
#define MAL_H2_MAX_FRAME_SIZE 16777215u
#define MAL_H2_UNLIMITED 0xffffffffu

typedef struct MalH2Settings {
    u32 header_table_size;
    u32 enable_push;
    /* MAL_H2_UNLIMITED when the peer never sent the setting. */
    u32 max_concurrent_streams;
    u32 initial_window_size;
    u32 max_frame_size;
    /* MAL_H2_UNLIMITED when the peer never sent the setting. */
    u32 max_header_list_size;
    u32 enable_connect_protocol;
} MalH2Settings;

/* The protocol defaults of RFC 9113 section 6.5.2. */
MalH2Settings mal_h2_default_settings(void);

/* Settings that a SETTINGS frame carries, as a bit per identifier (1 << id). */
typedef u32 MalH2SettingsMask;
enum {
    MAL_H2_SETTING_HEADER_TABLE_SIZE = 0x1,
    MAL_H2_SETTING_ENABLE_PUSH = 0x2,
    MAL_H2_SETTING_MAX_CONCURRENT_STREAMS = 0x3,
    MAL_H2_SETTING_INITIAL_WINDOW_SIZE = 0x4,
    MAL_H2_SETTING_MAX_FRAME_SIZE = 0x5,
    MAL_H2_SETTING_MAX_HEADER_LIST_SIZE = 0x6,
    MAL_H2_SETTING_ENABLE_CONNECT_PROTOCOL = 0x8,
};

/* A header field. Submissions borrow the bytes; events own them. Names are
 * lowercase on the wire; the session neither folds nor validates case. */
typedef struct MalH2Field {
    const byte *name;
    const byte *value;
    u32 name_length;
    u32 value_length;
    /* Never-indexed representation, for credentials the peer must not cache. */
    bool sensitive;
} MalH2Field;

typedef enum MalH2EventKind {
    /* A complete header block. The consumer tells request or response heads,
     * informational heads and trailers apart from the stream's history. */
    MAL_H2_EVENT_HEADERS = 1,
    /* DATA payload, without padding. The session returns connection credit on
     * receipt; return the stream's credit with mal_h2_session_consume once the
     * bytes are consumed. */
    MAL_H2_EVENT_DATA,
    /* The peer reset the stream (RST_STREAM) with `error_code`. */
    MAL_H2_EVENT_STREAM_RESET,
    /* The session reset the stream itself after a stream error, `error_code`. */
    MAL_H2_EVENT_STREAM_ERROR,
    /* Both directions of the stream finished without a reset. */
    MAL_H2_EVENT_STREAM_CLOSED,
    /* The peer's settings changed; read them with mal_h2_session_remote_settings. */
    MAL_H2_EVENT_SETTINGS,
    /* The peer acknowledged our oldest outstanding SETTINGS frame. */
    MAL_H2_EVENT_SETTINGS_ACK,
    /* A PING from the peer, already acknowledged; `bytes` holds its 8 bytes. */
    MAL_H2_EVENT_PING,
    /* The acknowledgement of one of our PINGs; `bytes` holds its 8 bytes. */
    MAL_H2_EVENT_PING_ACK,
    /* GOAWAY: `stream_id` is the last stream the peer processed and `bytes` the
     * debug data. Streams we opened above it were not processed and can be retried. */
    MAL_H2_EVENT_GOAWAY,
    /* Send credit grew for `stream_id`, or for the whole connection when zero. */
    MAL_H2_EVENT_WINDOW,
    /* A server push reserved `promised_id` on behalf of `stream_id`. */
    MAL_H2_EVENT_PUSH_PROMISE,
    /* A connection error. The session queued GOAWAY and accepts no more input. */
    MAL_H2_EVENT_CONNECTION_ERROR,
} MalH2EventKind;

typedef struct MalH2Event {
    MalH2EventKind kind;
    u32 stream_id;
    u32 promised_id;
    u32 error_code;
    bool end_stream;
    MalH2Field *fields;
    usize field_count;
    byte *bytes;
    usize length;
    /* `bytes` is a DATA payload borrowed from the received input (borrow_data). */
    bool borrowed;
    /* A static description of a connection or stream error. */
    const char *message;
    struct MalH2Event *next;
} MalH2Event;

typedef struct MalH2Session MalH2Session;

typedef struct MalH2Options {
    bool server;
    /* DATA events point into the bytes given to mal_h2_session_receive instead of
     * owning a copy. They stay valid until the next receive or the session is freed,
     * so the consumer drains every event before either. */
    bool borrow_data;
    /* Settings advertised in the connection preface. */
    MalH2Settings settings;
    /* The connection-level receive window to grant at start; at least 65535. */
    u32 connection_window;
    /* Upper bound on a received header block before decoding, in bytes. */
    u32 max_header_block;
    /* The header list limit enforced until SETTINGS advertise one. A longer list
     * is refused per stream; peers see no limit, as with Node's default. */
    u32 max_header_list;
    /* Fields a received header block may carry; more reset the stream with
     * ENHANCE_YOUR_CALM (Node's maxHeaderListPairs). */
    u32 max_header_fields;
    /* Entries a received SETTINGS frame may carry (Node's maxSettings). */
    u32 max_settings;
    /* Invalid frames tolerated over the session's lifetime: stream errors the peer
     * caused, streams refused past the advertised limit and empty DATA frames without
     * END_STREAM. As in Node (maxSessionInvalidFrames), the session fails on the
     * second frame past it. */
    u32 max_invalid_frames;
    /* Consecutive new streams rejected for want of memory before the session fails
     * (Node's maxSessionRejectedStreams); the first past it fails the session. */
    u32 max_rejected_streams;
    /* Bytes the session may hold before it rejects new peer streams with
     * ENHANCE_YOUR_CALM (Node's maxSessionMemory): its streams, HPACK tables and
     * output the transport has not taken. Existing streams may still exceed it. */
    u64 max_memory;
    /* A server's budget of resets that close a peer's streams: a burst and its
     * refill per second (Node's streamResetBurst and streamResetRate). */
    u32 reset_burst;
    u32 reset_rate;
} MalH2Options;

MalH2Options mal_h2_default_options(bool server);

/* Queues the connection preface (client magic) and initial SETTINGS. */
MalH2Session *mal_h2_session_new(const MalH2Options *options);
void mal_h2_session_free(MalH2Session *session);

/* Parses `bytes`, queuing events and any automatic responses (SETTINGS and PING
 * acknowledgements, WINDOW_UPDATE). Returns false after a connection error. */
bool mal_h2_session_receive(MalH2Session *session, const byte *bytes, usize length);

/* The next queued event, owned by the caller (free with mal_h2_event_free). */
MalH2Event *mal_h2_session_next_event(MalH2Session *session);
void mal_h2_event_free(MalH2Event *event);

/* Bytes waiting for the transport. Report what was written with
 * mal_h2_session_wrote; the pointer stays valid until then or the next submit. */
const byte *mal_h2_session_output(MalH2Session *session, usize *length);
void mal_h2_session_wrote(MalH2Session *session, usize length);
/* Takes every waiting byte as a malloc'd block the caller frees, marking it written.
 * Null when nothing waits or memory runs out. */
byte *mal_h2_session_take_output(MalH2Session *session, usize *length);
usize mal_h2_session_output_pending(const MalH2Session *session);

/* Whether a new stream can be opened now: no GOAWAY either way, the peer's
 * concurrency limit has room, and stream identifiers remain. A client counts the
 * limit as one stream until the peer's SETTINGS arrive. */
bool mal_h2_session_can_open_stream(const MalH2Session *session);
/* Client: opens the next stream with a request head. */
bool mal_h2_session_submit_request(
    MalH2Session *session, const MalH2Field *fields, usize count, bool end_stream, u32 *stream_id);
/* A response head, an informational head, or trailers (with end_stream). */
bool mal_h2_session_submit_headers(
    MalH2Session *session, u32 stream_id, const MalH2Field *fields, usize count, bool end_stream);
/* Server: reserves a pushed stream on behalf of `parent_id`. */
bool mal_h2_session_submit_push_promise(
    MalH2Session *session, u32 parent_id, const MalH2Field *fields, usize count, u32 *promised_id);
/* Frames as much of `bytes` as flow control allows and returns the count, or -1
 * when the stream cannot send. END_STREAM is set only once all bytes fit. */
i64 mal_h2_session_submit_data(
    MalH2Session *session, u32 stream_id, const byte *bytes, usize length, bool end_stream);
/* Resets a stream without an event; frames that arrive later are discarded. */
void mal_h2_session_submit_reset(MalH2Session *session, u32 stream_id, u32 error_code);
bool mal_h2_session_submit_settings(
    MalH2Session *session, const MalH2Settings *settings, MalH2SettingsMask mask);
bool mal_h2_session_submit_ping(MalH2Session *session, const byte payload[8]);
/* Graceful shutdown: no new peer streams beyond those already received. */
bool mal_h2_session_submit_goaway(
    MalH2Session *session, u32 error_code, const byte *debug, usize debug_length);
/* Returns stream receive credit for `length` consumed DATA bytes of `stream_id`. */
void mal_h2_session_consume(MalH2Session *session, u32 stream_id, usize length);
/* Grows the connection receive window to `window` (never shrinks it). */
void mal_h2_session_set_connection_window(MalH2Session *session, u32 window);

const MalH2Settings *mal_h2_session_remote_settings(const MalH2Session *session);
const MalH2Settings *mal_h2_session_local_settings(const MalH2Session *session);
/* Send credit for a stream, bounded by the connection window; -1 if unknown. */
i64 mal_h2_session_send_window(const MalH2Session *session, u32 stream_id);
i64 mal_h2_session_connection_send_window(const MalH2Session *session);
i64 mal_h2_session_connection_receive_window(const MalH2Session *session);
bool mal_h2_session_stream_exists(const MalH2Session *session, u32 stream_id);
/* Whether the stream can still send (not half-closed local, closed or reset). */
bool mal_h2_session_stream_writable(const MalH2Session *session, u32 stream_id);
usize mal_h2_session_open_streams(const MalH2Session *session);
bool mal_h2_session_goaway_received(const MalH2Session *session);
bool mal_h2_session_goaway_sent(const MalH2Session *session);
bool mal_h2_session_failed(const MalH2Session *session);
u32 mal_h2_session_last_peer_stream(const MalH2Session *session);

/* HPACK on its own, for tests and for HTTP/2 settings headers. */
typedef struct MalHpackDecoder MalHpackDecoder;
typedef struct MalHpackEncoder MalHpackEncoder;
MalHpackDecoder *mal_hpack_decoder_new(u32 max_table_size);
void mal_hpack_decoder_free(MalHpackDecoder *decoder);
/* Decodes a whole header block into one owned allocation (free `*fields`).
 * Returns false on a compression error. A list over `max_list_size` still
 * decodes, to keep the table in sync, and sets `*oversized`. */
bool mal_hpack_decode(MalHpackDecoder *decoder, const byte *block, usize length, u32 max_list_size,
    MalH2Field **fields, usize *count, bool *oversized);
MalHpackEncoder *mal_hpack_encoder_new(u32 max_table_size);
void mal_hpack_encoder_free(MalHpackEncoder *encoder);
/* Applies the peer's SETTINGS_HEADER_TABLE_SIZE before the next block. */
void mal_hpack_encoder_set_max_table_size(MalHpackEncoder *encoder, u32 table_size);
/* Appends the encoded block to `*out` (realloc-grown). */
bool mal_hpack_encode(MalHpackEncoder *encoder, const MalH2Field *fields, usize count,
    byte **out, usize *length, usize *capacity);
