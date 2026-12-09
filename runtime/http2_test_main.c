#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "http2.h"

/*
 * Unit test for the HTTP/2 session and HPACK. Pure functions over bytes: two
 * sessions exchange frames in memory, so framing, flow control and stream state
 * are checked without sockets, and HPACK is pinned to the RFC 7541 examples.
 */

static int g_pass = 0;
static int g_total = 0;

static void check(bool ok, const char *name) {
    g_total++;
    if (ok) g_pass++;
    else printf("http2test CHECK FAIL: %s\n", name);
}

static usize unhex(const char *hex, byte *out) {
    usize length = 0;
    for (const char *at = hex; at[0] != '\0';) {
        if (at[0] == ' ') { at++; continue; }
        unsigned value;
        sscanf(at, "%2x", &value);
        out[length++] = (byte) value;
        at += 2;
    }
    return length;
}

static bool field_is(const MalH2Field *field, const char *name, const char *value) {
    return field->name_length == strlen(name) && memcmp(field->name, name, field->name_length) == 0
        && field->value_length == strlen(value) && memcmp(field->value, value, field->value_length) == 0;
}

static MalH2Field field(const char *name, const char *value) {
    return (MalH2Field) {.name = name, .name_length = (u32) strlen(name), .value = value,
        .value_length = (u32) strlen(value)};
}

static void test_hpack_request_examples(void) {
    MalHpackDecoder *decoder = mal_hpack_decoder_new(4096);
    byte block[128];
    MalH2Field *fields = nullptr;
    usize count = 0;
    bool oversized = false;
    usize length = unhex("828684418cf1e3c2e5f23a6ba0ab90f4ff", block);
    bool ok = mal_hpack_decode(decoder, block, length, 1 << 20, &fields, &count, &oversized);
    check(ok && count == 4 && field_is(&fields[0], ":method", "GET") && field_is(&fields[1], ":scheme", "http")
        && field_is(&fields[2], ":path", "/") && field_is(&fields[3], ":authority", "www.example.com"),
        "C.4.1 first request decodes");
    free(fields);
    length = unhex("828684be5886a8eb10649cbf", block);
    ok = mal_hpack_decode(decoder, block, length, 1 << 20, &fields, &count, &oversized);
    check(ok && count == 5 && field_is(&fields[3], ":authority", "www.example.com")
        && field_is(&fields[4], "cache-control", "no-cache"), "C.4.2 reuses the dynamic table");
    free(fields);
    length = unhex("828785bf408825a849e95ba97d7f8925a849e95bb8e8b4bf", block);
    ok = mal_hpack_decode(decoder, block, length, 1 << 20, &fields, &count, &oversized);
    check(ok && count == 5 && field_is(&fields[1], ":scheme", "https") && field_is(&fields[2], ":path", "/index.html")
        && field_is(&fields[4], "custom-key", "custom-value"), "C.4.3 decodes a literal name");
    free(fields);
    mal_hpack_decoder_free(decoder);
}

static void test_hpack_response_eviction(void) {
    MalHpackDecoder *decoder = mal_hpack_decoder_new(256);
    byte block[256];
    MalH2Field *fields = nullptr;
    usize count = 0;
    bool oversized = false;
    usize length = unhex("488264025885aec3771a4b6196d07abe941054d444a8200595040b8166e082a62d1bff6e919d29ad171863c78f0b97c8e9ae82ae43d3", block);
    bool ok = mal_hpack_decode(decoder, block, length, 1 << 20, &fields, &count, &oversized);
    check(ok && count == 4 && field_is(&fields[0], ":status", "302")
        && field_is(&fields[3], "location", "https://www.example.com"), "C.6.1 first response");
    free(fields);
    length = unhex("4883640effc1c0bf", block);
    ok = mal_hpack_decode(decoder, block, length, 1 << 20, &fields, &count, &oversized);
    check(ok && count == 4 && field_is(&fields[0], ":status", "307") && field_is(&fields[1], "cache-control", "private"),
        "C.6.2 evicts the oldest entry");
    free(fields);
    length = unhex("88c16196d07abe941054d444a8200595040b8166e084a62d1bffc05a839bd9ab77ad94e7821dd7f2e6c7b335dfdfcd5b3960d5af27087f3672c1ab270fb5291f9587316065c003ed4ee5b1063d5007", block);
    ok = mal_hpack_decode(decoder, block, length, 1 << 20, &fields, &count, &oversized);
    check(ok && count == 6 && field_is(&fields[0], ":status", "200")
        && field_is(&fields[5], "set-cookie", "foo=ASDJKHQKBZXOQWEOPIUAXQWEOIU; max-age=3600; version=1"),
        "C.6.3 decodes after repeated eviction");
    free(fields);
    mal_hpack_decoder_free(decoder);
}

