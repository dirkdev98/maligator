/* WHATWG WebSocket client (RFC 6455) over the host TCP/TLS connections, on the reactor. */
#include "web_websocket.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

#include "array_buffer_object.h"
#include "array_object.h"
#include "ascii.h"
#include "async_context.h"
#include "base64.h"
#include "dns.h"
#include <arpa/inet.h>
#include <netinet/in.h>
#include "builtin_data_view.h"
#include "entropy.h"
#include "function_object.h"
#include "gc.h"
#include "heap_string.h"
#include "host.h"
#include "intrinsics.h"
#include "node_module.h"
#include "mal_zlib.h"
#include "object.h"
#include "object_ops.h"
#include "tcp.h"
#include "utf8.h"
#include "value_ops.h"
#include "vm_ops.h"
#include "web_blob_object.h"
#include "web_events_message.h"
#include "web_events_object.h"
#include "web_host_timer.h"
#include "web_surface.h"

enum { WS_CONNECTING = 0, WS_OPEN = 1, WS_CLOSING = 2, WS_CLOSED = 3 };

enum {
    WS_MAX_HEADER = 16 * 1024,
    WS_MAX_MESSAGE = 128 * 1024 * 1024,
    WS_MAX_PENDING = 16 * 1024 * 1024,
    WS_MAX_PENDING_FRAMES = 16384,
    WS_MAX_WIRE_QUEUE = 17 * 1024 * 1024,
    WS_CORK_INITIAL = 4 * 1024,
    WS_CORK_LIMIT = 64 * 1024,
};

/* undici's dispatcher defaults: connectTimeout covers DNS, TCP and TLS, headersTimeout
 * the wait for the 101 response. */
#define WS_CONNECT_TIMEOUT_MS 10000
#define WS_HANDSHAKE_TIMEOUT_MS 300000

typedef struct WsBuffer {
    byte *data;
    usize length;
    usize capacity;
} WsBuffer;

/* Room for `extra` more bytes. An empty buffer takes exactly that much, so a message
 * that arrives as one frame is allocated once at its final size. */
static bool ws_reserve(WsBuffer *buffer, usize extra, usize limit) {
    if (extra > limit - buffer->length) return false;
    usize needed = buffer->length + extra;
    if (needed <= buffer->capacity) return true;
    usize capacity = buffer->capacity * 2;
    if (capacity > limit) capacity = limit;
    if (capacity < needed) capacity = needed;
    byte *grown = realloc(buffer->data, capacity);
    if (grown == nullptr) return false;
    buffer->data = grown;
    buffer->capacity = capacity;
    return true;
}

static bool ws_append(WsBuffer *buffer, const byte *data, usize length, usize limit) {
    if (!ws_reserve(buffer, length, limit)) return false;
    if (length != 0) memcpy(buffer->data + buffer->length, data, length);
    buffer->length += length;
    return true;
}

typedef struct MalWebSocket {
    MalVm *vm;
    MalValue receiver;
    MalAsyncContext *async_context;
    MalHostHandle operation;
    bool secure;
    /* The handle is a DNS lookup until the connect starts. */
    bool resolving;
    MalDnsResult *addresses;
    usize address_cursor[2];
    int preferred_family;
    usize next_family;
    char *server_name;
    char *request;
    usize request_length;
    char accept[29];
    char *protocols;
    bool handshake_done;
    byte *input;
    usize input_length;
    usize input_capacity;
    WsBuffer message;
    usize message_wire_length;
    /* Payload bytes of an uncompressed data frame still to arrive. They stream into
     * `message` as they are read, so the input buffer is empty meanwhile. */
    usize frame_remaining;
    bool frame_fin;
    bool compressed;
    u8 server_window;
    u8 client_window;
    bool server_no_takeover;
    bool client_no_takeover;
    MalZlibStream *inflater;
    MalZlibStream *deflater;
    /* Host writes not yet completed: a frame, or a batch of corked frames. */
    usize pending_frames;
    usize buffered;
    /* Frames sent while a read's messages are delivered, such as replies from onmessage, leave as
     * one write once delivery ends instead of a send each. `cork_payload` is their data payload,
     * which the batch's completion returns to bufferedAmount. */
    bool corked;
    WsBuffer cork;
    u64 cork_payload;
    u8 message_opcode;
    bool close_sent;
    bool close_received;
    u16 close_code;
    byte reason[123];
    usize reason_length;
    bool failed;
    MalTimer deadline;
    struct MalWebSocket *next;
} MalWebSocket;

static MAL_ISOLATE_LOCAL MalWebSocket *ws_list;
static MAL_ISOLATE_LOCAL bool ws_roots_installed;

static void ws_scan_roots(MalVm *vm, void *data) {
    (void) data;
    for (MalWebSocket *ws = ws_list; ws != nullptr; ws = ws->next) {
        if (ws->vm != vm) continue;
        mal_gc_mark_value(ws->receiver);
        mal_gc_mark_value(mal_async_internal_value((MalHeapHeader *) ws->async_context));
    }
}

/* SHA-1 (FIPS 180-4) for Sec-WebSocket-Accept only. */
static void ws_sha1(const byte *data, usize length, byte out[20]) {
    u32 h[5] = {0x67452301u, 0xEFCDAB89u, 0x98BADCFEu, 0x10325476u, 0xC3D2E1F0u};
    usize total = ((length + 8) / 64 + 1) * 64;
    byte *buffer = calloc(1, total);
    if (buffer == nullptr) { memset(out, 0, 20); return; }
    memcpy(buffer, data, length);
    buffer[length] = 0x80;
    u64 bits = (u64) length * 8;
    for (int i = 0; i < 8; i++) buffer[total - 1 - i] = (byte) (bits >> (8 * i));
    for (usize chunk = 0; chunk < total; chunk += 64) {
        u32 w[80];
        for (int i = 0; i < 16; i++) {
            const u8 *p = (const u8 *) buffer + chunk + i * 4;
            w[i] = (u32) p[0] << 24 | (u32) p[1] << 16 | (u32) p[2] << 8 | p[3];
        }
        for (int i = 16; i < 80; i++) {
            u32 v = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
            w[i] = v << 1 | v >> 31;
        }
        u32 a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
        for (int i = 0; i < 80; i++) {
            u32 f, k;
            if (i < 20) { f = (b & c) | (~b & d); k = 0x5A827999u; }
            else if (i < 40) { f = b ^ c ^ d; k = 0x6ED9EBA1u; }
            else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8F1BBCDCu; }
            else { f = b ^ c ^ d; k = 0xCA62C1D6u; }
            u32 t = (a << 5 | a >> 27) + f + e + k + w[i];
            e = d; d = c; c = b << 30 | b >> 2; b = a; a = t;
        }
        h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e;
    }
    free(buffer);
    for (int i = 0; i < 5; i++) {
        out[i * 4] = (byte) (h[i] >> 24);
        out[i * 4 + 1] = (byte) (h[i] >> 16);
        out[i * 4 + 2] = (byte) (h[i] >> 8);
        out[i * 4 + 3] = (byte) h[i];
    }
}

static MalWebSocket *ws_find(MalValue receiver) {
    for (MalWebSocket *ws = ws_list; ws != nullptr; ws = ws->next) {
        if (ws->receiver == receiver) return ws;
    }
    return nullptr;
}

static MalValue ws_slot(MalVm *vm, MalValue receiver, const char *name) {
    MalValue slots = mal_web_node_event_slots(receiver);
    if (!mal_value_is_object(slots)) return mal_value_new_undefined();
    MalPropertyLookup lookup = mal_object_get_own(mal_value_to_object(slots), mal_intrinsic_string_key(vm, (const byte *) name));
    return lookup.present ? lookup.desc.value : mal_value_new_undefined();
}

static void ws_set_slot(MalVm *vm, MalValue receiver, const char *name, MalValue value) {
    MalValue slots = mal_web_node_event_slots(receiver);
    if (mal_value_is_object(slots)) {
        mal_object_set(mal_value_to_object(slots), mal_intrinsic_string_key(vm, (const byte *) name), value);
    }
}

static MalValue ws_ascii(MalVm *vm, const char *text) {
    return mal_value_from_string(mal_string_from_utf8(&vm->heap, (const byte *) text, strlen(text)));
}

static void ws_dispatch(MalVm *vm, MalValue target, MalValue event) {
    if (!mal_value_is_object(event)) return;
    MalValue roots[] = {target, event, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_vm_get_property(vm, roots[0], mal_intrinsic_string_key(vm, (const byte *) "dispatchEvent"), &roots[2])) {
        (void) mal_vm_call_value(vm, roots[2], roots[0], &roots[1], 1);
    }
    mal_gc_unroot(&root);
}

