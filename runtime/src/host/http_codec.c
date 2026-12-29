#include "http_codec.h"

#include <stddef.h>
#include <stdlib.h>
#include <string.h>

#include "../perf_stats.h"

static_assert(LLHTTP_VERSION_MAJOR == 9 && LLHTTP_VERSION_MINOR == 4
                  && LLHTTP_VERSION_PATCH == 3,
              "update the pinned llhttp ABI assertion");
static_assert(sizeof(MalHttpCodecHead) <= 2048,
              "the HTTP head common case should remain below 2 KiB");

static MalHttpCodec *codec_from_parser(llhttp_t *parser) {
    return parser->data;
}

// The header budget bounds every append except the method name added at the end.
static bool codec_head_reserve(MalHttpCodec *codec, usize added) {
    if (codec->head == nullptr || codec->head->arena_length > SIZE_MAX - added) return false;
    usize required = codec->head->arena_length + added;
    if (required <= codec->head->arena_capacity) return true;
    usize capacity = codec->head->arena_capacity;
    while (capacity < required) {
        if (capacity > SIZE_MAX / 2) return false;
        capacity *= 2;
    }
    byte *arena;
    if (codec->head->arena == codec->head->inline_arena) {
        arena = malloc(capacity);
        if (arena != nullptr) {
            memcpy(arena, codec->head->inline_arena, codec->head->arena_length);
        }
    } else {
        arena = realloc(codec->head->arena, capacity);
    }
    if (arena == nullptr) return false;
    codec->head->arena = arena;
    codec->head->arena_capacity = capacity;
    MAL_PERF_COUNT(http_codec_arena_spills);
    return true;
}

static bool codec_fields_reserve(MalHttpCodecHead *head, usize required) {
    if (required <= head->field_capacity) return true;
    usize capacity = head->field_capacity;
    while (capacity < required) {
        if (capacity > SIZE_MAX / 2 / sizeof(MalHttpCodecField)) return false;
        capacity *= 2;
    }
    MalHttpCodecField *fields;
    if (head->fields == head->inline_fields) {
        fields = malloc(capacity * sizeof(*fields));
        if (fields != nullptr) {
            memcpy(fields, head->inline_fields,
                   head->field_count * sizeof(*fields));
        }
    } else {
        fields = realloc(head->fields, capacity * sizeof(*fields));
    }
    if (fields == nullptr) return false;
    head->fields = fields;
    head->field_capacity = capacity;
    MAL_PERF_COUNT(http_codec_field_spills);
    return true;
}

static __attribute__((noinline)) bool codec_head_append(
    MalHttpCodec *codec, const char *bytes, usize length, usize *offset) {
    if (!codec_head_reserve(codec, length)) return false;
    if (offset != nullptr) *offset = codec->head->arena_length;
    if (length > 0) {
        memcpy(codec->head->arena + codec->head->arena_length, bytes, length);
    }
    codec->head->arena_length += length;
    return true;
}

static int codec_fail(llhttp_t *parser, const char *reason) {
    llhttp_set_error_reason(parser, reason);
    return HPE_USER;
}

/* Node's TrackHeader: header bytes accumulate per message and fail once they reach
 * the budget. Trailers count from a fresh total after the head completes. */
static int codec_track_header(llhttp_t *parser, usize length) {
    MalHttpCodec *codec = codec_from_parser(parser);
    codec->header_bytes = length > SIZE_MAX - codec->header_bytes
        ? SIZE_MAX : codec->header_bytes + length;
    if (codec->header_bytes < codec->max_header_size) return 0;
    codec->header_overflow = true;
    return codec_fail(parser, "Header overflow");
}

static __attribute__((noinline)) bool codec_head_open(MalHttpCodec *codec) {
    codec->head = codec->spare_head;
    codec->spare_head = nullptr;
    if (codec->head == nullptr) {
        codec->head = malloc(sizeof(*codec->head));
        if (codec->head == nullptr) return false;
    }
    // The inline field and arena storage is only read up to its recorded lengths.
    memset(codec->head, 0, offsetof(MalHttpCodecHead, inline_fields));
    codec->head->arena = codec->head->inline_arena;
    codec->head->arena_capacity = MAL_HTTP_CODEC_INLINE_ARENA;
    codec->head->fields = codec->head->inline_fields;
    codec->head->field_capacity = MAL_HTTP_CODEC_INLINE_FIELDS;
    codec->head->content_length = -1;
    return true;
}