static void test_hpack_round_trip(void) {
    MalHpackEncoder *encoder = mal_hpack_encoder_new(4096);
    MalHpackDecoder *decoder = mal_hpack_decoder_new(4096);
    MalH2Field input[] = {
        field(":method", "POST"), field(":path", "/3/device/abc"), field(":scheme", "https"),
        field(":authority", "push.example.test"), field("apns-topic", "com.example.app"),
        field("authorization", "bearer eyJhbGciOiJFUzI1NiJ9.payload.signature"),
        field("x-binary", "\x01\xff"), field("empty", ""),
    };
    input[7].sensitive = true;
    byte *bytes = nullptr;
    usize length = 0;
    usize capacity = 0;
    bool all = true;
    usize first_length = 0;
    for (int round = 0; round < 3; round++) {
        length = 0;
        all = all && mal_hpack_encode(encoder, input, countof(input), &bytes, &length, &capacity);
        if (round == 0) first_length = length;
        MalH2Field *fields = nullptr;
        usize count = 0;
        bool oversized = false;
        all = all && mal_hpack_decode(decoder, bytes, length, 1 << 20, &fields, &count, &oversized)
            && count == countof(input);
        for (usize i = 0; all && i < count; i++) {
            all = fields[i].name_length == input[i].name_length && fields[i].value_length == input[i].value_length
                && memcmp(fields[i].name, input[i].name, input[i].name_length) == 0
                && memcmp(fields[i].value, input[i].value, input[i].value_length) == 0
                && fields[i].sensitive == input[i].sensitive;
        }
        free(fields);
    }
    check(all, "encoder output decodes to the same list, sensitivity included");
    check(length < first_length / 2, "repeated headers shrink through the dynamic table");
    mal_hpack_encoder_set_max_table_size(encoder, 0);
    length = 0;
    all = mal_hpack_encode(encoder, input, 2, &bytes, &length, &capacity);
    MalH2Field *fields = nullptr;
    usize count = 0;
    bool oversized = false;
    check(all && ((u8) bytes[0] & 0xe0) == 0x20 && mal_hpack_decode(decoder, bytes, length, 1 << 20, &fields, &count, &oversized)
        && count == 2, "a table body_size update opens the next block");
    free(fields);
    free(bytes);
    mal_hpack_encoder_free(encoder);
    mal_hpack_decoder_free(decoder);
}

static void test_hpack_rejects(void) {
    MalHpackDecoder *decoder = mal_hpack_decoder_new(4096);
    byte block[32];
    MalH2Field *fields = nullptr;
    usize count = 0;
    bool oversized = false;
    usize length = unhex("80", block);
    check(!mal_hpack_decode(decoder, block, length, 1 << 20, &fields, &count, &oversized), "index zero is an error");
    length = unhex("be", block);
    check(!mal_hpack_decode(decoder, block, length, 1 << 20, &fields, &count, &oversized), "a missing dynamic index is an error");
    length = unhex("82 3f e1 1f", block);
    check(!mal_hpack_decode(decoder, block, length, 1 << 20, &fields, &count, &oversized),
        "a body_size update after a field is an error");
    length = unhex("3fe21f", block);
    check(!mal_hpack_decode(decoder, block, length, 1 << 20, &fields, &count, &oversized),
        "a body_size update above SETTINGS_HEADER_TABLE_SIZE is an error");
    // A Huffman string of a single byte of ones is longer EOS padding than allowed.
    length = unhex("40 81 ff 81 ff", block);
    check(!mal_hpack_decode(decoder, block, length, 1 << 20, &fields, &count, &oversized), "padding over seven bits is an error");
    length = unhex("828684418cf1e3c2e5f23a6ba0ab90f4ff", block);
    check(mal_hpack_decode(decoder, block, length, 40, &fields, &count, &oversized) && oversized,
        "an oversized list still decodes and reports it");
    free(fields);
    mal_hpack_decoder_free(decoder);
}

