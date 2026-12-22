#include "web_surface.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

#include "array_buffer_object.h"
#include "ascii.h"
#include "base64.h"
#include "builtin_data_view.h"
#include "function_object.h"
#include "gc.h"
#include "gc_process.h"
#include "heap_string.h"
#include "host.h"
#include "http_client.h"
#include "intrinsics.h"
#include "mal_crypto_digest.h"
#include "mal_url.h"
#include "mal_zlib.h"
#include "monotonic_clock.h"
#include "node_module.h"
#include "node_http.h"
#include "node_perf_hooks.h"
#include "object.h"
#include "object_ops.h"
#include "promise_object.h"
#include "typed_array_object.h"
#include "utf8.h"
#include "vm_ops.h"
#include "web_blob_object.h"
#include "web_events_object.h"
#include "web_fetch.h"
#include "web_headers_object.h"
#include "web_host_timer.h"
#include "web_readable_stream_object.h"
#include "web_request_object.h"

/*
 * fetch() over the host HTTP/1.1 client. One FetchClient follows a request from
 * its first attempt through redirects to the end of the response body. The
 * response body is a ReadableStream whose pulls grant the client read credit, so
 * a slow consumer stops the socket instead of buffering the whole body.
 *
 * As a server runtime, fetch follows Deno and undici where the browser model has
 * no counterpart: no CORS enforcement, cookie jar, HTTP cache or referrer; forbidden
 * request headers are sent except the ones that frame the message; and a manual
 * redirect resolves with the actual 3xx response.
 */

#define FETCH_SEGMENT (64 * 1024)
/* The upload body bytes the transport may hold unwritten, the HTTP client's own write
 * limit. Reading ahead up to it keeps the socket busy while the page produces the next
 * chunk; one write at a time cost a reactor turn per chunk. */
#define FETCH_UPLOAD_BUDGET (256 * 1024)
#define FETCH_CREDIT (64 * 1024)
#define FETCH_MAX_REDIRECTS 20
// A followed redirect's body larger than this is cancelled rather than read for its size.
#define FETCH_REDIRECT_DRAIN (256 * 1024)
// Replays of a request the server never processed, such as one caught by an
// HTTP/2 GOAWAY; each attempt opens or picks another connection.
#define FETCH_MAX_REPLAYS 3
// undici's limit on a response's content codings; more reject the fetch.
#define FETCH_MAX_CODINGS 5
// RFC 9659 caps a zstd content coding's window at 8 MiB, as undici's decoder does.
#define FETCH_ZSTD_WINDOW_LOG_MAX 23
#define FETCH_ZSTD_D_WINDOW_LOG_MAX 100

// undici's Agent defaults for connect.timeout, headersTimeout and bodyTimeout.
static const MalHttpClientDeadlines fetch_deadlines = {.connect_ms = 10000, .headers_ms = 300000, .body_ms = 300000};

typedef enum FetchScheme { FETCH_SCHEME_UNKNOWN, FETCH_SCHEME_HTTP, FETCH_SCHEME_HTTPS,
    FETCH_SCHEME_BLOB, FETCH_SCHEME_DATA } FetchScheme;
typedef enum FetchRedirect { FETCH_FOLLOW, FETCH_ERROR, FETCH_MANUAL } FetchRedirect;

typedef struct FetchBytes {
    byte *data;
    usize length;
    usize capacity;
    bool failed;
} FetchBytes;

// Bytes waiting for a decoder: the network's for the first, the previous decoder's after it.
typedef struct FetchStaged {
    byte *data;
    usize length;
    usize offset;
} FetchStaged;

typedef struct FetchDecoder {
    MalZlibStream *stream;
    /* The last pump left output that needs no further input. */
    bool full;
    /* The stream ended; later input is ignored, as browsers do. */
    bool done;
    /* It holds back a partial unit until more input than it has arrives. */
    bool starved;
} FetchDecoder;

typedef struct FetchClient {
    MalVm *vm;
    u64 id;
    MalHostHandle operation;
    struct FetchClient *next;
    // Traced by fetch_scan_roots.
    MalValue promise;
    MalValue request;
    MalValue signal;
    MalValue abort;
    MalValue lookup_callback;
    MalValue reader;
    // The upload's native read steps, made on its first read.
    MalValue upload_steps;
    MalValue controller;
    // The request URL, which names the resource timing entry even after redirects.
    MalValue timing_url;
    void *url;
    FetchScheme scheme;
    char *method;
    /* The request body's bytes, taken over from the Request. Buffered uploads borrow them
     * for the transport, so whatever frees or replaces them first ends the exchange, which
     * drops the writes still queued. */
    byte *body;
    usize body_len;
    usize body_offset;
    bool has_body;
    bool stream_body;
    FetchRedirect redirect;
    u32 redirects;
    u32 replays;
    bool drop_body_headers;
    bool drop_credentials;
    /* The response's content codings, last applied first. Inflating a whole network read
     * at once would let a few kilobytes expand into gigabytes before backpressure could
     * apply, so compressed bytes wait in `encoded`, and each later decoder's input in
     * `staged`, until the body stream asks for more. */
    FetchDecoder decoders[FETCH_MAX_CODINGS];
    usize decoder_count;
    FetchStaged encoded;
    FetchStaged staged[FETCH_MAX_CODINGS - 1];
    u64 next_token;
    bool head_seen;
    bool response_complete;
    bool upload_complete;
    // Upload writes the transport accepted and has not reported written, and their bytes.
    usize upload_writes;
    usize upload_queued;
    bool upload_reading;
    // The rest of a streamed chunk that did not fit the budget yet.
    byte *upload_chunk;
    usize upload_chunk_length;
    usize upload_chunk_offset;
    /* The request's integrity metadata, while the body is collected to check it. Per
     * Fetch, the response settles only once the whole body arrived and matched, so the
     * decoded body collects in `verified` and the settled response waits in `response`. */
    c16 *integrity;
    usize integrity_length;
    FetchBytes verified;
    MalValue response;
    /* Every body byte is in the stream. It closes when its reader asks for more, after
     * the last chunk, as undici's pull does; Node's timing entry waits for that too. */
    bool body_ended;
    bool aborted;
    bool body_closed;
    bool body_collected;
    bool timing_reported;
    MalResourceTiming timing;
} FetchClient;

static MAL_ISOLATE_LOCAL FetchClient *fetch_clients;
static MAL_ISOLATE_LOCAL u64 fetch_next_id;
static MAL_ISOLATE_LOCAL bool fetch_bodies_collected;

// Operations whose client moved on (a followed redirect); their tasks still arrive.
typedef struct FetchOrphan {
    MalVm *vm;
    MalHostHandle operation;
    // A followed redirect whose body is still read for this client's encodedBodySize.
    u64 drain_client;
    usize drained;
    struct FetchOrphan *next;
} FetchOrphan;
static MAL_ISOLATE_LOCAL FetchOrphan *fetch_orphans;

static void fetch_scan_roots(MalVm *vm, void *data) {
    (void) data;
    for (FetchClient *client = fetch_clients; client != nullptr; client = client->next) {
        if (client->vm != vm) continue;
        mal_gc_mark_value(client->promise);
        mal_gc_mark_value(client->request);
        mal_gc_mark_value(client->signal);
        mal_gc_mark_value(client->abort);
        mal_gc_mark_value(client->lookup_callback);
        mal_gc_mark_value(client->reader);
        mal_gc_mark_value(client->upload_steps);
        mal_gc_mark_value(client->timing_url);
        mal_gc_mark_value(client->response);
        // A promise of the reader can outlive it. Keep its controller until that settles;
        // once the transport ended, only a read can still settle `closed`.
        if (mal_value_is_promise_object(client->promise)
            || mal_readable_stream_controller_has_pending_reads(client->controller)
            || (client->operation != 0
                && mal_readable_stream_controller_closed_is_observed(client->controller)))
            mal_gc_mark_value(client->controller);
    }
}

static void fetch_clear_dead_bodies(MalVm *vm, void *data, bool (*is_live)(MalValue)) {
    (void) data;
    for (FetchClient *client = fetch_clients; client != nullptr; client = client->next) {
        if (client->vm != vm || is_live(client->controller)) continue;
        client->controller = mal_value_new_undefined();
        if (!client->body_closed) {
            client->body_collected = true;
            fetch_bodies_collected = true;
        }
    }
}

static FetchClient *fetch_find(MalVm *vm, u64 id) {
    for (FetchClient *client = fetch_clients; client != nullptr; client = client->next)
        if (client->vm == vm && client->id == id) return client;
    return nullptr;
}

static FetchClient *fetch_slot_client(MalVm *vm, MalValue callee) {
    MalValue slot = mal_native_function_object_get_slot(
        mal_value_to_native_function_object(callee), 0);
    return fetch_find(vm, (u64) mal_value_to_f64(slot));
}

static MalValue fetch_native(MalVm *vm, FetchClient *client, const char *name, i32 length,
    MalNativeFunctionCallback callback) {
    MalValue slot = mal_value_from_f64((f64) client->id);
    return mal_value_from_native_function_object(mal_native_function_object_new_with_slots_arity(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_FUNCTION_PROTOTYPE]),
        mal_intrinsic_ascii(vm, (const byte *) name), length, callback, &slot, 1));
}

static MalValue fetch_string(MalVm *vm, const char *bytes, usize length) {
    return mal_value_from_string(mal_string_new_ascii(&vm->heap, bytes, length));
}

static MalValue fetch_take_exception(MalVm *vm) {
    MalValue error = vm->completion.value;
    vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
    return error;
}

// TypeError(message) with its `cause`, as undici reports network failures.
static MalValue fetch_type_error(MalVm *vm, const char *message, MalValue cause) {
    MalRootSpan root;
    mal_gc_root(&root, &cause, 1);
    mal_vm_throw_error(vm, MAL_INTRINSIC_TYPE_ERROR_PROTOTYPE, (const byte *) message);
    MalValue error = fetch_take_exception(vm);
    if (!mal_value_is_undefined(cause) && mal_value_is_object(error)) {
        mal_intrinsic_define_data(vm, mal_value_to_object(error), (const byte *) "cause", cause,
            MAL_PROPERTY_WRITABLE | MAL_PROPERTY_CONFIGURABLE);
    }
    mal_gc_unroot(&root);
    return error;
}

static MalValue fetch_cause(MalVm *vm, const char *message) {
    mal_vm_throw_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, (const byte *) message);
    return fetch_take_exception(vm);
}

static MalValue fetch_failure(MalVm *vm, const char *reason) {
    return fetch_type_error(vm, "fetch failed", fetch_cause(vm, reason));
}

#define FETCH_SYSTEM_CA_HINT "; if the root CA is installed locally, try running Node.js with --use-system-ca"

// Node's text for the OpenSSL verify codes a server certificate can fail with: OpenSSL's
// reason, with a hint for the codes a root installed only in the system store explains.
static const struct { const char *code; const char *reason; } fetch_verify_reasons[] = {
    {"DEPTH_ZERO_SELF_SIGNED_CERT", "self-signed certificate" FETCH_SYSTEM_CA_HINT},
    {"UNABLE_TO_VERIFY_LEAF_SIGNATURE", "unable to verify the first certificate" FETCH_SYSTEM_CA_HINT},
    {"SELF_SIGNED_CERT_IN_CHAIN", "self-signed certificate in certificate chain"},
    {"UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "unable to get local issuer certificate"},
    {"CERT_HAS_EXPIRED", "certificate has expired"},
    {"CERT_NOT_YET_VALID", "certificate is not yet valid"},
    {"CERT_SIGNATURE_FAILURE", "certificate signature failure"},
    {"CERT_REVOKED", "certificate revoked"},
    {"INVALID_PURPOSE", "unsuitable certificate purpose"},
};

static MalValue fetch_verify_error(MalVm *vm, const MalHttpClientResult *result, const char *reason) {
    for (usize i = 0; i < countof(fetch_verify_reasons); i++)
        if (strcmp(fetch_verify_reasons[i].code, result->verify_code) == 0) reason = fetch_verify_reasons[i].reason;
    MalValue error = mal_node_plain_code_error(vm, MAL_INTRINSIC_ERROR_PROTOTYPE, reason, result->verify_code);
    return vm->completion.kind == MAL_COMPLETION_THROW ? fetch_take_exception(vm) : error;
}

// Wraps a malloc'd block of body bytes in a Uint8Array that takes ownership of it.
static MalValue fetch_uint8_array(MalVm *vm, byte *bytes, usize length) {
    MalArrayBufferObject *buffer = mal_array_buffer_object_adopt(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_ARRAY_BUFFER_PROTOTYPE]), bytes, (u32) length, false);
    MalValue buffer_value = mal_value_from_array_buffer_object(buffer);
    MalRootSpan root;
    mal_gc_root(&root, &buffer_value, 1);
    MalValue array = mal_value_from_typed_array_object(mal_typed_array_object_new(&vm->heap,
        mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_TYPED_ARRAY_UINT8_PROTOTYPE]),
        buffer, MAL_TA_UINT8, 0, (u32) length, false));
    mal_gc_unroot(&root);
    return array;
}