static int codec_message_begin(llhttp_t *parser) {
    MalHttpCodec *codec = codec_from_parser(parser);
    if (codec->head != nullptr || codec->event_head != nullptr) {
        return codec_fail(parser, "HTTP head was not consumed");
    }
    mal_http_codec_head_free(mal_http_codec_take_trailers(codec));
    if (!codec_head_open(codec)) return codec_fail(parser, "HTTP head allocation failed");
    codec->in_trailers = false;
    codec->skip_header_bytes = false;
    codec->header_name_open = false;
    codec->header_bytes = 0;
    return 0;
}

static int codec_url(llhttp_t *parser, const char *at, size_t length) {
    MalHttpCodec *codec = codec_from_parser(parser);
    MalHttpCodecHead *head = codec->head;
    if (head == nullptr) return codec_fail(parser, "HTTP URL without a head");
    int tracked = codec_track_header(parser, length);
    if (tracked != 0) return tracked;
    if (head->target_length == 0) head->target_offset = head->arena_length;
    if (!codec_head_append(codec, at, length, nullptr)) {
        return codec_fail(parser, "HTTP head exceeds its limit");
    }
    head->target_length += length;
    return 0;
}

static int codec_status(llhttp_t *parser, const char *at, size_t length) {
    MalHttpCodec *codec = codec_from_parser(parser);
    MalHttpCodecHead *head = codec->head;
    if (head == nullptr) return codec_fail(parser, "HTTP status without a head");
    int tracked = codec_track_header(parser, length);
    if (tracked != 0) return tracked;
    if (head->status_length == 0) head->status_offset = head->arena_length;
    if (!codec_head_append(codec, at, length, nullptr)) {
        return codec_fail(parser, "HTTP head exceeds its limit");
    }
    head->status_length += length;
    return 0;
}

static int codec_header_field(llhttp_t *parser, const char *at, size_t length) {
    MalHttpCodec *codec = codec_from_parser(parser);
    int tracked = codec_track_header(parser, length);
    if (tracked != 0) return tracked;
    if (codec->skip_header_bytes) return 0;
    if (codec->head == nullptr && !codec_head_open(codec)) {
        return codec_fail(parser, "HTTP trailer allocation failed");
    }
    MalHttpCodecHead *head = codec->head;
    if (!codec->header_name_open) {
        if (head->field_count >= codec->max_header_fields) {
            // The message has been accepted, so the limit drops trailers instead.
            if (codec->in_trailers) {
                codec->skip_header_bytes = true;
                return 0;
            }
            codec->header_overflow = true;
            return codec_fail(parser, "Header overflow");
        }
        if (!codec_fields_reserve(head, head->field_count + 1)) {
            return codec_fail(parser, "HTTP field allocation failed");
        }
        MalHttpCodecField *field = &head->fields[head->field_count++];
        *field = (MalHttpCodecField) { .name_offset = head->arena_length };
    }
    codec->header_name_open = true;
    MalHttpCodecField *field = &head->fields[head->field_count - 1];
    if (!codec_head_append(codec, at, length, nullptr)) {
        return codec_fail(parser, "HTTP head exceeds its limit");
    }
    field->name_length += length;
    return 0;
}

static int codec_header_field_complete(llhttp_t *parser) {
    MalHttpCodec *codec = codec_from_parser(parser);
    if (codec->header_name_open) {
        // An empty value reports no bytes of its own.
        MalHttpCodecHead *head = codec->head;
        head->fields[head->field_count - 1].value_offset = head->arena_length;
    }
    codec->header_name_open = false;
    return 0;
}

static int codec_header_value(llhttp_t *parser, const char *at, size_t length) {
    MalHttpCodec *codec = codec_from_parser(parser);
    int tracked = codec_track_header(parser, length);
    if (tracked != 0) return tracked;
    if (codec->skip_header_bytes) return 0;
    MalHttpCodecHead *head = codec->head;
    if (head == nullptr || head->field_count == 0) {
        return codec_fail(parser, "HTTP field value without a name");
    }
    MalHttpCodecField *field = &head->fields[head->field_count - 1];
    if (!codec_head_append(codec, at, length, nullptr)) {
        return codec_fail(parser, "HTTP head exceeds its limit");
    }
    field->value_length += length;
    return 0;
}