/* Moves every queued byte from one session to the other. */
static bool pump(MalH2Session *from, MalH2Session *to) {
    usize length = 0;
    const byte *bytes = mal_h2_session_output(from, &length);
    if (length == 0) return true;
    byte *copy = malloc(length);
    memcpy(copy, bytes, length);
    mal_h2_session_wrote(from, length);
    bool ok = mal_h2_session_receive(to, copy, length);
    free(copy);
    return ok;
}

static bool exchange(MalH2Session *client, MalH2Session *server) {
    for (int i = 0; i < 8; i++) {
        if (!pump(client, server) || !pump(server, client)) return false;
    }
    return true;
}

/* Drops events until one of `kind` arrives; returns it (caller frees) or null. */
static MalH2Event *expect_event(MalH2Session *session, MalH2EventKind kind) {
    MalH2Event *event;
    while ((event = mal_h2_session_next_event(session)) != nullptr) {
        if (event->kind == kind) return event;
        mal_h2_event_free(event);
    }
    return nullptr;
}

static void drain(MalH2Session *session) {
    MalH2Event *event;
    while ((event = mal_h2_session_next_event(session)) != nullptr) mal_h2_event_free(event);
}

static void test_request_response(void) {
    MalH2Options client_options = mal_h2_default_options(false);
    MalH2Options server_options = mal_h2_default_options(true);
    MalH2Session *client = mal_h2_session_new(&client_options);
    MalH2Session *server = mal_h2_session_new(&server_options);
    check(exchange(client, server), "preface and settings exchange");
    MalH2Event *settings = expect_event(client, MAL_H2_EVENT_SETTINGS);
    check(settings != nullptr && mal_h2_session_remote_settings(client)->max_concurrent_streams == 100,
        "client sees the server's concurrency limit");
    mal_h2_event_free(settings);
    drain(server);

    MalH2Field request[] = {field(":method", "POST"), field(":scheme", "https"), field(":path", "/upload"),
        field(":authority", "example.test"), field("content-type", "text/plain")};
    u32 stream_id = 0;
    check(mal_h2_session_submit_request(client, request, countof(request), false, &stream_id) && stream_id == 1,
        "client opens stream 1");
    check(mal_h2_session_submit_data(client, stream_id, "hello ", 6, false) == 6
        && mal_h2_session_submit_data(client, stream_id, "world", 5, true) == 5, "client uploads a body");
    check(exchange(client, server), "request reaches the server");
    MalH2Event *head = expect_event(server, MAL_H2_EVENT_HEADERS);
    check(head != nullptr && head->stream_id == 1 && head->field_count == 5 && !head->end_stream
        && field_is(&head->fields[2], ":path", "/upload"), "server receives the request head");
    mal_h2_event_free(head);
    MalH2Event *data = expect_event(server, MAL_H2_EVENT_DATA);
    check(data != nullptr && data->length == 6 && memcmp(data->bytes, "hello ", 6) == 0, "server receives body data");
    mal_h2_event_free(data);
    data = expect_event(server, MAL_H2_EVENT_DATA);
    check(data != nullptr && data->end_stream && data->length == 5, "server sees END_STREAM");
    mal_h2_event_free(data);
    mal_h2_session_consume(server, 1, 11);

    MalH2Field response[] = {field(":status", "200"), field("content-type", "application/json")};
    MalH2Field trailers[] = {field("x-checksum", "abc")};
    check(mal_h2_session_submit_headers(server, 1, response, countof(response), false)
        && mal_h2_session_submit_data(server, 1, "{}", 2, false) == 2
        && mal_h2_session_submit_headers(server, 1, trailers, countof(trailers), true), "server responds with trailers");
    check(exchange(client, server), "response reaches the client");
    head = expect_event(client, MAL_H2_EVENT_HEADERS);
    check(head != nullptr && field_is(&head->fields[0], ":status", "200") && !head->end_stream, "client receives the head");
    mal_h2_event_free(head);
    data = expect_event(client, MAL_H2_EVENT_DATA);
    check(data != nullptr && data->length == 2, "client receives the body");
    mal_h2_event_free(data);
    MalH2Event *trailer = expect_event(client, MAL_H2_EVENT_HEADERS);
    check(trailer != nullptr && trailer->end_stream && field_is(&trailer->fields[0], "x-checksum", "abc"),
        "client receives trailers with END_STREAM");
    mal_h2_event_free(trailer);
    MalH2Event *closed = expect_event(client, MAL_H2_EVENT_STREAM_CLOSED);
    check(closed != nullptr && closed->stream_id == 1 && !mal_h2_session_stream_exists(client, 1),
        "stream closes once both sides ended");
    mal_h2_event_free(closed);

    u32 second = 0;
    check(mal_h2_session_submit_request(client, request, countof(request), true, &second) && second == 3,
        "a later request uses the next odd stream");
    mal_h2_session_free(client);
    mal_h2_session_free(server);
}