static void fetch_free_decoders(FetchClient *client) {
    for (usize i = 0; i < client->decoder_count; i++) mal_zlib_free(&client->decoders[i].stream);
    for (usize i = 0; i < countof(client->staged); i++) free(client->staged[i].data);
    free(client->encoded.data);
    client->decoder_count = 0;
}

static void fetch_unlink(FetchClient *client) {
    FetchClient **link = &fetch_clients;
    while (*link != nullptr && *link != client) link = &(*link)->next;
    if (*link == client) *link = client->next;
}

static void fetch_free(MalVm *vm, FetchClient *client) {
    if (!mal_value_is_undefined(client->abort) && mal_value_is_object(client->signal))
        mal_abort_signal_remove_algorithm(client->signal, client->abort);
    fetch_unlink(client);
    // A redirect body still read for this fetch's timing stops with it.
    for (FetchOrphan *orphan = fetch_orphans; orphan != nullptr; orphan = orphan->next) {
        if (orphan->vm != vm || orphan->drain_client != client->id) continue;
        orphan->drain_client = 0;
        (void) mal_http_client_cancel(mal_host(vm), orphan->operation);
    }
    mal_url_free(client->url);
    fetch_free_decoders(client);
    free(client->method);
    free(client->body);
    free(client->upload_chunk);
    free(client->integrity);
    free(client->verified.data);
    free(client);
}

static FetchOrphan *fetch_orphan_new(MalVm *vm, MalHostHandle operation) {
    FetchOrphan *orphan = calloc(1, sizeof(FetchOrphan));
    if (orphan == nullptr) return nullptr;
    orphan->vm = vm;
    orphan->operation = operation;
    orphan->next = fetch_orphans;
    fetch_orphans = orphan;
    return orphan;
}

static void fetch_orphan(MalVm *vm, MalHostHandle operation) {
    if (operation == 0) return;
    (void) mal_http_client_cancel(mal_host(vm), operation);
    (void) fetch_orphan_new(vm, operation);
}

// Drops a client whose request can make no more progress; its operation's tasks
// are consumed as an orphan's.
static void fetch_abandon(MalVm *vm, FetchClient *client) {
    fetch_orphan(vm, client->operation);
    client->operation = 0;
    fetch_free(vm, client);
}

static void fetch_settle(MalVm *vm, FetchClient *client, bool reject, MalValue value) {
    if (!mal_value_is_promise_object(client->promise)) return;
    MalPromiseObject *promise = mal_value_to_promise_object(client->promise);
    client->promise = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &value, 1);
    if (reject) mal_promise_reject(vm, promise, value);
    else mal_promise_fulfill(vm, promise, value);
    mal_gc_unroot(&root);
}

// Ends the fetch with `error`: the promise rejects, or an open body errors.
static void fetch_fail(MalVm *vm, FetchClient *client, MalValue error) {
    MalRootSpan root;
    mal_gc_root(&root, &error, 1);
    // A response whose body fails reports no resource timing.
    client->timing_reported = true;
    if (client->head_seen && client->integrity != nullptr) {
        // The body checked against integrity metadata fails as undici's fullyReadBody does:
        // an abort rejects with its reason, anything else as a network error.
        if (!client->aborted) error = fetch_type_error(vm, "fetch failed", error);
        client->body_closed = true;
        client->response = mal_value_new_undefined();
        fetch_settle(vm, client, true, error);
    } else if (!client->head_seen) {
        fetch_settle(vm, client, true, error);
    } else if (!client->body_closed && mal_value_is_object(client->controller)) {
        client->body_closed = true;
        mal_readable_byte_stream_controller_error(vm, client->controller, error);
    }
    if (mal_value_is_object(client->reader)) {
        MalValue reader = client->reader;
        client->reader = mal_value_new_undefined();
        MalValue canceled = mal_readable_stream_default_reader_cancel(vm, reader, error);
        if (mal_value_is_promise_object(canceled))
            mal_promise_mark_handled(vm, mal_value_to_promise_object(canceled));
        if (vm->completion.kind == MAL_COMPLETION_THROW) (void) fetch_take_exception(vm);
    }
    mal_gc_unroot(&root);
}

/* ---------------------------------------------------------------------------
 * Subresource integrity.
 * --------------------------------------------------------------------------- */

// The valid SRI hash algorithm tokens, weakest first.
static const struct { const char *name; u32 digest; usize size; } fetch_integrity_hashes[] = {
    {"sha256", MAL_DIGEST_SHA256, 32},
    {"sha384", MAL_DIGEST_SHA384, 48},
    {"sha512", MAL_DIGEST_SHA512, 64},
};

typedef struct FetchIntegrityItem {
    i32 hash;
    const c16 *value;
    usize value_length;
} FetchIntegrityItem;

/* The next item of `metadata`, split on U+0020 alone, as undici's parseMetadata reads it:
 * its first six code units name the hash in any ASCII case (hash -1 when they name none),
 * one separator follows, and the value runs to the first '?'. */
static bool integrity_next(const c16 *metadata, usize length, usize *cursor, FetchIntegrityItem *item) {
    if (*cursor > length) return false;
    usize start = *cursor, end = start, expression = 0;
    while (end < length && metadata[end] != ' ') end++;
    *cursor = end + 1;
    while (start + expression < end && metadata[start + expression] != '?') expression++;
    const c16 *units = metadata + start;
    item->hash = -1;
    for (usize h = 0; expression >= 6 && h < countof(fetch_integrity_hashes); h++) {
        usize i = 0;
        while (i < 6 && units[i] < 128 && mal_ascii_to_lower((byte) units[i]) == (byte) fetch_integrity_hashes[h].name[i])
            i++;
        if (i == 6) item->hash = (i32) h;
    }
    item->value = expression > 7 ? units + 7 : units;
    item->value_length = expression > 7 ? expression - 7 : 0;
    return true;
}

// undici's comparison: up to two trailing '=' are ignored, and base64url digits match.
static bool integrity_value_matches(const byte *actual, usize actual_length, const FetchIntegrityItem *item) {
    usize expected_length = item->value_length;
    for (i32 i = 0; i < 2 && actual_length > 0 && actual[actual_length - 1] == '='; i++) actual_length--;
    for (i32 i = 0; i < 2 && expected_length > 0 && item->value[expected_length - 1] == '='; i++) expected_length--;
    if (actual_length != expected_length) return false;
    for (usize i = 0; i < actual_length; i++) {
        c16 unit = item->value[i];
        if (unit != actual[i] && !(actual[i] == '+' && unit == '-') && !(actual[i] == '/' && unit == '_')) return false;
    }
    return true;
}

/* Fetch's "bytes match metadataList": the items naming the strongest hash present must
 * include one that matches. Metadata naming no known hash matches anything. */
static bool fetch_integrity_matches(const c16 *metadata, usize length, const byte *bytes, usize size) {
    FetchIntegrityItem item;
    i32 strongest = -1;
    for (usize cursor = 0; integrity_next(metadata, length, &cursor, &item);)
        if (item.hash > strongest) strongest = item.hash;
    if (strongest < 0) return true;
    _Alignas(16) u8 state[MAL_DIGEST_STATE_BYTES];
    u8 digest[64];
    byte encoded[88];
    usize digest_size = fetch_integrity_hashes[strongest].size;
    if (!mal_digest_init(fetch_integrity_hashes[strongest].digest, state)) return false;
    // An empty body may have no buffer, and the hasher reads its input as a slice.
    if (size > 0) mal_digest_update(state, bytes, size);
    mal_digest_finish(state, digest, digest_size);
    usize encoded_length = mal_base64_encode(digest, digest_size, MAL_BASE64_ALPHABET_STANDARD, true, encoded);
    for (usize cursor = 0; integrity_next(metadata, length, &cursor, &item);)
        if (item.hash == strongest && integrity_value_matches(encoded, encoded_length, &item)) return true;
    return false;
}

static MalValue fetch_integrity_mismatch(MalVm *vm) {
    return fetch_cause(vm, "integrity mismatch");
}

// A data: or blob: response's metadata, empty when the request set none.
typedef struct FetchIntegrityCheck {
    const c16 *metadata;
    usize length;
} FetchIntegrityCheck;

static bool fetch_integrity_check(const FetchIntegrityCheck *check, const byte *bytes, usize size) {
    return check->length == 0 || fetch_integrity_matches(check->metadata, check->length, bytes, size);
}

/* ---------------------------------------------------------------------------
 * URLs and the request head.
 * --------------------------------------------------------------------------- */


static bool bytes_reserve(FetchBytes *out, usize length) {
    if (out->failed) return false;
    if (length <= out->capacity - out->length) return true;
    if (length > SIZE_MAX - out->length) {
        out->failed = true;
        return false;
    }
    usize required = out->length + length;
    usize capacity = out->capacity == 0 ? 512 : out->capacity;
    while (capacity < required) {
        capacity = capacity > SIZE_MAX / 2 ? required : capacity * 2;
    }
    byte *grown = realloc(out->data, capacity);
    if (grown == nullptr) {
        out->failed = true;
        return false;
    }
    out->data = grown;
    out->capacity = capacity;
    return true;
}

static void bytes_append(FetchBytes *out, const void *data, usize length) {
    if (length == 0 || !bytes_reserve(out, length)) return;
    memcpy(out->data + out->length, data, length);
    out->length += length;
}

static void bytes_append_cstr(FetchBytes *out, const char *text) {
    bytes_append(out, text, strlen(text));
}

// HTTP header names and values are ByteStrings.
static void bytes_append_string(FetchBytes *out, MalString *string) {
    usize length = mal_string_length(string);
    if (length == 0 || !bytes_reserve(out, length)) return;
    u8 *dest = (u8 *) out->data + out->length;
    if (string->latin1) {
        mal_string_copy_latin1_to(string, dest);
    } else {
        const c16 *units = mal_string_code_units(string);
        for (usize i = 0; i < length; i++) dest[i] = (u8) units[i];
    }
    out->length += length;
}

typedef i32 (*FetchUrlRead)(void *url, u8 *out, i32 capacity);

static FetchScheme url_scheme(void *url) {
    if (url == nullptr) return FETCH_SCHEME_UNKNOWN;
    u8 scheme[6];
    i32 length = mal_url_protocol(url, scheme, sizeof scheme);
    if (length == 5 && memcmp(scheme, "http:", 5) == 0) return FETCH_SCHEME_HTTP;
    if (length == 6 && memcmp(scheme, "https:", 6) == 0) return FETCH_SCHEME_HTTPS;
    if (length == 5 && memcmp(scheme, "blob:", 5) == 0) return FETCH_SCHEME_BLOB;
    if (length == 5 && memcmp(scheme, "data:", 5) == 0) return FETCH_SCHEME_DATA;
    return FETCH_SCHEME_UNKNOWN;
}