static int codec_headers_complete(llhttp_t *parser) {
    MalHttpCodec *codec = codec_from_parser(parser);
    codec->header_bytes = 0;
    codec->in_trailers = true;
    MalHttpCodecHead *head = codec->head;
    if (head == nullptr) return codec_fail(parser, "HTTP headers without a head");
    const char *method = llhttp_method_name((llhttp_method_t) parser->method);
    if (parser->type == HTTP_REQUEST) {
        if (method == nullptr
            || !codec_head_append(
                codec, method, strlen(method), &head->method_offset)) {
            return codec_fail(parser, "HTTP method allocation failed");
        }
        head->method_length = strlen(method);
    }
    head->status_code = parser->status_code;
    head->major_version = parser->http_major;
    head->minor_version = parser->http_minor;
    head->chunked = (parser->flags & F_CHUNKED) != 0;
    if ((parser->flags & F_CONTENT_LENGTH) != 0
        && parser->content_length > INT64_MAX) {
        return codec_fail(parser, "HTTP content length exceeds its limit");
    }
    head->content_length = (parser->flags & F_CONTENT_LENGTH) != 0
        ? (i64) parser->content_length : -1;
    head->upgrade = parser->upgrade != 0;
    if (parser->type == HTTP_RESPONSE && codec->skip_body) {
        parser->flags |= F_SKIPBODY;
    }
    head->keep_alive = llhttp_should_keep_alive(parser) != 0;
    codec->event_head = head;
    codec->head = nullptr;
    if (mal_perf_stats_enabled) {
        if (head->field_count > mal_perf_stats.http_codec_max_fields) {
            mal_perf_stats.http_codec_max_fields = head->field_count;
        }
        if (head->arena_length > mal_perf_stats.http_codec_max_head_bytes) {
            mal_perf_stats.http_codec_max_head_bytes = head->arena_length;
        }
    }
    codec->event = MAL_HTTP_CODEC_EVENT_HEAD;
    return HPE_PAUSED;
}

static int codec_body(llhttp_t *parser, const char *at, size_t length) {
    MalHttpCodec *codec = codec_from_parser(parser);
    if (length == 0) return 0;
    if (length > MAL_HTTP_CODEC_BODY_MAX
        || codec->event_body_length > MAL_HTTP_CODEC_BODY_MAX - length) {
        return codec_fail(parser, "HTTP body event exceeds its limit");
    }
    usize required = codec->event_body_length + length;
    if (required > codec->event_body_capacity) {
        // The rest of this input bounds the event, so one allocation holds it. The block
        // rounds up to a power of two: adopted chunks live until the next collection, and
        // exact sizes would spread them over many allocator size classes that cannot reuse
        // each other's freed memory.
        usize bound = codec->input_end == nullptr ? required
            : codec->event_body_length + (usize) (codec->input_end - at);
        usize capacity = bound <= 1 ? 1 : (usize) 1 << (64 - __builtin_clzll(bound - 1));
        byte *body = realloc(codec->event_body, capacity);
        if (body == nullptr) {
            return codec_fail(parser, "HTTP body allocation failed");
        }
        codec->event_body = body;
        codec->event_body_capacity = capacity;
    }
    memcpy(codec->event_body + codec->event_body_length, at, length);
    codec->event_body_length = required;
    return 0;
}

static int codec_message_complete(llhttp_t *parser) {
    MalHttpCodec *codec = codec_from_parser(parser);
    // Null without trailers: the message's own head left with its event.
    codec->trailers = codec->head;
    codec->head = nullptr;
    if (codec->event_body_length > 0) {
        codec->complete_pending = true;
    } else {
        codec->event = MAL_HTTP_CODEC_EVENT_COMPLETE;
    }
    return HPE_PAUSED;
}

// Node's kMaxChunkExtensionsSize (CVE-2024-22019): llhttp alone keeps reading extension bytes
// for as long as a peer sends them.
#define MAL_HTTP_CODEC_CHUNK_EXTENSIONS_MAX 16384

static int codec_chunk_extension(llhttp_t *parser, const char *at, size_t length) {
    (void) at;
    MalHttpCodec *codec = codec_from_parser(parser);
    codec->chunk_extensions_length += length;
    if (codec->chunk_extensions_length > MAL_HTTP_CODEC_CHUNK_EXTENSIONS_MAX) {
        codec->chunk_extensions_overflow = true;
        return codec_fail(parser, "Chunk extensions overflow");
    }
    return 0;
}

static int codec_chunk_header(llhttp_t *parser) {
    codec_from_parser(parser)->chunk_extensions_length = 0;
    return 0;
}