static void test_flow_control(void) {
    MalH2Options client_options = mal_h2_default_options(false);
    MalH2Options server_options = mal_h2_default_options(true);
    MalH2Session *client = mal_h2_session_new(&client_options);
    MalH2Session *server = mal_h2_session_new(&server_options);
    exchange(client, server);
    drain(client);
    drain(server);
    MalH2Field request[] = {field(":method", "PUT"), field(":scheme", "https"), field(":path", "/big"),
        field(":authority", "example.test")};
    u32 stream_id = 0;
    mal_h2_session_submit_request(client, request, countof(request), false, &stream_id);
    usize body_size = 200000;
    byte *body = malloc(body_size);
    memset(body, 'x', body_size);
    i64 sent = mal_h2_session_submit_data(client, stream_id, body, body_size, true);
    check(sent == MAL_H2_DEFAULT_WINDOW, "the initial window bounds the first send");
    check(mal_h2_session_stream_writable(client, stream_id), "the stream stays open until END_STREAM fits");
    check(mal_h2_session_submit_data(client, stream_id, body + sent, body_size - (usize) sent, true) == 0,
        "an exhausted window accepts nothing");
    exchange(client, server);
    usize received = 0;
    MalH2Event *event;
    while ((event = mal_h2_session_next_event(server)) != nullptr) {
        if (event->kind == MAL_H2_EVENT_DATA) received += event->length;
        mal_h2_event_free(event);
    }
    check(received == MAL_H2_DEFAULT_WINDOW, "the server receives exactly one window");
    mal_h2_session_consume(server, stream_id, received);
    exchange(client, server);
    MalH2Event *window = expect_event(client, MAL_H2_EVENT_WINDOW);
    check(window != nullptr, "consumed data returns credit");
    mal_h2_event_free(window);
    drain(client);
    usize total = (usize) sent;
    bool progressed = true;
    while (total < body_size && progressed) {
        i64 more = mal_h2_session_submit_data(client, stream_id, body + total, body_size - total, true);
        progressed = more > 0;
        if (more > 0) total += (usize) more;
        exchange(client, server);
        usize chunk = 0;
        while ((event = mal_h2_session_next_event(server)) != nullptr) {
            if (event->kind == MAL_H2_EVENT_DATA) chunk += event->length;
            mal_h2_event_free(event);
        }
        mal_h2_session_consume(server, stream_id, chunk);
        received += chunk;
        exchange(client, server);
        drain(client);
    }
    check(total == body_size && received == body_size, "the whole body crosses as credit returns");
    check(!mal_h2_session_stream_writable(client, stream_id), "the stream half-closes after the last frame");
    free(body);
    mal_h2_session_free(client);
    mal_h2_session_free(server);
}