static void ws_free(MalWebSocket *ws) {
    MalHost *host = mal_host(ws->vm);
    if (host != nullptr) mal_reactor_cancel_timer(&host->reactor, &ws->deadline);
    MalWebSocket **link = &ws_list;
    while (*link != nullptr && *link != ws) link = &(*link)->next;
    if (*link == ws) *link = ws->next;
    free(ws->server_name);
    free(ws->request);
    free(ws->protocols);
    free(ws->input);
    free(ws->message.data);
    free(ws->cork.data);
    mal_zlib_free(&ws->inflater);
    mal_zlib_free(&ws->deflater);
    mal_dns_result_release(ws->addresses);
    free(ws);
}

static void ws_cleanup(MalVm *vm) {
    for (MalWebSocket *ws = ws_list, *next; ws != nullptr; ws = next) {
        next = ws->next;
        if (ws->vm == vm) ws_free(ws);
    }
}

static usize ws_frame_size(usize length) {
    return 2 + (length < 126 ? 0 : length <= 0xffff ? 2 : 8) + 4 + length;
}

/* Writes the masked frame into `frame`, which holds `ws_frame_size(length)` bytes. */
static bool ws_encode_frame(byte *frame, u8 opcode, const byte *payload, usize length) {
    usize at = 0;
    frame[at++] = (byte) (0x80 | opcode);
    if (length < 126) {
        frame[at++] = (byte) (0x80 | length);
    } else if (length <= 0xffff) {
        frame[at++] = (byte) (0x80 | 126);
        frame[at++] = (byte) (length >> 8);
        frame[at++] = (byte) length;
    } else {
        frame[at++] = (byte) (0x80 | 127);
        for (int i = 7; i >= 0; i--) frame[at++] = (byte) ((u64) length >> (8 * i));
    }
    byte mask[4];
    if (mal_host_entropy(mask, sizeof mask) != 0) return false;
    memcpy(frame + at, mask, 4);
    at += 4;
    for (usize i = 0; i < length; i++) frame[at + i] = payload[i] ^ mask[i & 3];
    return true;
}

static bool ws_uncork(MalWebSocket *ws) {
    if (ws->cork.length == 0) return true;
    byte *batch = ws->cork.data;
    usize length = ws->cork.length;
    u64 token = ws->cork_payload + 1;
    ws->cork = (WsBuffer) {0};
    ws->cork_payload = 0;
    if (!mal_tcp_write_owned(mal_host(ws->vm), ws->operation, batch, length, token, nullptr)) {
        free(batch);
        return false;
    }
    ws->pending_frames++;
    return true;
}

/* `token` is 1 plus the payload that counts toward bufferedAmount, or UINT64_MAX for the close
 * frame, whose completion may cancel a failed connection. */
static bool ws_write_frame(MalWebSocket *ws, u8 opcode, const byte *payload, usize length, u64 token) {
    usize size = ws_frame_size(length);
    if (ws->pending_frames >= WS_MAX_PENDING_FRAMES && opcode != 0x8) return false;
    if (ws->corked && opcode != 0x8 && size <= WS_CORK_LIMIT - ws->cork.length) {
        if (ws->cork.capacity == 0 && !ws_reserve(&ws->cork, WS_CORK_INITIAL, WS_CORK_LIMIT)) return false;
        if (!ws_reserve(&ws->cork, size, WS_CORK_LIMIT)
            || !ws_encode_frame(ws->cork.data + ws->cork.length, opcode, payload, length)) {
            return false;
        }
        ws->cork.length += size;
        ws->cork_payload += token - 1;
        return true;
    }
    // Corked frames go first, so a close frame or an oversized one keeps its order.
    if (!ws_uncork(ws)) return false;
    byte *frame = malloc(size);
    if (frame == nullptr) return false;
    if (!ws_encode_frame(frame, opcode, payload, length)) {
        free(frame);
        return false;
    }
    if (!mal_tcp_write_owned(mal_host(ws->vm), ws->operation, frame, size, token, nullptr)) {
        free(frame);
        return false;
    }
    ws->pending_frames++;
    return true;
}

static bool ws_send_close(MalWebSocket *ws, u16 code, const byte *reason, usize reason_length) {
    if (ws->close_sent) return false;
    byte payload[125];
    usize length = 0;
    if (code != 0) {
        payload[0] = (byte) (code >> 8);
        payload[1] = (byte) code;
        if (reason_length != 0) memcpy(payload + 2, reason, reason_length);
        length = 2 + reason_length;
    }
    ws->close_sent = true;
    return ws_write_frame(ws, 0x8, payload, length, UINT64_MAX);
}

/* Fires close (after error when the connection failed) and releases the state. */
static void ws_finish(MalVm *vm, MalWebSocket *ws) {
    MalValue roots[] = {ws->receiver, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED, MAL_VALUE_UNDEFINED};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool clean = ws->close_sent && ws->close_received && !ws->failed;
    u16 code = clean ? ws->close_code : 1006;
    roots[2] = clean ? mal_value_from_string(mal_string_from_utf8(&vm->heap, ws->reason, ws->reason_length))
                            : ws_ascii(vm, "");
    bool failed = ws->failed;
    MalAsyncContext *context = ws->async_context;
    ws_set_slot(vm, roots[0], "bufferedAmount", mal_value_from_f64((f64) ws->buffered));
    ws_free(ws);
    ws_set_slot(vm, roots[0], "readyState", mal_value_from_i32(WS_CLOSED));
    MalAsyncContextScope scope;
    mal_async_context_scope_enter(vm, &scope, context);
    if (failed) {
        // undici reports a failed connection as an ErrorEvent carrying an empty TypeError.
        roots[1] = mal_web_node_event_new(vm, MAL_WEB_NODE_ERROR_EVENT, "error");
        if (mal_value_is_object(roots[1])) {
            roots[3] = ws_ascii(vm, "");
            MalCompletion error = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_TYPE_ERROR_CONSTRUCTOR], &roots[3], 1);
            roots[3] = error.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined() : error.value;
            mal_web_node_event_set(vm, roots[1], "message", ws_ascii(vm, ""));
            mal_web_node_event_set(vm, roots[1], "filename", ws_ascii(vm, ""));
            mal_web_node_event_set(vm, roots[1], "lineno", mal_value_from_i32(0));
            mal_web_node_event_set(vm, roots[1], "colno", mal_value_from_i32(0));
            mal_web_node_event_set(vm, roots[1], "error", roots[3]);
            ws_dispatch(vm, roots[0], roots[1]);
        }
    }
    roots[1] = mal_web_node_event_new(vm, MAL_WEB_NODE_CLOSE_EVENT, "close");
    if (mal_value_is_object(roots[1])) {
        mal_web_node_event_set(vm, roots[1], "wasClean", mal_value_new_boolean(clean));
        mal_web_node_event_set(vm, roots[1], "code", mal_value_from_i32(code));
        mal_web_node_event_set(vm, roots[1], "reason", roots[2]);
        ws_dispatch(vm, roots[0], roots[1]);
    }
    mal_async_context_scope_exit(vm, &scope);
    mal_gc_unroot(&root);
}

/* The connection's terminal task, which cancellation queues, fires the events. */
static void ws_fail(MalVm *vm, MalWebSocket *ws, u16 code) {
    if (ws->failed) return;
    ws->failed = true;
    ws_set_slot(vm, ws->receiver, "readyState", mal_value_from_i32(WS_CLOSING));
    if (code != 0 && ws->handshake_done && ws_send_close(ws, code, nullptr, 0)) return;
    if (ws->operation != 0) {
        (void) (ws->resolving ? mal_dns_cancel(mal_host(vm), ws->operation) : mal_tcp_cancel(mal_host(vm), ws->operation));
    }
}

static char *ws_trim(char *value) {
    value += strspn(value, " \t");
    usize length = strlen(value);
    while (length && (value[length - 1] == ' ' || value[length - 1] == '\t')) value[--length] = 0;
    return value;
}

