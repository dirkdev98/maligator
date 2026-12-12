#include "maligator_http2.h"

#include <stdlib.h>
#include <string.h>

#include "array_buffer_object.h"
#include "function_object.h"
#include "gc.h"
#include "http2.h"
#include "intrinsics.h"
#include "node_buffer.h"
#include "node_net.h"
#include "vm_ops.h"

/*
 * `maligator:internal/http2` exposes the host's HTTP/2 session to `node:http2`,
 * which is written in TypeScript. Only bytes and numbers cross the boundary:
 * header lists and events travel as small length-prefixed records that the
 * TypeScript side encodes and decodes, which keeps the binding free of object
 * marshalling. Sessions live in a per-isolate table and are addressed by id;
 * `node:http2` closes each one when its socket closes.
 */

enum {
    H2_SUBMIT_REQUEST = 1,
    H2_SUBMIT_HEADERS,
    H2_SUBMIT_PUSH,
    H2_SUBMIT_DATA,
    H2_SUBMIT_RESET,
    H2_SUBMIT_SETTINGS,
    H2_SUBMIT_PING,
    H2_SUBMIT_GOAWAY,
    H2_SUBMIT_CONSUME,
    H2_SUBMIT_WINDOW,
};

enum {
    H2_QUERY_SEND_WINDOW = 1,
    H2_QUERY_CONNECTION_SEND_WINDOW,
    H2_QUERY_CONNECTION_RECEIVE_WINDOW,
    H2_QUERY_CAN_OPEN,
    H2_QUERY_WRITABLE,
    H2_QUERY_OUTPUT_PENDING,
    H2_QUERY_LAST_PEER_STREAM,
    H2_QUERY_GOAWAY_RECEIVED,
    H2_QUERY_OPEN_STREAMS,
    H2_QUERY_STREAM_EXISTS,
    H2_QUERY_FAILED,
};

/* The session limits `open` takes as a Uint32Array, in this order. */
enum {
    H2_LIMIT_HEADER_FIELDS,
    H2_LIMIT_SETTINGS,
    H2_LIMIT_INVALID_FRAMES,
    H2_LIMIT_REJECTED_STREAMS,
    /* In millions of bytes, as Node's maxSessionMemory. */
    H2_LIMIT_MEMORY,
    H2_LIMIT_RESET_BURST,
    H2_LIMIT_RESET_RATE,
    H2_LIMIT_COUNT,
};

typedef struct H2Slot {
    MalH2Session *session;
    /* The transport's chunks are fresh buffers that nothing writes again, so DATA
     * records may point into them instead of carrying copies. */
    bool views_received;
} H2Slot;

static MAL_ISOLATE_LOCAL H2Slot *h2_sessions;
static MAL_ISOLATE_LOCAL usize h2_session_capacity;

static i64 h2_integer(MalValue value) {
    if (mal_value_is_int32(value)) return mal_value_to_i32(value);
    if (mal_value_is_f64(value)) {
        f64 number = mal_value_to_f64(value);
        return number == number && number > -9.0e15 && number < 9.0e15 ? (i64) number : 0;
    }
    return mal_value_is_boolean(value) && mal_value_is_truthy(value);
}

static MalValue h2_argument(const MalValue *args, i32 argc, i32 index) {
    return index < argc ? args[index] : mal_value_new_undefined();
}

static H2Slot *h2_slot(const MalValue *args, i32 argc) {
    i64 id = h2_integer(h2_argument(args, argc, 0));
    return id > 0 && (usize) id <= h2_session_capacity ? &h2_sessions[id - 1] : nullptr;
}

static MalH2Session *h2_session(const MalValue *args, i32 argc) {
    H2Slot *slot = h2_slot(args, argc);
    return slot == nullptr ? nullptr : slot->session;
}