static void test_large_headers_use_continuation(void) {
    MalH2Options client_options = mal_h2_default_options(false);
    MalH2Options server_options = mal_h2_default_options(true);
    server_options.settings.max_header_list_size = 1 << 20;
    MalH2Session *client = mal_h2_session_new(&client_options);
    MalH2Session *server = mal_h2_session_new(&server_options);
    exchange(client, server);
    drain(client);
    drain(server);
    usize body_size = 40000;
    byte *value = malloc(body_size + 1);
    for (usize i = 0; i < body_size; i++) value[i] = (byte) ('a' + (i * 7919) % 26);
    value[body_size] = '\0';
    MalH2Field request[] = {field(":method", "GET"), field(":scheme", "https"), field(":path", "/"),
        field(":authority", "example.test"), field("x-large", value)};
    u32 stream_id = 0;
    mal_h2_session_submit_request(client, request, countof(request), true, &stream_id);
    check(exchange(client, server), "a header block above MAX_FRAME_SIZE crosses");
    MalH2Event *head = expect_event(server, MAL_H2_EVENT_HEADERS);
    check(head != nullptr && head->end_stream && head->field_count == 5 && head->fields[4].value_length == body_size
        && memcmp(head->fields[4].value, value, body_size) == 0, "CONTINUATION frames reassemble the block");
    mal_h2_event_free(head);
    free(value);
    mal_h2_session_free(client);
    mal_h2_session_free(server);
}

static void test_control_frames(void) {
    MalH2Options client_options = mal_h2_default_options(false);
    MalH2Options server_options = mal_h2_default_options(true);
    MalH2Session *client = mal_h2_session_new(&client_options);
    MalH2Session *server = mal_h2_session_new(&server_options);
    exchange(client, server);
    drain(client);
    drain(server);
    check(mal_h2_session_submit_ping(client, "12345678"), "client pings");
    exchange(client, server);
    MalH2Event *ping = expect_event(server, MAL_H2_EVENT_PING);
    check(ping != nullptr && ping->length == 8 && memcmp(ping->bytes, "12345678", 8) == 0, "server sees the ping");
    mal_h2_event_free(ping);
    MalH2Event *ack = expect_event(client, MAL_H2_EVENT_PING_ACK);
    check(ack != nullptr && memcmp(ack->bytes, "12345678", 8) == 0, "the ping is acknowledged with its payload");
    mal_h2_event_free(ack);

    MalH2Field request[] = {field(":method", "GET"), field(":scheme", "https"), field(":path", "/"),
        field(":authority", "example.test")};
    u32 first = 0;
    mal_h2_session_submit_request(client, request, countof(request), true, &first);
    exchange(client, server);
    drain(server);
    mal_h2_session_submit_reset(server, first, MAL_H2_CANCEL);
    exchange(client, server);
    MalH2Event *reset = expect_event(client, MAL_H2_EVENT_STREAM_RESET);
    check(reset != nullptr && reset->stream_id == first && reset->error_code == MAL_H2_CANCEL,
        "a reset reaches the client with its code");
    mal_h2_event_free(reset);

    MalH2Settings changed = mal_h2_default_settings();
    changed.initial_window_size = 1000;
    check(mal_h2_session_submit_settings(client, &changed, 1u << MAL_H2_SETTING_INITIAL_WINDOW_SIZE),
        "settings can change mid-connection");
    exchange(client, server);
    check(mal_h2_session_remote_settings(server)->initial_window_size == 1000, "the server applies new settings");
    MalH2Event *settings_ack = expect_event(client, MAL_H2_EVENT_SETTINGS_ACK);
    check(settings_ack != nullptr && mal_h2_session_local_settings(client)->initial_window_size == 1000,
        "local settings bind on acknowledgement");
    mal_h2_event_free(settings_ack);

    check(mal_h2_session_submit_goaway(server, MAL_H2_NO_ERROR, "bye", 3), "server sends GOAWAY");
    exchange(client, server);
    MalH2Event *goaway = expect_event(client, MAL_H2_EVENT_GOAWAY);
    check(goaway != nullptr && goaway->stream_id == first && goaway->length == 3
        && !mal_h2_session_can_open_stream(client), "GOAWAY stops new streams and reports the last stream");
    mal_h2_event_free(goaway);
    mal_h2_session_free(client);
    mal_h2_session_free(server);
}