static bool ws_negotiate_deflate(MalWebSocket *ws, char *extensions) {
    char *next = strchr(extensions, ';');
    if (next != nullptr) *next++ = 0;
    if (strcmp(ws_trim(extensions), "permessage-deflate") != 0) return false;
    while (next != nullptr) {
        char *parameter = next;
        next = strchr(parameter, ';');
        if (next != nullptr) *next++ = 0;
        char *value = strchr(parameter, '=');
        if (value != nullptr) *value++ = 0;
        parameter = ws_trim(parameter);
        if (strcmp(parameter, "server_no_context_takeover") == 0) {
            if (value != nullptr || ws->server_no_takeover) return false;
            ws->server_no_takeover = true;
        } else if (strcmp(parameter, "client_no_context_takeover") == 0) {
            if (value != nullptr || ws->client_no_takeover) return false;
            ws->client_no_takeover = true;
        } else {
            u8 *bits;
            if (strcmp(parameter, "server_max_window_bits") == 0) bits = &ws->server_window;
            else if (strcmp(parameter, "client_max_window_bits") == 0) bits = &ws->client_window;
            else return false;
            if (*bits || value == nullptr) return false;
            value = ws_trim(value);
            usize length = strlen(value);
            if (length >= 2 && value[0] == '"' && value[length - 1] == '"') {
                value[--length] = 0;
                value++;
                length--;
            }
            if (length == 1 && (*value == '8' || *value == '9')) *bits = (u8) (*value - '0');
            else if (length == 2 && value[0] == '1' && value[1] >= '0' && value[1] <= '5')
                *bits = (u8) (10 + value[1] - '0');
            else return false;
        }
    }
    if (!ws->server_window) ws->server_window = 15;
    if (!ws->client_window) ws->client_window = 15;
    return true;
}

static bool ws_token_listed(const char *list, const char *token) {
    usize length = strlen(token);
    for (const char *at = list; at != nullptr && *at != '\0';) {
        while (*at == ' ' || *at == '\t' || *at == ',') at++;
        const char *end = strchr(at, ',');
        usize part = end == nullptr ? strlen(at) : (usize) (end - at);
        while (part > 0 && (at[part - 1] == ' ' || at[part - 1] == '\t')) part--;
        if (part == length && strncasecmp(at, token, length) == 0) return true;
        at = end;
    }
    return false;
}

static bool ws_handshake(MalVm *vm, MalWebSocket *ws) {
    byte *end = nullptr;
    for (usize i = 0; i + 3 < ws->input_length; i++) {
        if (memcmp(ws->input + i, "\r\n\r\n", 4) == 0) { end = ws->input + i + 4; break; }
    }
    if (end == nullptr) {
        if (ws->input_length < WS_MAX_HEADER) return true;
        ws_fail(vm, ws, 0);
        return false;
    }
    usize head_length = (usize) (end - ws->input);
    char *head = malloc(head_length + 1);
    if (head == nullptr) { ws_fail(vm, ws, 0); return false; }
    memcpy(head, ws->input, head_length);
    head[head_length] = '\0';
    bool ok = head_length <= WS_MAX_HEADER && strlen(head) == head_length
        && strncmp(head, "HTTP/1.1 101", 12) == 0;
    bool upgrade = false, connection = false;
    char *accept = nullptr, *extensions = nullptr, *protocol = nullptr;
    char *line = strstr(head, "\r\n");
    while (ok && line != nullptr) {
        line += 2;
        if (*line == '\r') break;
        char *end_line = strstr(line, "\r\n");
        if (end_line == nullptr) { ok = false; break; }
        *end_line = 0;
        char *value = strchr(line, ':');
        if (value == nullptr) { ok = false; break; }
        *value++ = 0;
        char **field = nullptr;
        if (strcasecmp(line, "Upgrade") == 0) upgrade |= ws_token_listed(ws_trim(value), "websocket");
        else if (strcasecmp(line, "Connection") == 0) connection |= ws_token_listed(ws_trim(value), "upgrade");
        else if (strcasecmp(line, "Sec-WebSocket-Accept") == 0) field = &accept;
        else if (strcasecmp(line, "Sec-WebSocket-Extensions") == 0) field = &extensions;
        else if (strcasecmp(line, "Sec-WebSocket-Protocol") == 0) field = &protocol;
        if (field != nullptr) {
            if (*field != nullptr) { ok = false; break; }
            *field = ws_trim(value);
        }
        line = end_line;
    }
    ok = ok && upgrade && connection
        && accept && strcmp(accept, ws->accept) == 0
        && (protocol == nullptr || (ws->protocols && ws_token_listed(ws->protocols, protocol)));
    if (ok && extensions != nullptr) {
        char *parameters = strdup(extensions);
        ok = parameters != nullptr && ws_negotiate_deflate(ws, parameters);
        free(parameters);
        if (ok) ws_set_slot(vm, ws->receiver, "extensions", ws_ascii(vm, extensions));
    }
    if (!ok) { free(head); ws_fail(vm, ws, 0); return false; }
    memmove(ws->input, end, ws->input_length - head_length);
    ws->input_length -= head_length;
    ws->handshake_done = true;
    mal_reactor_cancel_timer(&mal_host(vm)->reactor, &ws->deadline);
    MalValue receiver = ws->receiver;
    MalRootSpan root;
    mal_gc_root(&root, &receiver, 1);
    ws_set_slot(vm, receiver, "readyState", mal_value_from_i32(WS_OPEN));
    if (protocol != nullptr) ws_set_slot(vm, receiver, "protocol", ws_ascii(vm, protocol));
    free(head);
    ws_dispatch(vm, receiver, mal_event_new(vm, "open", false));
    bool alive = ws_find(receiver) == ws;
    mal_gc_unroot(&root);
    return alive;
}

static void ws_deliver(MalVm *vm, MalWebSocket *ws, u8 opcode, WsBuffer *message) {
    byte *payload = message->data;
    usize length = message->length;
    MalValue roots[] = {ws->receiver, mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (opcode == 0x1) {
        bool had_error = false;
        MalUtf8DecodeStatus status;
        MalString *text = mal_string_from_utf8_report(&vm->heap, payload, length, &had_error, &status);
        if (text == nullptr || had_error) {
            mal_gc_unroot(&root);
            ws_fail(vm, ws, 1007);
            return;
        }
        roots[1] = mal_value_from_string(text);
    } else {
        if (!payload || message->capacity != length) payload = realloc(payload, length ? length : 1);
        if (payload == nullptr) { mal_gc_unroot(&root); ws_fail(vm, ws, 1011); return; }
        message->data = nullptr;
        roots[1] = mal_value_from_array_buffer_object(mal_array_buffer_object_adopt(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]), payload, (u32) length, true));
        MalValue type = ws_slot(vm, roots[0], "binaryType");
        if (!(mal_value_is_string(type) && mal_string_equals_ascii(mal_value_to_string(type), "arraybuffer"))) {
            roots[2] = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
            (void) mal_array_object_set(mal_value_to_array_object(roots[2]), mal_key_index(0), roots[1]);
            MalCompletion blob = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_BLOB_CONSTRUCTOR], &roots[2], 1);
            if (blob.kind != MAL_COMPLETION_THROW) roots[1] = blob.value;
        }
    }
    roots[3] = mal_web_node_event_new(vm, MAL_WEB_NODE_MESSAGE_EVENT, "message");
    if (mal_value_is_object(roots[3])) {
        mal_web_node_event_set(vm, roots[3], "data", roots[1]);
        MalValue origin = ws_slot(vm, roots[0], "origin");
        mal_web_node_event_set(vm, roots[3], "origin", origin);
        mal_web_node_event_set(vm, roots[3], "lastEventId", ws_ascii(vm, ""));
        ws_dispatch(vm, roots[0], roots[3]);
    }
    mal_gc_unroot(&root);
}

static const byte ws_sync_tail[] = {0, 0, (byte) 0xff, (byte) 0xff};

/* RFC 7692 omits the four trailing octets of a sync flush at each message boundary. */
static u16 ws_pump(MalZlibStream *stream, const byte *input, usize length, int flush,
    WsBuffer *output, usize limit) {
    u8 chunk[16384];
    for (;;) {
        usize consumed, produced;
        int status = mal_zlib_pump(stream, (const u8 *) input, length, chunk, sizeof chunk,
            flush, &consumed, &produced);
        if (status < 0) return 1007;
        if (!ws_append(output, (const byte *) chunk, produced, limit)) return 1009;
        if (consumed) input += consumed;
        length -= consumed;
        if (status == MAL_ZLIB_STATUS_STREAM_END) {
            /* BFINAL terminates this DEFLATE stream. Subsequent blocks start byte-aligned. */
            mal_zlib_reset(stream);
        }
        if (!length && status != MAL_ZLIB_STATUS_NEED_OUTPUT) return 0;
        if (!consumed && !produced) return 1007;
    }
}