static bool h2_bytes(MalValue value, MalBufferSourceSpan *span) {
    return (mal_value_is_typed_array_object(value) || mal_value_is_data_view_object(value))
        && mal_buffer_source_span(value, span) == MAL_BUFFER_SOURCE_SPAN_OK;
}

/* Copies a buffer argument; `*length` is 0 and the result non-null for an absent one. */
static byte *h2_copy(MalValue value, usize *length) {
    MalBufferSourceSpan span;
    *length = 0;
    if (!h2_bytes(value, &span)) return malloc(1);
    byte *bytes = malloc(span.length == 0 ? 1 : span.length);
    if (bytes != nullptr) mal_buffer_source_span_read(&span, 0, bytes, span.length);
    *length = span.length;
    return bytes;
}

static u32 h2_read_u32(const byte *bytes) {
    return (u32) (u8) bytes[0] | (u32) (u8) bytes[1] << 8 | (u32) (u8) bytes[2] << 16 | (u32) (u8) bytes[3] << 24;
}

/* Packed settings as getPackedSettings writes them: 16-bit id, 32-bit value, big-endian. */
static bool h2_unpack_settings(const byte *bytes, usize length, MalH2Settings *settings, MalH2SettingsMask *mask) {
    if (length % 6 != 0) return false;
    *mask = 0;
    for (usize offset = 0; offset < length; offset += 6) {
        u16 id = (u16) ((u8) bytes[offset] << 8 | (u8) bytes[offset + 1]);
        u32 value = (u32) (u8) bytes[offset + 2] << 24 | (u32) (u8) bytes[offset + 3] << 16
            | (u32) (u8) bytes[offset + 4] << 8 | (u32) (u8) bytes[offset + 5];
        switch (id) {
            case MAL_H2_SETTING_HEADER_TABLE_SIZE: settings->header_table_size = value; break;
            case MAL_H2_SETTING_ENABLE_PUSH: settings->enable_push = value; break;
            case MAL_H2_SETTING_MAX_CONCURRENT_STREAMS: settings->max_concurrent_streams = value; break;
            case MAL_H2_SETTING_INITIAL_WINDOW_SIZE: settings->initial_window_size = value; break;
            case MAL_H2_SETTING_MAX_FRAME_SIZE: settings->max_frame_size = value; break;
            case MAL_H2_SETTING_MAX_HEADER_LIST_SIZE: settings->max_header_list_size = value; break;
            case MAL_H2_SETTING_ENABLE_CONNECT_PROTOCOL: settings->enable_connect_protocol = value; break;
            default: continue;
        }
        *mask |= 1u << id;
    }
    return true;
}

/* A header list record: u32 count, then per field u8 sensitive, u32 name length,
 * name, u32 value length, value, all little-endian. Fields borrow `bytes`. */
static MalH2Field *h2_decode_fields(const byte *bytes, usize length, usize *count) {
    if (length < 4) return nullptr;
    u32 fields_count = h2_read_u32(bytes);
    if (fields_count > length / 9) return nullptr;
    MalH2Field *fields = calloc(fields_count == 0 ? 1 : fields_count, sizeof(*fields));
    if (fields == nullptr) return nullptr;
    usize offset = 4;
    for (u32 i = 0; i < fields_count; i++) {
        if (length - offset < 5) goto malformed;
        fields[i].sensitive = bytes[offset] != 0;
        u32 name_length = h2_read_u32(bytes + offset + 1);
        offset += 5;
        if (length - offset < (usize) name_length + 4) goto malformed;
        fields[i].name = bytes + offset;
        fields[i].name_length = name_length;
        offset += name_length;
        u32 value_length = h2_read_u32(bytes + offset);
        offset += 4;
        if (length - offset < value_length) goto malformed;
        fields[i].value = bytes + offset;
        fields[i].value_length = value_length;
        offset += value_length;
    }
    *count = fields_count;
    return fields;
malformed:
    free(fields);
    return nullptr;
}