// Short components can stay in the caller's storage, and the URL can still carry long names.
static char *url_component_into(void *url, FetchUrlRead read, char *scratch, i32 capacity) {
    i32 length = read(url, (u8 *) scratch, capacity);
    if (length < 0) return nullptr;
    char *text = scratch;
    if (length >= capacity) {
        text = malloc((usize) length + 1);
        if (text == nullptr) return nullptr;
        read(url, (u8 *) text, length);
    }
    text[length] = '\0';
    return text;
}

static char *url_component(void *url, FetchUrlRead read) {
    return url_component_into(url, read, nullptr, 0);
}

static i32 bytes_append_url(FetchBytes *out, void *url, FetchUrlRead read) {
    if (out->failed) return -1;
    usize available = out->capacity - out->length;
    i32 room = available > INT32_MAX ? INT32_MAX : (i32) available;
    i32 length = read(url, room ? (u8 *) out->data + out->length : nullptr, room);
    if (length < 0) {
        out->failed = true;
        return -1;
    }
    if (length > room) {
        if (!bytes_reserve(out, (usize) length)) return -1;
        read(url, (u8 *) out->data + out->length, length);
    }
    out->length += (usize) length;
    return length;
}

static void *url_parse_value(MalVm *vm, MalValue value, void *base) {
    MalString *text;
    if (!mal_vm_to_string(vm, value, &text)) return nullptr;
    if (base == nullptr && text->latin1 && text->storage < MAL_STRING_STORAGE_DEPENDENT) {
        MalStringSegment segment = mal_string_flat_segment(text);
        return mal_url_parse_latin1(segment.latin1_units, segment.length);
    }
    char *base_href = base == nullptr ? nullptr : url_component(base, mal_url_href);
    usize base_length = base_href == nullptr ? 0 : strlen(base_href);
    u16 *base_units = base_length == 0 ? nullptr : malloc(base_length * sizeof(u16));
    for (usize i = 0; base_units != nullptr && i < base_length; i++) base_units[i] = (u8) base_href[i];
    void *url = mal_url_parse(mal_string_code_units(text), mal_string_length(text), base_units,
        base_length, base_units != nullptr);
    free(base_units);
    free(base_href);
    return url;
}

// The URL a Response reports: the href without its fragment.
static MalValue url_response_value(MalVm *vm, void *url) {
    char *href = url_component(url, mal_url_href);
    if (href == nullptr) return fetch_string(vm, "", 0);
    char *hash = strchr(href, '#');
    usize length = hash == nullptr ? strlen(href) : (usize) (hash - href);
    MalValue value = mal_value_from_string(mal_string_from_utf8(&vm->heap, (const byte *) href, length));
    free(href);
    return value;
}

static bool header_excluded(FetchClient *client, MalString *name) {
    static const char *const framing[] = {
        "host", "content-length", "transfer-encoding", "connection", "keep-alive", "upgrade",
    };
    static const char *const body_headers[] = {
        "content-encoding", "content-language", "content-location", "content-type",
    };
    static const char *const credentials[] = {"authorization", "cookie", "proxy-authorization"};
    usize length = mal_string_length(name);
    const c16 *units = mal_string_code_units(name);
    char lower[32];
    if (length >= sizeof lower) return false;
    for (usize i = 0; i < length; i++) lower[i] = (char) units[i];
    lower[length] = '\0';
    for (usize i = 0; i < countof(framing); i++)
        if (strcmp(lower, framing[i]) == 0) return true;
    for (usize i = 0; client->drop_body_headers && i < countof(body_headers); i++)
        if (strcmp(lower, body_headers[i]) == 0) return true;
    for (usize i = 0; client->drop_credentials && i < countof(credentials); i++)
        if (strcmp(lower, credentials[i]) == 0) return true;
    return false;
}

static bool headers_have(MalHeadersObject *headers, const char *name) {
    usize length = strlen(name);
    for (i32 i = 0; i < headers->count; i++) {
        MalString *entry = headers->entries[i].name;
        if (mal_string_length(entry) != length) continue;
        const c16 *units = mal_string_code_units(entry);
        bool same = true;
        for (usize j = 0; same && j < length; j++) same = units[j] == (c16) name[j];
        if (same) return true;
    }
    return false;
}

static bool fetch_request_head(MalVm *vm, FetchClient *client, FetchBytes *head) {
    MalValue headers_value = mal_value_new_undefined();
    MalRootSpan root;
    mal_gc_root(&root, &headers_value, 1);
    bool ok = mal_vm_get_property(vm, client->request,
        mal_intrinsic_string_key(vm, (const byte *) "headers"), &headers_value);
    if (ok && !mal_value_is_headers_object(headers_value)) ok = false;
    if (ok) {
        bytes_append_cstr(head, client->method);
        bytes_append_cstr(head, " ");
        if (bytes_append_url(head, client->url, mal_url_pathname) == 0) bytes_append_cstr(head, "/");
        (void) bytes_append_url(head, client->url, mal_url_search);
        bytes_append_cstr(head, " HTTP/1.1\r\nhost: ");
        (void) bytes_append_url(head, client->url, mal_url_host);
        bytes_append_cstr(head, "\r\n");
        MalHeadersObject *headers = mal_value_to_headers_object(headers_value);
        for (i32 i = 0; i < headers->count; i++) {
            if (header_excluded(client, headers->entries[i].name)) continue;
            bytes_append_string(head, headers->entries[i].name);
            bytes_append_cstr(head, ": ");
            bytes_append_string(head, headers->entries[i].value);
            bytes_append_cstr(head, "\r\n");
        }
        if (!headers_have(headers, "accept")) bytes_append_cstr(head, "accept: */*\r\n");
        // Node's fetch (undici) offers Brotli and Zstandard only over TLS, as
        // browsers do, but decodes every coding it knows over either scheme.
        if (!headers_have(headers, "accept-encoding"))
            bytes_append_cstr(head, client->scheme == FETCH_SCHEME_HTTPS
                ? "accept-encoding: br, gzip, deflate, zstd\r\n" : "accept-encoding: gzip, deflate\r\n");
        if (!headers_have(headers, "user-agent")) bytes_append_cstr(head, "user-agent: Maligator\r\n");
    }
    mal_gc_unroot(&root);
    return ok && !head->failed;
}

/* ---------------------------------------------------------------------------
 * Upload.
 * --------------------------------------------------------------------------- */

static void fetch_wrote(FetchClient *client, usize length, bool end) {
    client->upload_writes++;
    client->upload_queued += length;
    if (end) client->upload_complete = true;
}

/* Hands `owned` to the transport, which frees it, or frees it on failure. Callers stay
 * within FETCH_UPLOAD_BUDGET, the transport's own limit on unwritten bytes, so it
 * refuses a write only when it is out of memory or the request is gone. */
static bool fetch_write_owned(MalVm *vm, FetchClient *client, byte *owned, usize length, bool end) {
    MalHttpClientWriteResult result = mal_http_client_write_owned(
        mal_host(vm), client->operation, owned, length, ++client->next_token, end);
    if (result != MAL_HTTP_CLIENT_WRITE_ACCEPTED) {
        free(owned);
        return false;
    }
    fetch_wrote(client, length, end);
    return true;
}

/* How many of `remaining` held bytes may go out now: all of them when they fit beside
 * the queued writes, else a segment that does, else none until a write completes. */
static usize fetch_upload_room(const FetchClient *client, usize remaining) {
    usize room = FETCH_UPLOAD_BUDGET - client->upload_queued;
    if (remaining <= room) return remaining;
    return room >= FETCH_SEGMENT ? FETCH_SEGMENT : 0;
}

/* A buffered HTTP body already has stable storage. Give it to the socket in one
 * write when it fits a single syscall; streaming and TLS keep their budgets. */
static void fetch_pump_buffered(MalVm *vm, FetchClient *client) {
    while (!client->upload_complete) {
        usize remaining = client->body_len - client->body_offset;
        usize segment;
        if (client->scheme == FETCH_SCHEME_HTTP) {
            if (client->upload_writes != 0) return;
            segment = remaining > INT32_MAX ? INT32_MAX : remaining;
        } else {
            segment = fetch_upload_room(client, remaining);
        }
        if (segment == 0 && remaining > 0) return;
        bool end = segment == remaining;
        const byte *bytes = client->body == nullptr ? nullptr : client->body + client->body_offset;
        if (mal_http_client_write_borrowed(mal_host(vm), client->operation, bytes, segment, ++client->next_token, end)
            != MAL_HTTP_CLIENT_WRITE_ACCEPTED) {
            fetch_fail(vm, client, fetch_failure(vm, "the request body could not be sent"));
            fetch_abandon(vm, client);
            return;
        }
        fetch_wrote(client, segment, end);
        client->body_offset += segment;
    }
}

static FetchClient *fetch_upload_client(MalVm *vm, MalValue callee) {
    FetchClient *client = fetch_slot_client(vm, callee);
    if (client == nullptr || client->operation == 0 || client->aborted || !mal_value_is_object(client->reader))
        return nullptr;
    return client;
}

static void fetch_upload_failed(MalVm *vm, FetchClient *client, MalValue failure) {
    if (vm->completion.kind == MAL_COMPLETION_THROW) failure = fetch_take_exception(vm);
    if (mal_value_is_undefined(failure)) return;
    MalRootSpan root;
    mal_gc_root(&root, &failure, 1);
    // The server is still reading the body, so the request must end too.
    fetch_fail(vm, client, failure);
    fetch_abandon(vm, client);
    mal_gc_unroot(&root);
}

static void fetch_pump_stream(MalVm *vm, FetchClient *client);

static MalValue fetch_upload_chunk(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    FetchClient *client = fetch_upload_client(vm, callee);
    if (client == nullptr) return mal_value_new_undefined();
    client->upload_reading = false;
    if (!client->stream_body) {
        // The stream came from these immutable source bytes. Disturb and fully
        // read its branch before sending the source, which can still be replayed.
        fetch_pump_stream(vm, client);
        return mal_value_new_undefined();
    }
    MalValue chunk = argc > 0 ? args[0] : mal_value_new_undefined();
    MalBufferSourceSpan span;
    byte *bytes = nullptr;
    usize length = 0;
    if (vm->host_node && mal_value_is_string(chunk)) {
        // Node's fetch sends a string chunk as its UTF-8 bytes.
        bytes = mal_string_to_utf8(mal_value_to_string(chunk), &length);
    } else if (mal_value_is_typed_array_object(chunk)
        && mal_buffer_source_span(chunk, &span) == MAL_BUFFER_SOURCE_SPAN_OK) {
        // The page may reuse the chunk once it is read, so the transport gets a copy.
        length = span.length;
        bytes = malloc(length == 0 ? 1 : length);
        if (bytes != nullptr) mal_buffer_source_span_read(&span, 0, bytes, length);
    } else {
        fetch_upload_failed(vm, client,
            fetch_type_error(vm, "fetch request body chunks must be Uint8Array", mal_value_new_undefined()));
        return mal_value_new_undefined();
    }
    if (bytes == nullptr) {
        fetch_upload_failed(vm, client, fetch_failure(vm, "the request body could not be sent"));
        return mal_value_new_undefined();
    }
    if (length == 0) {
        free(bytes);
    } else {
        client->upload_chunk = bytes;
        client->upload_chunk_length = length;
        client->upload_chunk_offset = 0;
    }
    fetch_pump_stream(vm, client);
    return mal_value_new_undefined();
}

static MalValue fetch_upload_closed(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    FetchClient *client = fetch_upload_client(vm, callee);
    if (client == nullptr) return mal_value_new_undefined();
    client->reader = mal_value_new_undefined();
    client->upload_reading = false;
    if (!client->stream_body) {
        fetch_pump_buffered(vm, client);
        return mal_value_new_undefined();
    }
    byte *end = malloc(1);
    if (end == nullptr || !fetch_write_owned(vm, client, end, 0, true))
        fetch_upload_failed(vm, client, fetch_failure(vm, "the request body could not be sent"));
    return mal_value_new_undefined();
}