static void test_protocol_errors(void) {
    MalH2Options server_options = mal_h2_default_options(true);
    MalH2Session *server = mal_h2_session_new(&server_options);
    check(!mal_h2_session_receive(server, "GET / HTTP/1.1\r\n\r\n", 18), "an HTTP/1.1 request fails the preface");
    MalH2Event *error = expect_event(server, MAL_H2_EVENT_CONNECTION_ERROR);
    check(error != nullptr && error->error_code == MAL_H2_PROTOCOL_ERROR, "the preface failure is a PROTOCOL_ERROR");
    mal_h2_event_free(error);
    usize length = 0;
    const byte *output = mal_h2_session_output(server, &length);
    check(length >= 17 && output[length - 17 + 3] == 0x7, "the session queues GOAWAY");
    mal_h2_session_free(server);

    MalH2Options client_options = mal_h2_default_options(false);
    MalH2Session *client = mal_h2_session_new(&client_options);
    byte frame[64];
    // A DATA frame before SETTINGS.
    usize body_size = unhex("000000000100000001", frame);
    check(!mal_h2_session_receive(client, frame, body_size), "a frame before SETTINGS fails the connection");
    mal_h2_session_free(client);

    client = mal_h2_session_new(&client_options);
    body_size = unhex("000000040000000000", frame);
    mal_h2_session_receive(client, frame, body_size);
    drain(client);
    // HEADERS on stream 2, which the server may not open.
    body_size = unhex("000001010500000002 88", frame);
    check(!mal_h2_session_receive(client, frame, body_size), "a server-initiated HEADERS fails the connection");
    mal_h2_session_free(client);

    client = mal_h2_session_new(&client_options);
    body_size = unhex("000000040000000000", frame);
    mal_h2_session_receive(client, frame, body_size);
    MalH2Field request[] = {field(":method", "GET"), field(":scheme", "https"), field(":path", "/"),
        field(":authority", "example.test")};
    u32 stream_id = 0;
    mal_h2_session_submit_request(client, request, countof(request), true, &stream_id);
    // WINDOW_UPDATE with a zero increment on an open stream resets only the stream.
    body_size = unhex("000004080000000001 00000000", frame);
    check(mal_h2_session_receive(client, frame, body_size), "a stream error keeps the connection");
    MalH2Event *stream_error = expect_event(client, MAL_H2_EVENT_STREAM_ERROR);
    check(stream_error != nullptr && stream_error->error_code == MAL_H2_PROTOCOL_ERROR, "the stream error is reported");
    mal_h2_event_free(stream_error);
    // A frame above our MAX_FRAME_SIZE.
    body_size = unhex("004001000000000001", frame);
    check(!mal_h2_session_receive(client, frame, body_size), "an oversized frame fails the connection");
    mal_h2_session_free(client);
}