typedef struct H2Writer {
    byte *bytes;
    usize length;
    usize capacity;
    bool failed;
} H2Writer;

static bool h2_writer_reserve(H2Writer *writer, usize length) {
    if (writer->failed) return false;
    if (writer->capacity - writer->length >= length) return true;
    usize capacity = writer->capacity == 0 ? 256 : writer->capacity;
    while (capacity - writer->length < length) capacity *= 2;
    byte *grown = realloc(writer->bytes, capacity);
    if (grown == nullptr) {
        writer->failed = true;
        return false;
    }
    writer->bytes = grown;
    writer->capacity = capacity;
    return true;
}

static void h2_write(H2Writer *writer, const void *bytes, usize length) {
    if (length == 0 || !h2_writer_reserve(writer, length)) return;
    memcpy(writer->bytes + writer->length, bytes, length);
    writer->length += length;
}

static void h2_write_u32(H2Writer *writer, u32 value) {
    byte bytes[4] = {(byte) value, (byte) (value >> 8), (byte) (value >> 16), (byte) (value >> 24)};
    h2_write(writer, bytes, 4);
}

/* The kind of a DATA record whose payload is the u32 offset and u32 length of the
 * DATA in the bytes given to h2_receive, which script then views instead of a copy. */
enum { H2_RECORD_RECEIVED_DATA = 0x80 };

/* Where a borrowed DATA payload starts in `received`, or -1 when it lies elsewhere,
 * such as in the session's buffer for a frame that straddled two receives. */
static i64 h2_received_offset(const MalH2Event *event, const byte *received, usize received_length) {
    if (event->kind != MAL_H2_EVENT_DATA || !event->borrowed || received == nullptr) return -1;
    uintptr_t start = (uintptr_t) received;
    uintptr_t at = (uintptr_t) event->bytes;
    if (at < start || at - start > received_length || received_length - (at - start) < event->length) return -1;
    return (i64) (at - start);
}

/* An event record: u8 kind, u32 stream, u32 extra (promised stream, error code or
 * last stream), u8 end_stream, u32 payload length, payload. A header payload is
 * a header list record; an error's payload is its message. */
static void h2_encode_event(H2Writer *writer, const MalH2Event *event, const byte *received, usize received_length) {
    u32 extra = event->kind == MAL_H2_EVENT_PUSH_PROMISE ? event->promised_id : event->error_code;
    i64 offset = h2_received_offset(event, received, received_length);
    byte kind = offset >= 0 ? H2_RECORD_RECEIVED_DATA : (byte) event->kind;
    byte end = event->end_stream;
    h2_write(writer, &kind, 1);
    h2_write_u32(writer, event->stream_id);
    h2_write_u32(writer, extra);
    h2_write(writer, &end, 1);
    // The payload is written in place and its length patched in after it.
    usize length_at = writer->length;
    h2_write_u32(writer, 0);
    usize start = writer->length;
    if (event->kind == MAL_H2_EVENT_HEADERS || event->kind == MAL_H2_EVENT_PUSH_PROMISE) {
        h2_write_u32(writer, (u32) event->field_count);
        for (usize i = 0; i < event->field_count; i++) {
            const MalH2Field *field = &event->fields[i];
            byte sensitive = field->sensitive;
            h2_write(writer, &sensitive, 1);
            h2_write_u32(writer, field->name_length);
            h2_write(writer, field->name, field->name_length);
            h2_write_u32(writer, field->value_length);
            h2_write(writer, field->value, field->value_length);
        }
    } else if (event->kind == MAL_H2_EVENT_STREAM_ERROR || event->kind == MAL_H2_EVENT_CONNECTION_ERROR) {
        if (event->message != nullptr) h2_write(writer, event->message, strlen(event->message));
    } else if (offset >= 0) {
        h2_write_u32(writer, (u32) offset);
        h2_write_u32(writer, (u32) event->length);
    } else {
        h2_write(writer, event->bytes, event->length);
    }
    if (writer->failed) return;
    u32 length = (u32) (writer->length - start);
    byte *at = writer->bytes + length_at;
    at[0] = (byte) length, at[1] = (byte) (length >> 8), at[2] = (byte) (length >> 16), at[3] = (byte) (length >> 24);
}