static u16 ws_inflate(MalWebSocket *ws, const byte *payload, usize size, bool fin) {
    if (ws->inflater == nullptr && mal_zlib_create_raw_inflater(ws->server_window, &ws->inflater) < 0)
        return 1011;
    u16 code = ws_pump(ws->inflater, payload, size, 0, &ws->message, WS_MAX_MESSAGE);
    if (!code && fin) {
        code = ws_pump(ws->inflater, ws_sync_tail, sizeof ws_sync_tail, 0, &ws->message, WS_MAX_MESSAGE);
        if (ws->server_no_takeover) mal_zlib_reset(ws->inflater);
    }
    return code;
}

/* The code a close frame fails the connection with, or zero for a valid one. RFC 6455
 * section 7.4 leaves a peer the registered codes and 3000-4999; 1005 and 1006 only
 * stand in for a missing or abnormal close, and 1004 is reserved. */
static u16 ws_close_frame_failure(const u8 *payload, usize size) {
    if (size == 0) return 0;
    if (size == 1) return 1002;
    u16 code = (u16) (payload[0] << 8 | payload[1]);
    bool registered = code >= 1000 && code <= 1014 && code != 1004 && code != 1005 && code != 1006;
    if (!registered && (code < 3000 || code > 4999)) return 1002;
    return mal_utf8_is_valid((const byte *) payload + 2, size - 2) ? 0 : 1007;
}

/* Hands the completed message to the page; false once the state is gone. */
static bool ws_finish_message(MalVm *vm, MalWebSocket *ws) {
    u8 kind = ws->message_opcode;
    WsBuffer message = ws->message;
    ws->message = (WsBuffer) {0};
    ws->message_wire_length = 0;
    ws->message_opcode = 0;
    MalValue receiver = ws->receiver;
    MalRootSpan root;
    mal_gc_root(&root, &receiver, 1);
    if (!ws->close_sent && !ws->close_received) ws_deliver(vm, ws, kind, &message);
    free(message.data);
    bool alive = ws_find(receiver) == ws && !ws->failed;
    mal_gc_unroot(&root);
    return alive;
}

/*
 * Parses frames from `input` and sets *consumed to the bytes it used; false once the
 * state is gone. An uncompressed data frame whose payload is still arriving takes the
 * rest of the input into the message and leaves frame_remaining for ws_on_data, so a
 * large payload is copied once instead of through the input buffer.
 */
static bool ws_frames(MalVm *vm, MalWebSocket *ws, const byte *input, usize available, usize *consumed) {
    usize offset = 0;
    *consumed = 0;
    while (available - offset >= 2) {
        const u8 *in = (const u8 *) input + offset;
        usize left = available - offset;
        bool fin = in[0] & 0x80;
        u8 opcode = in[0] & 0x0f;
        bool compressed = in[0] & 0x40;
        bool data_start = opcode == 1 || opcode == 2;
        bool control = opcode >= 8;
        if ((in[0] & 0x30) || (in[1] & 0x80) || (compressed && (!ws->server_window || !data_start))
            || (opcode == 0 && !ws->message_opcode) || (data_start && ws->message_opcode)
            || (!data_start && opcode != 0 && opcode != 8 && opcode != 9 && opcode != 10)
            || (control && (!fin || (in[1] & 0x7f) > 125))) {
            ws_fail(vm, ws, 1002);
            return false;
        }
        u64 length = in[1] & 0x7f;
        usize at = 2;
        if (length == 126) {
            if (left < 4) break;
            length = (u64) in[2] << 8 | in[3];
            at = 4;
        } else if (length == 127) {
            if (left < 10) break;
            length = 0;
            for (int i = 0; i < 8; i++) length = length << 8 | in[2 + i];
            at = 10;
        }
        if (!control && length > WS_MAX_MESSAGE - ws->message_wire_length) {
            ws_fail(vm, ws, 1009);
            return false;
        }
        const u8 *payload = in + at;
        usize size = (usize) length;
        bool streamed = !control && !(data_start ? compressed : ws->compressed);
        if (length > left - at && !streamed) break;

        if (opcode == 0x8) {
            u16 failure = ws_close_frame_failure(payload, size);
            if (failure) {
                ws_fail(vm, ws, failure);
                return false;
            }
            ws->close_received = true;
            ws->close_code = size >= 2 ? (u16) (payload[0] << 8 | payload[1]) : 1005;
            // CloseEvent.reason is the reason decoded without a byte order mark.
            usize skip = size >= 5 && memcmp(payload + 2, "\xEF\xBB\xBF", 3) == 0 ? 5 : 2;
            ws->reason_length = size > skip ? size - skip : 0;
            if (ws->reason_length) memcpy(ws->reason, payload + skip, ws->reason_length);
            ws_set_slot(vm, ws->receiver, "readyState", mal_value_from_i32(WS_CLOSING));
            // Like undici, the echoed close carries the code but not the reason.
            if (!ws->close_sent && !ws_send_close(ws, size >= 2 ? ws->close_code : 0, nullptr, 0)) {
                ws_fail(vm, ws, 0); return false;
            }
            (void) mal_tcp_shutdown_write(mal_host(vm), ws->operation);
        } else if (opcode == 0x9) {
            if (!ws->close_sent && !ws_write_frame(ws, 0xA, (const byte *) payload, size, 1)) {
                ws_fail(vm, ws, 0); return false;
            }
        } else if (!control) {
            if (data_start) {
                ws->message_opcode = opcode;
                ws->compressed = compressed;
            }
            ws->message_wire_length += size;
            u16 code = 0;
            if (ws->compressed) {
                code = ws_inflate(ws, (const byte *) payload, size, fin);
            } else {
                usize arrived = size < left - at ? size : left - at;
                if (!ws_reserve(&ws->message, size, WS_MAX_MESSAGE)
                    || !ws_append(&ws->message, (const byte *) payload, arrived, WS_MAX_MESSAGE)) {
                    code = 1009;
                } else if (arrived < size) {
                    ws->frame_remaining = size - arrived;
                    ws->frame_fin = fin;
                    *consumed = available;
                    return true;
                }
            }
            if (code) { ws_fail(vm, ws, code); return false; }
            if (fin) {
                offset += at + size;
                *consumed = offset;
                if (!ws_finish_message(vm, ws)) return false;
                continue;
            }
        }
        offset += at + size;
        *consumed = offset;
    }
    return true;
}

static bool ws_buffer_input(MalVm *vm, MalWebSocket *ws, const byte *bytes, usize length) {
    if (ws->input_length + length > ws->input_capacity) {
        usize needed = ws->input_length + length;
        usize capacity = needed * 2;
        if (capacity > WS_MAX_MESSAGE + 10) capacity = needed > WS_MAX_MESSAGE + 10 ? needed : WS_MAX_MESSAGE + 10;
        byte *grown = realloc(ws->input, capacity);
        if (grown == nullptr) { ws_fail(vm, ws, 1009); return false; }
        ws->input = grown;
        ws->input_capacity = capacity;
    }
    if (length != 0) memcpy(ws->input + ws->input_length, bytes, length);
    ws->input_length += length;
    return true;
}

/* Frames are parsed straight from the read; only an incomplete tail waits in `input`. */
static void ws_on_data(MalVm *vm, MalWebSocket *ws, const byte *bytes, usize length) {
    if (ws->failed) return;
    if (!ws->handshake_done) {
        if (!ws_buffer_input(vm, ws, bytes, length) || !ws_handshake(vm, ws) || !ws->handshake_done) return;
        // The handshake left any frames that followed the head in `input`.
        length = 0;
    }
    if (ws->frame_remaining > 0) {
        usize take = length < ws->frame_remaining ? length : ws->frame_remaining;
        if (!ws_append(&ws->message, bytes, take, WS_MAX_MESSAGE)) { ws_fail(vm, ws, 1009); return; }
        bytes += take;
        length -= take;
        ws->frame_remaining -= take;
        if (ws->frame_remaining > 0) return;
        if (ws->frame_fin && !ws_finish_message(vm, ws)) return;
    }
    usize consumed;
    if (ws->input_length == 0) {
        if (!ws_frames(vm, ws, bytes, length, &consumed)) return;
        (void) ws_buffer_input(vm, ws, bytes + consumed, length - consumed);
        return;
    }
    if (!ws_buffer_input(vm, ws, bytes, length) || !ws_frames(vm, ws, ws->input, ws->input_length, &consumed)) return;
    memmove(ws->input, ws->input + consumed, ws->input_length - consumed);
    ws->input_length -= consumed;
}