bool mal_http_codec_init(MalHttpCodec *codec, llhttp_type_t type) {
    if (codec == nullptr || (type != HTTP_REQUEST && type != HTTP_RESPONSE)) {
        return false;
    }
    memset(codec, 0, sizeof(*codec));
    llhttp_settings_init(&codec->settings);
    codec->settings.on_message_begin = codec_message_begin;
    codec->settings.on_url = codec_url;
    codec->settings.on_status = codec_status;
    codec->settings.on_header_field = codec_header_field;
    codec->settings.on_header_field_complete = codec_header_field_complete;
    codec->settings.on_header_value = codec_header_value;
    codec->settings.on_headers_complete = codec_headers_complete;
    codec->settings.on_body = codec_body;
    codec->settings.on_message_complete = codec_message_complete;
    codec->settings.on_chunk_extension_name = codec_chunk_extension;
    codec->settings.on_chunk_extension_value = codec_chunk_extension;
    codec->settings.on_chunk_header = codec_chunk_header;
    llhttp_init(&codec->parser, type, &codec->settings);
    codec->parser.data = codec;
    codec->max_header_size = MAL_HTTP_CODEC_DEFAULT_HEADER_SIZE;
    codec->max_header_fields = SIZE_MAX;
    return true;
}

void mal_http_codec_set_max_header_fields(MalHttpCodec *codec, usize fields) {
    codec->max_header_fields = fields;
}

void mal_http_codec_set_max_header_size(MalHttpCodec *codec, usize bytes) {
    codec->max_header_size = bytes == 0 ? MAL_HTTP_CODEC_DEFAULT_HEADER_SIZE : bytes;
}

void mal_http_codec_set_skip_body(MalHttpCodec *codec, bool skip_body) {
    if (codec != nullptr) codec->skip_body = skip_body;
}

void mal_http_codec_head_free(MalHttpCodecHead *head) {
    if (head == nullptr) return;
    if (head->arena != head->inline_arena) free(head->arena);
    if (head->fields != head->inline_fields) free(head->fields);
    free(head);
}

void mal_http_codec_release_head(MalHttpCodec *codec, MalHttpCodecHead *head) {
    if (head == nullptr) return;
    if (codec->spare_head != nullptr) {
        mal_http_codec_head_free(head);
        return;
    }
    // Spilled storage is per message; the spare keeps only the inline capacity.
    if (head->arena != head->inline_arena) free(head->arena);
    if (head->fields != head->inline_fields) free(head->fields);
    codec->spare_head = head;
}

void mal_http_codec_free(MalHttpCodec *codec) {
    if (codec == nullptr) return;
    mal_http_codec_head_free(codec->head);
    mal_http_codec_head_free(codec->event_head);
    mal_http_codec_head_free(codec->trailers);
    free(codec->spare_head);
    free(codec->event_body);
    memset(codec, 0, sizeof(*codec));
}

static MalHttpCodecResult codec_publish_result(
    MalHttpCodec *codec, llhttp_errno_t error,
    const byte *bytes, usize length, usize *consumed) {
    if (error == HPE_PAUSED) {
        const char *position = llhttp_get_error_pos(&codec->parser);
        *consumed = position == nullptr ? length : (usize) (position - (const char *) bytes);
        codec->paused = true;
    } else if (error != HPE_OK) {
        // Body bytes parsed before the error reach the caller first, as they would
        // have with any shorter read; llhttp keeps its error for the next execute.
        if (codec->event_body_length == 0) return MAL_HTTP_CODEC_ERROR;
        const char *position = llhttp_get_error_pos(&codec->parser);
        *consumed = position == nullptr ? 0 : (usize) (position - (const char *) bytes);
        codec->event = MAL_HTTP_CODEC_EVENT_BODY;
        return MAL_HTTP_CODEC_EVENT;
    } else {
        *consumed = length;
    }
    if (codec->event == MAL_HTTP_CODEC_EVENT_HEAD
        || codec->event == MAL_HTTP_CODEC_EVENT_COMPLETE) {
        return MAL_HTTP_CODEC_EVENT;
    }
    if (codec->event_body_length > 0) {
        codec->event = MAL_HTTP_CODEC_EVENT_BODY;
        return MAL_HTTP_CODEC_EVENT;
    }
    return MAL_HTTP_CODEC_OK;
}