static MalValue h2_buffer(MalVm *vm, byte *bytes, usize length) {
    if (bytes == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    return mal_node_buffer_from_owned_bytes(vm, bytes, length);
}

static MalValue h2_open(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) nt, (void) callee;
    bool server = mal_value_is_truthy(h2_argument(args, argc, 0));
    MalH2Options options = mal_h2_default_options(server);
    // h2_receive encodes every event before it returns, so DATA needs no copy of its own.
    options.borrow_data = true;
    usize length;
    byte *packed = h2_copy(h2_argument(args, argc, 1), &length);
    MalH2SettingsMask mask;
    bool valid = packed != nullptr && h2_unpack_settings(packed, length, &options.settings, &mask);
    free(packed);
    i64 window = h2_integer(h2_argument(args, argc, 2));
    if (window >= MAL_H2_DEFAULT_WINDOW && window <= MAL_H2_MAX_WINDOW) options.connection_window = (u32) window;
    byte *limits = h2_copy(h2_argument(args, argc, 3), &length);
    if (limits == nullptr) valid = false;
    else if (length == H2_LIMIT_COUNT * 4) {
        options.max_header_fields = h2_read_u32(limits + H2_LIMIT_HEADER_FIELDS * 4);
        options.max_settings = h2_read_u32(limits + H2_LIMIT_SETTINGS * 4);
        options.max_invalid_frames = h2_read_u32(limits + H2_LIMIT_INVALID_FRAMES * 4);
        options.max_rejected_streams = h2_read_u32(limits + H2_LIMIT_REJECTED_STREAMS * 4);
        options.max_memory = (u64) h2_read_u32(limits + H2_LIMIT_MEMORY * 4) * 1000000u;
        options.reset_burst = h2_read_u32(limits + H2_LIMIT_RESET_BURST * 4);
        options.reset_rate = h2_read_u32(limits + H2_LIMIT_RESET_RATE * 4);
    }
    free(limits);
    usize slot = 0;
    while (slot < h2_session_capacity && h2_sessions[slot].session != nullptr) slot++;
    if (valid && slot == h2_session_capacity) {
        usize capacity = h2_session_capacity == 0 ? 8 : h2_session_capacity * 2;
        H2Slot *grown = realloc(h2_sessions, capacity * sizeof(*grown));
        if (grown == nullptr) {
            mal_vm_throw_allocation_error(vm);
            return mal_value_new_undefined();
        }
        memset(grown + h2_session_capacity, 0, (capacity - h2_session_capacity) * sizeof(*grown));
        h2_sessions = grown;
        h2_session_capacity = capacity;
    }
    MalH2Session *session = valid ? mal_h2_session_new(&options) : nullptr;
    if (session == nullptr) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Failed to create an HTTP/2 session");
        return mal_value_new_undefined();
    }
    // A Duplex that script implements may write a chunk again once it pushed it, as a
    // pooled read buffer would; Node copies from such a stream too.
    MalValue transport = h2_argument(args, argc, 4);
    bool views_received = mal_node_net_reads_transport(transport);
    // DATA views keep each received chunk alive until script drops them, long after
    // parsing, so each read would otherwise land in memory gone cold since its last use.
    if (views_received) mal_node_net_copy_reads(transport);
    h2_sessions[slot] = (H2Slot) {
        .session = session,
        .views_received = views_received,
    };
    return mal_value_from_u32((u32) slot + 1);
}