/* Cancelling the operation queues its terminal task, which fires error and close 1006. */
static void ws_deadline_cb(void *data) {
    MalWebSocket *ws = data;
    if (ws->handshake_done || ws->failed || ws->operation == 0) return;
    ws->failed = true;
    MalHost *host = mal_host(ws->vm);
    (void) (ws->resolving ? mal_dns_cancel(host, ws->operation) : mal_tcp_cancel(host, ws->operation));
}

static void ws_arm_deadline(MalWebSocket *ws, i64 ms) {
    mal_reactor_rearm_timer(&mal_host(ws->vm)->reactor, &ws->deadline, mal_reactor_now_ns() + ms * 1000000);
}

static void ws_send_request(MalWebSocket *ws) {
    if (mal_tcp_write_owned(mal_host(ws->vm), ws->operation, ws->request, ws->request_length, 0, nullptr))
        ws->request = nullptr;
    else ws_fail(ws->vm, ws, 0);
}

static const struct sockaddr *ws_address(MalWebSocket *ws, usize group, socklen_t *length) {
    usize total = mal_dns_result_address_count(ws->addresses);
    while (ws->address_cursor[group] < total) {
        const struct sockaddr *address = mal_dns_result_address(ws->addresses, ws->address_cursor[group], length);
        if ((address->sa_family != ws->preferred_family) == (group != 0)) return address;
        ws->address_cursor[group]++;
    }
    return nullptr;
}

/* Keep resolver order within each family, alternating until a TCP handshake succeeds. */
static bool ws_next_address(MalWebSocket *ws) {
    for (;;) {
        usize group = ws->next_family;
        socklen_t length;
        const struct sockaddr *address = ws_address(ws, group, &length);
        if (address == nullptr) {
            group ^= 1;
            address = ws_address(ws, group, &length);
        }
        if (address == nullptr) return false;
        ws->address_cursor[group]++;
        ws->next_family = group ^ 1;
        if (mal_tcp_connect_address_start(mal_host(ws->vm), address, length, &ws->operation)) {
            if (ws_address(ws, ws->next_family, nullptr) || ws_address(ws, group, nullptr))
                mal_tcp_set_connect_deadline(mal_host(ws->vm), ws->operation, 250);
            return true;
        }
    }
}

static bool mal_web_websocket_drain(MalVm *vm) {
    MalHost *host = mal_host(vm);
    if (host == nullptr || ws_list == nullptr || mal_host_tasks_pending(&host->tasks) == 0) return false;
    MalHostTask task;
    if (!mal_host_peek_task(&host->tasks, &task)) return false;
    MalWebSocket *ws = ws_list;
    while (ws != nullptr && (ws->vm != vm || ws->operation != task.operation)) ws = ws->next;
    if (ws == nullptr || !mal_host_next_task(&host->tasks, &task)) return false;
    void *data = mal_host_task_take_data(&host->tasks, &task);
    MalAsyncContextScope scope;
    mal_async_context_scope_enter(vm, &scope, ws->async_context);
    if (ws->resolving && task.kind == MAL_HOST_TASK_TERMINAL) {
        ws->addresses = data;
        ws->resolving = false;
        ws->operation = 0;
        const struct sockaddr *first = mal_dns_result_address(ws->addresses, 0, nullptr);
        if (first != nullptr) ws->preferred_family = first->sa_family;
        if (ws->failed || task.result != MAL_HOST_TERMINAL_OK || !ws_next_address(ws)) {
            ws->operation = 0;
            ws->failed = true;
            ws_finish(vm, ws);
        }
    } else if (task.kind == MAL_HOST_TASK_PROGRESS) {
        MalTcpProgress *progress = data;
        if (progress->kind == MAL_TCP_CONNECTED) {
            mal_dns_result_release(ws->addresses);
            ws->addresses = nullptr;
            mal_tcp_set_write_limit(host, ws->operation, WS_MAX_WIRE_QUEUE);
            (void) mal_tcp_read_resume(host, ws->operation);
            if (ws->secure) {
                if (!mal_tcp_start_tls(host, ws->operation, (const byte *) ws->server_name, strlen(ws->server_name),
                        nullptr, 0, nullptr, 0, nullptr, false)) {
                    ws_fail(vm, ws, 0);
                }
            } else {
                ws_arm_deadline(ws, WS_HANDSHAKE_TIMEOUT_MS);
                ws_send_request(ws);
            }
        } else if (progress->kind == MAL_TCP_SECURE_CONNECTED) {
            ws_arm_deadline(ws, WS_HANDSHAKE_TIMEOUT_MS);
            ws_send_request(ws);
        } else if (progress->kind == MAL_TCP_DATA) {
            ws->corked = true;
            ws_on_data(vm, ws, progress->bytes, progress->length);
            ws->corked = false;
            // A failed connection is closing or cancelled, so its corked frames have nowhere to go.
            if (ws->failed) {
                free(ws->cork.data);
                ws->cork = (WsBuffer) {0};
                ws->cork_payload = 0;
            } else if (!ws_uncork(ws)) {
                ws_fail(vm, ws, 0);
            }
        } else if (progress->kind == MAL_TCP_WRITE_COMPLETE && progress->write_token > 0) {
            ws->pending_frames--;
            if (progress->write_token == UINT64_MAX) {
                if (ws->failed) (void) mal_tcp_cancel(host, ws->operation);
            } else if (progress->write_token > 1) {
                ws->buffered -= (usize) (progress->write_token - 1);
            }
        }
        mal_tcp_progress_free(progress);
    } else {
        ws->operation = 0;
        if (ws->failed || ws->addresses == nullptr || !ws_next_address(ws)) {
            if (!ws->close_received) ws->failed = true;
            ws_finish(vm, ws);
        }
        if (data != nullptr) mal_tcp_terminal_free(data);
    }
    mal_async_context_scope_exit(vm, &scope);
    mal_host_task_release(&host->tasks, &task);
    return true;
}

static bool ws_valid_protocol(const byte *text, usize length) {
    if (length == 0) return false;
    for (usize i = 0; i < length; i++) {
        byte c = text[i];
        if (c <= 0x20 || c >= 0x7f || strchr("()<>@,;:\\\"/[]?={}", c) != nullptr) return false;
    }
    return true;
}

static MalValue ws_syntax_error(MalVm *vm, const char *message) {
    mal_dom_exception_throw(vm, (const byte *) message, (const byte *) "SyntaxError");
    return mal_value_new_undefined();
}

static MalValue ws_url_part(MalVm *vm, MalValue url, const char *name, char **out) {
    MalValue value = mal_value_new_undefined();
    *out = nullptr;
    if (!mal_vm_get_property(vm, url, mal_intrinsic_string_key(vm, (const byte *) name), &value) || !mal_value_is_string(value)) {
        return mal_value_new_boolean(false);
    }
    usize length = 0;
    // Callers compare and format these parts as C strings; a serialized URL holds no NUL.
    (void) mal_string_to_utf8_c_string(mal_value_to_string(value), out, &length);
    return mal_value_new_boolean(*out != nullptr);
}