MalHttpCodecResult mal_http_codec_execute(
    MalHttpCodec *codec, const byte *bytes, usize length, usize *consumed) {
    if (codec == nullptr || consumed == nullptr
        || (bytes == nullptr && length != 0)
        || codec->event != MAL_HTTP_CODEC_EVENT_NONE) {
        return MAL_HTTP_CODEC_ERROR;
    }
    *consumed = 0;
    if (codec->complete_pending) {
        codec->complete_pending = false;
        codec->event = MAL_HTTP_CODEC_EVENT_COMPLETE;
        return MAL_HTTP_CODEC_EVENT;
    }
    if (length > MAL_HTTP_CODEC_BODY_MAX) length = MAL_HTTP_CODEC_BODY_MAX;
    if (codec->paused) {
        llhttp_resume(&codec->parser);
        codec->paused = false;
    }
    const char *input = length == 0 ? "" : (const char *) bytes;
    codec->input_end = input + length;
    llhttp_errno_t error = llhttp_execute(&codec->parser, input, length);
    codec->input_end = nullptr;
    return codec_publish_result(
        codec, error, (const byte *) input, length, consumed);
}

MalHttpCodecResult mal_http_codec_finish(MalHttpCodec *codec) {
    if (codec == nullptr || codec->event != MAL_HTTP_CODEC_EVENT_NONE) {
        return MAL_HTTP_CODEC_ERROR;
    }
    if (codec->complete_pending) {
        codec->complete_pending = false;
        codec->event = MAL_HTTP_CODEC_EVENT_COMPLETE;
        return MAL_HTTP_CODEC_EVENT;
    }
    if (codec->paused) {
        llhttp_resume(&codec->parser);
        codec->paused = false;
    }
    llhttp_errno_t error = llhttp_finish(&codec->parser);
    if (error != HPE_OK && error != HPE_PAUSED) return MAL_HTTP_CODEC_ERROR;
    if (error == HPE_PAUSED) codec->paused = true;
    if (codec->event_body_length > 0) codec->event = MAL_HTTP_CODEC_EVENT_BODY;
    return codec->event == MAL_HTTP_CODEC_EVENT_NONE
        ? MAL_HTTP_CODEC_OK : MAL_HTTP_CODEC_EVENT;
}

MalHttpCodecError mal_http_codec_error(const MalHttpCodec *codec) {
    llhttp_errno_t error = llhttp_get_errno(&codec->parser);
    const char *reason = llhttp_get_error_reason(&codec->parser);
    return (MalHttpCodecError) {
        .code = codec->header_overflow ? "HPE_HEADER_OVERFLOW"
            : codec->chunk_extensions_overflow ? "HPE_CHUNK_EXTENSIONS_OVERFLOW"
            : llhttp_errno_name(error),
        .reason = reason == nullptr ? "" : reason,
        .position = (const byte *) llhttp_get_error_pos(&codec->parser),
    };
}

MalHttpCodecEventKind mal_http_codec_event(const MalHttpCodec *codec) {
    return codec == nullptr ? MAL_HTTP_CODEC_EVENT_NONE : codec->event;
}

MalHttpCodecHead *mal_http_codec_take_head(MalHttpCodec *codec) {
    if (codec == nullptr || codec->event != MAL_HTTP_CODEC_EVENT_HEAD) return nullptr;
    MalHttpCodecHead *head = codec->event_head;
    codec->event_head = nullptr;
    codec->event = MAL_HTTP_CODEC_EVENT_NONE;
    return head;
}

MalHttpCodecHead *mal_http_codec_take_trailers(MalHttpCodec *codec) {
    MalHttpCodecHead *trailers = codec->trailers;
    codec->trailers = nullptr;
    return trailers;
}

static inline __attribute__((always_inline)) byte *codec_take_body(
    MalHttpCodec *codec, usize *length, usize *capacity) {
    if (codec == nullptr || length == nullptr
        || codec->event != MAL_HTTP_CODEC_EVENT_BODY) {
        return nullptr;
    }
    byte *body = codec->event_body;
    *length = codec->event_body_length;
    // Consumers adopt the block as a chunk's backing store, which accounts only its length.
    // Rounding keeps a block within twice that; input after the body, such as a pipelined
    // message, can leave it larger.
    usize allocated = codec->event_body_capacity;
    if (allocated / 2 >= *length) {
        byte *fitted = realloc(body, *length);
        if (fitted != nullptr) {
            body = fitted;
            allocated = *length;
        }
    }
    if (capacity != nullptr) *capacity = allocated;
    codec->event_body = nullptr;
    codec->event_body_length = 0;
    codec->event_body_capacity = 0;
    codec->event = MAL_HTTP_CODEC_EVENT_NONE;
    return body;
}