static MalValue h2_close(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm, (void) self, (void) nt, (void) callee;
    H2Slot *slot = h2_slot(args, argc);
    if (slot != nullptr && slot->session != nullptr) {
        mal_h2_session_free(slot->session);
        *slot = (H2Slot) {0};
    }
    return mal_value_new_undefined();
}

/* Feeds received bytes and returns the queued events, or undefined when there are none. */
static MalValue h2_receive(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) nt, (void) callee;
    H2Slot *slot = h2_slot(args, argc);
    MalH2Session *session = slot == nullptr ? nullptr : slot->session;
    if (session == nullptr) return mal_value_new_undefined();
    MalBufferSourceSpan span;
    H2Writer writer = {0};
    // DATA events borrow the received bytes, which stay put until the loop below has
    // encoded them: no script runs meanwhile, so only a SharedArrayBuffer, which another
    // agent may write, needs a copy. DATA records then point into the caller's bytes
    // only when those stay put after this returns too: they are not shared, and the
    // transport never writes them again. Otherwise a view could change under the
    // stream's reader, so the records carry copies.
    byte *shared = nullptr;
    const byte *viewed = nullptr;
    if (h2_bytes(h2_argument(args, argc, 1), &span) && span.length > 0) {
        const byte *bytes = span.data;
        if (span.shared) {
            shared = malloc(span.length);
            if (shared == nullptr) {
                mal_vm_throw_allocation_error(vm);
                return mal_value_new_undefined();
            }
            mal_buffer_source_span_read(&span, 0, shared, span.length);
            bytes = shared;
        } else if (slot->views_received) {
            viewed = bytes;
        }
        (void) mal_h2_session_receive(session, bytes, span.length);
        // Mostly DATA, whose payloads copying records repeat.
        if (viewed == nullptr) (void) h2_writer_reserve(&writer, span.length + 256);
    }
    MalH2Event *event;
    while ((event = mal_h2_session_next_event(session)) != nullptr) {
        h2_encode_event(&writer, event, viewed, viewed == nullptr ? 0 : span.length);
        mal_h2_event_free(event);
    }
    free(shared);
    if (writer.length == 0 && !writer.failed) return mal_value_new_undefined();
    if (writer.failed) {
        free(writer.bytes);
        writer.bytes = nullptr;
    }
    return h2_buffer(vm, writer.bytes, writer.length);
}

static MalValue h2_output(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) nt, (void) callee;
    MalH2Session *session = h2_session(args, argc);
    usize length = 0;
    if (session == nullptr || mal_h2_session_output_pending(session) == 0) return mal_value_new_undefined();
    byte *output = mal_h2_session_take_output(session, &length);
    return h2_buffer(vm, output, length);
}

/* A DATA submission carries a cursor into the queued write, or -1 to end the stream.
 * Framing alone decides how far flow control allows the cursor to advance. */