static MalValue fetch_upload_rejected(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt;
    FetchClient *client = fetch_slot_client(vm, callee);
    if (client == nullptr || client->aborted || !mal_value_is_object(client->reader))
        return mal_value_new_undefined();
    client->reader = mal_value_new_undefined();
    fetch_fail(vm, client, argc > 0 ? args[0] : mal_value_new_undefined());
    fetch_abandon(vm, client);
    return mal_value_new_undefined();
}

/* Sends the held chunk as the budget allows, then reads the next one while there is
 * room. Read steps run as jobs, so a stream with chunks ready fills the budget within
 * one microtask checkpoint. */
static void fetch_pump_stream(MalVm *vm, FetchClient *client) {
    while (client->upload_chunk != nullptr) {
        usize remaining = client->upload_chunk_length - client->upload_chunk_offset;
        usize segment = fetch_upload_room(client, remaining);
        if (segment == 0) return;
        byte *owned;
        if (segment == client->upload_chunk_length) {
            owned = client->upload_chunk;
            client->upload_chunk = nullptr;
        } else {
            owned = malloc(segment);
            if (owned != nullptr) memcpy(owned, client->upload_chunk + client->upload_chunk_offset, segment);
            client->upload_chunk_offset += segment;
            if (client->upload_chunk_offset == client->upload_chunk_length) {
                free(client->upload_chunk);
                client->upload_chunk = nullptr;
            }
        }
        if (owned == nullptr || !fetch_write_owned(vm, client, owned, segment, false)) {
            fetch_upload_failed(vm, client, fetch_failure(vm, "the request body could not be sent"));
            return;
        }
    }
    if (!mal_value_is_object(client->reader) || client->upload_reading
        || client->upload_queued >= FETCH_UPLOAD_BUDGET) return;
    if (mal_value_is_undefined(client->upload_steps)) {
        client->upload_steps = mal_readable_stream_read_steps_new(vm, mal_value_from_f64((f64) client->id),
            fetch_upload_chunk, fetch_upload_closed, fetch_upload_rejected);
    }
    client->upload_reading = true;
    mal_readable_stream_default_reader_read_steps(vm, client->reader, client->upload_steps);
    if (vm->completion.kind == MAL_COMPLETION_THROW) fetch_fail(vm, client, fetch_take_exception(vm));
}

static void fetch_upload_next(MalVm *vm, FetchClient *client) {
    if (client->stream_body || mal_value_is_object(client->reader)) fetch_pump_stream(vm, client);
    else fetch_pump_buffered(vm, client);
}

/* ---------------------------------------------------------------------------
 * Starting a request.
 * --------------------------------------------------------------------------- */

static bool fetch_start(MalVm *vm, FetchClient *client) {
    char hostname_scratch[256];
    char *hostname_storage = url_component_into(client->url, mal_url_hostname,
        hostname_scratch, sizeof hostname_scratch);
    char port_text[6];
    i32 port_length = mal_url_port(client->url, (u8 *) port_text, sizeof port_text);
    bool secure = client->scheme == FETCH_SCHEME_HTTPS;
    bool ok = false;
    FetchBytes head = {0};
    if (hostname_storage == nullptr || port_length < 0 || port_length >= (i32) sizeof port_text) {
        fetch_fail(vm, client, fetch_failure(vm, "the URL authority could not be read"));
        goto done;
    }
    // A bracketed IPv6 literal connects without its brackets.
    char *hostname = hostname_storage;
    usize host_length = strlen(hostname);
    if (host_length >= 2 && hostname[0] == '[' && hostname[host_length - 1] == ']') {
        hostname[host_length - 1] = '\0';
        hostname++;
    }
    port_text[port_length] = '\0';
    u16 port = port_length == 0 ? (secure ? 443 : 80) : (u16) atoi(port_text);
    if (!fetch_request_head(vm, client, &head)) {
        if (vm->completion.kind == MAL_COMPLETION_THROW) fetch_fail(vm, client, fetch_take_exception(vm));
        else fetch_fail(vm, client, fetch_failure(vm, "the request head could not be built"));
        goto done;
    }
    i64 content_length = MAL_HTTP_CLIENT_NO_CONTENT_LENGTH;
    if (client->stream_body) {
        content_length = MAL_HTTP_CLIENT_CHUNKED;
    } else if (client->has_body) {
        content_length = (i64) client->body_len;
    } else if (strcmp(client->method, "POST") == 0 || strcmp(client->method, "PUT") == 0
        || (vm->host_node && strcmp(client->method, "PATCH") == 0)) {
        content_length = 0;
    }
    bool reused;
    client->upload_complete = false;
    client->upload_writes = 0;
    client->upload_queued = 0;
    client->body_offset = 0;
    MalNodeConnectOptions options;
    mal_node_net_connect_options(vm, mal_value_new_undefined(), false, &options);
    MalHttpClientStart *start = secure ? mal_http_client_start_tls : mal_http_client_start;
    client->timing.request_start_ns = mal_monotonic_now_ns();
    bool started = start(mal_host(vm), hostname, port, nullptr, 0, nullptr, true,
        head.data, head.length, head.capacity, content_length, strcmp(client->method, "HEAD") == 0, &fetch_deadlines, 0,
        options.timeout_ms, vm->host_node, &client->operation, &reused);
    head.data = nullptr;
    if (!started) {
        client->operation = 0;
        fetch_fail(vm, client, fetch_failure(vm, "the request could not be started"));
        goto done;
    }
    if (vm->host_node) client->lookup_callback = mal_node_http_lookup(vm, hostname, port, client->operation, &options);
    ok = true;
done:
    free(head.data);
    if (hostname_storage != hostname_scratch) free(hostname_storage);
    return ok;
}

/* ---------------------------------------------------------------------------
 * The response.
 * --------------------------------------------------------------------------- */

// Node's fetch reports timing once the response body ends, whether read to the end or
// cancelled, and for a network error, as an entry without a request or response.
static void fetch_report_timing(MalVm *vm, FetchClient *client) {
    if (client->timing_reported || vm->mark_resource_timing == nullptr) return;
    client->timing_reported = true;
    client->timing.connected = client->head_seen;
    if (!client->head_seen) client->timing.request_start_ns = 0;
    client->timing.end_ns = mal_monotonic_now_ns();
    vm->mark_resource_timing(vm, client->timing_url, &client->timing);
}

static void fetch_grant(MalVm *vm, FetchClient *client) {
    if (client->operation != 0 && !client->response_complete && !client->body_closed)
        (void) mal_http_client_read_credit(mal_host(vm), client->operation, FETCH_CREDIT);
}

static void fetch_drain_null_body(MalVm *vm, FetchClient *client) {
    // Fetch exposes no body for 205. HTTP can still frame content there, so
    // keep draining it until the connection reaches the next message boundary.
    if (client->timing.status == 205 && client->operation != 0 && !client->response_complete)
        (void) mal_http_client_read_credit(mal_host(vm), client->operation, FETCH_CREDIT);
}

static bool fetch_inflate(MalVm *vm, FetchClient *client);
static void fetch_close_body(MalVm *vm, FetchClient *client);

// Errors an open body with `error` and stops its transport.
static void fetch_body_failed(MalVm *vm, FetchClient *client, MalValue error) {
    fetch_fail(vm, client, error);
    if (client->operation != 0 && !client->response_complete)
        (void) mal_http_client_cancel(mal_host(vm), client->operation);
}

static void fetch_decode_failed(MalVm *vm, FetchClient *client) {
    fetch_body_failed(vm, client,
        fetch_type_error(vm, "terminated", fetch_cause(vm, "the response body failed to decompress")));
}

static MalValue fetch_body_pull(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    FetchClient *client = fetch_slot_client(vm, callee);
    if (client == nullptr) return mal_value_new_undefined();
    if (client->body_ended) {
        fetch_close_body(vm, client);
    } else if (client->decoder_count == 0) {
        fetch_grant(vm, client);
    } else if (!fetch_inflate(vm, client)) {
        fetch_decode_failed(vm, client);
    }
    // A body outlives its transport until its reader reaches the end.
    if (client->body_closed && client->operation == 0) fetch_free(vm, client);
    return mal_value_new_undefined();
}

static void fetch_cancel_body(MalVm *vm, FetchClient *client) {
    if (client->body_closed) return;
    client->body_closed = true;
    fetch_report_timing(vm, client);
    if (client->operation != 0 && !client->response_complete)
        (void) mal_http_client_cancel(mal_host(vm), client->operation);
    else if (client->operation == 0) fetch_free(vm, client);
}

static MalValue fetch_body_cancel(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    FetchClient *client = fetch_slot_client(vm, callee);
    if (client != nullptr) fetch_cancel_body(vm, client);
    return mal_value_new_undefined();
}