byte *mal_http_codec_take_body(MalHttpCodec *codec, usize *length) {
    return codec_take_body(codec, length, nullptr);
}

byte *mal_http_codec_take_body_owned(MalHttpCodec *codec, usize *length, usize *capacity) {
    return codec_take_body(codec, length, capacity);
}

void mal_http_codec_clear_event(MalHttpCodec *codec) {
    if (codec == nullptr) return;
    if (codec->event == MAL_HTTP_CODEC_EVENT_HEAD) {
        mal_http_codec_head_free(codec->event_head);
        codec->event_head = nullptr;
    } else if (codec->event == MAL_HTTP_CODEC_EVENT_BODY) {
        free(codec->event_body);
        codec->event_body = nullptr;
        codec->event_body_length = 0;
        codec->event_body_capacity = 0;
    }
    codec->event = MAL_HTTP_CODEC_EVENT_NONE;
}

const byte *mal_http_codec_head_method(const MalHttpCodecHead *head) {
    return head == nullptr ? nullptr : head->arena + head->method_offset;
}

const byte *mal_http_codec_head_target(const MalHttpCodecHead *head) {
    return head == nullptr ? nullptr : head->arena + head->target_offset;
}

static bool codec_ascii_word(byte c) {
    return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
        || c == '_';
}

bool mal_http_value_has_token(const byte *value, usize length, const char *token) {
    usize token_length = strlen(token);
    for (usize start = 0; start + token_length <= length; start++) {
        if (start > 0 && codec_ascii_word(value[start - 1])) continue;
        usize end = start + token_length;
        if (end < length && codec_ascii_word(value[end])) continue;
        usize i = 0;
        while (i < token_length) {
            byte c = value[start + i];
            if (c >= 'A' && c <= 'Z') c = (byte) (c + ('a' - 'A'));
            if (c != (byte) token[i]) break;
            i++;
        }
        if (i == token_length) return true;
    }
    return false;
}

/* `lower` is the field name in lower case. */
static bool codec_field_named(const MalHttpCodecHead *head, const MalHttpCodecField *field, const char *lower) {
    usize length = strlen(lower);
    if (field->name_length != length) return false;
    const byte *name = mal_http_codec_field_name(head, field);
    for (usize i = 0; i < length; i++) {
        if ((name[i] | 0x20) != (byte) lower[i]) return false;
    }
    return true;
}

MalHttpExpectation mal_http_codec_head_expectation(const MalHttpCodecHead *head) {
    if (head == nullptr || head->major_version != 1 || head->minor_version != 1) {
        return MAL_HTTP_EXPECT_NONE;
    }
    MalHttpExpectation expectation = MAL_HTTP_EXPECT_NONE;
    for (usize i = 0; i < head->field_count; i++) {
        const MalHttpCodecField *field = &head->fields[i];
        if (!codec_field_named(head, field, "expect")) continue;
        if (mal_http_value_has_token(mal_http_codec_field_value(head, field), field->value_length, "100-continue")) {
            return MAL_HTTP_EXPECT_CONTINUE;
        }
        expectation = MAL_HTTP_EXPECT_OTHER;
    }
    return expectation;
}

bool mal_http_codec_head_chunked_by_default(const MalHttpCodecHead *head) {
    if (head->major_version >= 1 && head->minor_version >= 1) return true;
    for (usize i = 0; i < head->field_count; i++) {
        const MalHttpCodecField *field = &head->fields[i];
        if (codec_field_named(head, field, "te")
            && mal_http_value_has_token(mal_http_codec_field_value(head, field), field->value_length, "chunked")) {
            return true;
        }
    }
    return false;
}

const byte *mal_http_codec_head_status(const MalHttpCodecHead *head) {
    return head == nullptr ? nullptr : head->arena + head->status_offset;
}

const byte *mal_http_codec_field_name(
    const MalHttpCodecHead *head, const MalHttpCodecField *field) {
    return head == nullptr || field == nullptr ? nullptr
        : head->arena + field->name_offset;
}

const byte *mal_http_codec_field_value(
    const MalHttpCodecHead *head, const MalHttpCodecField *field) {
    return head == nullptr || field == nullptr ? nullptr
        : head->arena + field->value_offset;
}