static MalValue h2_submit_data(MalVm *vm, MalH2Session *session, u32 stream, i64 cursor, MalValue payload) {
    if (cursor < 0) return mal_value_from_f64(
        (f64) mal_h2_session_submit_data(session, stream, nullptr, 0, true));
    MalBufferSourceSpan span;
    if (!h2_bytes(payload, &span)) return mal_value_from_f64(
        (f64) mal_h2_session_submit_data(session, stream, nullptr, 0, false));
    if ((u64) cursor > span.length) return mal_value_from_i32(-1);
    usize offset = (usize) cursor;
    usize length = span.length - offset;
    if (!span.shared || length == 0) {
        const byte *bytes = length ? span.data + offset : nullptr;
        return mal_value_from_f64((f64) mal_h2_session_submit_data(
            session, stream, bytes, length, false));
    }
    // Shared input needs a private snapshot only of the part framing can send.
    if (!mal_h2_session_stream_writable(session, stream)) return mal_value_from_i32(-1);
    i64 window = mal_h2_session_send_window(session, stream);
    if (window <= 0) return mal_value_from_i32(0);
    if (length > (usize) window) length = (usize) window;
    byte *bytes = malloc(length);
    if (bytes == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    mal_buffer_source_span_read(&span, offset, bytes, length);
    i64 sent = mal_h2_session_submit_data(session, stream, bytes, length, false);
    free(bytes);
    return mal_value_from_f64((f64) sent);
}

static MalValue h2_submit(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) nt, (void) callee;
    MalH2Session *session = h2_session(args, argc);
    if (session == nullptr) return mal_value_from_i32(-1);
    i64 op = h2_integer(h2_argument(args, argc, 1));
    u32 stream = (u32) h2_integer(h2_argument(args, argc, 2));
    i64 flags = h2_integer(h2_argument(args, argc, 3));
    MalValue input = h2_argument(args, argc, 4);
    if (op == H2_SUBMIT_DATA) return h2_submit_data(vm, session, stream, flags, input);
    usize length;
    byte *payload = h2_copy(input, &length);
    if (payload == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return mal_value_new_undefined();
    }
    f64 result = -1;
    usize count = 0;
    MalH2Field *fields = nullptr;
    if (op == H2_SUBMIT_REQUEST || op == H2_SUBMIT_HEADERS || op == H2_SUBMIT_PUSH) {
        fields = h2_decode_fields(payload, length, &count);
        if (fields == nullptr) {
            free(payload);
            mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Malformed HTTP/2 header list");
            return mal_value_new_undefined();
        }
    }
    switch (op) {
        case H2_SUBMIT_REQUEST: {
            u32 id = 0;
            if (mal_h2_session_submit_request(session, fields, count, flags != 0, &id)) result = id;
            break;
        }
        case H2_SUBMIT_HEADERS:
            result = mal_h2_session_submit_headers(session, stream, fields, count, flags != 0) ? 0 : -1;
            break;
        case H2_SUBMIT_PUSH: {
            u32 id = 0;
            if (mal_h2_session_submit_push_promise(session, stream, fields, count, &id)) result = id;
            break;
        }
        case H2_SUBMIT_RESET:
            mal_h2_session_submit_reset(session, stream, (u32) flags);
            result = 0;
            break;
        case H2_SUBMIT_SETTINGS: {
            MalH2Settings settings = *mal_h2_session_local_settings(session);
            MalH2SettingsMask mask;
            if (h2_unpack_settings(payload, length, &settings, &mask)
                && mal_h2_session_submit_settings(session, &settings, mask))
                result = 0;
            break;
        }
        case H2_SUBMIT_PING:
            if (length == 8 && mal_h2_session_submit_ping(session, payload)) result = 0;
            break;
        case H2_SUBMIT_GOAWAY:
            if (mal_h2_session_submit_goaway(session, (u32) flags, payload, length)) result = 0;
            break;
        case H2_SUBMIT_CONSUME:
            if (flags > 0) mal_h2_session_consume(session, stream, (usize) flags);
            result = 0;
            break;
        case H2_SUBMIT_WINDOW:
            if (flags > 0 && flags <= MAL_H2_MAX_WINDOW) mal_h2_session_set_connection_window(session, (u32) flags);
            result = 0;
            break;
        default:
            break;
    }
    free(fields);
    free(payload);
    return mal_value_from_f64(result);
}