static MalValue mal_web_websocket_constructor(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) receiver, (void) callee;
    if (mal_value_is_undefined(new_target)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Class constructor WebSocket cannot be invoked without 'new'");
        return mal_value_new_undefined();
    }
    MalValue roots[] = {argc > 0 ? args[0] : mal_value_new_undefined(), argc > 1 ? args[1] : mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue result = mal_value_new_undefined();
    char *protocol = nullptr, *hostname = nullptr, *port = nullptr, *pathname = nullptr, *search = nullptr, *hash = nullptr,
         *href = nullptr, *protocols = nullptr;
    MalString *text = mal_value_is_string(roots[0]) ? mal_value_to_string(roots[0]) : mal_ops_to_string(&vm->heap, roots[0]);
    if (text == nullptr || vm->completion.kind == MAL_COMPLETION_THROW) goto done;
    roots[0] = mal_value_from_string(text);
    MalCompletion parsed = mal_vm_construct_value(vm, vm->intrinsics[MAL_INTRINSIC_URL_CONSTRUCTOR], &roots[0], 1);
    if (parsed.kind == MAL_COMPLETION_THROW) {
        // undici reports String(error), i.e. "TypeError: Invalid URL".
        MalValue error = vm->completion.value;
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        MalValue name = mal_value_new_undefined(), message = mal_value_new_undefined();
        MalValue error_roots[] = {error, name, message};
        MalRootSpan error_root;
        mal_gc_root(&error_root, error_roots, countof(error_roots));
        (void) mal_vm_get_property(vm, error_roots[0], mal_intrinsic_string_key(vm, (const byte *) "name"), &error_roots[1]);
        (void) mal_vm_get_property(vm, error_roots[0], mal_intrinsic_string_key(vm, (const byte *) "message"), &error_roots[2]);
        usize name_length = 0, message_length = 0;
        char *name_text = nullptr, *message_text = nullptr;
        if (mal_value_is_string(error_roots[1])) {
            (void) mal_string_to_utf8_c_string(mal_value_to_string(error_roots[1]), &name_text, &name_length);
        }
        if (mal_value_is_string(error_roots[2])) {
            (void) mal_string_to_utf8_c_string(mal_value_to_string(error_roots[2]), &message_text, &message_length);
        }
        char text[256];
        snprintf(text, sizeof text, "%s: %s", name_text ? name_text : "Error",
            message_text ? message_text : "Invalid URL");
        free(name_text);
        free(message_text);
        mal_gc_unroot(&error_root);
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        ws_syntax_error(vm, text);
        goto done;
    }
    roots[2] = parsed.value;
    (void) ws_url_part(vm, roots[2], "protocol", &protocol);
    bool secure = protocol != nullptr && (strcmp(protocol, "wss:") == 0 || strcmp(protocol, "https:") == 0);
    if (protocol == nullptr || !(secure || strcmp(protocol, "ws:") == 0 || strcmp(protocol, "http:") == 0)) {
        ws_syntax_error(vm, "expected a ws: or wss: url");
        goto done;
    }
    if (strcmp(protocol, "http:") == 0 || strcmp(protocol, "https:") == 0) {
        roots[3] = ws_ascii(vm, secure ? "wss:" : "ws:");
        (void) mal_vm_set_property(vm, roots[2], mal_intrinsic_string_key(vm, (const byte *) "protocol"), roots[3], roots[2]);
    }
    (void) ws_url_part(vm, roots[2], "hash", &hash);
    MalValue href_value = mal_value_new_undefined();
    (void) mal_vm_get_property(vm, roots[2], mal_intrinsic_string_key(vm, (const byte *) "href"), &href_value);
    roots[3] = href_value;
    if (hash != nullptr && hash[0] != '\0') {
        ws_syntax_error(vm, "hash");
        goto done;
    }
    if (mal_value_is_string(roots[3])) {
        MalString *full = mal_value_to_string(roots[3]);
        usize count = mal_string_length(full);
        const c16 *units = mal_string_code_units(full);
        for (usize i = 0; i < count; i++) {
            if (units[i] == '#') { ws_syntax_error(vm, "hash"); goto done; }
        }
    }
    // Protocols: a string or a sequence of unique tokens (compared case-sensitively, as undici does).
    usize protocols_length = 0;
    if (!mal_value_is_undefined(roots[1])) {
        roots[4] = roots[1];
        if (!mal_value_is_array_object(roots[4])) {
            roots[5] = mal_value_from_array_object(mal_intrinsic_new_array(vm, 0));
            (void) mal_array_object_set(mal_value_to_array_object(roots[5]), mal_key_index(0), roots[4]);
            roots[4] = roots[5];
        }
        MalArrayObject *list = mal_value_to_array_object(roots[4]);
        u32 count = mal_array_object_length(list);
        for (u32 i = 0; i < count; i++) {
            MalValue item = mal_value_new_undefined();
            (void) mal_vm_get_property(vm, roots[4], mal_key_index(i), &item);
            MalString *name = mal_value_is_string(item) ? mal_value_to_string(item) : mal_ops_to_string(&vm->heap, item);
            if (name == nullptr || vm->completion.kind == MAL_COMPLETION_THROW) goto done;
            usize length = 0;
            byte *utf8 = mal_string_to_utf8(name, &length);
            bool valid = utf8 != nullptr && ws_valid_protocol(utf8, length);
            if (valid && protocols != nullptr) {
                for (const char *at = protocols; at != nullptr;) {
                    const char *end = strstr(at, ", ");
                    usize part = end == nullptr ? strlen(at) : (usize) (end - at);
                    if (part == length && memcmp(at, utf8, length) == 0) valid = false;
                    at = end == nullptr ? nullptr : end + 2;
                }
            }
            if (!valid) {
                free(utf8);
                ws_syntax_error(vm, "Invalid Sec-WebSocket-Protocol value");
                goto done;
            }
            char *grown = realloc(protocols, protocols_length + length + 3);
            if (grown == nullptr) { free(utf8); mal_vm_throw_allocation_error(vm); goto done; }
            protocols = grown;
            if (protocols_length > 0) { memcpy(protocols + protocols_length, ", ", 2); protocols_length += 2; }
            memcpy(protocols + protocols_length, utf8, length);
            protocols_length += length;
            protocols[protocols_length] = '\0';
            free(utf8);
        }
    }
    (void) ws_url_part(vm, roots[2], "hostname", &hostname);
    (void) ws_url_part(vm, roots[2], "port", &port);
    (void) ws_url_part(vm, roots[2], "pathname", &pathname);
    (void) ws_url_part(vm, roots[2], "search", &search);
    (void) ws_url_part(vm, roots[2], "href", &href);
    MalValue prototype = mal_vm_function_prototype(vm, new_target);
    roots[3] = mal_value_from_object((MalObject *) mal_event_target_object_new(&vm->heap,
        mal_value_to_object(mal_value_is_object(prototype) ? prototype : vm->intrinsics[MAL_INTRINSIC_EVENT_TARGET_PROTOTYPE])));
    roots[4] = mal_value_from_object(mal_object_new(&vm->heap, nullptr));
    mal_object_set(mal_value_to_object(roots[3]), mal_web_node_event_slots_key(), roots[4]);
    ws_set_slot(vm, roots[3], "url", ws_ascii(vm, href == nullptr ? "" : href));
    ws_set_slot(vm, roots[3], "readyState", mal_value_from_i32(WS_CONNECTING));
    ws_set_slot(vm, roots[3], "bufferedAmount", mal_value_from_i32(0));
    ws_set_slot(vm, roots[3], "protocol", ws_ascii(vm, ""));
    ws_set_slot(vm, roots[3], "extensions", ws_ascii(vm, ""));
    ws_set_slot(vm, roots[3], "binaryType", ws_ascii(vm, "blob"));
    {
        MalValue origin = mal_value_new_undefined();
        if (mal_vm_get_property(vm, roots[2], mal_intrinsic_string_key(vm, (const byte *) "origin"), &origin)) {
            ws_set_slot(vm, roots[3], "origin", origin);
        }
    }
    MalWebSocket *ws = calloc(1, sizeof(*ws));
    if (ws == nullptr) { mal_vm_throw_allocation_error(vm); goto done; }
    ws->vm = vm;
    ws->deadline = (MalTimer) {.heap_index = -1, .unreferenced = true, .waker = {.fn = ws_deadline_cb, .data = ws}};
    ws->receiver = roots[3];
    ws->async_context = mal_async_context_capture(vm);
    ws->secure = secure;
    ws->protocols = protocols;
    protocols = nullptr;
    const char *host = hostname == nullptr ? "" : hostname;
    usize host_length = strlen(host);
    // URL hostnames keep IPv6 brackets; the socket wants the bare address.
    char numeric[256];
    if (host_length >= 2 && host[0] == '[' && host_length - 2 < sizeof numeric) {
        memcpy(numeric, host + 1, host_length - 2);
        numeric[host_length - 2] = '\0';
    } else {
        snprintf(numeric, sizeof numeric, "%s", host);
    }
    struct in6_addr parsed_address;
    bool literal = inet_pton(AF_INET, numeric, &parsed_address) == 1 || inet_pton(AF_INET6, numeric, &parsed_address) == 1;
    ws->server_name = strdup(host);
    byte nonce[16];
    char key[25];
    if (mal_host_entropy(nonce, sizeof nonce) != 0) {
        ws_free(ws);
        mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, "Unable to generate WebSocket handshake key");
        goto done;
    }
    usize key_length = mal_base64_encode(nonce, sizeof nonce, MAL_BASE64_ALPHABET_STANDARD, true, (byte *) key);
    key[key_length] = '\0';
    char concatenated[64];
    snprintf(concatenated, sizeof concatenated, "%s258EAFA5-E914-47DA-95CA-C5AB0DC85B11", key);
    byte digest[20];
    ws_sha1((const byte *) concatenated, strlen(concatenated), digest);
    usize accept_length = mal_base64_encode(digest, sizeof digest, MAL_BASE64_ALPHABET_STANDARD, true, (byte *) ws->accept);
    ws->accept[accept_length] = '\0';
    bool default_port = port == nullptr || port[0] == '\0';
    usize capacity = 512 + strlen(pathname ? pathname : "") + strlen(search ? search : "") + host_length
        + (ws->protocols ? strlen(ws->protocols) : 0);
    ws->request = malloc(capacity);
    if (ws->request != nullptr) {
        int written = snprintf(ws->request, capacity,
            "GET %s%s HTTP/1.1\r\nHost: %s%s%s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
            "Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits\r\n"
            "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n%s%s%s\r\n",
            pathname && pathname[0] ? pathname : "/", search ? search : "", host, default_port ? "" : ":",
            default_port ? "" : port, key, ws->protocols ? "Sec-WebSocket-Protocol: " : "",
            ws->protocols ? ws->protocols : "", ws->protocols ? "\r\n" : "");
        ws->request_length = written > 0 ? (usize) written : 0;
    }
    ws->next = ws_list;
    ws_list = ws;
    ws_arm_deadline(ws, WS_CONNECT_TIMEOUT_MS);
    u16 port_number = default_port ? (secure ? 443 : 80) : (u16) strtoul(port, nullptr, 10);
    char service[6];
    snprintf(service, sizeof service, "%u", port_number);
    ws->resolving = !literal;
    bool started = ws->request != nullptr
        && (literal ? mal_tcp_connect_start(mal_host(vm), numeric, port_number, &ws->operation)
                    : mal_dns_start(mal_host(vm), numeric, service, &ws->operation) == MAL_DNS_START_OK);
    if (!started) {
        ws->resolving = false;
        // Node reports even an immediate failure asynchronously, so it goes through the task queue.
        ws->failed = true;
        MalHostTasks *tasks = &mal_host(vm)->tasks;
        if (!mal_host_operation_start(tasks, &ws->operation)
            || !mal_host_operation_complete(tasks, ws->operation, MAL_HOST_TERMINAL_ERROR, nullptr, nullptr)) {
            ws->operation = 0;
        }
    }
    result = roots[3];