// Enqueues a malloc'd block of `length` body bytes, which the body chunk then owns.
static void fetch_enqueue(MalVm *vm, FetchClient *client, byte *bytes, usize length) {
    if (bytes == nullptr || length == 0 || client->body_closed || !mal_value_is_object(client->controller)) {
        free(bytes);
        fetch_drain_null_body(vm, client);
        return;
    }
    client->timing.decoded_body_size += length;
    if (client->integrity != nullptr) {
        bytes_append(&client->verified, bytes, length);
        free(bytes);
        if (client->verified.failed) fetch_body_failed(vm, client, fetch_failure(vm, "out of memory"));
        return;
    }
    MalValue roots[2] = {client->controller, mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    roots[1] = fetch_uint8_array(vm, bytes, length);
    mal_readable_byte_stream_controller_enqueue_owned(vm, roots[0], roots[1]);
    mal_gc_unroot(&root);
}

// Appends a malloc'd block of compressed bytes to the first decoder's input, taking ownership of it.
static bool fetch_buffer_encoded(FetchClient *client, byte *bytes, usize length) {
    FetchStaged *input = &client->encoded;
    client->decoders[0].starved = false;
    usize kept = input->length - input->offset;
    if (kept == 0 && length > 0) {
        free(input->data);
        input->data = bytes;
        input->offset = 0;
        input->length = length;
        return true;
    }
    if (input->offset > 0) memmove(input->data, input->data + input->offset, kept);
    input->offset = 0;
    input->length = kept;
    if (length == 0) {
        free(bytes);
        return true;
    }
    byte *grown = realloc(input->data, kept + length);
    if (grown == nullptr) {
        free(bytes);
        return false;
    }
    memcpy(grown + kept, bytes, length);
    free(bytes);
    input->data = grown;
    input->length = kept + length;
    return true;
}

static void fetch_close_body(MalVm *vm, FetchClient *client) {
    client->body_closed = true;
    if (mal_value_is_object(client->controller)) mal_readable_byte_stream_controller_close(vm, client->controller);
    fetch_report_timing(vm, client);
}

/* Settles a fetch whose collected body matches its integrity metadata with the response,
 * whose body is then that one chunk. False once the mismatch rejected the fetch. */
static bool fetch_verify(MalVm *vm, FetchClient *client) {
    FetchBytes body = client->verified;
    client->verified = (FetchBytes) {0};
    bool matched = fetch_integrity_matches(client->integrity, client->integrity_length, body.data, body.length);
    // A chunk's ArrayBuffer holds at most 4 GiB.
    if (matched && body.length > UINT32_MAX) {
        free(body.data);
        fetch_body_failed(vm, client, fetch_cause(vm, "the response body is too large to verify"));
        return false;
    }
    if (!matched) {
        free(body.data);
        fetch_fail(vm, client, fetch_integrity_mismatch(vm));
        return false;
    }
    free(client->integrity);
    client->integrity = nullptr;
    client->timing.decoded_body_size -= body.length;
    fetch_enqueue(vm, client, body.data, body.length);
    MalValue response = client->response;
    client->response = mal_value_new_undefined();
    fetch_settle(vm, client, false, response);
    return true;
}

// The body's last byte reached the stream, which closes now if its reader waits.
static void fetch_end_body(MalVm *vm, FetchClient *client) {
    if (client->integrity != nullptr && !fetch_verify(vm, client)) return;
    client->body_ended = true;
    if (mal_readable_stream_controller_has_pending_reads(client->controller)) fetch_close_body(vm, client);
}

typedef enum FetchDecode {
    FETCH_DECODE_OUTPUT,
    // The first decoder needs more network bytes.
    FETCH_DECODE_STARVED,
    // The decoder's stream and all its input ended.
    FETCH_DECODE_END,
    FETCH_DECODE_FAILED,
    FETCH_DECODE_NO_MEMORY,
} FetchDecode;

static FetchDecode fetch_decode(FetchClient *client, usize index, byte *output, usize capacity, usize *produced);

// Adds output of decoder `index` to the next decoder's input.
static FetchDecode fetch_refill(FetchClient *client, usize index) {
    FetchStaged *staged = &client->staged[index];
    usize kept = staged->length - staged->offset;
    if (staged->offset > 0) memmove(staged->data, staged->data + staged->offset, kept);
    staged->offset = 0;
    staged->length = kept;
    if (staged->data == nullptr && (staged->data = malloc(FETCH_SEGMENT)) == nullptr) return FETCH_DECODE_NO_MEMORY;
    // A decoder that leaves a whole segment of input unread cannot make progress.
    if (kept == FETCH_SEGMENT) return FETCH_DECODE_FAILED;
    usize produced = 0;
    FetchDecode result = fetch_decode(client, index, staged->data + kept, FETCH_SEGMENT - kept, &produced);
    staged->length += produced;
    return result;
}

/* Runs decoder `index` into `output`, refilling its input from the network or from the
 * decoder before it. Output comes in at most `capacity` bytes per call, however much the
 * input expands. */
static FetchDecode fetch_decode(FetchClient *client, usize index, byte *output, usize capacity, usize *produced) {
    FetchDecoder *decoder = &client->decoders[index];
    FetchStaged *input = index == 0 ? &client->encoded : &client->staged[index - 1];
    *produced = 0;
    for (;;) {
        if (decoder->done) input->offset = input->length;
        usize available = input->length - input->offset;
        if (decoder->done || ((available == 0 || decoder->starved) && !decoder->full)) {
            FetchDecode refill = index > 0 ? fetch_refill(client, index - 1)
                : client->response_complete ? FETCH_DECODE_END : FETCH_DECODE_STARVED;
            if (refill == FETCH_DECODE_OUTPUT) {
                decoder->starved = false;
                continue;
            }
            if (refill != FETCH_DECODE_END) return refill;
            if (!decoder->done && mal_zlib_finish(decoder->stream) != MAL_ZLIB_STATUS_STREAM_END)
                return FETCH_DECODE_FAILED;
            return FETCH_DECODE_END;
        }
        usize consumed = 0;
        i32 status = mal_zlib_pump(
            decoder->stream, input->data + input->offset, available, output, capacity, 0, &consumed, produced);
        if (status < 0) return FETCH_DECODE_FAILED;
        input->offset += consumed;
        decoder->full = status == MAL_ZLIB_STATUS_NEED_OUTPUT;
        decoder->done = status == MAL_ZLIB_STATUS_STREAM_END;
        decoder->starved = consumed == 0 && *produced == 0;
        if (*produced > 0) return FETCH_DECODE_OUTPUT;
    }
}

/* Decodes buffered input one segment per waiting read, so a read yields at most
 * FETCH_SEGMENT bytes whatever the compression ratio, and asks the network for more only
 * once the input is used up. False when the body fails to decode. */
static bool fetch_inflate(MalVm *vm, FetchClient *client) {
    // Each segment decodes into its own block, which becomes the chunk's backing store.
    byte *output = nullptr;
    bool decoded = true;
    while (!client->body_closed
        && (client->integrity != nullptr || mal_readable_stream_controller_has_pending_reads(client->controller))) {
        if (output == nullptr && (output = malloc(FETCH_SEGMENT)) == nullptr) {
            fetch_body_failed(vm, client, fetch_failure(vm, "out of memory"));
            break;
        }
        usize produced = 0;
        FetchDecode result = fetch_decode(client, client->decoder_count - 1, output, FETCH_SEGMENT, &produced);
        if (result == FETCH_DECODE_STARVED) {
            fetch_grant(vm, client);
            break;
        }
        if (result == FETCH_DECODE_END) {
            fetch_end_body(vm, client);
            break;
        }
        if (result == FETCH_DECODE_NO_MEMORY) {
            fetch_body_failed(vm, client, fetch_failure(vm, "out of memory"));
            break;
        }
        if (result == FETCH_DECODE_FAILED) {
            decoded = false;
            break;
        }
        if (produced < FETCH_SEGMENT) {
            byte *fitted = realloc(output, produced);
            if (fitted != nullptr) output = fitted;
        }
        fetch_enqueue(vm, client, output, produced);
        output = nullptr;
    }
    free(output);
    return decoded;
}

static bool field_named(const MalHttpCodecHead *head, const MalHttpCodecField *field, const char *name) {
    usize length = strlen(name);
    if (field->name_length != length) return false;
    const byte *bytes = mal_http_codec_field_name(head, field);
    for (usize i = 0; i < length; i++)
        if (mal_ascii_to_lower(bytes[i]) != (byte) name[i]) return false;
    return true;
}

static const MalHttpCodecField *head_field(const MalHttpCodecHead *head, const char *name) {
    for (usize i = 0; i < head->field_count; i++)
        if (field_named(head, &head->fields[i], name)) return &head->fields[i];
    return nullptr;
}

static bool fetch_follow(MalVm *vm, FetchClient *client, const MalHttpCodecHead *head,
    const MalHttpCodecField *location) {
    if (client->redirect == FETCH_ERROR) {
        fetch_fail(vm, client, fetch_failure(vm, "unexpected redirect"));
        fetch_abandon(vm, client);
        return true;
    }
    if (++client->redirects > FETCH_MAX_REDIRECTS) {
        fetch_fail(vm, client, fetch_failure(vm, "redirect count exceeded"));
        fetch_abandon(vm, client);
        return true;
    }
    MalValue target = mal_value_from_string(mal_string_from_utf8(&vm->heap,
        mal_http_codec_field_value(head, location), location->value_length));
    void *next = url_parse_value(vm, target, client->url);
    FetchScheme scheme = url_scheme(next);
    if (scheme != FETCH_SCHEME_HTTP && scheme != FETCH_SCHEME_HTTPS) {
        mal_url_free(next);
        fetch_fail(vm, client, fetch_failure(vm, "the redirect location is not an HTTP(S) URL"));
        fetch_abandon(vm, client);
        return true;
    }
    int status = head->status_code;
    bool to_get = (status == 303 && strcmp(client->method, "GET") != 0
                   && strcmp(client->method, "HEAD") != 0)
        || ((status == 301 || status == 302) && strcmp(client->method, "POST") == 0);
    if (status != 303 && client->stream_body) {
        mal_url_free(next);
        fetch_fail(vm, client, fetch_failure(vm, "a streamed request body cannot follow a redirect"));
        fetch_abandon(vm, client);
        return true;
    }
    char *origin = url_component(client->url, mal_url_origin);
    char *next_origin = url_component(next, mal_url_origin);
    if (origin == nullptr || next_origin == nullptr || strcmp(origin, next_origin) != 0)
        client->drop_credentials = true;
    free(origin);
    free(next_origin);
    /* undici counts a followed redirect's body in encodedBodySize, and reading it lets
     * the connection return to the pool. Only a finished upload may keep the old exchange:
     * its queued writes borrow the body that the next request may free or resend. */
    FetchOrphan *drain = client->upload_complete && (client->body == nullptr || client->upload_writes == 0)
        ? fetch_orphan_new(vm, client->operation) : nullptr;
    if (drain != nullptr) {
        drain->drain_client = client->id;
        (void) mal_http_client_read_credit(mal_host(vm), client->operation, FETCH_CREDIT);
    } else {
        fetch_orphan(vm, client->operation);
    }
    client->operation = 0;
    if (to_get) {
        if (mal_value_is_object(client->reader)) {
            MalValue reader = client->reader;
            client->reader = mal_value_new_undefined();
            mal_readable_stream_default_reader_release(vm, reader);
        }
        free(client->upload_chunk);
        client->upload_chunk = nullptr;
        client->stream_body = false;
        char *get = strdup("GET");
        if (get != nullptr) {
            free(client->method);
            client->method = get;
        }
        free(client->body);
        client->body = nullptr;
        client->body_len = 0;
        client->has_body = false;
        client->drop_body_headers = true;
    }
    if (client->timing.redirect_start_ns == 0) client->timing.redirect_start_ns = client->timing.start_ns;
    client->timing.redirect_end_ns = mal_monotonic_now_ns();
    mal_url_free(client->url);
    client->url = next;
    client->scheme = scheme;
    if (fetch_start(vm, client)) fetch_upload_next(vm, client);
    else fetch_free(vm, client);
    return true;
}

// The decoder format for one content coding, ignoring case and surrounding whitespace; 0 when unknown.
static u32 coding_format(const byte *bytes, usize length) {
    while (length > 0 && (bytes[0] == ' ' || bytes[0] == '\t')) bytes++, length--;
    while (length > 0 && (bytes[length - 1] == ' ' || bytes[length - 1] == '\t')) length--;
    static const struct { const char *name; u32 format; } codings[] = {
        {"gzip", MAL_ZLIB_FORMAT_GZIP}, {"x-gzip", MAL_ZLIB_FORMAT_GZIP}, {"deflate", MAL_ZLIB_FORMAT_UNZIP},
        {"br", MAL_ZLIB_FORMAT_BROTLI}, {"zstd", MAL_ZLIB_FORMAT_ZSTD},
    };
    for (usize i = 0; i < countof(codings); i++) {
        if (strlen(codings[i].name) != length) continue;
        usize j = 0;
        while (j < length && mal_ascii_to_lower(bytes[j]) == (byte) codings[i].name[j]) j++;
        if (j == length) return codings[i].format;
    }
    return 0;
}

/* Opens undici's decoders for the response's content codings: the codings of every
 * content-encoding field, split on ',', decode in reverse order, and any unknown coding
 * leaves the body as sent. False once the fetch failed, as it does for more than
 * FETCH_MAX_CODINGS codings. */
static bool fetch_open_decoders(MalVm *vm, FetchClient *client, const MalHttpCodecHead *head) {
    u32 formats[FETCH_MAX_CODINGS];
    usize count = 0;
    bool known = true;
    for (usize i = 0; i < head->field_count; i++) {
        const MalHttpCodecField *field = &head->fields[i];
        if (!field_named(head, field, "content-encoding")) continue;
        const byte *value = mal_http_codec_field_value(head, field);
        for (usize start = 0; start <= field->value_length; count++) {
            usize end = start;
            while (end < field->value_length && value[end] != ',') end++;
            u32 format = coding_format(value + start, end - start);
            if (format == 0) known = false;
            if (count < FETCH_MAX_CODINGS) formats[count] = format;
            start = end + 1;
        }
    }
    if (count > FETCH_MAX_CODINGS) {
        char message[96];
        snprintf(message, sizeof message, "too many content-encodings in response: %zu, maximum allowed is %d", count,
            FETCH_MAX_CODINGS);
        fetch_fail(vm, client, fetch_failure(vm, message));
        return false;
    }
    for (usize i = count; known && i-- > 0;) {
        MalZlibStream **stream = &client->decoders[client->decoder_count].stream;
        i32 status;
        if (formats[i] == MAL_ZLIB_FORMAT_BROTLI) {
            status = mal_zlib_create_brotli_decoder(formats[i], -1, 15, stream);
        } else if (formats[i] == MAL_ZLIB_FORMAT_ZSTD) {
            static const i32 params[] = {FETCH_ZSTD_D_WINDOW_LOG_MAX, FETCH_ZSTD_WINDOW_LOG_MAX};
            const MalZlibZstdOptions options = {
                .params = params, .param_count = countof(params) / 2, .pledged_src_size = MAL_ZLIB_ZSTD_UNKNOWN_SIZE};
            status = mal_zlib_create_zstd_decoder(&options, stream);
        } else {
            status = mal_zlib_create_deflate_decoder(formats[i], -1, 15, stream);
        }
        if (status != MAL_ZLIB_STATUS_NEED_INPUT) {
            fetch_fail(vm, client, fetch_failure(vm, "the response decoder could not be created"));
            return false;
        }
        client->decoder_count++;
    }
    return true;
}

static void fetch_head(MalVm *vm, FetchClient *client, const MalHttpCodecHead *head) {
    int status = head->status_code;
    const MalHttpCodecField *location = head_field(head, "location");
    if ((status == 301 || status == 302 || status == 303 || status == 307 || status == 308)
        && location != nullptr && client->redirect != FETCH_MANUAL) {
        (void) fetch_follow(vm, client, head, location);
        return;
    }
    bool null_body = strcmp(client->method, "HEAD") == 0 || status == 101 || status == 103
        || status == 204 || status == 205 || status == 304;
    // There are no bytes to match, which fails as undici fails it, with an empty message.
    if (null_body && client->integrity != nullptr) {
        fetch_fail(vm, client, fetch_type_error(vm, "fetch failed", fetch_cause(vm, "")));
        fetch_abandon(vm, client);
        return;
    }
    if (!null_body && !fetch_open_decoders(vm, client, head)) {
        fetch_abandon(vm, client);
        return;
    }
    client->head_seen = true;
    client->timing.response_start_ns = mal_monotonic_now_ns();
    client->timing.status = status;
    MalValue roots[6] = {mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalHeadersObject *headers = mal_headers_create(vm);
    roots[0] = mal_value_from_headers_object(headers);
    for (usize i = 0; i < head->field_count && vm->completion.kind != MAL_COMPLETION_THROW; i++) {
        const MalHttpCodecField *field = &head->fields[i];
        mal_headers_append_bytes(vm, headers, (const char *) mal_http_codec_field_name(head, field),
            field->name_length, (const char *) mal_http_codec_field_value(head, field), field->value_length);
    }
    roots[1] = mal_value_from_string(mal_string_new_latin1_copy(
        &vm->heap, mal_http_codec_head_status(head), head->status_length));
    roots[3] = url_response_value(vm, client->url);
    if (!null_body && vm->completion.kind != MAL_COMPLETION_THROW) {
        if (mal_web_streams_ensure(vm) != nullptr) {
            roots[4] = fetch_native(vm, client, "", 1, fetch_body_pull);
            roots[5] = fetch_native(vm, client, "", 1, fetch_body_cancel);
            roots[2] = mal_readable_byte_stream_create(vm, roots[4], roots[5], &client->controller);
        }
    } else {
        client->body_closed = true;
        fetch_drain_null_body(vm, client);
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) {
        client->head_seen = false;
        fetch_fail(vm, client, fetch_take_exception(vm));
        mal_gc_unroot(&root);
        return;
    }
    MalValue response = mal_fetch_response_new(vm, status, roots[1], headers,
        null_body ? mal_value_new_undefined() : roots[2], roots[3], client->redirects > 0);
    if (client->integrity != nullptr) client->response = response;
    else fetch_settle(vm, client, false, response);
    client->request = mal_value_new_undefined();
    // Give small bodies a chance to complete and return their connection to the pool.
    fetch_grant(vm, client);
    // A body collected for its integrity check keeps the fetch pending, and the process alive.
    if (mal_value_is_object(client->controller) && client->integrity == nullptr)
        mal_http_client_unref_when_read_blocked(mal_host(vm), client->operation);
    mal_gc_unroot(&root);
}

static void fetch_progress(MalVm *vm, FetchClient *client, MalHttpClientProgress *progress) {
    if (progress == nullptr || client->aborted) return;
    switch (progress->kind) {
        case MAL_HTTP_CLIENT_PROGRESS_WRITE_COMPLETE:
            // Writes complete in the order they were queued.
            client->upload_writes--;
            client->upload_queued -= progress->length;
            if (!client->upload_complete) fetch_upload_next(vm, client);
            else if (client->upload_writes == 0 && client->response_complete)
                (void) mal_http_client_response_complete_ack(mal_host(vm), client->operation);
            return;
        case MAL_HTTP_CLIENT_PROGRESS_RESPONSE_HEAD:
            fetch_head(vm, client, progress->head);
            return;
        case MAL_HTTP_CLIENT_PROGRESS_RESPONSE_BODY: {
            client->timing.encoded_body_size += progress->length;
            byte *bytes = progress->bytes;
            progress->bytes = nullptr;
            if (client->decoder_count == 0) {
                fetch_enqueue(vm, client, bytes, progress->length);
                // Nothing reads a body that is collected; the client asks for all of it.
                if (client->integrity != nullptr) fetch_grant(vm, client);
            } else if (client->body_closed) {
                free(bytes);
            } else if (!fetch_buffer_encoded(client, bytes, progress->length)) {
                fetch_fail(vm, client, fetch_failure(vm, "out of memory"));
            } else if (!fetch_inflate(vm, client)) {
                fetch_decode_failed(vm, client);
            }
            return;
        }
        case MAL_HTTP_CLIENT_PROGRESS_RESPONSE_COMPLETE:
            client->response_complete = true;
            if (client->decoder_count > 0) {
                if (!client->body_closed && !fetch_inflate(vm, client)) fetch_decode_failed(vm, client);
            } else if (!client->body_closed && mal_value_is_object(client->controller)) {
                fetch_end_body(vm, client);
            }
            // A body still being read reports once it closes, with its whole decoded size.
            if (client->body_closed) fetch_report_timing(vm, client);
            if (!client->upload_complete && client->upload_writes == 0)
                (void) mal_http_client_response_complete_ack(mal_host(vm), client->operation);
            return;
    }
}

// undici names the addresses autoSelectFamily attempted, or the host when there was one.
static char *fetch_connect_timeout_message(const MalHttpClientResult *result) {
    usize count = result->attempts == nullptr ? 1 : result->attempt_count;
    usize capacity = 96 + count * (sizeof result->address + 8);
    char *message = malloc(capacity);
    if (message == nullptr) return nullptr;
    usize length = (usize) snprintf(message, capacity, "Connect Timeout Error (attempted address%s: ",
        result->attempts == nullptr ? "" : "es");
    for (usize i = 0; i < count; i++)
        length += (usize) snprintf(message + length, capacity - length, "%s:%u, ",
            result->attempts == nullptr ? result->address : result->attempts[i].address, (unsigned) result->port);
    snprintf(message + length, capacity - length, "timeout: %ums)", (unsigned) fetch_deadlines.connect_ms);
    return message;
}

// undici's timeout errors carry their class name and code as own properties.
static MalValue fetch_timeout_error(MalVm *vm, const MalHttpClientResult *result) {
    const char *name = "BodyTimeoutError", *code = "UND_ERR_BODY_TIMEOUT", *message = "Body Timeout Error";
    char *connect_message = nullptr;
    if (result->deadline == MAL_HTTP_CLIENT_DEADLINE_CONNECT) {
        name = "ConnectTimeoutError";
        code = "UND_ERR_CONNECT_TIMEOUT";
        connect_message = fetch_connect_timeout_message(result);
        message = connect_message != nullptr ? connect_message : "Connect Timeout Error";
    } else if (result->deadline == MAL_HTTP_CLIENT_DEADLINE_HEADERS) {
        name = "HeadersTimeoutError";
        code = "UND_ERR_HEADERS_TIMEOUT";
        message = "Headers Timeout Error";
    }
    MalValue roots[3] = {fetch_cause(vm, message), mal_value_new_undefined(), mal_value_new_undefined()};
    free(connect_message);
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    if (mal_value_is_object(roots[0])) {
        MalPropertyFlags flags = MAL_PROPERTY_WRITABLE | MAL_PROPERTY_ENUMERABLE | MAL_PROPERTY_CONFIGURABLE;
        roots[1] = fetch_string(vm, name, strlen(name));
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "name", roots[1], flags);
        roots[2] = fetch_string(vm, code, strlen(code));
        mal_intrinsic_define_data(vm, mal_value_to_object(roots[0]), (const byte *) "code", roots[2], flags);
    }
    mal_gc_unroot(&root);
    return roots[0];
}

static MalValue fetch_network_cause(MalVm *vm, const MalHttpClientResult *result, const char *reason) {
    MalHttpClientFailure failure = result == nullptr ? MAL_HTTP_CLIENT_FAILURE_OTHER : result->failure;
    if (failure == MAL_HTTP_CLIENT_FAILURE_CONNECT) return mal_node_http_connect_error(vm, result);
    if (failure == MAL_HTTP_CLIENT_FAILURE_TLS_VERIFY) return fetch_verify_error(vm, result, reason);
    if (failure == MAL_HTTP_CLIENT_FAILURE_TIMEOUT) return fetch_timeout_error(vm, result);
    return fetch_cause(vm, reason);
}

static void fetch_terminal(MalVm *vm, FetchClient *client, const MalHostTask *task, MalHttpClientResult *result) {
    client->operation = 0;
    /* The rest of the body, such as compressed bytes that inflate as they are read, waits
     * for its reader; its end or cancel frees the client. */
    if (!client->aborted && task->result == MAL_HOST_TERMINAL_OK && client->head_seen && !client->body_closed)
        return;
    // A buffered body can be sent again; a streamed one was consumed by the first attempt.
    if (!client->aborted && !client->head_seen && !client->stream_body && task->result == MAL_HOST_TERMINAL_ERROR
        && result != nullptr && result->failure == MAL_HTTP_CLIENT_FAILURE_UNPROCESSED
        && client->replays++ < FETCH_MAX_REPLAYS) {
        if (fetch_start(vm, client)) fetch_upload_next(vm, client);
        else fetch_free(vm, client);
        return;
    }
    if (!client->aborted && (!client->head_seen || task->result == MAL_HOST_TERMINAL_OK))
        fetch_report_timing(vm, client);
    if (!client->aborted && task->result != MAL_HOST_TERMINAL_OK) {
        const char *reason = result != nullptr && result->error != nullptr ? result->error
            : task->result == MAL_HOST_TERMINAL_CANCELLED ? "the request was cancelled" : "network error";
        MalValue cause = mal_node_http_lookup_error(client->lookup_callback);
        if (mal_value_is_nil(cause)) cause = fetch_network_cause(vm, result, reason);
        fetch_fail(vm, client, fetch_type_error(vm, client->head_seen ? "terminated" : "fetch failed", cause));
    } else if (!client->aborted && !client->head_seen) {
        fetch_fail(vm, client, fetch_failure(vm, "the connection closed before a response"));
    }
    fetch_free(vm, client);
}

/* The weak pass clears the controller before sweep. Transport teardown runs here,
 * outside the collector, and queues no task of its own. */
static bool fetch_cancel_collected_bodies(MalVm *vm) {
    if (!fetch_bodies_collected) return false;
    fetch_bodies_collected = false;
    for (FetchClient *client = fetch_clients, *next; client != nullptr; client = next) {
        next = client->next;
        if (!client->body_collected) continue;
        if (client->vm != vm) {
            fetch_bodies_collected = true;
            continue;
        }
        client->body_collected = false;
        fetch_cancel_body(vm, client);
    }
    return false;
}

static void fetch_orphan_progress(MalVm *vm, FetchOrphan *orphan, MalHttpClientProgress *progress) {
    if (orphan->drain_client == 0 || progress == nullptr || progress->kind != MAL_HTTP_CLIENT_PROGRESS_RESPONSE_BODY)
        return;
    FetchClient *client = fetch_find(vm, orphan->drain_client);
    if (client != nullptr && !client->timing_reported) client->timing.encoded_body_size += progress->length;
    orphan->drained += progress->length;
    if (client == nullptr || orphan->drained > FETCH_REDIRECT_DRAIN) {
        orphan->drain_client = 0;
        (void) mal_http_client_cancel(mal_host(vm), orphan->operation);
    } else {
        (void) mal_http_client_read_credit(mal_host(vm), orphan->operation, FETCH_CREDIT);
    }
}

static bool fetch_drain(MalVm *vm) {
    if (fetch_clients == nullptr && fetch_orphans == nullptr) return false;
    MalHost *host = mal_host(vm);
    if (mal_http_client_drain_dns(host)) return true;
    if (mal_host_tasks_pending(&host->tasks) == 0) return false;
    MalHostTask task;
    if (!mal_host_peek_task(&host->tasks, &task)) return false;
    for (FetchOrphan **link = &fetch_orphans; *link != nullptr; link = &(*link)->next) {
        FetchOrphan *orphan = *link;
        if (orphan->vm != vm || orphan->operation != task.operation) continue;
        if (!mal_host_next_task(&host->tasks, &task)) return false;
        void *data = mal_host_task_take_data(&host->tasks, &task);
        if (task.kind == MAL_HOST_TASK_PROGRESS) {
            fetch_orphan_progress(vm, orphan, data);
            mal_http_client_progress_free(data);
        } else {
            mal_http_client_result_free(data);
            *link = orphan->next;
            free(orphan);
        }
        mal_host_task_release(&host->tasks, &task);
        return true;
    }
    FetchClient *client = fetch_clients;
    while (client != nullptr && (client->vm != vm || client->operation == 0 || client->operation != task.operation))
        client = client->next;
    if (client == nullptr || !mal_host_next_task(&host->tasks, &task)) return false;
    void *data = mal_host_task_take_data(&host->tasks, &task);
    if (task.kind == MAL_HOST_TASK_PROGRESS) {
        fetch_progress(vm, client, data);
        mal_http_client_progress_free(data);
    } else {
        fetch_terminal(vm, client, &task, data);
        mal_http_client_result_free(data);
    }
    if (vm->completion.kind == MAL_COMPLETION_THROW) (void) fetch_take_exception(vm);
    mal_host_task_release(&host->tasks, &task);
    return true;
}

static MalValue fetch_abort(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) args; (void) argc; (void) nt;
    FetchClient *client = fetch_slot_client(vm, callee);
    if (client == nullptr || client->aborted) return mal_value_new_undefined();
    MalValue reason = mal_abort_signal_reason(client->signal);
    client->aborted = true;
    fetch_fail(vm, client, reason);
    if (client->operation != 0) {
        (void) mal_http_client_cancel(mal_host(vm), client->operation);
    } else {
        fetch_free(vm, client);
    }
    return mal_value_new_undefined();
}