static void test_server_push(void) {
    MalH2Options client_options = mal_h2_default_options(false);
    client_options.settings.enable_push = 1;
    MalH2Options server_options = mal_h2_default_options(true);
    MalH2Session *client = mal_h2_session_new(&client_options);
    MalH2Session *server = mal_h2_session_new(&server_options);
    exchange(client, server);
    drain(client);
    drain(server);
    MalH2Field request[] = {field(":method", "GET"), field(":scheme", "https"), field(":path", "/"),
        field(":authority", "example.test")};
    u32 stream_id = 0;
    mal_h2_session_submit_request(client, request, countof(request), true, &stream_id);
    exchange(client, server);
    drain(server);
    MalH2Field pushed[] = {field(":method", "GET"), field(":scheme", "https"), field(":path", "/style.css"),
        field(":authority", "example.test")};
    u32 promised = 0;
    check(mal_h2_session_submit_push_promise(server, stream_id, pushed, countof(pushed), &promised) && promised == 2,
        "server reserves stream 2");
    MalH2Field response[] = {field(":status", "200")};
    mal_h2_session_submit_headers(server, promised, response, 1, false);
    mal_h2_session_submit_data(server, promised, "body{}", 6, true);
    exchange(client, server);
    MalH2Event *promise = expect_event(client, MAL_H2_EVENT_PUSH_PROMISE);
    check(promise != nullptr && promise->promised_id == 2 && field_is(&promise->fields[2], ":path", "/style.css"),
        "client receives the promise");
    mal_h2_event_free(promise);
    MalH2Event *head = expect_event(client, MAL_H2_EVENT_HEADERS);
    check(head != nullptr && head->stream_id == 2, "the pushed response arrives on the promised stream");
    mal_h2_event_free(head);
    MalH2Event *data = expect_event(client, MAL_H2_EVENT_DATA);
    check(data != nullptr && data->end_stream && data->length == 6, "the pushed body ends the stream");
    mal_h2_event_free(data);
    mal_h2_session_free(client);
    mal_h2_session_free(server);

    client_options.settings.enable_push = 0;
    client = mal_h2_session_new(&client_options);
    server = mal_h2_session_new(&server_options);
    exchange(client, server);
    mal_h2_session_submit_request(client, request, countof(request), true, &stream_id);
    exchange(client, server);
    check(!mal_h2_session_submit_push_promise(server, stream_id, pushed, countof(pushed), &promised),
        "a server cannot push when the client disabled it");
    mal_h2_session_free(client);
    mal_h2_session_free(server);
}

static void test_concurrency_limit(void) {
    MalH2Options client_options = mal_h2_default_options(false);
    MalH2Options server_options = mal_h2_default_options(true);
    server_options.settings.max_concurrent_streams = 2;
    MalH2Session *client = mal_h2_session_new(&client_options);
    MalH2Session *server = mal_h2_session_new(&server_options);
    exchange(client, server);
    drain(client);
    drain(server);
    MalH2Field request[] = {field(":method", "GET"), field(":scheme", "https"), field(":path", "/"),
        field(":authority", "example.test")};
    u32 ids[3];
    check(mal_h2_session_submit_request(client, request, countof(request), true, &ids[0])
        && mal_h2_session_submit_request(client, request, countof(request), true, &ids[1]),
        "two streams fit the limit");
    check(!mal_h2_session_can_open_stream(client), "a third stream waits for one to close");
    exchange(client, server);
    drain(server);
    MalH2Field response[] = {field(":status", "204")};
    mal_h2_session_submit_headers(server, ids[0], response, 1, true);
    exchange(client, server);
    drain(client);
    check(mal_h2_session_can_open_stream(client)
        && mal_h2_session_submit_request(client, request, countof(request), true, &ids[2]),
        "a closed stream frees a slot");
    mal_h2_session_free(client);
    mal_h2_session_free(server);
}

static void test_streams_before_settings(void) {
    MalH2Options client_options = mal_h2_default_options(false);
    MalH2Options server_options = mal_h2_default_options(true);
    MalH2Session *client = mal_h2_session_new(&client_options);
    MalH2Session *server = mal_h2_session_new(&server_options);
    MalH2Field request[] = {field(":method", "GET"), field(":scheme", "https"), field(":path", "/"),
        field(":authority", "example.test")};
    u32 first;
    check(mal_h2_session_submit_request(client, request, countof(request), true, &first)
        && !mal_h2_session_can_open_stream(client),
        "a client opens one stream until the server's SETTINGS arrive");
    exchange(client, server);
    drain(client);
    drain(server);
    check(mal_h2_session_can_open_stream(client), "the server's SETTINGS lift the provisional limit");
    mal_h2_session_free(client);
    mal_h2_session_free(server);
}

int main(void) {
    test_hpack_request_examples();
    test_hpack_response_eviction();
    test_hpack_round_trip();
    test_hpack_rejects();
    test_request_response();
    test_flow_control();
    test_large_headers_use_continuation();
    test_control_frames();
    test_protocol_errors();
    test_server_push();
    test_concurrency_limit();
    test_streams_before_settings();
    printf("http2test PASS %d/%d\n", g_pass, g_total);
    return g_pass == g_total ? 0 : 1;
}