static MalValue h2_query(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) vm, (void) self, (void) nt, (void) callee;
    MalH2Session *session = h2_session(args, argc);
    if (session == nullptr) return mal_value_from_i32(-1);
    u32 stream = (u32) h2_integer(h2_argument(args, argc, 2));
    switch (h2_integer(h2_argument(args, argc, 1))) {
        case H2_QUERY_SEND_WINDOW: return mal_value_from_f64((f64) mal_h2_session_send_window(session, stream));
        case H2_QUERY_CONNECTION_SEND_WINDOW:
            return mal_value_from_f64((f64) mal_h2_session_connection_send_window(session));
        case H2_QUERY_CONNECTION_RECEIVE_WINDOW:
            return mal_value_from_f64((f64) mal_h2_session_connection_receive_window(session));
        case H2_QUERY_CAN_OPEN: return mal_value_from_i32(mal_h2_session_can_open_stream(session));
        case H2_QUERY_WRITABLE: return mal_value_from_i32(mal_h2_session_stream_writable(session, stream));
        case H2_QUERY_OUTPUT_PENDING: return mal_value_from_f64((f64) mal_h2_session_output_pending(session));
        case H2_QUERY_LAST_PEER_STREAM: return mal_value_from_u32(mal_h2_session_last_peer_stream(session));
        case H2_QUERY_GOAWAY_RECEIVED: return mal_value_from_i32(mal_h2_session_goaway_received(session));
        case H2_QUERY_OPEN_STREAMS: return mal_value_from_f64((f64) mal_h2_session_open_streams(session));
        case H2_QUERY_STREAM_EXISTS: return mal_value_from_i32(mal_h2_session_stream_exists(session, stream));
        case H2_QUERY_FAILED: return mal_value_from_i32(mal_h2_session_failed(session));
        default: return mal_value_from_i32(-1);
    }
}

/* The local or remote settings, packed like getPackedSettings. */
static MalValue h2_settings(MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self, (void) nt, (void) callee;
    MalH2Session *session = h2_session(args, argc);
    if (session == nullptr) return mal_value_new_undefined();
    const MalH2Settings *settings = mal_value_is_truthy(h2_argument(args, argc, 1))
        ? mal_h2_session_remote_settings(session) : mal_h2_session_local_settings(session);
    const u32 values[][2] = {
        {MAL_H2_SETTING_HEADER_TABLE_SIZE, settings->header_table_size},
        {MAL_H2_SETTING_ENABLE_PUSH, settings->enable_push},
        {MAL_H2_SETTING_MAX_CONCURRENT_STREAMS, settings->max_concurrent_streams},
        {MAL_H2_SETTING_INITIAL_WINDOW_SIZE, settings->initial_window_size},
        {MAL_H2_SETTING_MAX_FRAME_SIZE, settings->max_frame_size},
        {MAL_H2_SETTING_MAX_HEADER_LIST_SIZE, settings->max_header_list_size},
        {MAL_H2_SETTING_ENABLE_CONNECT_PROTOCOL, settings->enable_connect_protocol},
    };
    byte *packed = malloc(sizeof(values) / sizeof(values[0]) * 6);
    if (packed != nullptr) {
        for (usize i = 0; i < countof(values); i++) {
            byte *entry = packed + i * 6;
            entry[0] = (byte) (values[i][0] >> 8);
            entry[1] = (byte) values[i][0];
            for (u32 b = 0; b < 4; b++) entry[2 + b] = (byte) (values[i][1] >> (24 - 8 * b));
        }
    }
    return h2_buffer(vm, packed, countof(values) * 6);
}

void mal_host_install_maligator_internal_http2(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    (void) launch;
    static const struct {
        const char *name;
        i32 arity;
        MalNativeFunctionCallback callback;
    } bindings[] = {
        {"open", 5, h2_open}, {"close", 1, h2_close}, {"receive", 2, h2_receive}, {"output", 1, h2_output},
        {"submit", 5, h2_submit}, {"query", 3, h2_query}, {"settings", 2, h2_settings},
    };
    for (i32 i = 0; i < count; i++) {
        for (usize b = 0; b < countof(bindings); b++) {
            if (strcmp(slots[i].name, bindings[b].name) != 0) continue;
            vm->globals[slots[i].slot] = mal_value_from_native_function_object(
                mal_native_function_object_new_arity(&vm->heap,
                    mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
                    mal_intrinsic_ascii(vm, bindings[b].name), bindings[b].arity, bindings[b].callback));
        }
    }
}