done:
    free(protocol); free(hostname); free(port); free(pathname); free(search); free(hash); free(href); free(protocols);
    mal_gc_unroot(&root);
    return result;
}

static MalValue mal_web_websocket_getter(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) args, (void) argc, (void) new_target;
    MalValue name = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalValue slots = mal_web_node_event_slots(receiver);
    if (!mal_value_is_object(slots)) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Illegal invocation");
        return mal_value_new_undefined();
    }
    if (mal_string_equals_ascii(mal_value_to_string(name), "bufferedAmount")) {
        MalWebSocket *ws = ws_find(receiver);
        if (ws != nullptr) return mal_value_from_f64((f64) ws->buffered);
    }
    MalPropertyLookup lookup = mal_object_get_own(mal_value_to_object(slots), mal_key_from_value(name));
    return lookup.present ? lookup.desc.value : mal_value_new_null();
}

static MalValue mal_web_websocket_binary_type_set(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target, (void) callee;
    if (!mal_value_is_object(mal_web_node_event_slots(receiver))) return mal_value_new_undefined();
    MalValue value = argc > 0 ? args[0] : mal_value_new_undefined();
    // WebIDL enum assignment: unknown values are ignored.
    if (mal_value_is_string(value) && (mal_string_equals_ascii(mal_value_to_string(value), "blob")
            || mal_string_equals_ascii(mal_value_to_string(value), "arraybuffer"))) {
        ws_set_slot(vm, receiver, "binaryType", value);
    }
    return mal_value_new_undefined();
}

static MalValue mal_web_websocket_handler_trampoline(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target;
    MalValue name = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalValue target = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 1);
    (void) receiver;
    MalValue slots = mal_web_node_event_slots(target);
    if (!mal_value_is_object(slots)) return mal_value_new_undefined();
    MalPropertyLookup handler = mal_object_get_own(mal_value_to_object(slots), mal_key_from_value(name));
    if (handler.present && mal_value_is_callable(handler.desc.value)) {
        return mal_vm_call_value(vm, handler.desc.value, target, args, argc).value;
    }
    return mal_value_new_undefined();
}

static MalValue mal_web_websocket_handler_set(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target;
    MalValue name = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 0);
    MalValue type = mal_native_function_object_get_slot(mal_value_to_native_function_object(callee), 1);
    MalValue slots = mal_web_node_event_slots(receiver);
    if (!mal_value_is_object(slots)) return mal_value_new_undefined();
    MalValue roots[] = {receiver, name, type, argc > 0 && mal_value_is_callable(args[0]) ? args[0] : mal_value_new_null(),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    bool registered = mal_object_get_own(mal_value_to_object(slots), mal_key_from_value(roots[1])).present;
    mal_object_set(mal_value_to_object(slots), mal_key_from_value(roots[1]), roots[3]);
    if (!registered) {
        MalValue trampoline_slots[] = {roots[1], roots[0]};
        roots[4] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
            &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) ""), 1, mal_web_websocket_handler_trampoline, trampoline_slots, 2));
        if (mal_vm_get_property(vm, roots[0], mal_intrinsic_string_key(vm, (const byte *) "addEventListener"), &roots[5])) {
            MalValue listen_args[] = {roots[2], roots[4]};
            (void) mal_vm_call_value(vm, roots[5], roots[0], listen_args, 2);
        }
    }
    mal_gc_unroot(&root);
    return mal_value_new_undefined();
}

static bool ws_send_message(MalWebSocket *ws, u8 opcode, const byte *payload, usize length) {
    u64 token = (u64) length + 1;
    if (!ws->client_window) return ws_write_frame(ws, opcode, payload, length, token);
    /* An empty stored block needs no dictionary and leaves the existing context intact. */
    if (!length) return ws_write_frame(ws, opcode | 0x40, "\0", 1, token);
    if (ws->deflater == nullptr && mal_zlib_create_deflate_encoder(MAL_ZLIB_FORMAT_RAW, -1,
        ws->client_window, &ws->deflater) < 0) return false;
    WsBuffer compressed = {0};
    u16 code = ws_pump(ws->deflater, payload, length, 2, &compressed, WS_MAX_WIRE_QUEUE);
    bool ok = !code && compressed.length >= sizeof ws_sync_tail;
    if (ok) {
        compressed.length -= sizeof ws_sync_tail;
        ok = memcmp(compressed.data + compressed.length, ws_sync_tail, sizeof ws_sync_tail) == 0
            && ws_write_frame(ws, opcode | 0x40, compressed.data, compressed.length, token);
    }
    free(compressed.data);
    if (ws->client_no_takeover) mal_zlib_reset(ws->deflater);
    return ok;
}

static MalValue mal_web_websocket_send(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target, (void) callee;
    if (!mal_value_is_object(mal_web_node_event_slots(receiver))) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Illegal invocation");
        return mal_value_new_undefined();
    }
    if (argc < 1) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "WebSocket.send requires a message");
        return mal_value_new_undefined();
    }
    MalValue data = args[0];
    MalBlobObject *blob = mal_value_is_heap_type(data, MAL_HEAP_BLOB_OBJECT) ? (MalBlobObject *) mal_value_to_heap(data) : nullptr;
    MalBufferSourceSpan span;
    MalString *text = nullptr;
    if (blob == nullptr && mal_buffer_source_span(data, &span) != MAL_BUFFER_SOURCE_SPAN_OK) {
        text = mal_value_is_string(data) ? mal_value_to_string(data) : mal_ops_to_string(&vm->heap, data);
        if (text == nullptr || vm->completion.kind == MAL_COMPLETION_THROW) return mal_value_new_undefined();
    }
    /* String coercion may have closed this socket or sent other messages. */
    MalWebSocket *ws = ws_find(receiver);
    if (ws == nullptr || ws->failed || ws->close_sent) return mal_value_new_undefined();
    if (!ws->handshake_done) {
        mal_dom_exception_throw(vm, (const byte *) "Sent before connected.", (const byte *) "InvalidStateError");
        return mal_value_new_undefined();
    }
    usize limit = WS_MAX_PENDING - ws->buffered;
    usize length = text ? mal_string_length(text) : blob ? blob->length : span.length;
    byte *owned = nullptr;
    const byte *payload = nullptr;
    if (length <= limit && ws->pending_frames < WS_MAX_PENDING_FRAMES) {
        if (text != nullptr) {
            /* The usual encoder reserves three bytes per UTF-16 unit. Near the queue
             * limit, size the replacement-mode UTF-8 exactly before allocating. */
            if (length <= limit / 3) owned = mal_string_to_utf8(text, &length);
            else {
                length = mal_string_utf8_length(text);
                if (length <= limit) {
                    owned = malloc(length + 1);
                    if (owned != nullptr) mal_string_utf8_encode_into(text, owned, length, nullptr, nullptr);
                }
            }
            payload = owned;
        } else if (blob != nullptr) payload = blob->bytes;
        else payload = mal_buffer_source_span_private(&span, &owned);
    }
    if (length > limit || (payload == nullptr && length) || !ws_send_message(ws, text ? 1 : 2, payload, length))
        ws_fail(vm, ws, 0);
    else ws->buffered += length;
    free(owned);
    return mal_value_new_undefined();
}