/* ---------------------------------------------------------------------------
 * data: URLs.
 * --------------------------------------------------------------------------- */

static i32 hex_value(byte c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

// The fetch standard's data: URL processor: percent-decoded bytes, base64 when the
// media type ends in ";base64", and text/plain;charset=US-ASCII by default.
static MalValue fetch_data_url(MalVm *vm, void *url, const FetchIntegrityCheck *check, MalValue *error) {
    char *href = url_component(url, mal_url_href);
    if (href == nullptr) {
        *error = fetch_failure(vm, "out of memory");
        return mal_value_new_undefined();
    }
    char *hash = strchr(href, '#');
    if (hash != nullptr) *hash = '\0';
    char *comma = strchr(href + 5, ',');
    if (comma == nullptr) {
        free(href);
        *error = fetch_failure(vm, "invalid data: URL");
        return mal_value_new_undefined();
    }
    *comma = '\0';
    char *mime = href + 5;
    while (*mime == ' ' || *mime == '\t') mime++;
    usize mime_length = strlen(mime);
    while (mime_length > 0 && (mime[mime_length - 1] == ' ' || mime[mime_length - 1] == '\t')) mime[--mime_length] = '\0';
    bool base64 = false;
    if (mime_length >= 7) {
        char *suffix = mime + mime_length - 7;
        if (suffix[0] == ';' && strncasecmp(suffix + 1, "base64", 6) == 0) {
            base64 = true;
            *suffix = '\0';
            mime_length -= 7;
            while (mime_length > 0 && (mime[mime_length - 1] == ' ' || mime[mime_length - 1] == '\t')) mime[--mime_length] = '\0';
        }
    }
    const char *data = comma + 1;
    usize data_length = strlen(data);
    byte *bytes = malloc(data_length + 1);
    usize length = 0;
    for (usize i = 0; bytes != nullptr && i < data_length; i++) {
        i32 high, low;
        if (data[i] == '%' && i + 2 < data_length + 0 + 1 && (high = hex_value((byte) data[i + 1])) >= 0
            && (low = hex_value((byte) data[i + 2])) >= 0) {
            bytes[length++] = (byte) (high * 16 + low);
            i += 2;
        } else {
            bytes[length++] = (byte) data[i];
        }
    }
    if (bytes != nullptr && base64) {
        usize out = 0;
        u32 accumulator = 0;
        i32 bits = 0;
        usize significant = 0;
        bool invalid = false;
        for (usize i = 0; i < length && !invalid; i++) {
            if (mal_base64_is_ascii_whitespace(bytes[i])) continue;
            if (bytes[i] == '=') break;
            i32 digit = mal_base64_decode_digit(bytes[i], MAL_BASE64_ALPHABET_STANDARD);
            if (digit < 0) {
                invalid = true;
                break;
            }
            significant++;
            accumulator = (accumulator << 6) | (u32) digit;
            bits += 6;
            if (bits >= 8) {
                bits -= 8;
                bytes[out++] = (byte) (accumulator >> bits);
            }
        }
        if (invalid || significant % 4 == 1) {
            free(bytes);
            free(href);
            *error = fetch_failure(vm, "invalid base64 in data: URL");
            return mal_value_new_undefined();
        }
        length = out;
    }
    if (bytes == nullptr) {
        free(href);
        *error = fetch_failure(vm, "out of memory");
        return mal_value_new_undefined();
    }
    if (!fetch_integrity_check(check, bytes, length)) {
        free(bytes);
        free(href);
        *error = fetch_type_error(vm, "fetch failed", fetch_integrity_mismatch(vm));
        return mal_value_new_undefined();
    }
    MalValue roots[4] = {mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalHeadersObject *headers = mal_headers_create(vm);
    roots[0] = mal_value_from_headers_object(headers);
    const char *type = mime_length == 0 || mime[0] == ';' ? "text/plain;charset=US-ASCII" : mime;
    char *typed = nullptr;
    if (mime_length > 0 && mime[0] == ';') {
        typed = malloc(strlen(mime) + 11);
        if (typed != nullptr) {
            snprintf(typed, strlen(mime) + 11, "text/plain%s", mime);
            type = typed;
        }
    }
    mal_headers_append_bytes(vm, headers, "content-type", 12, type, strlen(type));
    free(typed);
    roots[1] = mal_readable_stream_from_bytes(vm, bytes, length);
    free(bytes);
    free(href);
    roots[2] = fetch_string(vm, "OK", 2);
    roots[3] = url_response_value(vm, url);
    MalValue response = vm->completion.kind == MAL_COMPLETION_THROW ? mal_value_new_undefined()
        : mal_fetch_response_new(vm, 200, roots[2], headers, roots[1], roots[3], false);
    mal_gc_unroot(&root);
    return response;
}

static void range_skip_space(const c16 **cursor, const c16 *end) {
    while (*cursor < end && (**cursor == ' ' || **cursor == '\t')) (*cursor)++;
}

static usize range_digits(const c16 **cursor, const c16 *end) {
    usize value = 0;
    while (*cursor < end && mal_ascii_is_digit(**cursor)) {
        usize digit = (usize) (*(*cursor)++ - '0');
        value = value > (SIZE_MAX - digit) / 10 ? SIZE_MAX : value * 10 + digit;
    }
    return value;
}

// An oversized suffix gives Fetch a negative starting position. Serialize its
// mathematical value even when the header has more digits than a machine word.
static usize range_negative_start(char *out, const c16 *digits, usize count, usize size) {
    out[0] = '-';
    for (usize i = count; i > 0; i--) {
        int digit = (int) (digits[i - 1] - '0') - (int) (size % 10);
        size /= 10;
        if (digit < 0) { digit += 10; size++; }
        out[i] = (char) ('0' + digit);
    }
    usize first = 1;
    while (first < count && out[first] == '0') first++;
    memmove(out + 1, out + first, count - first + 1);
    return count - first + 2;
}

static bool blob_range(MalVm *vm, MalString *value, usize size, usize *offset,
    usize *limit, MalHeadersObject *headers) {
    const c16 *units = mal_string_code_units(value);
    const c16 *end = units + mal_string_length(value);
    if (end - units < 5 || !mal_ascii_units_equal(units, 5, "bytes")) return false;
    const c16 *cursor = units + 5;
    range_skip_space(&cursor, end);
    if (cursor == end || *cursor++ != '=') return false;
    range_skip_space(&cursor, end);
    bool has_start = cursor < end && mal_ascii_is_digit(*cursor);
    usize start = range_digits(&cursor, end);
    range_skip_space(&cursor, end);
    if (cursor == end || *cursor++ != '-') return false;
    range_skip_space(&cursor, end);
    const c16 *end_digits = cursor;
    usize last = range_digits(&cursor, end);
    bool has_end = cursor > end_digits;
    if (cursor != end || (!has_start && !has_end)
        || (has_start && (start >= size || (has_end && start > last)))) return false;

    bool negative = !has_start && last > size;
    usize capacity = 96 + (negative ? (usize) (end - end_digits) : 0);
    char *text = malloc(capacity);
    if (text == nullptr) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    memcpy(text, "bytes ", 6);
    usize used = 6;
    if (negative) {
        used += range_negative_start(text + used, end_digits, (usize) (end - end_digits), size);
        // Blob.slice resolves negative indexes relative to its end.
        *offset = last - size < size ? size - (last - size) : 0;
    } else {
        *offset = has_start ? start : size - last;
        used += (usize) snprintf(text + used, capacity - used, "%zu", *offset);
    }
    *limit = has_start && has_end && last < size ? last + 1 : size;
    if (*limit == 0) used += (usize) snprintf(text + used, capacity - used, "--1/%zu", size);
    else used += (usize) snprintf(text + used, capacity - used, "-%zu/%zu", *limit - 1, size);
    mal_headers_append_bytes(vm, headers, "content-range", 13, text, used);
    free(text);
    return true;
}

static MalValue fetch_blob_url(
    MalVm *vm, void *url, MalRequestObject *request, const FetchIntegrityCheck *check, MalValue *error) {
    if (!mal_value_is_heap_type(request->url_blob, MAL_HEAP_BLOB_OBJECT)
        || !mal_string_equals_ascii(mal_value_to_string(request->method), "GET")) {
        *error = fetch_failure(vm, "unavailable blob URL or unsupported request method");
        return mal_value_new_undefined();
    }
    MalBlobObject *blob = (MalBlobObject *) mal_value_to_heap(request->url_blob);
    MalHeadersObject *input = mal_value_to_headers_object(request->headers);
    MalString *range = nullptr;
    for (i32 i = 0; i < input->count; i++) {
        if (!mal_string_equals_ascii(input->entries[i].name, "range")) continue;
        if (range != nullptr) {
            *error = fetch_failure(vm, "multiple blob URL ranges");
            return mal_value_new_undefined();
        }
        range = input->entries[i].value;
    }
    MalHeadersObject *headers = mal_headers_create(vm);
    MalValue roots[4] = {mal_value_from_headers_object(headers), mal_value_new_undefined(),
        mal_value_new_undefined(), mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    usize offset = 0, limit = blob->length;
    MalValue result = mal_value_new_undefined();
    if (range != nullptr && !blob_range(vm, range, blob->length, &offset, &limit, headers)) {
        if (vm->completion.kind != MAL_COMPLETION_THROW) *error = fetch_failure(vm, "invalid blob URL range");
    } else if (!fetch_integrity_check(check, offset == 0 ? blob->bytes : blob->bytes + offset, limit - offset)) {
        *error = fetch_type_error(vm, "fetch failed", fetch_integrity_mismatch(vm));
    } else {
        char length[32];
        int digits = snprintf(length, sizeof(length), "%zu", limit - offset);
        mal_headers_append_bytes(vm, headers, "content-length", 14, length, (usize) digits);
        mal_headers_append_bytes(vm, headers, "content-type", 12, blob->type == nullptr ? "" : blob->type, blob->type_length);
        roots[1] = mal_readable_stream_from_bytes(vm, offset == 0 ? blob->bytes : blob->bytes + offset, limit - offset);
        roots[2] = range == nullptr ? fetch_string(vm, "OK", 2) : fetch_string(vm, "Partial Content", 15);
        roots[3] = url_response_value(vm, url);
        if (vm->completion.kind != MAL_COMPLETION_THROW)
            result = mal_fetch_response_new(vm, range == nullptr ? 200 : 206, roots[2], headers, roots[1], roots[3], false);
    }
    mal_gc_unroot(&root);
    return result;
}

/* ---------------------------------------------------------------------------
 * fetch(input, init).
 * --------------------------------------------------------------------------- */

static MalValue fetch_new_promise(MalVm *vm) {
    return mal_value_from_promise_object(mal_promise_object_new(
        &vm->heap, mal_value_to_object(vm->intrinsics[MAL_INTRINSIC_PROMISE_PROTOTYPE])));
}

static MalValue fetch_rejected(MalVm *vm, MalValue reason) {
    MalValue roots[2] = {reason, fetch_new_promise(vm)};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    mal_promise_reject(vm, mal_value_to_promise_object(roots[1]), roots[0]);
    mal_gc_unroot(&root);
    return roots[1];
}

static MalValue fetch_function(
    MalVm *vm, MalValue self, const MalValue *args, i32 argc, MalValue nt, MalValue callee) {
    (void) self; (void) nt; (void) callee;
    MalObject *fetch_group = mal_web_fetch_ensure(vm);
    if (fetch_group == nullptr) return fetch_rejected(vm, fetch_take_exception(vm));
    MalValue roots[4] = {mal_value_new_undefined(), mal_value_new_undefined(), mal_value_new_undefined(),
        mal_value_new_undefined()};
    MalRootSpan root;
    mal_gc_root(&root, roots, countof(roots));
    MalValue arguments[2] = {argc > 0 ? args[0] : mal_value_new_undefined(),
        argc > 1 ? args[1] : mal_value_new_undefined()};
    MalCompletion made = mal_vm_construct_value(
        vm, mal_web_group_export(vm, fetch_group, "Request"), arguments, argc > 1 ? 2 : 1);
    MalValue result;
    if (made.kind == MAL_COMPLETION_THROW) {
        vm->completion = (MalCompletion) {.kind = MAL_COMPLETION_NORMAL, .value = mal_value_new_undefined()};
        result = fetch_rejected(vm, made.value);
        goto done;
    }
    roots[0] = made.value;
    MalRequestObject *request = mal_value_to_request_object(roots[0]);
    if (!mal_vm_get_property(vm, roots[0], mal_intrinsic_string_key(vm, (const byte *) "signal"), &roots[1])
        || !mal_vm_get_property(vm, roots[0], mal_intrinsic_string_key(vm, (const byte *) "url"), &roots[2])) {
        result = fetch_rejected(vm, fetch_take_exception(vm));
        goto done;
    }
    if (mal_value_is_object(roots[1]) && mal_abort_signal_is_aborted(roots[1])) {
        roots[3] = mal_abort_signal_reason(roots[1]);
        if (!mal_value_is_undefined(request->body_stream)) {
            MalValue canceled = mal_readable_stream_cancel(vm, request->body_stream, roots[3]);
            mal_promise_mark_handled(vm, mal_value_to_promise_object(canceled));
        }
        result = fetch_rejected(vm, roots[3]);
        goto done;
    }
    if (!mal_value_is_undefined(request->body_stream)
        && (mal_readable_stream_is_disturbed(request->body_stream)
            || mal_readable_stream_is_locked(request->body_stream))) {
        result = fetch_rejected(vm, fetch_type_error(vm,
            "fetch cannot send a request body that was already read", mal_value_new_undefined()));
        goto done;
    }
    MalString *integrity;
    if (!mal_vm_get_property(vm, roots[0], mal_intrinsic_string_key(vm, (const byte *) "integrity"), &roots[3])
        || !mal_vm_to_string(vm, roots[3], &integrity)) {
        result = fetch_rejected(vm, fetch_take_exception(vm));
        goto done;
    }
    usize integrity_length = mal_string_length(integrity);
    c16 *integrity_units = nullptr;
    if (integrity_length > 0) {
        integrity_units = malloc(integrity_length * sizeof(c16));
        if (integrity_units == nullptr) {
            mal_vm_throw_allocation_error(vm);
            result = fetch_rejected(vm, fetch_take_exception(vm));
            goto done;
        }
        memcpy(integrity_units, mal_string_code_units(integrity), integrity_length * sizeof(c16));
    }
    void *url = url_parse_value(vm, roots[2], nullptr);
    FetchScheme scheme = url_scheme(url);
    if (scheme == FETCH_SCHEME_BLOB || scheme == FETCH_SCHEME_DATA) {
        MalValue error = mal_value_new_undefined();
        FetchIntegrityCheck check = {integrity_units, integrity_length};
        roots[3] = scheme == FETCH_SCHEME_BLOB ? fetch_blob_url(vm, url, request, &check, &error)
                               : fetch_data_url(vm, url, &check, &error);
        free(integrity_units);
        mal_url_free(url);
        if (vm->completion.kind == MAL_COMPLETION_THROW) error = fetch_take_exception(vm);
        if (!mal_value_is_undefined(error)) {
            result = fetch_rejected(vm, error);
        } else {
            MalValue promise = fetch_new_promise(vm);
            mal_promise_fulfill(vm, mal_value_to_promise_object(promise), roots[3]);
            result = promise;
        }
        goto done;
    }
    if (scheme != FETCH_SCHEME_HTTP && scheme != FETCH_SCHEME_HTTPS) {
        free(integrity_units);
        mal_url_free(url);
        result = fetch_rejected(vm, fetch_failure(vm, "unknown scheme"));
        goto done;
    }
    FetchClient *client = calloc(1, sizeof(FetchClient));
    MalString *method_string = nullptr;
    if (!mal_vm_get_property(vm, roots[0], mal_intrinsic_string_key(vm, (const byte *) "method"), &roots[3])
        || !mal_vm_to_string(vm, roots[3], &method_string)) {
        free(client);
        free(integrity_units);
        mal_url_free(url);
        result = fetch_rejected(vm, fetch_take_exception(vm));
        goto done;
    }
    if (client != nullptr && method_string != nullptr) {
        usize length = mal_string_length(method_string);
        client->method = malloc(length + 1);
        const c16 *units = mal_string_code_units(method_string);
        for (usize i = 0; client->method != nullptr && i < length; i++) client->method[i] = (char) units[i];
        if (client->method != nullptr) client->method[length] = '\0';
    }
    if (client == nullptr || client->method == nullptr) {
        if (client != nullptr) free(client->method);
        free(client);
        free(integrity_units);
        mal_url_free(url);
        mal_vm_throw_allocation_error(vm);
        result = fetch_rejected(vm, fetch_take_exception(vm));
        goto done;
    }
    client->vm = vm;
    client->id = ++fetch_next_id;
    client->url = url;
    client->scheme = scheme;
    client->promise = fetch_new_promise(vm);
    client->request = roots[0];
    client->signal = roots[1];
    client->abort = mal_value_new_undefined();
    client->controller = mal_value_new_undefined();
    client->reader = mal_value_new_undefined();
    client->upload_steps = mal_value_new_undefined();
    client->timing_url = roots[2];
    client->response = mal_value_new_undefined();
    client->integrity = integrity_units;
    client->integrity_length = integrity_length;
    client->timing.start_ns = mal_monotonic_now_ns();
    if (!mal_value_is_undefined(request->body_stream)) {
        client->stream_body = request->body == nullptr;
        client->reader = mal_readable_stream_acquire_default_reader(vm, request->body_stream);
    }
    if (request->body != nullptr) {
        /* The Request constructor made these bytes, its snapshot of the page's BodyInit, and
         * no other object shares them, so the fetch consumes the body by taking them over
         * rather than copying them. */
        client->body = request->body;
        client->body_len = request->body_len;
        client->has_body = true;
        request->body = nullptr;
        request->body_len = 0;
        mal_gc_process_release(request->body_charge);
        request->body_charge = 0;
        request->body_used = true;
    }
    MalString *redirect = nullptr;
    if (mal_vm_get_property(vm, roots[0], mal_intrinsic_string_key(vm, (const byte *) "redirect"), &roots[3]))
        (void) mal_vm_to_string(vm, roots[3], &redirect);
    if (vm->completion.kind == MAL_COMPLETION_THROW) (void) fetch_take_exception(vm);
    client->redirect = FETCH_FOLLOW;
    if (redirect != nullptr && mal_string_length(redirect) > 0) {
        c16 first = mal_string_code_units(redirect)[0];
        client->redirect = first == 'e' ? FETCH_ERROR : first == 'm' ? FETCH_MANUAL : FETCH_FOLLOW;
    }
    client->next = fetch_clients;
    fetch_clients = client;
    result = client->promise;
    if (mal_value_is_object(client->signal)) {
        client->abort = fetch_native(vm, client, "", 0, fetch_abort);
        mal_abort_signal_add_algorithm(client->signal, client->abort);
    }
    // On failure the promise already carries the error.
    if (fetch_start(vm, client)) fetch_upload_next(vm, client);
    else fetch_free(vm, client);
done:
    mal_gc_unroot(&root);
    return result;
}

static void fetch_cleanup(MalVm *vm) {
    FetchClient **link = &fetch_clients;
    while (*link != nullptr) {
        FetchClient *client = *link;
        if (client->vm != vm) {
            link = &client->next;
            continue;
        }
        *link = client->next;
        if (client->operation != 0) (void) mal_http_client_cancel(mal_host(vm), client->operation);
        mal_url_free(client->url);
        fetch_free_decoders(client);
        free(client->method);
        free(client->body);
        free(client->upload_chunk);
        free(client->integrity);
        free(client->verified.data);
        free(client);
    }
    FetchOrphan **orphan_link = &fetch_orphans;
    while (*orphan_link != nullptr) {
        FetchOrphan *orphan = *orphan_link;
        if (orphan->vm != vm) {
            orphan_link = &orphan->next;
            continue;
        }
        *orphan_link = orphan->next;
        free(orphan);
    }
}

static bool web_fetch_client_build(MalVm *vm, MalObject *exports) {
    if (mal_web_fetch_ensure(vm) == nullptr || mal_web_streams_ensure(vm) == nullptr) return false;
    if (!mal_vm_register_runtime_cleanup(vm, fetch_cleanup)) {
        mal_vm_throw_allocation_error(vm);
        return false;
    }
    mal_gc_register_root_source(fetch_scan_roots, nullptr);
    mal_gc_register_weak_source(fetch_clear_dead_bodies, nullptr);
    mal_host_register_macrotask_drain(fetch_cancel_collected_bodies, nullptr, MAL_HOST_DRAIN_PRIVATE);
    mal_host_register_macrotask_drain(fetch_drain, nullptr, MAL_HOST_DRAIN_SHARED);
    mal_intrinsic_define_method_n(vm, exports, (const byte *) "fetch", 1, fetch_function);
    return true;
}

MAL_WEB_GROUP_DEFINE(fetch_client, MAL_WEB_GROUP_FETCH_CLIENT, web_fetch_client_build)

void mal_host_install_maligator_internal_fetch(
    MalVm *vm, const MalHostInstallSlot *slots, i32 count, const MalHostLaunchContext *launch) {
    (void) launch;
    MalObject *client = mal_web_fetch_client_ensure(vm);
    if (client == nullptr) return;
    for (i32 i = 0; i < count; i++) {
        if (strcmp(slots[i].name, "fetch") == 0)
            vm->globals[slots[i].slot] = mal_web_group_export(vm, client, "fetch");
    }
}
