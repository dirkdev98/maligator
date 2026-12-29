#pragma once

#include "./defaults.h"
#include "llhttp.h"

/* Node's default --max-http-header-size. A head's start-line target or status text,
 * field names and values share this one byte budget, as in Node, so neither a field
 * size nor a field count needs a separate ceiling. */
#define MAL_HTTP_CODEC_DEFAULT_HEADER_SIZE (16 * 1024)
#define MAL_HTTP_CODEC_BODY_MAX (64 * 1024)
/*
 * Keep realistic request heads allocation-free without baking the budget into every
 * request allocation. Both buffers spill geometrically within the budget, so larger
 * proxy/browser requests remain first-class.
 */
#define MAL_HTTP_CODEC_INLINE_FIELDS 16
#define MAL_HTTP_CODEC_INLINE_ARENA 1024

typedef struct MalHttpCodecField {
    usize name_offset;
    usize name_length;
    usize value_offset;
    usize value_length;
} MalHttpCodecField;

typedef struct MalHttpCodecHead {
    byte *arena;
    MalHttpCodecField *fields;
    usize arena_length;
    usize arena_capacity;
    usize field_count;
    usize field_capacity;
    usize method_offset;
    usize method_length;
    usize target_offset;
    usize target_length;
    usize status_offset;
    usize status_length;
    i64 content_length;
    int status_code;
    int major_version;
    int minor_version;
    bool chunked;
    bool keep_alive;
    bool upgrade;
    MalHttpCodecField inline_fields[MAL_HTTP_CODEC_INLINE_FIELDS];
    byte inline_arena[MAL_HTTP_CODEC_INLINE_ARENA];
} MalHttpCodecHead;

typedef enum MalHttpCodecEventKind {
    MAL_HTTP_CODEC_EVENT_NONE = 0,
    MAL_HTTP_CODEC_EVENT_HEAD,
    MAL_HTTP_CODEC_EVENT_BODY,
    MAL_HTTP_CODEC_EVENT_COMPLETE,
} MalHttpCodecEventKind;

typedef enum MalHttpCodecResult {
    MAL_HTTP_CODEC_OK = 0,
    MAL_HTTP_CODEC_EVENT,
    MAL_HTTP_CODEC_ERROR,
} MalHttpCodecResult;

typedef struct MalHttpCodec {
    llhttp_t parser;
    llhttp_settings_t settings;
    MalHttpCodecHead *head;
    MalHttpCodecHead *event_head;
    /* A consumed head kept for the next message on this connection. */
    MalHttpCodecHead *spare_head;
    /* The fields after a complete chunked body, until taken or the next message begins. */
    MalHttpCodecHead *trailers;
    byte *event_body;
    usize event_body_length;
    usize event_body_capacity;
    /* The end of the input the parser is executing, which bounds the body it can report. */
    const char *input_end;
    MalHttpCodecEventKind event;
    bool paused;
    bool complete_pending;
    /* The head is complete, so any further field is a trailer. */
    bool in_trailers;
    bool skip_header_bytes;
    bool header_name_open;
    bool skip_body;
    usize chunk_extensions_length;
    /* The request failed on Node's chunk-extension limit, which Node answers with 413. */
    bool chunk_extensions_overflow;
    usize max_header_size;
    usize max_header_fields;
    usize header_bytes;
    /* The head or trailers reached the header budget, or the head exceeded its field
     * count, which Node answers with 431. */
    bool header_overflow;
} MalHttpCodec;

bool mal_http_codec_init(MalHttpCodec *codec, llhttp_type_t type);
void mal_http_codec_set_skip_body(MalHttpCodec *codec, bool skip_body);
/* Zero selects the default budget. Applies from the next header bytes parsed. */
void mal_http_codec_set_max_header_size(MalHttpCodec *codec, usize bytes);
/* Fields a head may carry, as Node's maxHeadersCount; SIZE_MAX, the default, leaves
 * only the byte budget. */
void mal_http_codec_set_max_header_fields(MalHttpCodec *codec, usize fields);
void mal_http_codec_free(MalHttpCodec *codec);

/* Execute at most one bounded input slice. `consumed` is always relative to the
 * supplied slice. An event remains owned by the codec until taken or cleared. */
MalHttpCodecResult mal_http_codec_execute(
    MalHttpCodec *codec, const byte *bytes, usize length, usize *consumed);
MalHttpCodecResult mal_http_codec_finish(MalHttpCodec *codec);

/* A failed parse as Node's parser binding reports it: the llhttp error name, or
 * the code of the limit that stopped the parse, llhttp's reason, and where in the
 * last input it stopped. The position can point into input since released. */
typedef struct MalHttpCodecError {
    const char *code;
    const char *reason;
    const byte *position;
} MalHttpCodecError;
MalHttpCodecError mal_http_codec_error(const MalHttpCodec *codec);

MalHttpCodecEventKind mal_http_codec_event(const MalHttpCodec *codec);
MalHttpCodecHead *mal_http_codec_take_head(MalHttpCodec *codec);
typedef struct MalHttpCodecBody {
    byte *bytes;
    usize length;
    usize capacity;
} MalHttpCodecBody;

/* Transfers a BODY event's buffer. Only length bytes have been initialized. */
MalHttpCodecBody mal_http_codec_take_body(MalHttpCodec *codec);
/* The trailers of the message whose COMPLETE event is or was the last event, as a head with
 * fields only, or null without any. The caller frees or releases it. */
MalHttpCodecHead *mal_http_codec_take_trailers(MalHttpCodec *codec);
void mal_http_codec_clear_event(MalHttpCodec *codec);

typedef enum MalHttpExpectation {
    MAL_HTTP_EXPECT_NONE = 0,
    MAL_HTTP_EXPECT_CONTINUE,
    MAL_HTTP_EXPECT_OTHER,
} MalHttpExpectation;

/* What a request head's Expect fields ask of the server. Only HTTP/1.1 carries
 * expectations; an HTTP/1.0 client cannot receive the interim answer. The match is
 * Node's: a "100-continue" token, in any case, anywhere in the combined field value,
 * so any other value, an empty one included, is an expectation nobody can meet. */
MalHttpExpectation mal_http_codec_head_expectation(const MalHttpCodecHead *head);

/* Node's /(?:^|\W)token(?:$|\W)/i over one field value, with `token` in lower case.
 * Joining duplicate fields with ", " adds only non-word bytes, so matching each field
 * on its own is equivalent to matching the combined value. */
bool mal_http_value_has_token(const byte *value, usize length, const char *token);

/* Whether a response to this request may frame its body as chunks, Node's
 * useChunkedEncodingByDefault: an HTTP/1.1 request, or an older one whose TE field
 * names chunked. A response that may not and has no length is delimited by closing
 * the connection. */
bool mal_http_codec_head_chunked_by_default(const MalHttpCodecHead *head);

const byte *mal_http_codec_head_method(const MalHttpCodecHead *head);
const byte *mal_http_codec_head_target(const MalHttpCodecHead *head);
const byte *mal_http_codec_head_status(const MalHttpCodecHead *head);
const byte *mal_http_codec_field_name(
    const MalHttpCodecHead *head, const MalHttpCodecField *field);
const byte *mal_http_codec_field_value(
    const MalHttpCodecHead *head, const MalHttpCodecField *field);
void mal_http_codec_head_free(MalHttpCodecHead *head);
/* Free a taken head or keep it for the codec's next message. */
void mal_http_codec_release_head(MalHttpCodec *codec, MalHttpCodecHead *head);