static MalValue mal_web_websocket_close(
    MalVm *vm, MalValue receiver, const MalValue *args, i32 argc, MalValue new_target, MalValue callee) {
    (void) new_target, (void) callee;
    if (!mal_value_is_object(mal_web_node_event_slots(receiver))) {
        mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, "Illegal invocation");
        return mal_value_new_undefined();
    }
    u16 code = 0;
    if (argc > 0 && !mal_value_is_undefined(args[0])) {
        f64 number = mal_ops_is_number(args[0]) ? mal_ops_number_as_f64(args[0]) : 0;
        if (!(number == 1000 || (number >= 3000 && number <= 4999))) {
            mal_dom_exception_throw(vm, (const byte *) "invalid code", (const byte *) "InvalidAccessError");
            return mal_value_new_undefined();
        }
        code = (u16) number;
    }
    byte *reason = nullptr;
    usize reason_length = 0;
    if (argc > 1 && !mal_value_is_undefined(args[1])) {
        MalString *text = mal_value_is_string(args[1]) ? mal_value_to_string(args[1]) : mal_ops_to_string(&vm->heap, args[1]);
        if (text == nullptr) return mal_value_new_undefined();
        reason = mal_string_to_utf8(text, &reason_length);
        if (reason_length > 123) {
            char message[96];
            snprintf(message, sizeof message, "Reason must be less than 123 bytes; received %zu", reason_length);
            free(reason);
            mal_dom_exception_throw(vm, (const byte *) message, (const byte *) "SyntaxError");
            return mal_value_new_undefined();
        }
    }
    MalWebSocket *ws = ws_find(receiver);
    MalValue state = ws_slot(vm, receiver, "readyState");
    i32 ready = mal_ops_is_number(state) ? (i32) mal_ops_number_as_f64(state) : WS_CLOSED;
    if (ws != nullptr && ready == WS_CONNECTING) {
        // Failing a connection that has not opened: Node then reports close 1006.
        ws_fail(vm, ws, 0);
    } else if (ws != nullptr && ready == WS_OPEN) {
        ws_set_slot(vm, receiver, "readyState", mal_value_from_i32(WS_CLOSING));
        if (!ws_send_close(ws, code, reason, reason_length)) ws_fail(vm, ws, 0);
    }
    free(reason);
    return mal_value_new_undefined();
}

void mal_web_websocket_install(MalVm *vm, MalObject *module) {
    if (mal_web_events_ensure(vm) == nullptr || mal_web_fetch_ensure(vm) == nullptr
        || mal_web_url_ensure(vm) == nullptr)
        return;
    static const MalIntrinsic required[] = {
        MAL_INTRINSIC_EVENT_CONSTRUCTOR, MAL_INTRINSIC_EVENT_PROTOTYPE,
        MAL_INTRINSIC_EVENT_TARGET_CONSTRUCTOR, MAL_INTRINSIC_EVENT_TARGET_PROTOTYPE,
        MAL_INTRINSIC_URL_CONSTRUCTOR, MAL_INTRINSIC_BLOB_CONSTRUCTOR,
    };
    for (usize i = 0; i < countof(required); i++) {
        if (!mal_value_is_object(vm->intrinsics[required[i]])) return;
    }
    if (!mal_web_node_events_ensure(vm)) return;
    if (!mal_vm_register_runtime_cleanup(vm, ws_cleanup)) {
        mal_vm_throw_allocation_error(vm);
        return;
    }
    if (!ws_roots_installed) {
        mal_gc_register_root_source(ws_scan_roots, nullptr);
        mal_host_register_macrotask_drain(mal_web_websocket_drain, nullptr, MAL_HOST_DRAIN_SHARED);
        ws_roots_installed = true;
    }
    MalValue roots[] = {mal_value_from_object(mal_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_EVENT_TARGET_PROTOTYPE]))), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalObject *prototype = mal_value_to_object(roots[0]);
    MalNativeFunctionObject *constructor = mal_native_function_object_new_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_EVENT_TARGET_CONSTRUCTOR]),
        mal_intrinsic_ascii(vm, (const byte *) "WebSocket"), 1, mal_web_websocket_constructor);
    mal_native_function_object_set_constructor(constructor);
    roots[1] = mal_value_from_native_function_object(constructor);
    mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) "prototype", roots[0], MAL_PROPERTY_NONE);
    mal_intrinsic_define_data(vm, prototype, (const byte *) "constructor", roots[1],
        MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "close", 0, mal_web_websocket_close);
    mal_intrinsic_define_method_n(vm, prototype, (const byte *) "send", 1, mal_web_websocket_send);
    static const char *const getters[] = {"readyState", "bufferedAmount", "url", "extensions", "protocol"};
    for (usize i = 0; i < countof(getters); i++) {
        roots[2] = ws_ascii(vm, getters[i]);
        char getter_name[48];
        snprintf(getter_name, sizeof getter_name, "get %s", getters[i]);
        roots[3] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) getter_name), 0, mal_web_websocket_getter, &roots[2], 1));
        MalPropertyDesc desc = mal_intrinsic_accessor_desc(roots[3], mal_value_new_undefined(),
            MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
        mal_object_define_own(prototype, mal_key_from_value(roots[2]), &desc);
    }
    static const char *const handlers[] = {"onopen", "onerror", "onclose", "onmessage"};
    for (usize i = 0; i < countof(handlers); i++) {
        roots[2] = ws_ascii(vm, handlers[i]);
        roots[3] = ws_ascii(vm, handlers[i] + 2);
        char getter_name[48];
        snprintf(getter_name, sizeof getter_name, "get %s", handlers[i]);
        roots[4] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) getter_name), 0, mal_web_websocket_getter, &roots[2], 1));
        snprintf(getter_name, sizeof getter_name, "set %s", handlers[i]);
        roots[5] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(&vm->heap,
            mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
            mal_intrinsic_ascii(vm, (const byte *) getter_name), 1, mal_web_websocket_handler_set, &roots[2], 2));
        MalPropertyDesc desc = mal_intrinsic_accessor_desc(roots[4], roots[5], MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
        mal_object_define_own(prototype, mal_key_from_value(roots[2]), &desc);
    }
    roots[2] = ws_ascii(vm, "binaryType");
    roots[4] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "get binaryType"), 0, mal_web_websocket_getter, &roots[2], 1));
    roots[5] = mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) "set binaryType"), 1, mal_web_websocket_binary_type_set, &roots[2], 1));
    MalPropertyDesc binary = mal_intrinsic_accessor_desc(roots[4], roots[5], MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    mal_object_define_own(prototype, mal_key_from_value(roots[2]), &binary);
    static const char *const states[] = {"CONNECTING", "OPEN", "CLOSING", "CLOSED"};
    for (usize i = 0; i < countof(states); i++) {
        mal_intrinsic_define_data(vm, (MalObject *) constructor, (const byte *) states[i], mal_value_from_i32((i32) i),
            MAL_PROPERTY_ENUMERABLE);
        mal_intrinsic_define_data(vm, prototype, (const byte *) states[i], mal_value_from_i32((i32) i), MAL_PROPERTY_ENUMERABLE);
    }
    if (module != nullptr) {
        mal_intrinsic_define_data(vm, module, (const byte *) "WebSocket", roots[1],
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE);
    }
    MalValue global = vm->intrinsics[MAL_INTRINSIC_GLOBAL_THIS];
    if (mal_value_is_object(global)) {
        mal_intrinsic_define_data(vm, mal_value_to_object(global), (const byte *) "WebSocket", roots[1],
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    }
    if (module != nullptr) mal_web_node_events_export(vm, module);
    mal_gc_unroot(&root);
}

void mal_host_install_web_websocket(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    (void) slots;
    (void) count;
    (void) launch;
    mal_web_websocket_install(vm, nullptr);
}
